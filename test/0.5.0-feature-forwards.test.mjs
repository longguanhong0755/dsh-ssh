// M4c forwarding hardening (spec F + §T "转发" line, task-46).
//
// Failure-first coverage for the hardening accepted for 0.5.0:
//   1. `lastActive` is a real-transition marker: written by a successful start,
//      cleared by a real stop (and by a failed start), never touched by
//      `list`/`describe`/`discover`/GET-poll or by a transport drop.
//   2. `autoStart` only restores rules that were genuinely running; a rule the
//      user stopped (or one that never ran) is never silently reopened. Rules
//      written before 0.5.0 (no `lastActive` field) still restore once, then get
//      the precise marker.
//   3. `-L`: establish/tunnel/stop-releases-port, dropped SSH flips running
//      rules to `error` (terminal-offline + 「设备连接已断开」), frees the port
//      and keeps `lastActive` so the reconnect path can restore it.
//   4. `-R`: establish/pipe/stop, transport upgrade re-confirms the remote
//      listener on the new client, a vanished registration is repaired, and a
//      remote listen failure keeps its transport code (`forward-remote-denied`),
//      logs one entry and never shifts the remote port.
//   5. Discovery keeps its 5 s cache and never writes runtime or `lastActive`.
//   6. The route layer: GET reconciles without writing, `add` seeds
//      `lastActive: ''`, `autostart` respects the restore rule, a failed start
//      answers with code + hint + the error row.
//
// The SSH transport is a fake pool with the same contract as lib/ssh.js
// (`client`, `forwardOut`, `forwardIn`, `exec`, `alive`, `forwardRegistries`);
// the local half uses real loopback listeners so bind/release/shift stays honest.
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DISCONNECTED_MESSAGE,
  ForwarderPool,
  LOCAL_PORT_RANGE,
  canBindPort
} from '../lib/forwards.js'
import { createForwardsRoutes } from '../lib/routes/forwards.js'

const LOOPBACK = '127.0.0.1'
const PREFIX = '/ssh-remote/forwards'
const ROW_KEYS = [
  'autoStart',
  'boundPort',
  'createdAt',
  'direction',
  'error',
  'errorCode',
  'hostId',
  'id',
  'label',
  'localPort',
  'remoteHost',
  'remotePort',
  'state'
]

// -- helpers ----------------------------------------------------------------

function codedError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

function rule(id, patch = {}) {
  return {
    id,
    direction: 'local',
    localPort: 0,
    remoteHost: LOOPBACK,
    remotePort: 0,
    label: id,
    autoStart: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch
  }
}

async function echoServer() {
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.on('data', (chunk) => socket.write(chunk))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, LOOPBACK, resolve)
  })
  return { server, port: server.address().port }
}

/** Local service that answers with `<tag><bytes>`, so a test can prove the
 *  remote channel really reached the local port (not just an echo of itself). */
async function taggedService(tag) {
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.on('data', (chunk) => socket.write(`${tag}${chunk.toString('utf8')}`))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, LOOPBACK, resolve)
  })
  return { server, port: server.address().port }
}

/**
 * Stand-in for sshd delivering one forwarded-tcpip channel: the test connects to
 * a loopback listener whose accepted socket is handed to `onConnection` as the
 * channel, exactly like `SSHPool.dispatchIncomingForward` does.
 */
async function channelPeer(record) {
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    record.onConnection(socket, { destPort: record.port })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, LOOPBACK, resolve)
  })
  const socket = net.connect({ host: LOOPBACK, port: server.address().port })
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.once('connect', resolve)
  })
  return { server, socket }
}

function readOnce(socket, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer through the reverse tunnel')), timeoutMs)
    socket.once('data', (chunk) => {
      clearTimeout(timer)
      resolve(chunk.toString('utf8'))
    })
  })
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

