import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SSHPool } from '../lib/ssh.js'

// No real SSH here: `connectOnce` is replaced per test, so the suite only
// exercises the line-selection / failover / bookkeeping logic.
function makePool(t, { onRouteChanged } = {}) {
  const logs = []
  const pool = new SSHPool({
    knownHostsPath: join(tmpdir(), `dsh-ssh-failover-${randomUUID()}.json`),
    saveKnownHosts: async () => {},
    log: (level, message) => logs.push(`${level}: ${message}`),
    ...(onRouteChanged ? { onRouteChanged } : {})
  })
  t.after(() => pool.dispose())
  return { pool, logs }
}

function route(id, host, overrides = {}) {
  return {
    id,
    name: `线路${id}`,
    host,
    port: 22,
    username: 'alice',
    priority: 0,
    lastOkAt: '',
    lastErrorAt: '',
    failCount: 0,
    source: 'manual',
    sourceAlias: '',
    ...overrides
  }
}

function device(routes, overrides = {}) {
  return {
    id: 'host_a',
    name: '构建机',
    host: routes[0]?.host || 'primary.example.com',
    port: 22,
    username: 'alice',
    auth: { kind: 'password', password: 'secret' },
    hostKeyMode: 'accept-new',
    activeRouteId: routes[0]?.id || '',
    routes,
    forwards: [],
    ...overrides
  }
}

function fakeClient(tag) {
  return {
    tag,
    ended: false,
    destroyed: false,
    end() { this.ended = true },
    destroy() { this.destroyed = true }
  }
}

test('the selected line failing sends the next request down the backup line', async (t) => {
  const changes = []
  const { pool, logs } = makePool(t, { onRouteChanged: (host, changed) => changes.push({ active: host.activeRouteId, id: changed.id }) })
  const backup = route('r2', 'backup.example.com')
  const host = device([route('r1', 'primary.example.com'), backup])
  const winning = fakeClient('r2')
  const attempts = []
  pool.connectOnce = async (target, key, where, options) => {
    attempts.push({ key, where, target, options })
    if (key === 'host_a#r1') {
      throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:22'), { code: 'ECONNREFUSED' })
    }
    return winning
  }

  const client = await pool.client(host)
  assert.equal(client, winning)

  // Primary first, backup second — each line exactly once, no retry stacking.
  assert.deepEqual(attempts.map((attempt) => attempt.key), ['host_a#r1', 'host_a#r2'])
  assert.equal(attempts[0].where, 'alice@primary.example.com:22')
  assert.equal(attempts[1].where, 'alice@backup.example.com:22')
  assert.equal(attempts[1].target.host, 'backup.example.com')
  assert.equal(attempts[1].target.port, 22)
  assert.equal(attempts[1].target.username, 'alice')
  assert.equal(attempts[1].options.attempts, 1, 'no per-line CONNECT_ATTEMPTS loop')
  assert.ok(attempts[1].options.timeoutMs > 0 && attempts[1].options.timeoutMs <= 30000)

  // Bookkeeping: the good line becomes active and is remembered as healthy.
  assert.equal(host.activeRouteId, 'r2')
  assert.equal(host.routes[0].failCount, 1)
  assert.ok(host.routes[0].lastErrorAt, 'the failed line keeps its last error time')
  assert.equal(host.routes[1].failCount, 0)
  assert.ok(host.routes[1].lastOkAt, 'the good line is stamped with lastOkAt')
  assert.deepEqual(changes, [{ active: 'r2', id: 'r2' }], 'the Host is told so it can persist the switch')
  assert.ok(logs.some((line) => line.includes('线路「线路r1」失败')), 'the switch is logged')
})

test('a line order that favors lastOkAt and priority is honored after the active line', async (t) => {
  const { pool } = makePool(t)
  const host = device([
    route('r1', 'primary.example.com'),
    route('r2', 'stale.example.com', { lastOkAt: '2026-01-01T00:00:00.000Z' }),
    route('r3', 'fresh.example.com', { lastOkAt: '2026-02-01T00:00:00.000Z' }),
    route('r4', 'cheap.example.com', { priority: -5 })
  ])
  const seen = []
  pool.connectOnce = async (target, key) => {
    seen.push(key)
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  }
  await assert.rejects(pool.client(host), (error) => {
    assert.equal(error.code, 'route-all-failed')
    return true
  })
  // r1 is active; then the most recently successful line, then the rest by
  // priority (r4 has priority -5 but never connected, so it sorts last among
  // the never-connected lines).
  assert.deepEqual(seen, ['host_a#r1', 'host_a#r3', 'host_a#r2', 'host_a#r4'])
})

