// Coverage for the port-forwarding feature (spec F): the ForwarderPool manager
// against real TCP servers + a fake SSH pool, the F.3 route shapes/validation,
// the listening-port parsers, and the 5s discovery cache.
//
// The fake pool implements the same contract as lib/ssh.js:
//   client(host)                                  -> EventEmitter transport
//   forwardOut(host, dstPort, dstHost)            -> Duplex stream
//   forwardIn(host, bindHost, bindPort, {onConnection}) -> {port, address, close()}
//   exec(host, command)                           -> {code, stdout, stderr}
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DISCONNECTED_MESSAGE,
  ForwarderPool,
  LOCAL_PORT_RANGE,
  canBindPort,
  parseNetstatListen,
  parseSsListen
} from '../lib/forwards.js'
import { createForwardsRoutes, registerForwardsRoutes } from '../lib/routes/forwards.js'

const LOOPBACK = '127.0.0.1'
const PREFIX = '/ssh-remote/forwards'

const SS_SAMPLE = `State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      128    127.0.0.1:5432     0.0.0.0:*
LISTEN 0      128    127.0.0.1:8080     0.0.0.0:*
LISTEN 0      128    [::]:22            [::]:*
LISTEN 0      4096   *:3000             *:*
`
const MAC_SAMPLE = `tcp4       0      0  127.0.0.1.5432         *.*                    LISTEN
tcp6       0      0  ::1.631                *.*                    LISTEN
tcp4       0      0  *.22                   *.*                    LISTEN
`
const WINDOWS_SAMPLE = `  TCP    127.0.0.1:5432         0.0.0.0:0              LISTENING       1234
  TCP    [::]:22                [::]:0                 LISTENING       567
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       888
  UDP    0.0.0.0:53             *:*                                    4321
`

// -- helpers ----------------------------------------------------------------

function codedError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

async function startTcpServer(onSocket) {
  const server = net.createServer((socket) => onSocket?.(socket))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, LOOPBACK, resolve)
  })
  return { server, port: server.address().port }
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

/** Connect to a loopback port, write `payload`, resolve with the first reply. */
function roundtrip(port, payload, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: LOOPBACK, port })
    let received = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`roundtrip 到 ${port} 超时`))
    }, timeoutMs)
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8')
      if (received.length >= payload.length) {
        clearTimeout(timer)
        socket.end()
        resolve(received)
      }
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('connect', () => socket.write(payload))
  })
}

class FakeTransport extends EventEmitter {
  constructor() {
    super()
    this.destroyed = false
  }
  end() {
    this.destroyed = true
    this.emit('close')
  }
}

/**
 * Fake SSH pool: outbound channels become real loopback connections to the
 * "remote service" ports the tests listen on, and inbound (-R) channels come
 * from a real listener that stands in for the remote sshd.
 */
