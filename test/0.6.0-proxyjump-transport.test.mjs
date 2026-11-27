// 0.6.0 (W3a B-02): ProxyJump transport.
//
// A line whose `via` names another device runs the target's SSH handshake on a
// `direct-tcpip` channel of that device (design §3). What makes this hard to get
// right is not the channel, it is everything around it, so this file pins each
// of those separately:
//
//   * the channel really becomes the target's socket (a loopback pair of
//     `ssh2.Server`s proves it end to end, no real machine involved);
//   * `forwardOut` has no timeout of its own, so the hop must be bounded and a
//     channel that arrives late must be destroyed, not handed out;
//   * the four-layer budget only narrows: the jump may use half the line and the
//     target handshake gets the measured remainder, never a fresh deadline;
//   * a failure says which hop it came from (`hop`/`hopDevice`/`cause`) and the
//     target's own code is never replaced by a jump code;
//   * closing a jump closes everything that rides on it, including nested chains
//     and `<id>#<routeId>` line keys, and a probe reports what it will close.
//
// `connectOnce` is replaced per test where the connection itself is irrelevant,
// so the state machine is exercised with fakes and no network.
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'

import { SSHPool } from '../lib/ssh.js'
import { SSH_TRANSPORT_REVISION } from '../lib/ssh/helpers.js'
import { describeError, classifyMessage } from '../lib/errors.js'

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function makePool(t, { resolveDevice } = {}) {
  const logs = []
  const pool = new SSHPool({
    knownHostsPath: join(tmpdir(), `dsh-ssh-proxyjump-${randomUUID()}.json`),
    saveKnownHosts: async () => {},
    log: (level, message) => logs.push(`${level}: ${message}`),
    ...(resolveDevice ? { resolveDevice } : {})
  })
  t.after(() => pool.dispose())
  return { pool, logs }
}