test('authentication and host-key failures stop at the line that failed', async (t) => {
  const { pool } = makePool(t)
  const host = device([route('r1', 'primary.example.com'), route('r2', 'backup.example.com')])
  let calls = 0
  pool.connectOnce = async () => {
    calls += 1
    throw Object.assign(new Error('All configured authentication methods failed'), {
      code: 'remote-authentication-failed',
      level: 'client-authentication'
    })
  }
  await assert.rejects(pool.client(host), (error) => {
    assert.equal(error.code, 'remote-authentication-failed')
    return true
  })
  assert.equal(calls, 1, 'another address would fail the same way')
  assert.equal(host.activeRouteId, 'r1')
  assert.equal(host.routes[0].failCount, 1)
  assert.equal(host.routes[1].failCount, 0)
  assert.equal(host.routes[1].lastErrorAt, '', 'the untried line is not touched')

  // A changed host key is a security answer, not a network problem.
  const hostKeyPool = makePool(t).pool
  const hostKeyHost = device([route('r1', 'primary.example.com'), route('r2', 'backup.example.com')])
  let hostKeyCalls = 0
  hostKeyPool.connectOnce = async () => {
    hostKeyCalls += 1
    throw Object.assign(new Error('Host denied (verification failed)'), {
      code: 'remote-host-key-changed',
      level: 'handshake'
    })
  }
  await assert.rejects(hostKeyPool.client(hostKeyHost), (error) => {
    assert.equal(error.code, 'remote-host-key-changed')
    return true
  })
  assert.equal(hostKeyCalls, 1)
})

test('every line failing throws route-all-failed listing each line and its reason', async (t) => {
  const { pool } = makePool(t)
  const host = device([route('r1', 'primary.example.com'), route('r2', 'backup.example.com', { name: '备用专线' })])
  const reasons = new Map()
  pool.connectOnce = async (target) => {
    const failure = target.host === 'primary.example.com'
      ? Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:22'), { code: 'ECONNREFUSED' })
      : Object.assign(new Error('getaddrinfo ENOTFOUND backup.example.com'), { code: 'ENOTFOUND' })
    reasons.set(target.host, failure)
    throw failure
  }
  await assert.rejects(pool.client(host), (error) => {
    assert.equal(error.code, 'route-all-failed')
    // Plain-language summary: line name, address and that line's own error.
    assert.match(error.message, /所有线路均连接失败/u)
    assert.match(error.message, /线路「线路r1」（alice@primary\.example\.com:22）.*ECONNREFUSED/u)
    assert.match(error.message, /线路「备用专线」（alice@backup\.example\.com:22）.*ENOTFOUND/u)
    return true
  })
  assert.equal(host.activeRouteId, 'r1', 'a failed attempt never changes the selection')
  assert.equal(host.routes[0].failCount, 1)
  assert.equal(host.routes[1].failCount, 1)
})

test('a device without routes keeps the original single-key retry behavior', async (t) => {
  const { pool } = makePool(t)
  const host = {
    id: 'host_legacy',
    name: '老设备',
    host: 'old.example.com',
    port: 2022,
    username: 'root',
    auth: { kind: 'password', password: 'x' },
    hostKeyMode: 'accept-new'
  }
  const keys = []
  pool.connectOnce = async (target, key) => {
    keys.push(key)
    // Exactly what connectOnce throws for a refused port in production.
    throw Object.assign(new Error('SSH 无法连接（root@old.example.com:2022）：connect ECONNREFUSED'), {
      code: 'remote-host-unreachable'
    })
  }
  await assert.rejects(pool.client(host, { attempts: 2 }), (error) => {
    assert.equal(error.code, 'remote-host-unreachable')
    return true
  })
  // Same pool key twice: the legacy retry loop is still in charge.
  assert.deepEqual(keys, ['host_legacy', 'host_legacy'])
})

test('a single-line device keeps the original retry loop and error code', async (t) => {
  const { pool } = makePool(t)
  const host = device([route('r1', 'only.example.com')])
  let calls = 0
  pool.connectOnce = async () => {
    calls += 1
    throw Object.assign(new Error('SSH 连接超时（alice@only.example.com:22）：请检查网络、端口或 SSH 服务'), {
      code: 'remote-connection-timeout'
    })
  }
  await assert.rejects(pool.client(host, { attempts: 2 }), (error) => {
    // Not route-all-failed: one line keeps its own remote-* code for the UI.
    assert.equal(error.code, 'remote-connection-timeout')
    return true
  })
  assert.equal(calls, 2, 'a transient timeout is retried like before')
  assert.equal(host.routes[0].failCount, 2)
  assert.ok(host.routes[0].lastErrorAt)
})