/**
 * Bounded polling for "the listener is gone". `closeQuietly()` resolves with a
 * 2 s fallback when a close callback does not fire (a lingering channel keeps
 * the server open), so `stop()`/`markDisconnected()` can return a moment before
 * the kernel hands the port back. A fixed sleep flakes under the parallel
 * full-suite load; the assertion itself is unchanged (the port must be bindable
 * within 2 s).
 */
async function waitFor(predicate, timeoutMs = 2000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await delay(intervalMs)
  }
}

// Bind a range port in one step (listen, not probe-then-listen). The other
// forwarding test files run in parallel and use the same 39400-39800 range, so a
// probe-then-bind occupier could lose the port in the gap; binding directly
// cannot.
async function occupyRangePort() {
  for (let port = LOCAL_PORT_RANGE[0]; port <= LOCAL_PORT_RANGE[1]; port += 1) {
    const server = net.createServer()
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, LOOPBACK, resolve)
      })
      return { server, port }
    } catch {
      await closeServer(server)
    }
  }
  throw new Error('no free port in the forwarding range')
}

function roundtrip(port, payload = 'ping') {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: LOOPBACK, port })
    let received = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`roundtrip to ${port} timed out`))
    }, 4000)
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8')
      if (received.length >= payload.length) {
        clearTimeout(timer)
        socket.end()
        resolve(received)
      }
    })
  })
}

class FakeClient extends EventEmitter {
  constructor(label) {
    super()
    this.label = label
    this.destroyed = false
  }
  end() {
    this.destroyed = true
    this.emit('close')
  }
}

/**
 * Fake pool with the SSHPool surface lib/forwards.js relies on. `-L` channels
 * are real loopback sockets to the "remote service"; `-R` registrations are
 * recorded per client exactly like SSHPool.forwardRegistries, so reconcile can
 * verify that the listener is still registered.
 */
function makeHarness({ forwards = [], log: logSink = null } = {}) {
  const host = { id: 'host-fwd', name: '测试设备', forwards }
  const state = {
    client: new FakeClient('c1'),
    // client -> {client, entries:Map} (mirror of SSHPool.forwardRegistries)
    registries: new WeakMap(),
    forwardIn: [],
    forwardOut: 0,
    patches: [],
    log: [],
    denyForwardIn: null,
    denyNextForwardIn: null,
    pendingRemote: []
  }

  const registryFor = (client) => {
    let registry = state.registries.get(client)
    if (!registry) {
      registry = { client, entries: new Map() }
      state.registries.set(client, registry)
    }
    return registry
  }

  const store = {
    host(id) {
      return String(id) === host.id ? host : null
    },
    async patchHost(id, patch) {
      state.patches.push({ id, patch })
      if (String(id) === host.id) Object.assign(host, patch)
      return host
    }
  }

  const log = (level, message) => {
    state.log.push({ level, message: String(message) })
    if (typeof logSink === 'function') logSink(level, message)
  }

  const pool = {
    currentClient() {
      return state.client
    },
    alive(client) {
      return Boolean(client) && client.destroyed !== true
    },
    get forwardRegistries() {
      return state.registries
    },
    async client() {
      return state.client
    },
    async forwardOut(_host, dstPort) {
      state.forwardOut += 1
      return net.connect({ host: LOOPBACK, port: Number(dstPort) })
    },
    async forwardIn(_host, address, port, options) {
      if (state.denyForwardIn) throw codedError('forward-remote-denied', state.denyForwardIn)
      if (state.denyNextForwardIn) {
        const error = state.denyNextForwardIn
        state.denyNextForwardIn = null
        throw error
      }
      const client = state.client
      const record = {
        address: String(address),
        port: Number(port),
        client,
        onConnection: options?.onConnection || null,
        closed: false
      }
      registryFor(client).entries.set(`${record.address}:${record.port}`, record)
      state.forwardIn.push(record)
      state.pendingRemote.push(record)
      return {
        address: record.address,
        port: record.port,
        close: async () => {
          if (record.closed) return
          record.closed = true
          registryFor(record.client).entries.delete(`${record.address}:${record.port}`)
        }
      }
    },
    async exec() {
      return { code: 0, stdout: '', stderr: '' }
    }
  }

  const manager = new ForwarderPool({
    pool,
    store,
    log,
    localScan: async () => []
  })

  return { host, state, store, pool, manager, registryFor }
}