function fakePool({ denyForwardIn = false } = {}) {
  const pool = {
    clients: [],
    execLog: [],
    incoming: new Map(),
    denyForwardIn,
    execHandler: null,
    async client() {
      if (!pool.clients[0] || pool.clients[0].destroyed) pool.clients[0] = new FakeTransport()
      return pool.clients[0]
    },
    async forwardOut(_host, dstPort) {
      return net.connect({ host: LOOPBACK, port: dstPort })
    },
    async forwardIn(_host, bindHost, bindPort, options) {
      if (pool.denyForwardIn) throw codedError('forward-remote-denied', '远端拒绝监听 127.0.0.1:5432')
      const server = net.createServer((socket) => {
        options?.onConnection?.(socket, { destIP: bindHost, destPort: bindPort })
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, LOOPBACK, resolve)
      })
      const actualPort = server.address().port
      pool.incoming.set(actualPort, { server, options })
      return { port: actualPort, address: LOOPBACK, close: () => closeServer(server) }
    },
    async exec(_host, command) {
      pool.execLog.push(command)
      if (pool.execHandler) return pool.execHandler(command)
      if (command.includes('uname')) return { code: 0, stdout: 'Linux\n', stderr: '' }
      if (command.startsWith('ss')) return { code: 0, stdout: SS_SAMPLE, stderr: '' }
      if (command.startsWith('netstat')) return { code: 0, stdout: MAC_SAMPLE, stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
    /** Simulate a remote incoming connection to one of the -R listeners. */
    async incomingConnection(port) {
      const socket = net.connect({ host: LOOPBACK, port })
      await new Promise((resolve, reject) => {
        socket.once('error', reject)
        socket.once('connect', resolve)
      })
      return socket
    }
  }
  return pool
}

function fakeStore(hosts) {
  const store = {
    state: { hosts },
    host(id) {
      return hosts.find((host) => host.id === id) || null
    },
    async patchHost(id, patch) {
      const host = store.host(id)
      if (!host) throw new Error('host not found')
      Object.assign(host, patch)
      return host
    },
    async save() {}
  }
  return store
}

function hostRecord(overrides = {}) {
  return {
    id: 'host-1',
    name: '测试设备',
    kind: 'ssh',
    host: 'device.example.test',
    port: 22,
    username: 'root',
    forwards: [],
    ...overrides
  }
}

function localRule(overrides = {}) {
  return {
    id: 'fwd-local',
    direction: 'local',
    localPort: 0,
    remoteHost: LOOPBACK,
    remotePort: 5432,
    label: '',
    autoStart: false,
    createdAt: '',
    ...overrides
  }
}

function remoteRule(overrides = {}) {
  return {
    id: 'fwd-remote',
    direction: 'remote',
    localPort: 8080,
    remoteHost: LOOPBACK,
    remotePort: 0,
    label: '',
    autoStart: false,
    createdAt: '',
    ...overrides
  }
}

/** Echo server used as the "remote" service and the local -R service. */
async function echoService() {
  return await startTcpServer((socket) => socket.pipe(socket))
}

/** One-shot service that writes `tag` as soon as a client connects. */
async function tagService(tag) {
  return await startTcpServer((socket) => {
    // Consume input like a real service would, otherwise the socket stays
    // paused and the peer's FIN is never acknowledged (Windows/Node keeps the
    // half-closed connection in the server's connection count forever).
    socket.on('data', () => {})
    socket.write(tag)
  })
}

// -- http route helpers (same shape as terminal-route.test.mjs) -------------

function getRequest(url) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = url
  return req
}

function postRequest(url, body) {
  const stream = Readable.from([Buffer.from(JSON.stringify(body ?? {}))])
  stream.method = 'POST'
  stream.url = url
  return stream
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(text) {
      this.body = String(text ?? '')
    }
  }
}

function payload(res) {
  return JSON.parse(res.body)
}

function routeOf(routes, path) {
  const route = routes.find((item) => item.path === path)
  assert.ok(route, `缺少路由 ${path}`)
  return route
}

async function call(route, req) {
  const res = fakeResponse()
  await route.handler(req, res)
  return res
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

test('parseSsListen reads Linux / IPv6 / wildcard listeners', () => {
  const rows = parseSsListen(SS_SAMPLE)
  assert.deepEqual(rows.map((row) => [row.port, row.address]), [
    [22, '::'],
    [3000, '0.0.0.0'],
    [5432, '127.0.0.1'],
    [8080, '127.0.0.1']
  ])
})

test('parseSsListen keeps the process column when ss -p gave one', () => {
  const rows = parseSsListen('State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 128 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=42,fd=7))\n')
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0], { port: 5432, address: '127.0.0.1', process: 'postgres' })
})

test('parseNetstatListen reads macOS and Windows shapes', () => {
  assert.deepEqual(parseNetstatListen(MAC_SAMPLE).map((row) => [row.port, row.address]), [
    [22, '0.0.0.0'],
    [631, '::1'],
    [5432, '127.0.0.1']
  ])
  assert.deepEqual(parseNetstatListen(WINDOWS_SAMPLE).map((row) => [row.port, row.address]), [
    [22, '::'],
    [135, '0.0.0.0'],
    [5432, '127.0.0.1']
  ])
})

test('both parsers ignore headers, established connections and junk', () => {
  assert.deepEqual(parseSsListen('State Recv-Q Send-Q Local Address:Port Peer Address:Port\nESTAB 0 0 1.2.3.4:22 5.6.7.8:5000\n'), [])
  assert.deepEqual(parseNetstatListen('  TCP    127.0.0.1:9000    1.2.3.4:1234    ESTABLISHED    42\njunk line\n'), [])
})