test('closeHost drops the bare key and every hostId#routeId connection, and nothing else', async (t) => {
  const { pool } = makePool(t)
  const ended = []
  const entry = (name) => ({
    client: {
      ended: false,
      end() { this.ended = true; ended.push(name) },
      destroy() {}
    },
    ready: null,
    connected: true,
    state: 'ready'
  })
  pool.entries.set('host_a', entry('bare'))
  pool.entries.set('host_a#r1', entry('a-r1'))
  pool.entries.set('host_a#r2', entry('a-r2'))
  pool.entries.set('host_b#r1', entry('b-r1'))

  pool.closeHost('host_a')

  assert.deepEqual(ended.sort(), ['a-r1', 'a-r2', 'bare'])
  assert.deepEqual([...pool.entries.keys()], ['host_b#r1'], 'another device keeps its connection')
})

test('a throwing onRouteChanged callback cannot fail an otherwise good connection', async (t) => {
  const { pool } = makePool(t, { onRouteChanged: () => { throw new Error('store locked') } })
  const host = device([route('r1', 'primary.example.com'), route('r2', 'backup.example.com')])
  const winning = fakeClient('r2')
  pool.connectOnce = async (target, key) => {
    if (key === 'host_a#r1') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    return winning
  }
  const client = await pool.client(host)
  assert.equal(client, winning)
  assert.equal(host.activeRouteId, 'r2', 'the in-memory switch still happened')
})

test('the target record (not the device address) is what connectConfig and known_hosts use', async (t) => {
  const { pool } = makePool(t)
  const host = device([route('r1', 'primary.example.com'), route('r2', 'backup.example.com', { port: 2200 })])
  const target = pool.routeTarget(host, host.routes[1])
  assert.equal(target.host, 'backup.example.com')
  assert.equal(target.port, 2200)
  assert.equal(target.username, 'alice')
  assert.equal(target.routeId, 'r2')

  const config = await pool.connectConfig(target)
  assert.equal(config.host, 'backup.example.com')
  assert.equal(config.port, 2200)
  assert.equal(config.username, 'alice')

  pool.knownHosts = {}
  const verify = pool.hostVerifier(target)
  assert.equal(verify('sha256:abcdef'), true)
  assert.deepEqual(Object.keys(pool.knownHosts), ['backup.example.com:2200'])
})

// ---------------------------------------------------------------------------
// Terminal and remote-forwarding surface (still no real SSH: fake clients)
// ---------------------------------------------------------------------------

function fakeTerminalStream(tag = 'shell') {
  const listeners = new Map()
  return {
    tag,
    writes: [],
    windows: [],
    closed: false,
    stderr: { on() {} },
    on(event, handler) {
      listeners.set(event, handler)
      return this
    },
    emit(event) {
      listeners.get(event)?.()
      return this
    },
    write(text) {
      this.writes.push(text)
    },
    setWindow(rows, cols, height, width) {
      this.windows.push([rows, cols, height, width])
    },
    close() {
      this.closed = true
    }
  }
}

function probeChannel(output) {
  const listeners = new Map()
  return {
    stderr: { on() {} },
    on(event, handler) {
      listeners.set(event, handler)
      return this
    },
    emitProbe() {
      listeners.get('data')?.(output)
      listeners.get('close')?.()
    }
  }
}

test('shellPty runs a POSIX login shell in the requested directory and resizes in ssh2 order', async (t) => {
  const { pool } = makePool(t)
  const host = {
    id: 'host_term', host: 't.example.com', port: 22, username: 'alice',
    auth: { kind: 'password', password: 'x' }, hostKeyMode: 'accept-new'
  }
  const execs = []
  const shellStream = fakeTerminalStream('posix')
  pool.client = async () => ({
    exec(command, options, callback) {
      execs.push({ command, options })
      if (command.startsWith('uname')) {
        const probe = probeChannel('Linux\n')
        callback(null, probe)
        queueMicrotask(() => probe.emitProbe())
        return
      }
      callback(null, shellStream)
    }
  })

  const terminal = await pool.shellPty(host, { cwd: '/srv/app', cols: 80, rows: 24 })
  assert.equal(terminal.stream, shellStream)
  assert.equal(terminal.where, 'alice@t.example.com:22')
  // The uname probe went first, then the real shell command with a PTY.
  assert.ok(execs[0].command.startsWith('uname'))
  const shell = execs.at(-1)
  assert.equal(shell.command, `cd '/srv/app' && exec "\${SHELL:-/bin/sh}" -l`)
  assert.deepEqual(shell.options.pty, { rows: 24, cols: 80, term: 'xterm-256color' })

  terminal.setWindow(120, 40)
  assert.deepEqual(shellStream.windows, [[40, 120, 0, 0]])
  terminal.close()
  assert.equal(shellStream.closed, true)
})

