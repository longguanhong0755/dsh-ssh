// 0.6.0 W2 / B-27 gap 1: a host-key check that refuses a key must hand the
// presented fingerprint back to the caller.
//
// Before this, `hostVerifier` only wrote `expected X, got Y` to the log, so the
// known-hosts dialog could not show what the host actually presented (verify
// mode was a dead end: "switch the mode, connect once, switch back"). The pool
// now keeps that evidence in memory:
//   * only refusals record it — a matching key, a first-seen accept-new key and
//     `off` never do;
//   * the store stays the source of truth: no fingerprint is written here and
//     no known_hosts file changes because of the evidence;
//   * it is bounded (HOST_KEY_EVIDENCE_LIMIT) and dropped on success, confirm,
//     forget and dispose;
//   * `hostKeyMode` semantics are untouched.
//
// The read-only `/ssh-remote/known-hosts/pending` route is the consumption
// entry; it reports evidence and never trusts, drops or writes a key.

import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HOST_KEY_EVIDENCE_LIMIT, SSHPool } from '../lib/ssh.js'
import {
  buildPendingHostKeyReport,
  registerKnownHostsRoutes
} from '../lib/routes/known-hosts.js'

const ISO = '2026-01-01T00:00:00.000Z'

// ── fixtures ───────────────────────────────────────────────────────────────

function poolWith(knownHosts = {}) {
  const saved = []
  const pool = new SSHPool({
    knownHostsPath: join(tmpdir(), 'dsh-ssh-remote-test', 'known_hosts.json'),
    saveKnownHosts: async (data) => { saved.push(JSON.parse(JSON.stringify(data))) }
  })
  pool.knownHosts = knownHosts
  return { pool, saved }
}

/** A saved device (or one line of it) as `hostVerifier` receives it. */
function device(overrides = {}) {
  return {
    id: 'h1',
    host: 'a.example',
    port: 22,
    hostKeyMode: 'verify',
    ...overrides
  }
}

function assertIso(value) {
  assert.equal(typeof value, 'string')
  assert.equal(Number.isNaN(Date.parse(value)), false, `"${value}" is not a real ISO timestamp`)
}

function routeHarness() {
  const routes = new Map()
  return { routes, route: (path, handler) => routes.set(path, handler) }
}

function getRequest() {
  return {
    method: 'GET',
    url: '/',
    async *[Symbol.asyncIterator]() {}
  }
}

function postRequest() {
  return {
    method: 'POST',
    url: '/',
    async *[Symbol.asyncIterator]() {}
  }
}

function responseSink() {
  const out = { status: 0, body: null }
  return {
    out,
    res: {
      set statusCode(value) { out.status = value },
      get statusCode() { return out.status },
      setHeader() {},
      end(text) { out.body = JSON.parse(text) }
    }
  }
}

async function call(routes, path, req) {
  const { out, res } = responseSink()
  await routes.get(path)(req, res)
  return out
}

function savedHost(overrides = {}) {
  return {
    id: 'h1',
    kind: 'ssh',
    name: '构建机',
    host: 'a.example',
    port: 22,
    username: 'root',
    hostKeyMode: 'accept-new',
    routes: [{ id: 'r1', name: '默认', host: 'a.example', port: 22, username: 'root' }],
    activeRouteId: 'r1',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides
  }
}

function fakeStore(hosts = []) {
  const store = {
    hosts: [...hosts],
    saves: 0,
    async save() { store.saves += 1 }
  }
  return store
}

// ── (a) a refusal reports the fingerprint the host presented ───────────────

test('verify refuses an unknown key and reports the fingerprint it presented', () => {
  const { pool, saved } = poolWith()
  const host = device()
  const verify = pool.hostVerifier(host)
  assert.ok(verify, 'verify mode always checks the key')
  assert.throws(
    () => verify('SHA256:new'),
    /is not known; connect once with accept-new first/u,
    'the refusal itself keeps the old message and behaviour'
  )

  const evidence = pool.hostKeyMismatch(host)
  assert.equal(evidence.expected, '', 'nothing was recorded for this address before')
  assert.equal(evidence.presented, 'SHA256:new', 'the refused fingerprint is handed back')
  assert.equal(evidence.algorithm, '', 'ssh2 reports the key type only after a completed handshake')
  assertIso(evidence.at)

  // A copy: reading the evidence must not let a caller edit it.
  evidence.presented = 'tampered'
  assert.equal(pool.hostKeyMismatch(host).presented, 'SHA256:new')

  // The same evidence is reachable by address alone (the known-hosts row key).
  assert.equal(pool.hostKeyMismatch({ host: 'a.example', port: 22 }).presented, 'SHA256:new')
  // Nothing was trusted, recorded or written: the store stays the truth.
  assert.equal(pool.knownHosts['a.example:22'], undefined)
  assert.equal(saved.length, 0)
})