function route(id, overrides = {}) {
  return {
    id,
    name: `线路${id}`,
    host: '10.0.0.5',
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

function device(id, routes, overrides = {}) {
  return {
    id,
    name: `设备${id}`,
    host: routes[0]?.host || '',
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

/** The jump device record; its own address is what the hop evidence reports. */
function jumpDevice(id = 'host_jump', overrides = {}) {
  return {
    id,
    name: `堡垒${id}`,
    host: 'jump.example.com',
    port: 22,
    username: 'bob',
    auth: { kind: 'password', password: 'jump-secret' },
    hostKeyMode: 'accept-new',
    routes: [],
    forwards: [],
    ...overrides
  }
}

function fakeChannel(tag = 'channel') {
  return { tag, destroyed: false, destroy() { this.destroyed = true } }
}

/**
 * Replace `connectOnce` with a scripted table: every call is recorded, `plan`
 * answers it (a client, or a throw), and the pool entry the real method would
 * have written is written too — the cascade logic reads `via`/`viaKeys`/`sock`
 * from there, so faking only the handshake keeps it honest.
 */
function scriptConnections(pool, plan) {
  const calls = []
  pool.connectOnce = async (target, key, where, options = {}) => {
    calls.push({ target, key, where, options, at: Date.now() })
    const make = plan[key]
    if (!make) {
      throw Object.assign(new Error(`unexpected connection to ${key}`), { code: 'remote-connection-unknown' })
    }
    const client = await make(options)
    pool.entries.set(key, {
      client,
      ready: Promise.resolve(client),
      connected: true,
      state: 'ready',
      sock: options.sock || null,
      via: options.via || null,
      hopDevice: options.hopDevice || null,
      viaKeys: Array.isArray(options.viaKeys) ? [...options.viaKeys] : []
    })
    return client
  }
  return calls
}

// ── the channel is the target's socket ─────────────────────────────────────

test('a line without via stays exactly the old path: no jump, no channel', async (t) => {
  const { pool } = makePool(t, {
    // A resolver that must never be asked: a direct line does not name a jump.
    resolveDevice: () => { throw new Error('resolveDevice must not run for a direct line') }
  })
  const host = device('host_a', [route('r1')])
  const direct = { forwardOut() { throw new Error('forwardOut must not run for a direct line') } }
  const calls = scriptConnections(pool, { 'host_a#r1': () => direct })

  const client = await pool.client(host)
  assert.equal(client, direct)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.sock, undefined, 'a direct line has no channel to hand over')
  assert.equal(calls[0].options.via, undefined)
  assert.equal(pool.entries.get('host_a#r1').sock, null)
})

test('a jump line connects the jump, forwards one channel and hands it to the target', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: (id) => (id === jump.id ? jump : null) })
  const host = device('host_t', [route('r1', { host: '10.0.0.5', via: { deviceId: 'host_jump' } })])
  const channel = fakeChannel()
  const forwarded = []
  const jumpClient = {
    forwardOut(srcIP, srcPort, dstHost, dstPort, callback) {
      forwarded.push({ srcIP, srcPort, dstHost, dstPort })
      callback(null, channel)
      return true
    }
  }
  const targetClient = { tag: 'target' }
  const calls = scriptConnections(pool, {
    host_jump: () => jumpClient,
    'host_t#r1': () => targetClient
  })

  const client = await pool.client(host, { timeoutMs: 15000 })
  assert.equal(client, targetClient)

  // The jump is connected first, as a device in its own right.
  assert.deepEqual(calls.map((call) => call.key), ['host_jump', 'host_t#r1'])
  assert.equal(calls[0].target.host, 'jump.example.com')
  assert.equal(calls[0].where, 'bob@jump.example.com:22')
  assert.equal(calls[0].options.attempts, 1, 'one hop inside one budget: no CONNECT_ATTEMPTS loop')
  assert.ok(calls[0].options.timeoutMs <= 10000, 'a jump handshake never gets more than 10 s')
  assert.deepEqual(calls[0].options.viaChain, ['host_t'], 'the target joins the ancestry it was resolved from')

  // The channel points at the target address of the *line*, not the device.
  assert.deepEqual(forwarded.map(({ dstHost, dstPort }) => ({ dstHost, dstPort })), [
    { dstHost: '10.0.0.5', dstPort: 22 }
  ])
  assert.ok(forwarded[0].srcPort >= 40000, 'a non-zero originator port, like forwardOut')

  // The target handshake runs on that channel and is recorded for cascades.
  assert.equal(calls[1].options.sock, channel)
  assert.deepEqual(calls[1].options.via, { deviceId: 'host_jump', routeId: '', jumpKey: 'host_jump' })
  assert.deepEqual(calls[1].options.viaKeys, ['host_jump'])
  assert.equal(calls[1].where, 'alice@10.0.0.5:22')

  const entry = pool.entries.get('host_t#r1')
  assert.equal(entry.sock, channel)
  assert.equal(entry.via.deviceId, 'host_jump')
  assert.deepEqual(entry.viaKeys, ['host_jump'])
  assert.deepEqual(pool.dependentsOf('host_jump').map((row) => row.key), ['host_t#r1'])
})

test('the jump takes at most half the line and the target gets the measured rest', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const calls = scriptConnections(pool, {
    host_jump: async () => {
      await sleep(150)
      return { forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { setTimeout(() => callback(null, fakeChannel()), 150) } }
    },
    'host_t#r1': () => ({ tag: 'target' })
  })

  const startedAt = Date.now()
  await pool.client(host, { timeoutMs: 1000 })
  const elapsed = Date.now() - startedAt

  // L3 = min(10 s, L2 * 0.5) so a 1 s line gives the jump 500 ms.
  assert.equal(calls[0].options.timeoutMs, 500)
  // L4 is what is left of L2 after the jump handshake and the channel open:
  // the ~300 ms really spent are gone, never a second 1 s deadline.
  const targetBudget = calls[1].options.timeoutMs
  assert.ok(targetBudget < 1000 - 250, `the target budget must be the remainder, got ${targetBudget}`)
  assert.ok(targetBudget > 100, `the target budget must still be usable, got ${targetBudget}`)
  assert.ok(elapsed < 1000 + 500, `the line must stay inside its budget plus slack, took ${elapsed} ms`)
})