test('shellPty on Windows opens a normal shell and writes the cd command', async (t) => {
  const { pool } = makePool(t)
  const host = {
    id: 'host_win', host: 'win.example.com', port: 22, username: 'bob',
    os: 'Windows 11', auth: { kind: 'password', password: 'x' }, hostKeyMode: 'accept-new'
  }
  const shellStream = fakeTerminalStream('win')
  const shellOptions = []
  pool.client = async () => ({
    shell(options, callback) {
      shellOptions.push(options)
      callback(null, shellStream)
    }
  })
  const terminal = await pool.shellPty(host, { cwd: 'C:\\work\\app', cols: 100, rows: 30 })
  assert.deepEqual(shellOptions[0], { rows: 30, cols: 100, term: 'xterm-256color' })
  assert.deepEqual(shellStream.writes, ['cd /d "C:\\work\\app"\r\n'])
  assert.equal(terminal.where, 'bob@win.example.com:22')
})

test('a terminal that cannot get a connection reports terminal-offline', async (t) => {
  const { pool } = makePool(t)
  const host = {
    id: 'host_off', host: 'off.example.com', port: 22, username: 'alice',
    auth: { kind: 'password', password: 'x' }, hostKeyMode: 'accept-new'
  }
  pool.client = async () => {
    throw Object.assign(new Error('SSH 认证失败（alice@off.example.com:22）：请检查用户名、密码或私钥配置'), {
      code: 'remote-authentication-failed'
    })
  }
  await assert.rejects(pool.shellPty(host), (error) => {
    assert.equal(error.code, 'terminal-offline')
    assert.match(error.message, /终端连接失败（alice@off\.example\.com:22）/u)
    return true
  })
})

test('forwardIn reports the allocated port, dispatches incoming connections and unbinds on close', async (t) => {
  const { pool } = makePool(t)
  const host = {
    id: 'host_fw', host: 'fw.example.com', port: 22, username: 'alice',
    auth: { kind: 'password', password: 'x' }, hostKeyMode: 'accept-new'
  }
  const forwards = []
  const unbinds = []
  const listeners = new Map()
  const client = {
    forwardIn(address, port, callback) {
      forwards.push([address, port])
      queueMicrotask(() => callback(null, port === 0 ? 39001 : port))
    },
    unforwardIn(address, port, callback) {
      unbinds.push([address, port])
      queueMicrotask(() => callback(null))
    },
    on(event, handler) {
      listeners.set(event, handler)
      return this
    },
    removeListener(event) {
      listeners.delete(event)
      return this
    }
  }
  pool.client = async () => client

  const received = []
  const forward = await pool.forwardIn(host, '127.0.0.1', 0, {
    onConnection(channel, info) {
      received.push({ channel, port: info.destPort })
    }
  })
  assert.equal(forward.port, 39001, 'a 0 request means "let the server pick"')
  assert.deepEqual(forwards, [['127.0.0.1', 0]])

  const listener = listeners.get('tcp connection')
  assert.equal(typeof listener, 'function')
  const channel = { closed: false, close() { this.closed = true } }
  listener({ destIP: '127.0.0.1', destPort: 39001 }, () => channel, () => { throw new Error('should have accepted') })
  assert.deepEqual(received, [{ channel, port: 39001 }])

  assert.equal(await forward.close(), true)
  assert.deepEqual(unbinds, [['127.0.0.1', 39001]])
  assert.equal(listeners.has('tcp connection'), false, 'the dispatcher is removed with the last forward')
})

test('a refused remote forward rejects with forward-remote-denied', async (t) => {
  const { pool } = makePool(t)
  const host = {
    id: 'host_deny', host: 'deny.example.com', port: 22, username: 'alice',
    auth: { kind: 'password', password: 'x' }, hostKeyMode: 'accept-new'
  }
  pool.client = async () => ({
    forwardIn(address, port, callback) {
      queueMicrotask(() => callback(new Error('administratively prohibited')))
    }
  })
  await assert.rejects(pool.forwardIn(host, '0.0.0.0', 8080), (error) => {
    assert.equal(error.code, 'forward-remote-denied')
    assert.match(error.message, /远端拒绝监听 0\.0\.0\.0:8080/u)
    return true
  })
})