test('verify refuses a changed key and reports both sides of the comparison', () => {
  const old = { algo: 'ssh-ed25519', fingerprint: 'SHA256:old', firstSeen: ISO, lastSeen: ISO }
  const { pool, saved } = poolWith({ 'a.example:22': { ...old } })
  const host = device()

  assert.equal(pool.hostVerifier(host)('SHA256:new'), false)

  const evidence = pool.hostKeyMismatch(host)
  assert.equal(evidence.expected, 'SHA256:old', 'the stored fingerprint is the expected side')
  assert.equal(evidence.presented, 'SHA256:new', 'the presented fingerprint is the new side')
  assertIso(evidence.at)
  assert.deepEqual(
    Object.keys(evidence).sort(),
    ['algorithm', 'at', 'expected', 'presented'],
    'the dialog shape is exactly what the task declares'
  )
  // Evidence is not a trust decision: the stored key is untouched and unpersisted.
  assert.deepEqual(pool.knownHosts['a.example:22'], old)
  assert.equal(saved.length, 0)
})

test('evidence follows the device id even when its line address differs', () => {
  const { pool } = poolWith()
  const line = device({ id: 'h1', host: 'edge.example', port: 2222 })
  assert.throws(() => pool.hostVerifier(line)('SHA256:line'), /is not known/u)

  const evidence = pool.hostKeyMismatch({ id: 'h1', host: 'a.example', port: 22 })
  assert.equal(evidence.presented, 'SHA256:line', 'a device record finds evidence recorded for its line')
  const rows = pool.hostKeyMismatches()
  assert.equal(rows.length, 1)
  assert.deepEqual(
    { hostKey: rows[0].hostKey, host: rows[0].host, port: rows[0].port, deviceId: rows[0].deviceId },
    { hostKey: 'edge.example:2222', host: 'edge.example', port: 2222, deviceId: 'h1' }
  )
})

// ── (b) a matching key clears the pending refusal ──────────────────────────

test('a matching key is a successful handshake and clears the pending refusal', () => {
  const { pool } = poolWith({ 'a.example:22': { fingerprint: 'SHA256:old', firstSeen: ISO, lastSeen: ISO } })
  const host = device()
  assert.equal(pool.hostVerifier(host)('SHA256:new'), false)
  assert.ok(pool.hostKeyMismatch(host), 'the refusal parked evidence')

  assert.equal(pool.hostVerifier(host)('SHA256:old'), true)
  assert.equal(pool.hostKeyMismatch(host), null, 'success drops it')
  assert.deepEqual(pool.hostKeyMismatches(), [])
})

test('forgetting the key also drops its pending evidence', async () => {
  const { pool } = poolWith({ 'a.example:22': { fingerprint: 'SHA256:old' } })
  const host = device()
  assert.equal(pool.hostVerifier(host)('SHA256:new'), false)
  assert.ok(pool.hostKeyMismatch(host))

  assert.equal(await pool.forgetHostKey(host), true)
  assert.equal(pool.hostKeyMismatch(host), null, 'a forgotten record has nothing left to compare against')
})

test('disposing the pool drops every pending refusal', () => {
  const { pool } = poolWith()
  assert.throws(() => pool.hostVerifier(device())('SHA256:x'), /is not known/u)
  assert.ok(pool.hostKeyMismatch(device()))
  pool.dispose()
  assert.equal(pool.hostKeyMismatch(device()), null)
  assert.deepEqual(pool.hostKeyMismatches(), [])
})

// ── (c) + (d) modes that accept do not leave evidence ──────────────────────

test('accept-new first trust records the key and leaves no pending refusal', () => {
  const { pool, saved } = poolWith()
  const host = device({ hostKeyMode: 'accept-new' })

  assert.equal(pool.hostVerifier(host)('SHA256:first'), true)
  assert.equal(pool.hostKeyMismatch(host), null)
  assert.deepEqual(pool.hostKeyMismatches(), [])
  // TOFU itself is unchanged: parked until the handshake names the algorithm.
  assert.equal(pool.knownHosts['a.example:22'].fingerprint, 'SHA256:first')
  assert.equal(saved.length, 0)
})

test('off never checks a key and never records evidence', () => {
  const { pool } = poolWith({ 'a.example:22': { fingerprint: 'SHA256:old' } })
  assert.equal(pool.hostVerifier(device({ hostKeyMode: 'off' })), undefined, 'off installs no verifier')
  delete pool.knownHosts['a.example:22']
  assert.equal(pool.hostVerifier(device({ hostKeyMode: 'off' })), undefined)
  assert.equal(pool.hostKeyMismatch({ host: 'a.example', port: 22 }), null)
  assert.deepEqual(pool.hostKeyMismatches(), [])
})

test('off does not erase the refusal a strict device on the same address is holding', () => {
  const { pool } = poolWith({ 'a.example:22': { fingerprint: 'SHA256:old' } })
  assert.equal(pool.hostVerifier(device())('SHA256:new'), false)
  const evidence = pool.hostKeyMismatch(device())
  assert.ok(evidence)

  // `off` installs no verifier: that connection is not a host-key success, so
  // it must not make the strict device forget what the host presented.
  assert.equal(pool.hostVerifier(device({ id: 'h2', hostKeyMode: 'off' })), undefined)
  assert.deepEqual(pool.hostKeyMismatch(device()), evidence)
})