// ── the hop ssh2 does not bound ────────────────────────────────────────────

test('a slow jump and a stalled target still finish inside one line budget', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const calls = scriptConnections(pool, {
    // 150 ms of jump handshake, then an instant channel.
    host_jump: async () => {
      await sleep(150)
      return { forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { callback(null, fakeChannel()) } }
    },
    // The target never completes; a real handshake would end at its own
    // deadline. Waiting exactly `timeoutMs` makes a fresh 1 s deadline visible
    // as a ~1.15 s total instead of the 1 s the line was allowed.
    'host_t#r1': async (options) => {
      await sleep(Number(options.timeoutMs) || 0)
      throw Object.assign(new Error('SSH 连接超时（alice@10.0.0.5:22）'), { code: 'remote-connection-timeout' })
    }
  })

  const startedAt = Date.now()
  // `attempts: 1` on purpose: this test is about one line's budget, not the
  // pre-existing CONNECT_ATTEMPTS retry loop around it.
  const error = await pool.client(host, { timeoutMs: 1000, attempts: 1 }).then(
    () => assert.fail('the line budget must be spent even when both hops stall'),
    (failure) => failure
  )
  const elapsed = Date.now() - startedAt
  // 150 ms jump + the ~850 ms that is left: the target never gets a new 1 s.
  assert.ok(elapsed < 1000 + 500, `one line, one budget: took ${elapsed} ms`)
  // A target-side timeout keeps the target's own code and only gains the hop.
  assert.equal(error.code, 'remote-connection-timeout')
  assert.equal(error.hop, 'target')
  assert.equal(calls.length, 2)
})

test('a stalled channel open fails as proxy-hop-failed, blaming the jump', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const calls = scriptConnections(pool, {
    // Never answers: exactly what a wedged jump does to `forwardOut`.
    host_jump: () => ({ forwardOut() {} }),
    'host_t#r1': () => ({ tag: 'target' })
  })

  const error = await pool.client(host, { timeoutMs: 300 }).then(
    () => assert.fail('a channel that never opens must not hang or succeed'),
    (failure) => failure
  )
  assert.equal(error.code, 'proxy-hop-failed')
  assert.equal(error.hop, 'jump', 'the failure is the jump, not the target')
  assert.equal(error.hopDevice.id, 'host_jump')
  assert.equal(error.hopDevice.name, '堡垒host_jump')
  assert.equal(error.hopDevice.address, 'bob@jump.example.com:22')
  assert.equal(error.cause.code, 'remote-connection-timeout', 'the underlying code is kept on cause')
  assert.equal(error.retryable, true)
  assert.match(error.message, /跳板「堡垒host_jump」（bob@jump\.example\.com:22）转发到 10\.0\.0\.5:22 超时/u)
  const described = describeError(error)
  assert.equal(described.stage, 'ssh/network')
  assert.equal(described.action, 'edit-jump', 'the next step edits the jump, not the target')
  assert.equal(calls.length, 1, 'the target handshake never started')
})

test('a channel that opens after the timeout is destroyed, not handed to the target', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const late = fakeChannel('late')
  scriptConnections(pool, {
    // Arrives well after the 300 ms line budget has been spent.
    host_jump: () => ({ forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { setTimeout(() => callback(null, late), 450) } }),
    'host_t#r1': () => assert.fail('a late channel must never be connected as the target')
  })

  await assert.rejects(pool.client(host, { timeoutMs: 300 }), { code: 'proxy-hop-failed' })
  // The timer fired first; the channel that arrives afterwards belongs to
  // nobody, so the pool closes it instead of leaking a half-open hop.
  await sleep(250)
  assert.equal(late.destroyed, true)
})