// -- http route helpers (same shape as forwards.test.mjs) --------------------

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
  assert.ok(route, `missing route ${path}`)
  return route
}

async function call(route, req) {
  const res = fakeResponse()
  await route.handler(req, res)
  return res
}

function makeRoutes(harness, extra = {}) {
  const logs = []
  const routes = createForwardsRoutes({
    forwards: harness.manager,
    store: harness.store,
    log: (level, message) => logs.push({ level, message }),
    ...extra
  })
  return { routes, logs }
}

async function patchCountAfter(harness, run) {
  const before = harness.state.patches.length
  await run()
  return harness.state.patches.length - before
}

// ---------------------------------------------------------------------------
// lastActive: real transitions only
// ---------------------------------------------------------------------------

test('lastActive is written by a real start, cleared by a real stop, untouched by reads/polls/discovery', async (t) => {
  const echo = await echoServer()
  const harness = makeHarness({ forwards: [rule('fw-1', { remotePort: echo.port, lastActive: '' })] })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(echo.server)
  })

  // Read paths, including the GET route the pane polls, must not write.
  const { routes } = makeRoutes(harness)
  const writesOnRead = await patchCountAfter(harness, async () => {
    manager.list(host)
    manager.describe(host.id, host.forwards[0])
    await manager.discover(host, { direction: 'local' })
    await manager.discover(host, { direction: 'local' })
    await manager.reconcile(host)
    const res = await call(routeOf(routes, PREFIX), getRequest(`${PREFIX}?hostId=${host.id}`))
    assert.equal(res.statusCode, 200)
    assert.equal(payload(res).forwards[0].state, 'stopped')
  })
  assert.equal(writesOnRead, 0, 'no read/poll/discovery path may write the rule')

  const started = await manager.start(host, host.forwards[0])
  assert.equal(started.state, 'listening')
  assert.equal(state.patches.length, 1, 'a real start writes exactly one lastActive update')
  const lastActive = host.forwards[0].lastActive
  assert.match(String(lastActive), /^\d{4}-\d\d-\d\dT/u, 'lastActive is an ISO timestamp')
  assert.ok(Date.now() - Date.parse(lastActive) < 60_000)

  // Polling while listening must not move the marker (no re-start, no rewrite).
  const writesWhileListening = await patchCountAfter(harness, async () => {
    await call(routeOf(routes, PREFIX), getRequest(`${PREFIX}?hostId=${host.id}`))
    await manager.reconcile(host)
    manager.list(host)
  })
  assert.equal(writesWhileListening, 0)
  assert.equal(host.forwards[0].lastActive, lastActive)

  const stopped = await manager.stop(host, host.forwards[0])
  assert.equal(stopped.state, 'stopped')
  assert.equal(state.patches.length, 2, 'a real stop writes the clear')
  assert.equal(host.forwards[0].lastActive, '', 'a real stop clears the running marker')
  assert.equal(await waitFor(() => canBindPort(started.boundPort)), true, 'stop releases the local port')
})

test('a failed start does not leave a stale lastActive marker', async (t) => {
  const harness = makeHarness({
    forwards: [rule('fw-r', {
      direction: 'remote',
      localPort: 5432,
      remotePort: 2222,
      lastActive: '2026-11-25T10:00:00.000Z'
    })]
  })
  const { manager, host, state } = harness
  t.after(() => manager.dispose())
  state.denyForwardIn = '远端端口已被占用'

  await assert.rejects(() => manager.start(host, host.forwards[0]), (error) => error.code === 'forward-remote-denied')
  assert.equal(host.forwards[0].lastActive, '', 'a failed start means the rule is not running any more')
  assert.ok(state.patches.length >= 1)
})

// ---------------------------------------------------------------------------
// autoStart: only genuinely-running rules are restored
// ---------------------------------------------------------------------------