// ---------------------------------------------------------------------------
// -L
// ---------------------------------------------------------------------------

test('-L forwards loopback traffic, idempotent start/stop, port released', async () => {
  const echo = await echoService()
  const host = hostRecord({ forwards: [localRule({ remotePort: echo.port })] })
  const pool = fakePool()
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    const rule = host.forwards[0]
    const row = await poolManager.start(host, rule)
    assert.equal(row.state, 'listening')
    assert.equal(row.boundPort >= LOCAL_PORT_RANGE[0] && row.boundPort <= LOCAL_PORT_RANGE[1], true)
    assert.equal(await roundtrip(row.boundPort, 'ping'), 'ping')

    // Second start: same listener, no duplicate runtime entry.
    const again = await poolManager.start(host, rule)
    assert.equal(again.boundPort, row.boundPort)
    assert.equal(poolManager.runtime.size, 1)

    assert.deepEqual(poolManager.list(host).map((item) => item.state), ['listening'])

    const stopped = await poolManager.stop(host, rule)
    assert.equal(stopped.state, 'stopped')
    assert.equal(stopped.boundPort, null)
    assert.equal(poolManager.runtime.size, 0)
    assert.equal(await canBindPort(row.boundPort), true, '停止后本机端口应立即释放')

    const stoppedAgain = await poolManager.stop(host, rule)
    assert.equal(stoppedAgain.state, 'stopped')
  } finally {
    await poolManager.dispose()
    await closeServer(echo.server)
  }
})

test('-L shifts to 39400-39800 when the requested port is taken', async () => {
  const echo = await echoService()
  const occupied = await startTcpServer((socket) => socket.end())
  const host = hostRecord({ forwards: [localRule({ localPort: occupied.port, remotePort: echo.port })] })
  const pool = fakePool()
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    const row = await poolManager.start(host, host.forwards[0])
    assert.equal(row.state, 'listening')
    assert.notEqual(row.boundPort, occupied.port)
    assert.ok(row.boundPort >= LOCAL_PORT_RANGE[0] && row.boundPort <= LOCAL_PORT_RANGE[1], `顺延端口越界: ${row.boundPort}`)
    assert.equal(await roundtrip(row.boundPort, 'shift'), 'shift')
  } finally {
    await poolManager.dispose()
    await closeServer(echo.server)
    await closeServer(occupied.server)
  }
})

test('-L with localPort 0 (auto) picks a free port in the documented range', async () => {
  const echo = await echoService()
  const host = hostRecord({ forwards: [localRule({ localPort: 0, remotePort: echo.port })] })
  const pool = fakePool()
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    const row = await poolManager.start(host, host.forwards[0])
    assert.equal(row.state, 'listening')
    assert.ok(row.boundPort >= LOCAL_PORT_RANGE[0] && row.boundPort <= LOCAL_PORT_RANGE[1])
    assert.equal(row.localPort, 0, '自动端口不应写回持久化规则')
  } finally {
    await poolManager.dispose()
    await closeServer(echo.server)
  }
})

// ---------------------------------------------------------------------------
// -R
// ---------------------------------------------------------------------------

test('-R pipes incoming remote channels into the local service (both directions)', async () => {
  const service = await echoService()
  const host = hostRecord({ forwards: [remoteRule({ localPort: service.port, remotePort: 5432 })] })
  const pool = fakePool()
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    const row = await poolManager.start(host, host.forwards[0])
    assert.equal(row.state, 'listening')
    assert.ok(row.boundPort > 0, '远端实际端口应写进 boundPort')
    assert.equal(pool.incoming.has(row.boundPort), true, '应注册远端监听')

    const incoming = await pool.incomingConnection(row.boundPort)
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('-R 回环超时')), 3000)
      incoming.once('data', (chunk) => {
        clearTimeout(timer)
        resolve(chunk.toString('utf8'))
      })
      incoming.once('error', reject)
      incoming.write('remote-hello')
    })
    incoming.end()
    assert.equal(reply, 'remote-hello')

    const stopped = await poolManager.stop(host, host.forwards[0])
    assert.equal(stopped.state, 'stopped')
    assert.equal(pool.incoming.has(row.boundPort), true, 'fake 监听由 close 释放前仍在表里')
    assert.equal(await canBindPort(row.boundPort), true, '停止后远端监听端口应释放')
  } finally {
    await poolManager.dispose()
    await closeServer(service.server)
  }
})

