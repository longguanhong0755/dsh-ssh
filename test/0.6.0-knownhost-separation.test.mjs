// 0.6.0 W2 / B-27: confirming a host key is never a credential step.
//
// Guards the separation between "trust this fingerprint" and "sign in":
//   * the confirm route decides only from the device's `hostKeyMode`
//     (accept-new / verify / off) and never writes `hosts[].auth`;
//   * a confirm request that carries a password/passphrase/auth is rejected
//     before anything is read or written;
//   * the fingerprint layer in the client has no password input and says so;
//   * the existing codes `known-host-not-found` / `remote-host-key-changed` are
//     reused, and the 0.5.0 C.4 entry shape is untouched.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildKnownHostsReport,
  credentialFieldsIn,
  handleKnownHostsConfirm,
  hostKeyConfirmPlan,
  hostKeyModeOf,
  registerKnownHostsRoutes
} from '../lib/routes/known-hosts.js'
import { ERROR_CATALOG } from '../lib/errors.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const KNOWN_HOSTS_CLIENT = readFileSync(join(REPO, 'lib', 'client', '57-known-hosts.js'), 'utf8')
const KNOWN_HOSTS_ROUTE = readFileSync(join(REPO, 'lib', 'routes', 'known-hosts.js'), 'utf8')

const ISO = '2026-01-01T00:00:00.000Z'

// ── fixtures ───────────────────────────────────────────────────────────────

function routeHarness() {
  const routes = new Map()
  return { routes, route: (path, handler) => routes.set(path, handler) }
}

function postRequest(body) {
  return {
    method: 'POST',
    url: '/',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body), 'utf8')
    }
  }
}