test('a refused channel open is proxy-hop-denied: fix the jump, do not retry', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const calls = scriptConnections(pool, {
    host_jump: () => ({
      forwardOut(srcIP, srcPort, dstHost, dstPort, callback) {
        // ssh2's shape for CHANNEL_OPEN_FAILURE / ADMINISTRATIVELY_PROHIBITED.
        callback(Object.assign(new Error('(SSH) Channel open failure: Administratively prohibited'), { reason: 1 }), null)
      }
    }),
    'host_t#r1': () => assert.fail('a denied forward must not start a handshake')
  })

  const error = await pool.client(host).then(
    () => assert.fail('a denied forward must fail'),
    (failure) => failure
  )
  assert.equal(error.code, 'proxy-hop-denied')
  assert.equal(error.hop, 'jump')
  assert.equal(error.hopDevice.address, 'bob@jump.example.com:22')
  assert.equal(error.retryable, false, 'AllowTcpForwarding will not turn itself on')
  assert.match(error.message, /不允许转发/u)
  assert.equal(describeError(error).action, 'edit-jump')
  assert.equal(calls.length, 1)
})

test('a jump that cannot be reached is reported as the jump, never as the target', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const calls = scriptConnections(pool, {
    // The normalized code a dead jump host really produces.
    host_jump: () => Promise.reject(Object.assign(new Error('SSH 连接超时（bob@jump.example.com:22）'), { code: 'remote-host-unreachable' })),
    'host_t#r1': () => assert.fail('the target cannot be reached when the jump is not')
  })

  const error = await pool.client(host, { timeoutMs: 5000 }).then(
    () => assert.fail('a dead jump must fail the line'),
    (failure) => failure
  )
  assert.equal(error.code, 'proxy-hop-failed')
  assert.equal(error.hop, 'jump')
  assert.equal(error.cause.code, 'remote-host-unreachable')
  assert.match(error.message, /^跳板「堡垒host_jump」（bob@jump\.example\.com:22）连不上：/u)
  assert.equal(calls.length, 1, 'attempts:1 — a stuck jump must not burn five retries of the line budget')
})

test('a target handshake failure keeps its own code and only gains the hop', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  scriptConnections(pool, {
    host_jump: () => ({ forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { callback(null, fakeChannel()) } }),
    'host_t#r1': () => Promise.reject(Object.assign(new Error('SSH 认证失败（alice@10.0.0.5:22）'), { code: 'remote-authentication-failed' }))
  })

  const error = await pool.client(host).then(
    () => assert.fail('a rejected login must fail'),
    (failure) => failure
  )
  // Design §7: "target behind a jump" is not a new failure mode.
  assert.equal(error.code, 'remote-authentication-failed')
  assert.equal(error.hop, 'target')
  assert.equal(error.hopDevice.id, 'host_t')
  assert.equal(error.hopDevice.address, 'alice@10.0.0.5:22')
  assert.equal(describeError(error).action, 'edit-credentials', 'the credential to fix is the target\'s')
})

// ── write-time guards hold at connection time ───────────────────────────────

test('a line that jumps through its own device is refused before anything connects', async (t) => {
  const self = jumpDevice('host_a')
  const { pool } = makePool(t, { resolveDevice: () => assert.fail('a self-jump is refused before resolution') })
  const host = device('host_a', [route('r1', { via: { deviceId: 'host_a' } })])
  const calls = scriptConnections(pool, {})

  await assert.rejects(pool.client(host), { code: 'proxy-hop-loop' })
  assert.equal(calls.length, 0)
})