test('-R surfaces forward-remote-denied and recovers on retry', async () => {
  const service = await echoService()
  const host = hostRecord({ forwards: [remoteRule({ localPort: service.port, remotePort: 5432 })] })
  const pool = fakePool({ denyForwardIn: true })
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    await assert.rejects(
      poolManager.start(host, host.forwards[0]),
      (error) => error.code === 'forward-remote-denied'
    )
    const failed = poolManager.list(host)[0]
    assert.equal(failed.state, 'error')
    assert.equal(failed.errorCode, 'forward-remote-denied')
    assert.equal(failed.boundPort, null)

    pool.denyForwardIn = false
    const retried = await poolManager.start(host, host.forwards[0])
    assert.equal(retried.state, 'listening')
  } finally {
    await poolManager.dispose()
    await closeServer(service.server)
  }
})

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

test('a dropped SSH connection turns running rules into error and frees the port', async () => {
  const echo = await echoService()
  const host = hostRecord({ forwards: [localRule({ remotePort: echo.port })] })
  const pool = fakePool()
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    const row = await poolManager.start(host, host.forwards[0])
    assert.equal(row.state, 'listening')

    pool.clients[0].destroyed = true
    pool.clients[0].emit('close')
    const failed = poolManager.list(host)[0]
    assert.equal(failed.state, 'error')
    assert.equal(failed.error, DISCONNECTED_MESSAGE)
    assert.equal(failed.errorCode, 'terminal-offline')
    assert.equal(failed.boundPort, null)
    await delay(50)
    assert.equal(await canBindPort(row.boundPort), true, '断开后本机监听应销毁')
    // The rule itself stays configured (F.5: not deleted).
    assert.equal(host.forwards.length, 1)
  } finally {
    await poolManager.dispose()
    await closeServer(echo.server)
  }
})

test('startAll({autoOnly}) starts autoStart rules once; stopAll stops them', async () => {
  const echo = await echoService()
  const host = hostRecord({
    forwards: [
      localRule({ id: 'auto', autoStart: true, remotePort: echo.port }),
      localRule({ id: 'manual', autoStart: false, remotePort: echo.port })
    ]
  })
  const pool = fakePool()
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    const first = await poolManager.startAll(host, { autoOnly: true })
    assert.equal(first.length, 1)
    assert.equal(first[0].id, 'auto')
    assert.equal(first[0].state, 'listening')
    assert.equal(poolManager.runtime.size, 1)

    const second = await poolManager.startAll(host, { autoOnly: true })
    assert.equal(second.length, 1)
    assert.equal(second[0].boundPort, first[0].boundPort, '重复 autostart 不得重新绑定')
    assert.equal(poolManager.runtime.size, 1)

    assert.equal(await poolManager.stopAll(host), 1)
    assert.deepEqual(poolManager.list(host).map((item) => item.state), ['stopped', 'stopped'])
  } finally {
    await poolManager.dispose()
    await closeServer(echo.server)
  }
})

test('dispose closes every listener and refuses new starts', async () => {
  const echo = await echoService()
  const host = hostRecord({
    forwards: [localRule({ id: 'a', remotePort: echo.port }), localRule({ id: 'b', remotePort: echo.port })]
  })
  const pool = fakePool()
  const poolManager = new ForwarderPool({ pool, store: fakeStore([host]), log: () => {} })
  try {
    const first = await poolManager.start(host, host.forwards[0])
    const second = await poolManager.start(host, host.forwards[1])
    await poolManager.dispose()
    assert.equal(poolManager.runtime.size, 0)
    assert.equal(await canBindPort(first.boundPort), true)
    assert.equal(await canBindPort(second.boundPort), true)
    await assert.rejects(poolManager.start(host, host.forwards[0]))
  } finally {
    await closeServer(echo.server)
  }
})

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