test('autoOnly restores rules that were really running, skips user-stopped/new ones, and still honours legacy rules', async (t) => {
  const echo = await echoServer()
  const harness = makeHarness({
    forwards: [
      rule('fw-restore', { autoStart: true, remotePort: echo.port, lastActive: '2026-11-26T08:00:00.000Z' }),
      rule('fw-stopped', { autoStart: true, remotePort: echo.port, lastActive: '' }),
      rule('fw-legacy', { autoStart: true, remotePort: echo.port }),
      rule('fw-manual', { autoStart: false, remotePort: echo.port, lastActive: '2026-11-26T08:00:00.000Z' })
    ]
  })
  const { manager, host } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(echo.server)
  })

  const rows = await manager.startAll(host, { autoOnly: true })
  assert.deepEqual(rows.map((row) => row.id), ['fw-restore', 'fw-legacy'], 'only genuinely-running rules are restored')
  assert.deepEqual(rows.map((row) => row.state), ['listening', 'listening'])
  assert.equal(manager.describe(host.id, host.forwards[1]).state, 'stopped')
  assert.equal(manager.describe(host.id, host.forwards[3]).state, 'stopped')
  // The legacy rule gets the precise marker from this real start.
  assert.match(String(host.forwards[2].lastActive), /^\d{4}-\d\d-\d\dT/u)

  await manager.stopAll(host)
})

test('a rule the user stopped is never silently reopened by autostart', async (t) => {
  const echo = await echoServer()
  const harness = makeHarness({
    forwards: [rule('fw-user-stop', { autoStart: true, remotePort: echo.port, lastActive: '' })]
  })
  const { manager, host } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(echo.server)
  })

  const started = await manager.start(host, host.forwards[0])
  assert.equal(started.state, 'listening')
  await manager.stop(host, host.forwards[0])
  assert.equal(host.forwards[0].lastActive, '')

  const reopened = await manager.startAll(host, { autoOnly: true })
  assert.equal(reopened.length, 0, 'autostart must not re-open a tunnel the user stopped')
  assert.equal(manager.describe(host.id, host.forwards[0]).state, 'stopped')
})

// ---------------------------------------------------------------------------
// -L lifecycle
// ---------------------------------------------------------------------------

test('-L tunnels, stop releases the local port, and a dropped SSH connection errors the rule but keeps the restore marker', async (t) => {
  const echo = await echoServer()
  const harness = makeHarness({
    forwards: [rule('fw-local', { autoStart: true, localPort: 0, remotePort: echo.port, lastActive: '' })]
  })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(echo.server)
  })

  const started = await manager.start(host, host.forwards[0])
  assert.equal(started.state, 'listening')
  assert.ok(started.boundPort >= LOCAL_PORT_RANGE[0] && started.boundPort <= LOCAL_PORT_RANGE[1])
  assert.equal(await roundtrip(started.boundPort, 'local-ok'), 'local-ok')
  const marker = host.forwards[0].lastActive
  assert.ok(marker)

  // Drop the transport ourselves so the assertion is deterministic (the pool's
  // own `close` watcher goes down the same path).
  state.client.destroyed = true
  const changed = await manager.markDisconnected(host.id, state.client)
  assert.equal(changed, 1)
  const dropped = manager.list(host)[0]
  assert.equal(dropped.state, 'error')
  assert.equal(dropped.errorCode, 'terminal-offline')
  assert.equal(dropped.error, DISCONNECTED_MESSAGE)
  assert.equal(await waitFor(() => canBindPort(started.boundPort)), true, 'a dropped transport must free the local listener')
  assert.equal(host.forwards[0].lastActive, marker, 'an involuntary drop is not a user stop; the marker survives')
  const patchWritesAfterDrop = state.patches.length
  const afterDrop = await manager.reconcile(host)
  assert.equal(afterDrop.checked, 0, 'a rule in error state is not reconciled again')
  assert.equal(state.patches.length, patchWritesAfterDrop, 'the drop path itself must not rewrite the rule')

  // Reconnect: a new transport, then the F.5 restore path starts the rule again.
  state.client = new FakeClient('c2')
  const restored = await manager.startAll(host, { autoOnly: true })
  assert.equal(restored.length, 1)
  assert.equal(restored[0].state, 'listening')
  assert.equal(await roundtrip(restored[0].boundPort, 'back'), 'back')
  assert.match(String(host.forwards[0].lastActive), /^\d{4}-\d\d-\d\dT/u)

  await manager.stopAll(host)
  assert.equal(await waitFor(() => canBindPort(restored[0].boundPort)), true, 'stop releases the local port')
})