test('a jump chain that comes back to an earlier device is a loop, not a stack overflow', async (t) => {
  const devices = {
    host_a: device('host_a', [route('r1', { via: { deviceId: 'host_b' } })]),
    host_b: device('host_b', [route('r1', { via: { deviceId: 'host_a' } })])
  }
  // A hand-edited state file can produce this even though the write path refuses it.
  const { pool } = makePool(t, { resolveDevice: (id) => devices[id] || null })
  const calls = scriptConnections(pool, {
    host_b: () => ({ forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { callback(null, fakeChannel()) } })
  })

  const error = await pool.client(devices.host_a).then(
    () => assert.fail('a cycle must be refused'),
    (failure) => failure
  )
  assert.equal(error.code, 'proxy-hop-loop')
  assert.equal(error.retryable, false)
  assert.match(error.message, /跳板链路形成环或过长（上限 3 跳）/u)
  assert.equal(describeError(error).action, '', 'which route to change is a decision, not a token')
  // B's only line goes back through A, so the cycle is refused before either
  // device is connected at all — no handshake, no channel, nothing to clean up.
  assert.equal(calls.length, 0)
})

test('three hops are allowed and four are refused', async (t) => {
  function chain(ids) {
    const devices = {}
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index]
      const next = ids[index + 1]
      devices[id] = device(id, [route('r1', next ? { via: { deviceId: next } } : {})])
    }
    return devices
  }
  // Every device here has exactly one line, so its pool key is `<id>#r1`.
  const handOver = () => ({
    forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { callback(null, fakeChannel()) }
  })

  // A -> B -> C -> D (three hops, D direct) must work, nested ancestry included.
  const okDevices = chain(['host_a', 'host_b', 'host_c', 'host_d'])
  const ok = makePool(t, { resolveDevice: (id) => okDevices[id] || null })
  const okCalls = scriptConnections(ok.pool, {
    // D, C and B are jump hosts for the hop above them, so they must forward;
    // A's own connection is the final one and needs no channel.
    'host_d#r1': handOver,
    'host_c#r1': handOver,
    'host_b#r1': handOver,
    'host_a#r1': () => ({ tag: 'target' })
  })
  await ok.pool.client(okDevices.host_a)
  assert.deepEqual(okCalls.map((call) => call.key), ['host_d#r1', 'host_c#r1', 'host_b#r1', 'host_a#r1'])
  assert.deepEqual(ok.pool.entries.get('host_c#r1').viaKeys, ['host_d#r1'])
  assert.deepEqual(ok.pool.entries.get('host_b#r1').viaKeys, ['host_c#r1', 'host_d#r1'])
  assert.deepEqual(ok.pool.entries.get('host_a#r1').viaKeys, ['host_b#r1', 'host_c#r1', 'host_d#r1'])
  // Closing the far device closes every connection above it.
  assert.equal(ok.pool.dependentsOf('host_d').length, 3)

  // A -> B -> C -> D -> E is a fourth hop and is refused before anything runs.
  const deepDevices = chain(['host_a', 'host_b', 'host_c', 'host_d', 'host_e'])
  const deep = makePool(t, { resolveDevice: (id) => deepDevices[id] || null })
  const deepCalls = scriptConnections(deep.pool, {})
  await assert.rejects(deep.pool.client(deepDevices.host_a), { code: 'proxy-hop-loop' })
  assert.equal(deepCalls.length, 0, 'the depth guard runs before the fourth hop connects anything')
})

test('a jump device that is gone or is not an SSH device is proxy-jump-missing', async (t) => {
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])

  const deleted = makePool(t, { resolveDevice: () => null })
  const deletedCalls = scriptConnections(deleted.pool, {})
  const missing = await deleted.pool.client(host).then(
    () => assert.fail('a deleted jump must fail the line'),
    (failure) => failure
  )
  assert.equal(missing.code, 'proxy-jump-missing')
  assert.equal(missing.retryable, false)
  assert.deepEqual(missing.hopDevice, { id: 'host_jump', name: '', address: '' })
  assert.match(missing.message, /跳板设备已不可用/u)
  assert.equal(describeError(missing).action, 'edit-jump')
  assert.equal(deletedCalls.length, 0)
  assert.equal(describeError(missing).stage, '', 'the fix is in the route editor, not on the network')

  const local = makePool(t, { resolveDevice: () => ({ id: 'host_jump', kind: 'wsl', name: '本机 WSL' }) })
  scriptConnections(local.pool, {})
  await assert.rejects(local.pool.client(host), { code: 'proxy-jump-missing' })

  // No resolver injected at all: the transport must say so, not guess.
  const bare = makePool(t, {})
  scriptConnections(bare.pool, {})
  await assert.rejects(bare.pool.client(host), { code: 'proxy-jump-missing' })
})