function setupRoutes(hosts = [hostRecord()], poolOptions = {}) {
  const pool = fakePool(poolOptions)
  const store = fakeStore(hosts)
  const manager = new ForwarderPool({
    pool,
    store,
    log: () => {},
    localScan: async () => [
      { port: 5173, address: '127.0.0.1' },
      { port: 22, address: '0.0.0.0' }
    ]
  })
  const routes = createForwardsRoutes({ forwards: manager, store, log: () => {} })
  return { pool, store, manager, routes }
}

test('GET /forwards returns the exact row shape merged with runtime state', async () => {
  const host = hostRecord({
    forwards: [
      localRule({ id: 'a', label: '数据库', localPort: 15432, remotePort: 5432 }),
      remoteRule({ id: 'b', localPort: 8080, remotePort: 9000 })
    ]
  })
  const { routes, manager } = setupRoutes([host])
  try {
    const res = await call(routeOf(routes, PREFIX), getRequest(`${PREFIX}?hostId=host-1`))
    assert.equal(res.statusCode, 200)
    const body = payload(res)
    assert.equal(body.ok, true)
    assert.equal(body.forwards.length, 2)
    assert.deepEqual(Object.keys(body.forwards[0]).sort(), [
      'autoStart', 'boundPort', 'createdAt', 'direction', 'error', 'errorCode',
      'hostId', 'id', 'label', 'localPort', 'remoteHost', 'remotePort', 'state'
    ])
    assert.deepEqual(body.forwards[0], {
      id: 'a',
      hostId: 'host-1',
      direction: 'local',
      localPort: 15432,
      remoteHost: LOOPBACK,
      remotePort: 5432,
      label: '数据库',
      autoStart: false,
      createdAt: '',
      state: 'stopped',
      boundPort: null,
      error: '',
      errorCode: ''
    })
    assert.equal(body.forwards[1].direction, 'remote')
  } finally {
    await manager.dispose()
  }
})

test('add/start/stop/update/remove round-trip through the action route', async () => {
  const echo = await echoService()
  const alpha = await tagService('A')
  const beta = await tagService('B')
  const host = hostRecord()
  const { store, manager, routes } = setupRoutes([host])
  const action = routeOf(routes, `${PREFIX}/action`)
  try {
    // add: persisted, not started.
    const added = payload(await call(action, postRequest(`${PREFIX}/action`, {
      op: 'add',
      hostId: 'host-1',
      patch: { direction: 'local', localPort: 0, remoteHost: LOOPBACK, remotePort: alpha.port, autoStart: true, label: 'alpha' }
    })))
    assert.equal(added.ok, true)
    assert.equal(added.forward.state, 'stopped')
    assert.equal(added.forward.boundPort, null)
    assert.match(added.forward.id, /^fwd-/u)
    assert.equal(store.host('host-1').forwards.length, 1)
    assert.equal(manager.runtime.size, 0, 'add 不自动启动')

    const id = added.forward.id
    // start: response carries the listening row and the merged list.
    const started = payload(await call(action, postRequest(`${PREFIX}/action`, { op: 'start', hostId: 'host-1', id })))
    assert.equal(started.ok, true)
    assert.equal(started.forward.state, 'listening')
    assert.equal(started.forwards.length, 1)
    assert.equal(started.forwards[0].state, 'listening')
    assert.equal(await roundtrip(started.forward.boundPort, 'x'), 'A')

    // update a runtime field while running: stop + write + restart on new values.
    const updated = payload(await call(action, postRequest(`${PREFIX}/action`, {
      op: 'update',
      hostId: 'host-1',
      id,
      patch: { remotePort: beta.port, label: 'beta' }
    })))
    assert.equal(updated.ok, true)
    assert.equal(updated.forward.state, 'listening')
    assert.equal(updated.forward.label, 'beta')
    assert.equal(updated.forward.remotePort, beta.port)
    assert.equal(await roundtrip(updated.forward.boundPort, 'y'), 'B')

    // autoStart-only update must not bounce a live tunnel.
    const boundPort = updated.forward.boundPort
    const toggled = payload(await call(action, postRequest(`${PREFIX}/action`, {
      op: 'update',
      hostId: 'host-1',
      id,
      patch: { autoStart: false }
    })))
    assert.equal(toggled.ok, true)
    assert.equal(toggled.forward.state, 'listening')
    assert.equal(toggled.forward.boundPort, boundPort)
    assert.equal(toggled.forward.autoStart, false)
    assert.equal(await roundtrip(boundPort, 'z'), 'B')

    // stop then remove: store row disappears, response says stopped.
    const stopped = payload(await call(action, postRequest(`${PREFIX}/action`, { op: 'stop', hostId: 'host-1', id })))
    assert.equal(stopped.forward.state, 'stopped')
    assert.equal(stopped.forward.boundPort, null)
    const removed = payload(await call(action, postRequest(`${PREFIX}/action`, { op: 'remove', hostId: 'host-1', id })))
    assert.equal(removed.ok, true)
    assert.equal(removed.forward.id, id)
    assert.equal(removed.forward.state, 'stopped')
    assert.deepEqual(removed.forwards, [])
    assert.deepEqual(store.host('host-1').forwards, [])

    // Wait for the ports to settle so the finally-cleanup can rebind them.
    await delay(30)
  } finally {
    await manager.dispose()
    await closeServer(echo.server)
    await closeServer(alpha.server)
    await closeServer(beta.server)
  }
})

