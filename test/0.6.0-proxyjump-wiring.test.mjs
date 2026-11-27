// 0.6.0 W3a-3 / B-02 production wiring: the ProxyJump transport built in
// task-87 is only half a feature until the integration layer hands it a way to
// turn `route.via.deviceId` into a device record. Without `resolveDevice` every
// line that names a jump fails as `proxy-jump-missing` (a deliberate refusal,
// not a crash) and B-02 is never closed in production.
//
// Two layers of proof, same shape as 0.6.0-secrets-wiring:
//   1. behaviour — a Map-backed fake store is used exactly the way lib/index.js
//      uses the real one (`(id) => store.host(id)`): the resolver returns the
//      raw record for a saved device, null for an unknown one, and a line with
//      `via` connects through the jump instead of reporting `proxy-jump-missing`;
//   2. wiring (source-level) — lib/index.js constructs SSHPool with that exact
//      resolver, and the arguments around it are untouched.
//
// Everything runs on fakes: no store file, no socket, no real machine.

import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SSHPool } from '../lib/ssh.js'

const here = dirname(fileURLToPath(import.meta.url))
const INDEX = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8')

/**
 * The exact expression lib/index.js must inject, written once here so the
 * behaviour tests below exercise the production shape and not a lookalike.
 */
const productionResolver = (store) => (id) => store.host(id)

/**
 * A RemoteStore-lookalike with the only surface the transport is allowed to
 * use: `host(id)` -> raw device record or null. `calls` records every lookup so
 * a test can prove a direct line never asks the store.
 */
function fakeStore(devices = {}, { onHost = null } = {}) {
  const calls = []
  return {
    calls,
    root: join(tmpdir(), `dsh-ssh-wiring-store-${randomUUID()}`),
    secretStore: null,
    host(id) {
      calls.push(String(id))
      if (onHost) onHost(id)
      // Same contract as RemoteStore.host: an unknown id is null, not a throw.
      return devices[String(id)] || null
    }
  }
}