test('an auto local port skips a busy port inside 39400-39800 and reports the bound one', async (t) => {
  const echo = await echoServer()
  const { server: blocker, port: busyPort } = await occupyRangePort()
  const harness = makeHarness({ forwards: [rule('fw-shift', { localPort: 0, remotePort: echo.port })] })
  const { manager, host } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(blocker)
    await closeServer(echo.server)
  })

  const started = await manager.start(host, host.forwards[0])
  assert.equal(started.state, 'listening')
  assert.notEqual(started.boundPort, busyPort)
  assert.ok(started.boundPort >= LOCAL_PORT_RANGE[0] && started.boundPort <= LOCAL_PORT_RANGE[1])
  assert.equal(await roundtrip(started.boundPort, 'shifted'), 'shifted')
  await manager.stop(host, host.forwards[0])
})

// ---------------------------------------------------------------------------
// -R lifecycle + transport upgrade
// ---------------------------------------------------------------------------

test('-R registers on the current client, pipes an inbound channel, and stop releases the remote listener', async (t) => {
  const local = await taggedService('pong:')
  const harness = makeHarness({
    forwards: [rule('fw-remote', { direction: 'remote', localPort: local.port, remotePort: 2222 })]
  })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(local.server)
  })

  const started = await manager.start(host, host.forwards[0])
  assert.equal(started.state, 'listening')
  assert.equal(started.boundPort, 2222)
  assert.equal(state.forwardIn.length, 1)
  assert.equal(state.forwardIn[0].client, state.client, 'the listener must live on the transport we preflighted')
  const record = state.forwardIn[0]

  // sshd delivers one forwarded-tcpip channel: a loopback socket pair stands in
  // for the SSH channel, and the local tagged service proves it arrived.
  const peer = await channelPeer(record)
  t.after(() => {
    peer.socket.destroy()
    return closeServer(peer.server)
  })
  peer.socket.write('ping-R')
  assert.equal(await readOnce(peer.socket), 'pong:ping-R')

  await manager.stop(host, host.forwards[0])
  assert.equal(record.closed, true, 'the remote listener must be released on stop')
  assert.equal(state.registries.get(state.client).entries.size, 0)
})

test('a transport upgrade re-confirms the -R listener on the new client', async (t) => {
  const local = await taggedService('pong:')
  const harness = makeHarness({
    forwards: [rule('fw-upgrade', {
      direction: 'remote',
      localPort: local.port,
      remotePort: 2223,
      autoStart: true,
      lastActive: '2026-11-26T09:00:00.000Z'
    })]
  })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(local.server)
  })

  const started = await manager.start(host, host.forwards[0])
  assert.equal(started.state, 'listening')
  const first = state.forwardIn[0]
  assert.equal(first.client, state.client)

  // Route failover / transport upgrade: the pool now hands out another client.
  state.client = new FakeClient('c2')
  const summary = await manager.reconcile(host)
  assert.equal(summary.restored, 1)
  assert.equal(state.forwardIn.length, 2, 'the listener must be re-registered on the new transport')
  const second = state.forwardIn[1]
  assert.equal(second.client, state.client)
  assert.equal(second.port, 2223)
  assert.equal(first.closed, true, 'the stale registration is closed')

  const row = manager.list(host)[0]
  assert.equal(row.state, 'listening')
  assert.equal(row.boundPort, 2223)

  // The new registration actually carries traffic.
  const peer = await channelPeer(second)
  t.after(() => {
    peer.socket.destroy()
    return closeServer(peer.server)
  })
  peer.socket.write('after-upgrade')
  assert.equal(await readOnce(peer.socket), 'pong:after-upgrade')

  assert.ok(
    state.log.some((entry) => entry.level === 'info' && /重新确认远端监听/u.test(entry.message)),
    'the re-confirmation must be visible in the log'
  )
  // Idempotent: a second reconcile does not open one more listener.
  const again = await manager.reconcile(host)
  assert.equal(again.restored, 0)
  assert.equal(state.forwardIn.length, 2)
})