test('validation failures answer 400 and never write the rule', async () => {
  const host = hostRecord()
  const { store, manager, routes } = setupRoutes([host])
  const action = routeOf(routes, `${PREFIX}/action`)
  const invalid = [
    { patch: { direction: 'both', remotePort: 5432 } },
    { patch: { direction: 'local', localPort: 70000, remotePort: 5432 } },
    { patch: { direction: 'local', remotePort: 0 } },
    { patch: { direction: 'remote', localPort: 0, remotePort: 5432 } },
    { patch: { direction: 'local', remotePort: 5432, remoteHost: 'host name' } },
    { patch: { direction: 'local', remotePort: 5432, label: 'x'.repeat(65) } },
    { patch: { direction: 'local' } }
  ]
  try {
    for (const item of invalid) {
      const res = await call(action, postRequest(`${PREFIX}/action`, { op: 'add', hostId: 'host-1', patch: item.patch }))
      assert.equal(res.statusCode, 400, `应拒绝 ${JSON.stringify(item.patch)}`)
      assert.equal(payload(res).ok, false)
    }
    assert.deepEqual(store.host('host-1').forwards, [])

    const badOp = await call(action, postRequest(`${PREFIX}/action`, { op: 'nope', hostId: 'host-1' }))
    assert.equal(badOp.statusCode, 400)
    const missingId = await call(action, postRequest(`${PREFIX}/action`, { op: 'start', hostId: 'host-1' }))
    assert.equal(missingId.statusCode, 400)
    const unknownRule = await call(action, postRequest(`${PREFIX}/action`, { op: 'start', hostId: 'host-1', id: 'nope' }))
    assert.equal(unknownRule.statusCode, 400)
    const unknownHost = await call(action, postRequest(`${PREFIX}/action`, { op: 'start', hostId: 'nope', id: 'x' }))
    assert.equal(unknownHost.statusCode, 400)
  } finally {
    await manager.dispose()
  }
})

test('route verbs and host parameters are guarded', async () => {
  const { manager, routes } = setupRoutes([hostRecord()])
  try {
    assert.equal((await call(routeOf(routes, PREFIX), postRequest(PREFIX, {}))).statusCode, 405)
    assert.equal((await call(routeOf(routes, `${PREFIX}/action`), getRequest(`${PREFIX}/action`))).statusCode, 405)
    assert.equal((await call(routeOf(routes, `${PREFIX}/ports`), postRequest(`${PREFIX}/ports`, {}))).statusCode, 405)
    assert.equal((await call(routeOf(routes, PREFIX), getRequest(PREFIX))).statusCode, 400)
    assert.equal((await call(routeOf(routes, PREFIX), getRequest(`${PREFIX}?hostId=nope`))).statusCode, 400)
  } finally {
    await manager.dispose()
  }
})