// ── cascade close ─────────────────────────────────────────────────────────

test('closing a jump closes the line connections that ride on it, and only those', async (t) => {
  const jump = jumpDevice()
  const otherJump = jumpDevice('host_jump2', { host: 'jump2.example.com' })
  const { pool } = makePool(t, { resolveDevice: (id) => [jump, otherJump].find((row) => row.id === id) || null })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const plain = device('host_p', [route('r1')])
  const jumpClient = { forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { callback(null, fakeChannel()) } }
  const targetClient = { tag: 'target' }
  const plainClient = { tag: 'plain' }
  scriptConnections(pool, {
    host_jump: () => jumpClient,
    'host_t#r1': () => targetClient,
    'host_p#r1': () => plainClient
  })
  await pool.client(host)
  await pool.client(plain)
  assert.deepEqual(pool.dependentsOf('host_jump').map((row) => row.key), ['host_t#r1'])

  pool.closeHost('host_jump')
  assert.equal(pool.entries.has('host_jump'), false)
  assert.equal(pool.entries.has('host_t#r1'), false, 'the target cannot outlive the channel it rides on')
  assert.equal(pool.entries.has('host_p#r1'), true, 'an unrelated line is untouched')
  assert.equal(pool.dependentsOf('host_jump').length, 0)
})

test('closing the target leaves its jump pooled: the hop is reusable', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  scriptConnections(pool, {
    host_jump: () => ({ forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { callback(null, fakeChannel()) } }),
    'host_t#r1': () => ({ tag: 'target' })
  })
  await pool.client(host)
  pool.closeHost('host_t')
  assert.equal(pool.entries.has('host_t#r1'), false)
  assert.equal(pool.entries.has('host_jump'), true)
})