test('reconcile repairs a listener that vanished on the same client', async (t) => {
  const local = await echoServer()
  const harness = makeHarness({
    forwards: [rule('fw-vanish', { direction: 'remote', localPort: local.port, remotePort: 2224 })]
  })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(local.server)
  })

  await manager.start(host, host.forwards[0])
  assert.equal(state.forwardIn.length, 1)
  // ssh2 drops registrations when the channel layer resets, without the client
  // emitting `close`; the recorded handle then claims a listener that is gone.
  state.registries.get(state.client).entries.clear()
  const summary = await manager.reconcile(host)
  assert.equal(summary.restored, 1)
  assert.equal(state.forwardIn.length, 2)
  assert.equal(manager.list(host)[0].state, 'listening')
  await manager.stop(host, host.forwards[0])
})

test('a failed -R re-confirmation surfaces the transport code, logs it and does not claim listening', async (t) => {
  const local = await echoServer()
  const harness = makeHarness({
    forwards: [rule('fw-upgrade-fail', { direction: 'remote', localPort: local.port, remotePort: 2225, lastActive: '' })]
  })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(local.server)
  })

  await manager.start(host, host.forwards[0])
  const marker = host.forwards[0].lastActive
  state.client = new FakeClient('c2')
  state.denyNextForwardIn = codedError('forward-remote-denied', '远端拒绝监听 127.0.0.1:2225：端口已被占用')

  const summary = await manager.reconcile(host)
  assert.equal(summary.failed, 1)
  const row = manager.list(host)[0]
  assert.equal(row.state, 'error')
  assert.equal(row.errorCode, 'forward-remote-denied')
  assert.match(row.error, /2225/u)
  assert.equal(row.boundPort, null)
  assert.ok(
    state.log.some((entry) => entry.level === 'warn' && /forward-remote-denied/u.test(entry.message) && /2225/u.test(entry.message)),
    'a failed re-confirmation must leave one actionable log entry'
  )
  assert.equal(host.forwards[0].lastActive, marker, 're-confirm is not a new start; the marker stays as it was')

  // The next reconcile does not retry in a loop: the row is error, not listening.
  const again = await manager.reconcile(host)
  assert.equal(again.checked, 0)
})

test('a remote port conflict keeps the exact remote error and never shifts the remote port', async (t) => {
  const harness = makeHarness({
    forwards: [rule('fw-conflict', { direction: 'remote', localPort: 5432, remotePort: 3333, lastActive: '2026-11-26T09:00:00.000Z' })]
  })
  const { manager, host, state } = harness
  t.after(() => manager.dispose())
  state.denyForwardIn = 'bind: Address already in use (127.0.0.1:3333)'

  await assert.rejects(() => manager.start(host, host.forwards[0]), (error) => {
    assert.equal(error.code, 'forward-remote-denied')
    assert.match(error.message, /3333/u)
    return true
  })
  assert.equal(state.forwardIn.length, 0, 'the remote side rejected before any registration happened')
  const row = manager.list(host)[0]
  assert.equal(row.state, 'error')
  assert.equal(row.errorCode, 'forward-remote-denied')
  assert.equal(row.remotePort, 3333, 'the remote port must be reported as asked, not silently remapped')
  assert.ok(state.log.some((entry) => entry.level === 'warn' && /forward-remote-denied/u.test(entry.message)))
})