test('autostart op starts only autoStart rules', async () => {
  const echo = await echoService()
  const host = hostRecord({
    forwards: [
      localRule({ id: 'auto', autoStart: true, remotePort: echo.port }),
      localRule({ id: 'manual', autoStart: false, remotePort: echo.port })
    ]
  })
  const { manager, routes } = setupRoutes([host])
  try {
    const body = payload(await call(routeOf(routes, `${PREFIX}/action`), postRequest(`${PREFIX}/action`, { op: 'autostart', hostId: 'host-1' })))
    assert.equal(body.ok, true)
    assert.equal(body.forward.id, 'auto')
    assert.deepEqual(body.forwards.map((row) => [row.id, row.state]), [['auto', 'listening'], ['manual', 'stopped']])
  } finally {
    await manager.dispose()
    await closeServer(echo.server)
  }
})

test('ports route parses remote/local scans, caches 5s and reports scan errors as data', async () => {
  const host = hostRecord()
  const { pool, manager, routes } = setupRoutes([host])
  const ports = routeOf(routes, `${PREFIX}/ports`)
  try {
    const first = payload(await call(ports, getRequest(`${PREFIX}/ports?hostId=host-1&direction=both`)))
    assert.equal(first.ok, true)
    assert.deepEqual(first.remote.map((row) => row.port), [22, 3000, 5432, 8080])
    assert.deepEqual(first.local.map((row) => row.port), [22, 5173])
    assert.match(first.scannedAt, /^\d{4}-\d{2}-\d{2}T/u)
    assert.equal(first.error, undefined)
    const execCalls = pool.execLog.length
    assert.ok(execCalls >= 2, '远端扫描应先探平台再取 LISTEN')

    // Cached: a second identical request must not touch the device again.
    const second = payload(await call(ports, getRequest(`${PREFIX}/ports?hostId=host-1&direction=both`)))
    assert.deepEqual(second.remote, first.remote)
    assert.equal(pool.execLog.length, execCalls)

    // direction=local skips the remote scan entirely.
    const localOnly = payload(await call(ports, getRequest(`${PREFIX}/ports?hostId=host-1&direction=local`)))
    assert.deepEqual(localOnly.remote, [])
    assert.deepEqual(localOnly.local.map((row) => row.port), [22, 5173])
    assert.equal(pool.execLog.length, execCalls)

    // Unknown direction falls back to both rather than erroring.
    const fallback = payload(await call(ports, getRequest(`${PREFIX}/ports?hostId=host-1&direction=weird`)))
    assert.deepEqual(fallback.remote.map((row) => row.port), [22, 3000, 5432, 8080])

    // A device whose scans fail still answers 200 with empty arrays + error.
    const brokenHost = hostRecord({ id: 'host-2' })
    const broken = setupRoutes([brokenHost])
    broken.pool.execHandler = async (command) => {
      if (command.includes('uname')) return { code: 0, stdout: 'Linux\n', stderr: '' }
      return { code: 1, stdout: '', stderr: 'ss: not found' }
    }
    try {
      const res = await call(routeOf(broken.routes, `${PREFIX}/ports`), getRequest(`${PREFIX}/ports?hostId=host-2&direction=remote`))
      assert.equal(res.statusCode, 200)
      const body = payload(res)
      assert.deepEqual(body.remote, [])
      assert.match(body.error, /远端扫描失败/u)
    } finally {
      await broken.manager.dispose()
    }
  } finally {
    await manager.dispose()
  }
})

test('registerForwardsRoutes splices the exact paths and verbs', () => {
  const host = hostRecord()
  const pool = fakePool()
  const store = fakeStore([host])
  const manager = new ForwarderPool({ pool, store, log: () => {} })
  const registered = []
  try {
    registerForwardsRoutes({
      forwards: manager,
      store,
      route(path, handler, methods) {
        registered.push({ path, handler, methods })
      }
    })
    assert.deepEqual(registered.map((item) => [item.path, item.methods]), [
      [`${PREFIX}/ports`, ['GET']],
      [`${PREFIX}/action`, ['POST']],
      [PREFIX, ['GET']]
    ])
    assert.equal(typeof registered[0].handler, 'function')
  } finally {
    void manager.dispose()
  }
})