test('a probe reports and logs the connections it is about to close', async (t) => {
  const jump = jumpDevice()
  const { pool, logs } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  scriptConnections(pool, {
    host_jump: () => ({ forwardOut(srcIP, srcPort, dstHost, dstPort, callback) { callback(null, fakeChannel()) } }),
    'host_t#r1': () => ({ tag: 'target' })
  })
  await pool.client(host)
  pool.exec = async () => ({ stdout: 'ok\n', stderr: '', code: 0 })

  const result = await pool.probe(jump)
  assert.equal(result.ok, true)
  assert.equal(result.cascadeClosed, 1, 'the probe says how many connections it closed')
  assert.ok(
    logs.some((line) => /测试连接「host_jump」会断开 1 条经它跳转的连接：host_t#r1/u.test(line)),
    `the cascade must be logged before it happens, saw: ${logs.join(' | ')}`
  )
  assert.equal(pool.entries.has('host_t#r1'), false)
  // A probe of a plain device closes nothing and says so.
  pool.entries.clear()
  assert.equal((await pool.probe(host)).cascadeClosed, 0)
})

// ── one line failing through a jump, across lines ──────────────────────────

test('a jump failure fails over to the next line, and the summary names each hop', async (t) => {
  const jumps = { host_jump1: jumpDevice('host_jump1'), host_jump2: jumpDevice('host_jump2', { host: 'jump2.example.com' }) }
  const { pool } = makePool(t, { resolveDevice: (id) => jumps[id] || null })
  const host = device('host_t', [
    route('r1', { host: '10.0.0.5', via: { deviceId: 'host_jump1' } }),
    route('r2', { host: '10.0.0.6', via: { deviceId: 'host_jump2' }, priority: 1 })
  ])
  const calls = scriptConnections(pool, {
    host_jump1: () => Promise.reject(Object.assign(new Error('SSH 连接超时'), { code: 'remote-host-unreachable' })),
    host_jump2: () => Promise.reject(Object.assign(new Error('SSH 连接超时'), { code: 'remote-host-unreachable' }))
  })

  const error = await pool.client(host, { timeoutMs: 5000 }).then(
    () => assert.fail('both lines must fail'),
    (failure) => failure
  )
  assert.equal(error.code, 'route-all-failed')
  assert.deepEqual(calls.map((call) => call.key), ['host_jump1', 'host_jump2'], 'each line got its own jump')
  assert.match(error.message, /线路「线路r1」（经跳板「堡垒host_jump1」（bob@jump\.example\.com:22））/u)
  assert.match(error.message, /线路「线路r2」（经跳板「堡垒host_jump2」（bob@jump2\.example\.com:22））/u)
  assert.equal(describeError(error).action, '', 'a route summary names no single next step')
})

test('a jump that refuses forwarding does not silently retry on the next line', async (t) => {
  const jump = jumpDevice()
  const { pool } = makePool(t, { resolveDevice: () => jump })
  const host = device('host_t', [
    route('r1', { via: { deviceId: 'host_jump' } }),
    route('r2', { host: '10.0.0.6', priority: 1 })
  ])
  const calls = scriptConnections(pool, {
    host_jump: () => ({
      forwardOut(srcIP, srcPort, dstHost, dstPort, callback) {
        callback(Object.assign(new Error('(SSH) Channel open failure: Administratively prohibited'), { reason: 1 }), null)
      }
    }),
    'host_t#r1': () => assert.fail('no handshake after a denied forward'),
    'host_t#r2': () => assert.fail('a denial is configuration, not weather: no failover')
  })

  await assert.rejects(pool.client(host), { code: 'proxy-hop-denied' })
  assert.deepEqual(calls.map((call) => call.key), ['host_jump'], 'the second line is never tried')
})

test('the transport revision names this behaviour', () => {
  assert.equal(typeof SSH_TRANSPORT_REVISION, 'string')
  assert.match(SSH_TRANSPORT_REVISION, /^2026-11-27 proxyjump-transport$/u)
})

test('the four new codes are reachable from a bare message', () => {
  // The codes travel with the error, so `PATTERNS` is the fallback for a
  // message that lost its code on the way (design §7 requires it anyway).
  assert.equal(classifyMessage('跳板「堡垒」（bob@jump.example.com:22）连不上：SSH 连接超时'), 'proxy-hop-failed')
  assert.equal(classifyMessage('跳板「堡垒」转发到 10.0.0.5:22 超时（2 秒内没有打开通道）'), 'proxy-hop-failed')
  assert.equal(classifyMessage('跳板「堡垒」不允许转发到 10.0.0.5:22：在跳板上放开 AllowTcpForwarding'), 'proxy-hop-denied')
  assert.equal(classifyMessage('跳板链路形成环或过长（上限 3 跳）：请把其中一条线路改为直连'), 'proxy-hop-loop')
  assert.equal(classifyMessage('这条线路的跳板设备已不可用（线路「线路r1」）：请重新选择跳板'), 'proxy-jump-missing')
  // … and the hop rules stay narrow: ordinary shell output is not a hop error.
  assert.notEqual(classifyMessage('jump to line 12 failed'), 'proxy-hop-failed')
  assert.notEqual(classifyMessage('proxy jumped over the fence'), 'proxy-hop-failed')
})

// ── end to end on loopback: the channel really is the socket ───────────────

const SSH_KEY = ssh2.utils.generateKeyPairSync('ed25519')

/**
 * The smallest fake sshd that can be both a jump and a target: password auth,
 * `exec` answering `ok`, and (when `forward` is on) `tcpip` piped to a real
 * local socket. Loopback only — no real machine, no credentials from disk.
 */
async function startFakeSshd(t, { forward = false } = {}) {
  const state = { tcpip: [], execs: [], clients: new Set() }
  const server = new ssh2.Server({ hostKeys: [SSH_KEY.private] }, (client) => {
    state.clients.add(client)
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.password === 'e2e-pass') ctx.accept()
      else ctx.reject(['password'])
    })
    client.on('session', (acceptSession) => {
      const session = acceptSession()
      session.on('exec', (acceptExec, rejectExec, info) => {
        const command = String(info?.command || '')
        state.execs.push(command)
        const stream = acceptExec()
        stream.write('ok')
        stream.exit(0)
        stream.end()
      })
    })
    if (!forward) return
    client.on('tcpip', (accept, reject, info) => {
      state.tcpip.push({ destIP: String(info.destIP || ''), destPort: Number(info.destPort) || 0 })
      const channel = accept()
      const socket = net.connect({ host: String(info.destIP || '127.0.0.1'), port: Number(info.destPort) || 0 })
      socket.once('error', () => channel.destroy())
      socket.once('connect', () => {
        socket.pipe(channel)
        channel.pipe(socket)
      })
    })
    client.on('close', () => state.clients.delete(client))
  })
  await new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', fail)
      done()
    })
  })
  const close = async () => {
    for (const client of state.clients) {
      try { client.end() } catch { /* ignore */ }
    }
    await new Promise((done) => server.close(() => done()))
  }
  t.after(close)
  return { port: server.address().port, state, close }
}