test('an uncoded remote listen failure is wrapped as forward-remote-denied with the remote reason', async (t) => {
  const harness = makeHarness({
    forwards: [rule('fw-uncoded', { direction: 'remote', localPort: 5432, remotePort: 3334 })]
  })
  const { manager, host, state } = harness
  t.after(() => manager.dispose())
  state.denyNextForwardIn = new Error('tcpip-forward denied by server')

  await assert.rejects(() => manager.start(host, host.forwards[0]), (error) => error.code === 'forward-remote-denied')
  const row = manager.list(host)[0]
  assert.equal(row.errorCode, 'forward-remote-denied')
  assert.match(row.error, /tcpip-forward denied/u)
  assert.equal(row.boundPort, null)
})

// ---------------------------------------------------------------------------
// discovery cache
// ---------------------------------------------------------------------------

test('discovery keeps its 5 s cache and never writes runtime or lastActive', async (t) => {
  const harness = makeHarness({ forwards: [rule('fw-discovery', { remotePort: 5432 })] })
  const { manager, host, state } = harness
  t.after(() => manager.dispose())
  let scans = 0
  manager.localScan = async () => {
    scans += 1
    return [{ port: 39400, address: LOOPBACK }]
  }

  const first = await manager.discover(host, { direction: 'local' })
  const second = await manager.discover(host, { direction: 'local' })
  assert.equal(scans, 1, 'the second call inside the TTL must hit the cache')
  assert.deepEqual(second, first)
  await manager.discover(host, { direction: 'local', fresh: true })
  assert.equal(scans, 2)
  assert.equal(state.patches.length, 0)
  assert.equal(manager.describe(host.id, host.forwards[0]).state, 'stopped')
})

// ---------------------------------------------------------------------------
// route layer
// ---------------------------------------------------------------------------

test('GET /forwards reconciles a -R rule, keeps the exact row shape and writes nothing', async (t) => {
  const local = await echoServer()
  const harness = makeHarness({
    forwards: [rule('fw-poll', { direction: 'remote', localPort: local.port, remotePort: 2226 })]
  })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(local.server)
  })
  const { routes } = makeRoutes(harness)

  await manager.start(host, host.forwards[0])
  const writesAfterStart = state.patches.length
  state.client = new FakeClient('c2')
  const res = await call(routeOf(routes, PREFIX), getRequest(`${PREFIX}?hostId=${host.id}`))
  assert.equal(res.statusCode, 200)
  assert.equal(state.forwardIn.length, 2, 'the GET poll re-confirms the reverse listener')
  const body = payload(res)
  assert.deepEqual(Object.keys(body.forwards[0]).sort(), ROW_KEYS, 'the wire row must not leak internal lastActive')
  assert.equal(body.forwards[0].state, 'listening')
  assert.equal(state.patches.length, writesAfterStart, 'polling is not a start/stop and must not write lastActive')
})