function makePool(t, options = {}) {
  const pool = new SSHPool({
    knownHostsPath: join(tmpdir(), `dsh-ssh-proxyjump-wiring-${randomUUID()}.json`),
    saveKnownHosts: async () => {},
    log: () => {},
    ...options
  })
  t.after(() => pool.dispose())
  return pool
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
    kind: 'ssh',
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

/** The jump device record a saved device really looks like (kind/auth/routes). */
function jumpDevice(id = 'host_jump', overrides = {}) {
  return {
    id,
    kind: 'ssh',
    name: `堡垒${id}`,
    host: 'jump.example.com',
    port: 22,
    username: 'bob',
    auth: { kind: 'password', password: 'jump-secret' },
    hostKeyMode: 'accept-new',
    activeRouteId: '',
    routes: [],
    forwards: [],
    ...overrides
  }
}

function fakeChannel(tag = 'channel') {
  return { tag, destroyed: false, destroy() { this.destroyed = true } }
}

/**
 * Same scaffolding as 0.6.0-proxyjump-transport: replace only the handshake, so
 * the jump-resolution and cascade logic stays the real code while no socket is
 * ever opened. The pool entry is written the way the real method writes it.
 */
function scriptConnections(pool, plan) {
  const calls = []
  pool.connectOnce = async (target, key, where, options = {}) => {
    calls.push({ target, key, where, options })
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

// ---------------------------------------------------------------------------
// behaviour: the resolver the integration layer injects
// ---------------------------------------------------------------------------

test('the injected resolver returns the raw saved record for a live ssh device', () => {
  const jump = jumpDevice()
  const store = fakeStore({ host_jump: jump })
  const resolveDevice = productionResolver(store)

  const deviceRecord = resolveDevice('host_jump')
  // Identity, not a copy: the transport works with the saved record itself
  // (kind/auth/routes), so a projection of `{id, name}` would be a silent bug.
  assert.equal(deviceRecord, jump)
  assert.equal(deviceRecord.kind, 'ssh')
  assert.deepEqual(deviceRecord.auth, { kind: 'password', password: 'jump-secret' })
  assert.deepEqual(deviceRecord.routes, [])
  assert.deepEqual(store.calls, ['host_jump'], 'the id from route.via goes to the store verbatim')
})

test('an id that is not a saved device resolves to null instead of throwing', () => {
  const devices = { host_jump: jumpDevice() }
  const store = fakeStore(devices)
  const resolveDevice = productionResolver(store)

  for (const id of ['host_gone', '', 'host_jump ']) {
    let value = 'unset'
    assert.doesNotThrow(() => { value = resolveDevice(id) }, `unknown id ${JSON.stringify(id)} must not throw`)
    assert.equal(value, null, `unknown id ${JSON.stringify(id)} must be null`)
  }

  // The real delete path: the record leaves the store, the resolver says null.
  delete devices.host_jump
  assert.equal(resolveDevice('host_jump'), null)
  assert.deepEqual(store.calls, ['host_gone', '', 'host_jump ', 'host_jump'], 'every call reached the store')
})

test('a store that cannot answer still becomes proxy-jump-missing, not a crash', async (t) => {
  // e.g. a store whose state is broken right after a failed load: the resolver
  // must not turn a store bug into an unhandled rejection on the connect path.
  const broken = { host() { throw new Error('state.json unreadable') } }
  const pool = makePool(t, { resolveDevice: productionResolver(broken) })
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const calls = scriptConnections(pool, {})

  const error = await pool.client(host).then(
    () => assert.fail('a line that cannot resolve its jump must fail'),
    (failure) => failure
  )
  assert.equal(error.code, 'proxy-jump-missing')
  assert.equal(error.retryable, false)
  assert.equal(calls.length, 0, 'nothing was connected while the jump was unresolved')
})

test('a line with via now connects through the jump instead of proxy-jump-missing', async (t) => {
  const jump = jumpDevice()
  const store = fakeStore({ host_jump: jump })
  const pool = makePool(t, { resolveDevice: productionResolver(store) })
  const host = device('host_t', [route('r1', { host: '10.0.0.5', via: { deviceId: 'host_jump' } })])
  const channel = fakeChannel()
  const forwarded = []
  const calls = scriptConnections(pool, {
    host_jump: () => ({
      forwardOut(srcIP, srcPort, dstHost, dstPort, callback) {
        forwarded.push({ dstHost, dstPort })
        callback(null, channel)
      }
    }),
    'host_t#r1': () => ({ tag: 'target' })
  })

  const client = await pool.client(host)
  assert.equal(client.tag, 'target', 'the target handshake ran on the forwarded channel')

  // The jump id came from `route.via`, went through the store, and the jump was
  // connected as a device in its own right before the target.
  assert.deepEqual(store.calls, ['host_jump'])
  assert.deepEqual(calls.map((call) => call.key), ['host_jump', 'host_t#r1'])
  assert.deepEqual(forwarded, [{ dstHost: '10.0.0.5', dstPort: 22 }])
  assert.equal(calls[1].options.sock, channel)

  const entry = pool.entries.get('host_t#r1')
  assert.equal(entry.via.deviceId, 'host_jump')
  assert.deepEqual(entry.viaKeys, ['host_jump'])
  assert.deepEqual(pool.dependentsOf('host_jump').map((row) => row.key), ['host_t#r1'])
})

test('without the wiring the same line still fails: that is the B-02 gap', async (t) => {
  // The store exists and could answer, but the pool was constructed without the
  // resolver — exactly the production state before this task. Pinned so the fix
  // cannot silently regress into "the transport test passes, production does not".
  const store = fakeStore({ host_jump: jumpDevice() })
  const pool = makePool(t, {})
  const host = device('host_t', [route('r1', { via: { deviceId: 'host_jump' } })])
  const calls = scriptConnections(pool, {})

  const error = await pool.client(host).then(
    () => assert.fail('an unwired pool cannot build a jump chain'),
    (failure) => failure
  )
  assert.equal(error.code, 'proxy-jump-missing')
  assert.equal(calls.length, 0)
  assert.deepEqual(store.calls, [], 'an unwired pool never reaches the store')
})

test('a direct line never asks the store for a jump', async (t) => {
  const store = fakeStore({ host_jump: jumpDevice() })
  const pool = makePool(t, { resolveDevice: productionResolver(store) })
  const host = device('host_p', [route('r1')])
  const calls = scriptConnections(pool, { 'host_p#r1': () => ({ tag: 'plain' }) })

  const client = await pool.client(host)
  assert.equal(client.tag, 'plain')
  assert.equal(calls.length, 1)
  assert.deepEqual(store.calls, [], 'design §9: a direct line pays no lookup for a feature it does not use')
})

// ---------------------------------------------------------------------------
// wiring: lib/index.js must hand the one SSHPool a store-backed resolver
// ---------------------------------------------------------------------------

/**
 * Return the source text of every `new <Name>({ ... })` object-literal argument
 * in `source`, brace-balanced and string/comment aware.
 */
function constructorArgs(source, name) {
  const blocks = []
  const needle = `new ${name}(`
  let from = 0
  while (true) {
    const start = source.indexOf(needle, from)
    if (start === -1) break
    let i = source.indexOf('{', start)
    assert.notEqual(i, -1, `${needle} must take an object literal`)
    let depth = 0
    let quote = ''
    for (; i < source.length; i += 1) {
      const ch = source[i]
      if (quote) {
        if (ch === '\\') i += 1
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '/' && source[i + 1] === '/') {
        const nl = source.indexOf('\n', i)
        i = nl === -1 ? source.length : nl
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) { i += 1; break }
      }
    }
    blocks.push(source.slice(start, i))
    from = start + needle.length
  }
  return blocks
}

test('lib/index.js constructs SSHPool with resolveDevice: (id) => store.host(id)', () => {
  const occurrences = INDEX.match(/new SSHPool\(/gu) || []
  const blocks = constructorArgs(INDEX, 'SSHPool')
  assert.ok(occurrences.length >= 1, 'lib/index.js must construct an SSHPool')
  assert.equal(blocks.length, occurrences.length, 'every `new SSHPool(` must take an object literal')

  // Guard against a second, unwired construction sneaking in later: every
  // SSHPool block must carry the resolver, not just the first one.
  for (const block of blocks) {
    assert.match(
      block,
      /\bresolveDevice:\s*\(id\)\s*=>\s*store\.host\(id\),/u,
      'SSHPool must be constructed with `resolveDevice: (id) => store.host(id)` so B-02 runs in production'
    )
    // The lookup is a synchronous store read behind an async transport call;
    // an `async` wrapper here would only hide a store that started returning
    // promises, and the transport already awaits the result.
    assert.doesNotMatch(block, /\bresolveDevice:\s*async/u, 'the resolver must stay a plain arrow function')
    assert.doesNotMatch(block, /\bresolveDevice:[^,]*\bawait\b/u, 'no await may be added to the wiring')
  }

  // Order matters: the pool reads the store, so the store must exist first.
  const storeAt = INDEX.indexOf('new RemoteStore(')
  const poolAt = INDEX.indexOf('new SSHPool(')
  assert.ok(storeAt !== -1 && poolAt !== -1 && storeAt < poolAt, 'the store must be constructed before the pool')
})

test('the existing SSHPool constructor arguments are preserved', () => {
  for (const block of constructorArgs(INDEX, 'SSHPool')) {
    for (const expected of ['knownHostsPath', 'log', 'onRouteChanged']) {
      assert.match(block, new RegExp(`\\b${expected}\\b`, 'u'), `existing argument \`${expected}\` must stay`)
    }
    assert.match(block, /\bsecrets:\s*store\.secretStore\b/u, 'the B-24 credentials wiring must stay')
    assert.match(block, /saveKnownHosts:\s*async \(value\) =>/u, 'the saveKnownHosts callback must stay')
    // resolveDevice must be a plain constructor field, not a post-construction
    // assignment: the transport reads it in its constructor.
    assert.doesNotMatch(block, /sshPool\.resolveDevice\s*=/u)
  }
  assert.doesNotMatch(INDEX, /\.resolveDevice\s*=/u, 'resolveDevice must be passed to the constructor, not patched on later')
})