test('a real handshake through a real jump proves the channel is the target socket', async (t) => {
  const jump = await startFakeSshd(t, { forward: true })
  const target = await startFakeSshd(t)
  const jumpHost = jumpDevice('host_jump', {
    host: '127.0.0.1',
    port: jump.port,
    username: 'e2e',
    auth: { kind: 'password', password: 'e2e-pass' },
    hostKeyMode: 'off'
  })
  const { pool } = makePool(t, { resolveDevice: (id) => (id === 'host_jump' ? jumpHost : null) })
  const host = device('host_t', [route('r1', {
    host: '127.0.0.1',
    port: target.port,
    username: 'e2e',
    via: { deviceId: 'host_jump' }
  })], {
    host: '127.0.0.1',
    port: target.port,
    username: 'e2e',
    auth: { kind: 'password', password: 'e2e-pass' },
    hostKeyMode: 'off'
  })

  const first = await pool.exec(host, 'printf ok', { connectTimeoutMs: 5000, timeoutMs: 8000 })
  assert.equal(first.stdout, 'ok', 'the command ran on the target, through the jump')
  assert.deepEqual(jump.state.tcpip, [{ destIP: '127.0.0.1', destPort: target.port }])
  assert.ok(target.state.execs.some((command) => /printf ok/u.test(command)))
  assert.equal(jump.state.execs.length, 0, 'the jump only forwarded; it ran nothing itself')

  // The pooled target connection is reused, so the jump opens no second channel.
  const second = await pool.exec(host, 'printf ok', { connectTimeoutMs: 5000, timeoutMs: 8000 })
  assert.equal(second.stdout, 'ok')
  assert.equal(jump.state.tcpip.length, 1)

  // The jump going away breaks the line. The pool does not auto-reconnect and
  // does not pretend the target is fine: it rebuilds the chain and names the hop.
  await jump.close()
  await sleep(150)
  await assert.rejects(
    pool.exec(host, 'printf ok', { connectTimeoutMs: 2000, timeoutMs: 4000 }),
    (error) => {
      assert.equal(error.code, 'proxy-hop-failed')
      assert.equal(error.hop, 'jump')
      assert.equal(error.hopDevice.id, 'host_jump')
      assert.match(error.message, /跳板/u)
      return true
    }
  )
})