test('add seeds lastActive empty, autostart only restores real runs, and a failed start answers code + hint + error row', async (t) => {
  const echo = await echoServer()
  const harness = makeHarness({ forwards: [] })
  const { manager, host, state } = harness
  t.after(async () => {
    await manager.dispose()
    await closeServer(echo.server)
  })
  const { routes } = makeRoutes(harness)

  const added = await call(routeOf(routes, `${PREFIX}/action`), postRequest(`${PREFIX}/action`, {
    op: 'add',
    hostId: host.id,
    patch: { direction: 'local', localPort: 0, remoteHost: LOOPBACK, remotePort: echo.port, autoStart: true, label: '数据库' }
  }))
  assert.equal(added.statusCode, 200)
  const addedRule = payload(added).forward
  assert.equal(addedRule.state, 'stopped')
  assert.equal(host.forwards[0].lastActive, '', 'a brand-new rule never ran, so autostart must not open it')

  const auto = await call(routeOf(routes, `${PREFIX}/action`), postRequest(`${PREFIX}/action`, {
    op: 'autostart',
    hostId: host.id
  }))
  assert.equal(auto.statusCode, 200)
  assert.equal(payload(auto).forward, null)
  assert.equal(manager.list(host)[0].state, 'stopped')
  assert.equal(state.patches.length, 1, 'the autostart scan itself must not write rules')

  // A rule that really ran before is restored by the same op.
  await manager.start(host, host.forwards[0])
  await manager.stop(host, host.forwards[0])
  assert.equal(host.forwards[0].lastActive, '')
  const skipped = await call(routeOf(routes, `${PREFIX}/action`), postRequest(`${PREFIX}/action`, { op: 'autostart', hostId: host.id }))
  assert.equal(payload(skipped).forward, null)

  host.forwards[0].lastActive = '2026-11-26T09:30:00.000Z'
  const restored = await call(routeOf(routes, `${PREFIX}/action`), postRequest(`${PREFIX}/action`, { op: 'autostart', hostId: host.id }))
  assert.equal(restored.statusCode, 200)
  assert.equal(payload(restored).forward.id, host.forwards[0].id)
  assert.equal(payload(restored).forward.state, 'listening')
  await manager.stopAll(host)

  // A failed start is a 400 with the actionable half plus the error row.
  const remoteHarness = makeHarness({
    forwards: [rule('fw-route-fail', { direction: 'remote', localPort: 5432, remotePort: 4444 })]
  })
  const remoteRoutes = makeRoutes(remoteHarness)
  t.after(() => remoteHarness.manager.dispose())
  remoteHarness.state.denyForwardIn = '远端拒绝监听 127.0.0.1:4444'
  const failed = await call(routeOf(remoteRoutes.routes, `${PREFIX}/action`), postRequest(`${PREFIX}/action`, {
    op: 'start',
    hostId: remoteHarness.host.id,
    id: remoteHarness.host.forwards[0].id
  }))
  assert.equal(failed.statusCode, 400)
  const failure = payload(failed)
  assert.equal(failure.ok, false)
  assert.equal(failure.code, 'forward-remote-denied')
  assert.ok(String(failure.hint || '').length > 0, 'a coded failure carries the next step')
  assert.equal(failure.forward.state, 'error')
  assert.equal(failure.forward.errorCode, 'forward-remote-denied')
  assert.equal(failure.forwards[0].errorCode, 'forward-remote-denied')
})

// ---------------------------------------------------------------------------
// client part: evidence, retry, no fake progress, disposers
// ---------------------------------------------------------------------------

test('65-forward-pane shows real state evidence, offers retry, and keeps its disposers', () => {
  const source = readFileSync(new URL('../lib/client/65-forward-pane.js', import.meta.url), 'utf8')

  // i18n pairs, including the retry action and the code-driven hints.
  for (const key of [
    'forwards.retry',
    'forwards.hintBindFailed',
    'forwards.hintRemoteDenied',
    'forwards.hintOffline'
  ]) {
    assert.equal((source.match(new RegExp(`'${key.replace(/\./gu, '\\.')}':`, 'gu')) || []).length, 2, `${key} needs zh + en`)
  }

  // Status evidence comes from the server row (or the in-flight request), not
  // from a locally invented progression.
  assert.match(source, /function forwardStateSpec\(row, busyOp\)/u)
  assert.doesNotMatch(source, /state: 'starting'/u, 'the pane must not fake a starting state in the row data')
  assert.doesNotMatch(source, /state: 'stopping'/u)
  assert.match(source, /'aria-live'/u)

  // Retry is a real action on an error row, with the code chip and the hint.
  assert.match(source, /forwards\.retry/u)
  assert.match(source, /errorCode/u)
  assert.match(source, /code: /u)

  // Every timer/listener this pane adds has a disposer.
  assert.match(source, /clearInterval\(timer\)/u)
  assert.match(source, /removeEventListener\('mousedown'/u)
  assert.match(source, /clearTimeout\(toastTimerRef\.current\)/u)
  assert.match(source, /mountedRef\.current = false/u)
})