function getRequest() {
  return {
    method: 'GET',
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
  const host = String(overrides.host || 'a.example')
  const port = Number(overrides.port) || 22
  return {
    id: 'h1',
    kind: 'ssh',
    name: '构建机',
    host,
    port,
    username: 'root',
    auth: { kind: 'key', privateKeyPath: '~/.ssh/id_ed25519' },
    defaultPath: '~',
    hostKeyMode: 'accept-new',
    routes: [{ id: 'r1', name: '默认', host, port, username: 'root' }],
    activeRouteId: 'r1',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides
  }
}

/** In-memory mirror of the store API the route may touch (host/save only). */
function fakeStore(hosts = []) {
  const store = {
    hosts: [...hosts],
    saves: 0,
    host(id) {
      return store.hosts.find((row) => row.id === id) || null
    },
    async save() {
      store.saves += 1
    }
  }
  return store
}

function fakePool({ knownHosts = {}, forgetError = null } = {}) {
  const forgotten = []
  const closed = []
  return {
    knownHosts,
    forgotten,
    closed,
    async forgetHostKey(host) {
      forgotten.push(host)
      if (forgetError) throw forgetError
      const key = `${host.host}:${host.port || 22}`
      if (!knownHosts[key]) return false
      delete knownHosts[key]
      return true
    },
    closeHost(hostId) {
      closed.push(hostId)
    }
  }
}

function harnessWith({ knownHosts = {}, hosts = [], forgetError = null } = {}) {
  const store = fakeStore(hosts)
  const pool = fakePool({ knownHosts, forgetError })
  const harness = routeHarness()
  registerKnownHostsRoutes({ route: harness.route, store, pool, log: () => {} })
  return { store, pool, routes: harness.routes, knownHosts }
}

// ── mode semantics ─────────────────────────────────────────────────────────

test('hostKeyModeOf keeps the three store modes and defaults anything else to accept-new', () => {
  assert.equal(hostKeyModeOf({ hostKeyMode: 'accept-new' }), 'accept-new')
  assert.equal(hostKeyModeOf({ hostKeyMode: 'verify' }), 'verify')
  assert.equal(hostKeyModeOf({ hostKeyMode: 'off' }), 'off')
  assert.equal(hostKeyModeOf({ hostKeyMode: '' }), 'accept-new')
  assert.equal(hostKeyModeOf({}), 'accept-new')
  assert.equal(hostKeyModeOf(null), 'accept-new')
})

test('accept-new: confirmation drops the stale record so the next connection learns the key', async () => {
  const knownHosts = { 'a.example:22': { fingerprint: 'SHA256:old', firstSeen: ISO } }
  const { store, pool, routes, knownHosts: keys } = harnessWith({
    knownHosts,
    hosts: [savedHost()]
  })
  const before = JSON.parse(JSON.stringify(store.hosts))

  const out = await call(routes, '/ssh-remote/known-hosts/confirm', postRequest({ hostKey: 'a.example:22' }))
  assert.equal(out.status, 200)
  assert.deepEqual(out.body, {
    ok: true,
    hostKey: 'a.example:22',
    mode: 'accept-new',
    applyOn: 'next-connect',
    recorded: false,
    forgotten: true,
    affectedHosts: ['h1']
  })
  assert.equal(keys['a.example:22'], undefined, 'the stale fingerprint is gone, so the next connect re-learns it')
  assert.deepEqual(pool.forgotten, [{ host: 'a.example', port: 22 }])
  assert.deepEqual(pool.closed, ['h1'], 'the pooled connection is dropped so the next attempt really re-handshakes')

  // The whole point of B-27: confirming never touches the device record.
  assert.equal(store.saves, 0, 'the confirm step does not save the store')
  assert.deepEqual(store.hosts, before, 'hosts[] is byte-identical: no auth.password/passphrase written')
  assert.equal(out.body.recorded, false, 'the route never writes a fingerprint itself')
})

test('verify: a confirmation never silently trusts a new key and writes nothing', async () => {
  const knownHosts = { 'a.example:22': { fingerprint: 'SHA256:old', firstSeen: ISO } }
  const { routes, knownHosts: keys } = harnessWith({
    knownHosts,
    hosts: [savedHost({ hostKeyMode: 'verify' })]
  })

  const out = await call(routes, '/ssh-remote/known-hosts/confirm', postRequest({ hostKey: 'a.example:22' }))
  assert.equal(out.status, 200)
  assert.equal(out.body.ok, true)
  assert.equal(out.body.mode, 'verify')
  assert.equal(out.body.applyOn, 'never')
  assert.equal(out.body.forgotten, false)
  assert.ok(keys['a.example:22'], 'strict checking keeps the record it had')
})

test('off: the device checks no host keys, so confirmation records nothing', async () => {
  const knownHosts = { 'a.example:22': { fingerprint: 'SHA256:old', firstSeen: ISO } }
  const { pool, routes, knownHosts: keys } = harnessWith({
    knownHosts,
    hosts: [savedHost({ hostKeyMode: 'off' })]
  })

  const out = await call(routes, '/ssh-remote/known-hosts/confirm', postRequest({ hostKey: 'a.example:22' }))
  assert.equal(out.status, 200)
  assert.equal(out.body.mode, 'off')
  assert.equal(out.body.applyOn, 'never')
  assert.equal(out.body.forgotten, false)
  assert.ok(keys['a.example:22'])
  assert.deepEqual(pool.forgotten, [], 'nothing is forgotten for a device that does not check keys')
})

test('shared address: the strictest mode wins, so a strict device is never weakened', () => {
  const store = fakeStore([
    savedHost({ id: 'h1', hostKeyMode: 'accept-new' }),
    savedHost({ id: 'h2', hostKeyMode: 'verify', name: '严格设备' })
  ])
  const plan = hostKeyConfirmPlan(store, 'a.example', 22)
  assert.equal(plan.mode, 'verify')
  assert.equal(plan.forget, false)
  assert.equal(plan.applyOn, 'never')
  assert.deepEqual(plan.affectedHosts, ['h1', 'h2'])
  assert.deepEqual(plan.devices.map((row) => row.mode), ['accept-new', 'verify'])
})

// ── credential separation ──────────────────────────────────────────────────

test('a confirm request that carries a credential is rejected before anything is touched', async () => {
  const knownHosts = { 'a.example:22': { fingerprint: 'SHA256:old', firstSeen: ISO } }
  const { store, pool, routes, knownHosts: keys } = harnessWith({
    knownHosts,
    hosts: [savedHost()]
  })
  const before = JSON.parse(JSON.stringify(store.hosts))

  for (const body of [
    { hostKey: 'a.example:22', password: 'hunter2' },
    { hostKey: 'a.example:22', passphrase: 'pp' },
    { hostKey: 'a.example:22', auth: { kind: 'password', password: 'hunter2' } },
    { hostKey: 'a.example:22', username: 'root' }
  ]) {
    const out = await call(routes, '/ssh-remote/known-hosts/confirm', postRequest(body))
    assert.equal(out.status, 400, `${Object.keys(body).join('+')} must be rejected`)
    assert.equal(out.body.ok, false)
    assert.match(out.body.error, /密码或口令/u)
    assert.equal(out.body.code, undefined, 'no new error code is invented for the guard')
  }

  assert.ok(keys['a.example:22'], 'no fingerprint was dropped')
  assert.deepEqual(pool.forgotten, [], 'the transport was never asked to forget anything')
  assert.deepEqual(pool.closed, [])
  assert.equal(store.saves, 0)
  assert.deepEqual(store.hosts, before, 'the device record keeps its own credential handling')

  // The guard only fires on real values, not on the empty field an edit form may carry.
  assert.deepEqual(credentialFieldsIn({ hostKey: 'a.example:22', password: '', auth: {} }), [])
  assert.deepEqual(credentialFieldsIn({ hostKey: 'a.example:22', password: 'x' }), ['password'])
})

test('unknown keys answer the existing known-host-not-found code, not a new one', async () => {
  const { routes, knownHosts: keys } = harnessWith({
    knownHosts: { 'b.example:22': { fingerprint: 'SHA256:b' } },
    hosts: [savedHost()]
  })

  const out = await call(routes, '/ssh-remote/known-hosts/confirm', postRequest({ hostKey: 'a.example:22' }))
  assert.equal(out.status, 404)
  assert.equal(out.body.ok, false)
  assert.equal(out.body.code, 'known-host-not-found')
  assert.ok(keys['b.example:22'], 'another key is untouched')

  const empty = await call(routes, '/ssh-remote/known-hosts/confirm', postRequest({}))
  assert.equal(empty.status, 400)
  const wrongMethod = await call(routes, '/ssh-remote/known-hosts/confirm', getRequest())
  assert.equal(wrongMethod.status, 405)
})

test('the route reuses existing codes only and keeps their catalog entries', () => {
  const codes = [...KNOWN_HOSTS_ROUTE.matchAll(/code:\s*'([^']+)'/gu)].map((match) => match[1])
  assert.ok(codes.length >= 2, 'the route still answers with coded errors')
  for (const code of new Set(codes)) {
    assert.ok(ERROR_CATALOG[code], `${code} must already exist in lib/errors.js`)
  }
  assert.ok(new Set(codes).has('known-host-not-found'))
  assert.equal(ERROR_CATALOG['known-host-not-found'].retryable, false)
  assert.equal(ERROR_CATALOG['remote-host-key-changed'].retryable, false)
})

test('the confirm handler is reachable through the registered routes', async () => {
  const { routes } = harnessWith({ knownHosts: { 'a.example:22': { fingerprint: 'SHA256:old' } } })
  const { out, res } = responseSink()
  await handleKnownHostsConfirm({ store: fakeStore(), pool: fakePool({ knownHosts: {} }), log: () => {} }, postRequest({}), res)
  assert.equal(out.status, 400)
  assert.ok(routes.has('/ssh-remote/known-hosts/confirm'))
})

// ── client: the fingerprint layer is not a password box ────────────────────

function dictBlock(source, language) {
  const marker = `Object.assign(DICT.${language},`
  const index = source.indexOf(marker)
  assert.ok(index >= 0, `57-known-hosts.js has no DICT.${language} block`)
  const rest = source.slice(index + marker.length)
  const end = rest.indexOf('\n    })')
  return end >= 0 ? rest.slice(0, end) : rest
}

test('the fingerprint layer has no password input and says it is not a password', () => {
  const zh = dictBlock(KNOWN_HOSTS_CLIENT, 'zh')
  const en = dictBlock(KNOWN_HOSTS_CLIENT, 'en')

  // No password control reaches the fingerprint surface.
  assert.doesNotMatch(KNOWN_HOSTS_CLIENT, /PasswordInput/u)
  assert.doesNotMatch(KNOWN_HOSTS_CLIENT, /type:\s*['"]password['"]/u)
  assert.doesNotMatch(KNOWN_HOSTS_CLIENT, /z\.password|z\.passphrase/u)

  // Both languages state the separation explicitly.
  assert.match(zh, /'knownHosts\.note\.notPassword': '[^']*不是密码/u)
  assert.match(zh, /'knownHosts\.confirm\.notPassword': '[^']*不是密码/u)
  assert.match(en, /'knownHosts\.note\.notPassword': '[^']*not a password/iu)
  assert.match(en, /'knownHosts\.confirm\.notPassword': '[^']*not a password/iu)

  // The confirm dialog carries no input primitive at all.
  const dialog = KNOWN_HOSTS_CLIENT.slice(
    KNOWN_HOSTS_CLIENT.indexOf('const openFingerprintConfirm'),
    KNOWN_HOSTS_CLIENT.indexOf('const close = () =>')
  )
  assert.ok(dialog.length > 0, 'the fingerprint confirm dialog exists')
  assert.doesNotMatch(dialog, /h\(Input|PasswordInput|h\(Field/u)
})

test('the client only sends the host key to the confirm route', () => {
  assert.match(
    KNOWN_HOSTS_CLIENT,
    /api\('POST', '\/ssh-remote\/known-hosts\/confirm', \{ hostKey: entry\.hostKey \}\)/u,
    'confirm posts the row key and nothing else'
  )
  const confirmCall = KNOWN_HOSTS_CLIENT.slice(
    KNOWN_HOSTS_CLIENT.indexOf("'/ssh-remote/known-hosts/confirm'") - 40,
    KNOWN_HOSTS_CLIENT.indexOf("'/ssh-remote/known-hosts/confirm'") + 80
  )
  assert.doesNotMatch(confirmCall, /password|passphrase|auth/iu)
  // The delete path stays a separate, explicit action.
  assert.match(KNOWN_HOSTS_CLIENT, /api\('POST', '\/ssh-remote\/known-hosts\/forget', \{ hostKey: entry\.hostKey \}\)/u)
})

test('the mode semantics are named in the copy so the step is not mistaken for a login', () => {
  const zh = dictBlock(KNOWN_HOSTS_CLIENT, 'zh')
  const en = dictBlock(KNOWN_HOSTS_CLIENT, 'en')
  for (const source of [zh, en]) {
    assert.match(source, /'knownHosts\.confirmModeVerify'/u)
    assert.match(source, /'knownHosts\.confirmModeOff'/u)
    assert.match(source, /'knownHosts\.confirm\.modes'/u)
  }
  assert.match(zh, /'knownHosts\.confirmModeVerify': '[^']*严格校验/u)
  assert.match(zh, /'knownHosts\.confirmModeOff': '[^']*关闭了主机密钥校验/u)
  assert.match(zh, /'knownHosts\.confirm\.modes': '[^']*首次信任/u)
  assert.match(en, /'knownHosts\.confirm\.modes': '[^']*strict/iu)
})

// ── untouched 0.5.0 contract ───────────────────────────────────────────────

test('the C.4 entry shape is unchanged by the confirm work', async () => {
  const store = fakeStore([savedHost()])
  const report = await buildKnownHostsReport({
    store,
    pool: fakePool({ knownHosts: { 'a.example:22': { algo: 'ssh-ed25519', fingerprint: 'SHA256:abc', firstSeen: ISO, lastSeen: ISO } } })
  })
  assert.deepEqual(report.entries, [{
    hostKey: 'a.example:22',
    address: 'a.example:22',
    host: 'a.example',
    port: 22,
    algorithm: 'ssh-ed25519',
    fingerprint: 'SHA256:abc',
    firstSeen: ISO,
    lastSeen: ISO,
    hosts: [{ id: 'h1', name: '构建机' }]
  }])
})