// ── (e) the evidence stays bounded ─────────────────────────────────────────

test('many refusals stay bounded and keep the newest addresses', () => {
  const { pool } = poolWith()
  for (let index = 0; index < HOST_KEY_EVIDENCE_LIMIT + 5; index += 1) {
    const host = device({ host: `h${index}.example`, id: `dev-${index}` })
    assert.throws(() => pool.hostVerifier(host)('SHA256:x'), /is not known/u)
  }
  assert.equal(pool.hostKeyEvidence.size, HOST_KEY_EVIDENCE_LIMIT, 'memory-only evidence has a hard cap')
  const rows = pool.hostKeyMismatches()
  assert.equal(rows.length, HOST_KEY_EVIDENCE_LIMIT)
  assert.equal(pool.hostKeyMismatch({ host: 'h0.example', port: 22 }), null, 'oldest evidence is dropped')
  assert.equal(
    pool.hostKeyMismatch({ host: `h${HOST_KEY_EVIDENCE_LIMIT + 4}.example`, port: 22 }).presented,
    'SHA256:x',
    'the newest refusal is kept'
  )
})

// ── the read-only pending route (consumption entry) ────────────────────────

test('GET /known-hosts/pending reports refused fingerprints with the devices behind the address', async () => {
  const store = fakeStore([savedHost()])
  const knownHosts = { 'a.example:22': { fingerprint: 'SHA256:old', firstSeen: ISO } }
  const pool = {
    knownHosts,
    forgotten: 0,
    async forgetHostKey() { pool.forgotten += 1; return false },
    hostKeyMismatches() {
      return [{
        hostKey: 'a.example:22',
        host: 'a.example',
        port: 22,
        deviceId: 'h1',
        expected: 'SHA256:old',
        presented: 'SHA256:new',
        algorithm: '',
        at: ISO
      }]
    }
  }
  const harness = routeHarness()
  registerKnownHostsRoutes({ route: harness.route, store, pool, log: () => {} })

  const out = await call(harness.routes, '/ssh-remote/known-hosts/pending', getRequest())
  assert.equal(out.status, 200)
  assert.deepEqual(out.body, {
    ok: true,
    entries: [{
      hostKey: 'a.example:22',
      address: 'a.example:22',
      host: 'a.example',
      port: 22,
      expected: 'SHA256:old',
      presented: 'SHA256:new',
      algorithm: '',
      at: ISO,
      hosts: [{ id: 'h1', name: '构建机' }]
    }]
  })
  // Read-only: the route reports, it never forgets, writes or saves anything.
  assert.equal(pool.forgotten, 0)
  assert.equal(store.saves, 0)
  assert.ok(knownHosts['a.example:22'], 'the pending row does not drop the stored key')

  const wrongMethod = await call(harness.routes, '/ssh-remote/known-hosts/pending', postRequest())
  assert.equal(wrongMethod.status, 405)
})

test('pending rows are sorted newest first and keep the existing route reachable', async () => {
  const { pool } = poolWith({ 'a.example:22': { fingerprint: 'SHA256:old' } })
  assert.equal(pool.hostVerifier(device())('SHA256:new'), false)
  assert.throws(
    () => pool.hostVerifier(device({ host: 'b.example', id: 'h2' }))('SHA256:b'),
    /is not known/u
  )
  const rows = pool.hostKeyMismatches()
  assert.equal(rows.length, 2)
  assert.ok(Date.parse(rows[0].at) >= Date.parse(rows[1].at), 'newest refusal first')

  const report = buildPendingHostKeyReport({ store: fakeStore([]), pool })
  assert.equal(report.entries.length, 2)
  assert.equal(report.entries[0].host, rows[0].host)
  assert.equal(report.entries[0].address, rows[0].hostKey)
  assert.deepEqual(report.entries[0].hosts, [], 'an address with no saved device still reports the evidence')

  const harness = routeHarness()
  registerKnownHostsRoutes({ route: harness.route, store: fakeStore([]), pool, log: () => {} })
  const known = await call(harness.routes, '/ssh-remote/known-hosts', getRequest())
  assert.equal(known.status, 200, 'the recorded-keys route keeps answering')
})

test('a transport that cannot report evidence answers an empty list instead of failing', async () => {
  const harness = routeHarness()
  registerKnownHostsRoutes({
    route: harness.route,
    store: fakeStore([]),
    // The older shape the other known-hosts tests use: no hostKeyMismatches().
    pool: { knownHosts: {}, async forgetHostKey() { return false } },
    log: () => {}
  })
  const out = await call(harness.routes, '/ssh-remote/known-hosts/pending', getRequest())
  assert.equal(out.status, 200)
  assert.deepEqual(out.body, { ok: true, entries: [] })
})