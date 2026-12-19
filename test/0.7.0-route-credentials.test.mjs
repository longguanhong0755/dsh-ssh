// 0.7.0 per-route credentials.
//
// One route may carry its own password / key / agent setting instead of
// inheriting the device credentials. This file covers the four layers that
// must agree: the pure route helpers, the store (write / hydrate / cleanup /
// disk strip), the HTTP route wire, and the transport's per-line config.
// The client dialog is checked statically at the end.

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { RemoteStore } from '../lib/store.js'
import { routeSecretId } from '../lib/secrets.js'
import {
  addRoute,
  normalizeNewRoute,
  normalizeRouteAuthInput,
  normalizeRoutePatch,
  removeRoute,
  routeView,
  updateRoute
} from '../lib/ssh-routes.js'
import { publicHost } from '../lib/routes/support.js'
import { createRouteRoutes } from '../lib/routes/route-routes.js'
import { registerHostRoutes } from '../lib/routes/hosts.js'
import { SSHPool } from '../lib/ssh.js'

const PREFIX = '/ssh-remote/hosts/routes'
const DEVICE_PW = 'device-pw-9f2c'
const ROUTE_PW = 'route-pw-7ab1'

// ── helpers ─────────────────────────────────────────────────────────────────

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-route-creds-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

function fakeSecrets({ backend = 'windows', failWrite = false, data = new Map(), calls = [] } = {}) {
  return {
    data,
    calls,
    backend: async () => backend,
    read: async (id) => data.get(id) || null,
    readMany: async (ids) => {
      calls.push(['readMany', ids.slice()])
      return new Map(ids.filter((id) => data.has(id)).map((id) => [id, data.get(id)]))
    },
    write: async (id, value) => {
      calls.push(['write', id])
      if (failWrite || !backend) return false
      data.set(id, value)
      return true
    },
    remove: async (id) => {
      calls.push(['remove', id])
      data.delete(id)
      return true
    }
  }
}

async function makeStore(t, { backend = 'windows', failWrite = false, secretWrites = true } = {}) {
  const home = await makeHome(t)
  const logs = []
  const secrets = fakeSecrets({ backend, failWrite })
  const store = new RemoteStore({
    dshHome: home,
    secrets,
    secretsMode: 'lazy',
    secretWrites,
    log: (level, message) => logs.push(`${level}: ${message}`)
  })
  await store.load()
  return { home, logs, secrets, store }
}

async function addDevice(store) {
  return store.upsertHost({
    id: 'host-1',
    kind: 'ssh',
    name: 'dev-1',
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    auth: { kind: 'password', password: DEVICE_PW, passphrase: '' }
  })
}

function ownRouteInput(password, overrides = {}) {
  return {
    name: '备用',
    host: '10.0.0.6',
    port: 2222,
    username: 'ops',
    priority: 5,
    auth: { kind: 'password', password },
    ...overrides
  }
}

/** Add one own-password route through patchHost, the way the HTTP layer does. */
async function addOwnRoute(store, host, password = ROUTE_PW) {
  const added = addRoute(host.routes, ownRouteInput(password), {
    port: host.port,
    username: host.username,
    activeRouteId: host.activeRouteId
  })
  await store.patchHost(host.id, { routes: added.routes })
  return added.route.id
}

function routeOf(store, hostId, routeId) {
  return store.host(hostId).routes.find((row) => row.id === routeId)
}

async function stateText(home) {
  return readFile(join(home, 'ssh-remote', 'state.json'), 'utf8')
}

async function diskState(home) {
  return JSON.parse(await stateText(home))
}

function makePool(t, options = {}) {
  const logs = []
  const pool = new SSHPool({
    knownHostsPath: join(tmpdir(), `dsh-ssh-route-creds-${process.pid}-${Math.random().toString(36).slice(2)}.json`),
    saveKnownHosts: async () => {},
    log: (level, message) => logs.push(`${level}: ${message}`),
    ...options
  })
  t.after(() => pool.dispose())
  return { pool, logs }
}

function sshRoute(id, overrides = {}) {
  return {
    id,
    name: `线路${id}`,
    host: `${id}.example.com`,
    port: 22,
    username: 'root',
    priority: 0,
    lastOkAt: '',
    lastErrorAt: '',
    failCount: 0,
    source: 'manual',
    sourceAlias: '',
    ...overrides
  }
}

function sshDevice(routes, overrides = {}) {
  return {
    id: 'host-a',
    kind: 'ssh',
    name: '目标机',
    host: routes[0]?.host || 'host-a.example.com',
    port: 22,
    username: 'root',
    auth: { kind: 'password', password: 'device-pw' },
    hostKeyMode: 'off',
    activeRouteId: routes[0]?.id || '',
    routes,
    forwards: [],
    ...overrides
  }
}

async function withAgentSock(value, fn) {
  const saved = process.env.SSH_AUTH_SOCK
  if (value === undefined) delete process.env.SSH_AUTH_SOCK
  else process.env.SSH_AUTH_SOCK = value
  try {
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = saved
  }
}

// ── pure route helpers ──────────────────────────────────────────────────────

test('pure: addRoute stores own auth, routeView projects flags only, inherit keeps the old shape', () => {
  const plain = routeView(sshRoute('r1'))
  assert.equal(Object.hasOwn(plain, 'auth'), false)

  const own = addRoute([], ownRouteInput(ROUTE_PW), { port: 22, username: 'root', activeRouteId: '' })
  // addRoute/updateRoute return the non-secret view in `route`; the stored
  // record with its plaintext lives in `routes`.
  assert.equal(own.routes[0].auth.kind, 'password')
  assert.equal(own.routes[0].auth.password, ROUTE_PW)
  assert.equal(own.route.auth.mode, 'own')
  assert.equal(own.route.auth.hasPassword, true)
  const view = own.route
  assert.deepEqual(view.auth, {
    mode: 'own',
    kind: 'password',
    hasPassword: true,
    privateKeyPath: '',
    hasPassphrase: false,
    secretStorage: 'file'
  })
  const wire = JSON.stringify(view)
  assert.ok(!wire.includes(ROUTE_PW), 'routeView must never carry the password')
  assert.ok(!wire.includes('secretBackend'))
  assert.ok(!wire.includes('passphrase'))
})

test('pure: blank password on a same-kind edit keeps the saved one; null clears; kind switches drop it', () => {
  const base = addRoute([], ownRouteInput(ROUTE_PW), { port: 22, username: 'root', activeRouteId: '' }).routes
  const kept = updateRoute(base, { id: 'r1', name: '改名', auth: { kind: 'password', password: '' } }, {})
  assert.equal(kept.routes[0].auth.password, ROUTE_PW)

  const cleared = updateRoute(base, { id: 'r1', auth: null }, {})
  assert.equal(Object.hasOwn(cleared.routes[0], 'auth'), false)

  const agent = updateRoute(base, { id: 'r1', auth: { kind: 'agent' } }, {})
  assert.deepEqual(agent.routes[0].auth, { kind: 'agent' })
  assert.equal(JSON.stringify(agent.route).includes('password'), false)

  const key = updateRoute(base, { id: 'r1', auth: { kind: 'key', privateKeyPath: ' /keys/route key ' } }, {})
  assert.deepEqual(key.routes[0].auth, { kind: 'key', privateKeyPath: '/keys/route key' })
  assert.equal(key.routes[0].auth.password, undefined)
})

test('pure: route auth validation trims, rejects bad input, ignores a client secretBackend', () => {
  assert.equal(normalizeRouteAuthInput(null, null), null)
  assert.equal(normalizeRouteAuthInput({ mode: 'inherit' }, null), null)
  assert.throws(() => normalizeRouteAuthInput('nope', null), /线路凭据设置格式不正确/u)
  assert.throws(() => normalizeRouteAuthInput({ kind: 'key', privateKeyPath: 'a\nb' }, null), /线路私钥路径/u)
  assert.throws(() => normalizeRouteAuthInput({ kind: 'key', privateKeyPath: 'x'.repeat(4097) }, null), /4096/u)

  const forged = normalizeRouteAuthInput({ kind: 'password', password: '', secretBackend: 'windows' }, null)
  assert.deepEqual(forged, { kind: 'password' })
  const fresh = normalizeRouteAuthInput({ kind: 'password', secretBackend: 'windows' }, null)
  assert.deepEqual(fresh, { kind: 'password' })

  const patch = normalizeRoutePatch({ auth: { kind: 'password', password: 'new' } }, { id: 'r1' })
  assert.equal(patch.auth.password, 'new')
  const fields = normalizeNewRoute({ host: '10.0.0.9', username: 'root', auth: { kind: 'key', privateKeyPath: '/k' } })
  assert.equal(fields.auth.kind, 'key')
})

test('pure: publicHost projects route auth as flags and never exposes the secret', () => {
  const host = sshDevice([sshRoute('r1', { auth: { kind: 'password', password: ROUTE_PW } }), sshRoute('r2')], {
    auth: { kind: 'password', password: DEVICE_PW }
  })
  const pub = publicHost(host)
  const own = pub.routes.find((row) => row.id === 'r1')
  const inherited = pub.routes.find((row) => row.id === 'r2')
  assert.equal(own.auth.mode, 'own')
  assert.equal(own.auth.hasPassword, true)
  assert.equal(Object.hasOwn(own, 'password'), false)
  assert.equal(Object.hasOwn(own.auth, 'password'), false)
  assert.equal(Object.hasOwn(own.auth, 'secretBackend'), false)
  assert.equal(Object.hasOwn(inherited, 'auth'), false)
  const text = JSON.stringify(pub)
  assert.ok(!text.includes(ROUTE_PW))
  assert.ok(!text.includes(DEVICE_PW))
})

// ── store: write, strip, hydrate, cleanup ───────────────────────────────────

test('store: a route password goes to its own OS-store key; disk and public views never hold it', async (t) => {
  const { home, store, secrets, logs } = await makeStore(t)
  const host = await addDevice(store)
  const routeId = await addOwnRoute(store, host)
  const key = routeSecretId(host.id, routeId)

  assert.deepEqual(secrets.data.get(key), { password: ROUTE_PW, passphrase: '' })
  assert.equal(secrets.data.get(host.id).password, DEVICE_PW, 'the device entry stays untouched')
  assert.ok(secrets.calls.some((call) => call[0] === 'write' && call[1] === key))

  const disk = await diskState(home)
  const diskRoute = disk.hosts[0].routes.find((row) => row.id === routeId)
  assert.equal(diskRoute.auth.password, '')
  assert.equal(diskRoute.auth.secretBackend, 'windows')
  assert.equal(diskRoute.auth.kind, 'password')
  assert.ok(!(await stateText(home)).includes(ROUTE_PW), 'state.json must not contain the route password')
  assert.ok(!(await stateText(home)).includes(DEVICE_PW), 'state.json must not contain the device password either')

  // The running process still needs it for the next dial.
  assert.equal(routeOf(store, host.id, routeId).auth.password, ROUTE_PW)
  const pub = JSON.stringify(publicHost(store.host(host.id)))
  assert.ok(!pub.includes(ROUTE_PW))
  assert.ok(!pub.includes(DEVICE_PW))
  assert.ok(!logs.join('\n').includes(ROUTE_PW), 'logs must not leak the route password')
})

test('store: reload hydrates a route lazily, only when asked, and only the named route', async (t) => {
  const { home, store, secrets } = await makeStore(t)
  const host = await addDevice(store)
  const firstId = await addOwnRoute(store, host, 'route-pw-first')
  const secondId = await addOwnRoute(store, host, 'route-pw-second')
  assert.notEqual(firstId, secondId)

  const reopenedSecrets = fakeSecrets({ data: new Map(secrets.data) })
  const reopened = new RemoteStore({ dshHome: home, secrets: reopenedSecrets, secretsMode: 'lazy' })
  await reopened.load()
  const reloaded = reopened.host(host.id)
  assert.equal(routeOf(reopened, host.id, firstId).auth.password, '')
  assert.equal(routeOf(reopened, host.id, secondId).auth.password, '')
  assert.equal(routeOf(reopened, host.id, firstId).auth.secretBackend, 'windows')

  // The injected hydrateSecret(host) wrapper passes one argument: every pending
  // route of that device must come back. Narrowing to one route also works.
  await reopened.ensureSecrets(host.id, firstId)
  assert.equal(routeOf(reopened, host.id, firstId).auth.password, 'route-pw-first')
  assert.equal(routeOf(reopened, host.id, secondId).auth.password, '', 'the unnamed route stays lazy')

  const before = reopenedSecrets.calls.filter((call) => call[0] === 'readMany').length
  await reopened.ensureSecrets(host.id, firstId)
  assert.equal(reopenedSecrets.calls.filter((call) => call[0] === 'readMany').length, before, 'a second call reads nothing')

  await reopened.ensureSecrets(reopened.host(host.id))
  assert.equal(routeOf(reopened, host.id, secondId).auth.password, 'route-pw-second')
  assert.equal(reloaded.routes.length, reloaded.routes.length)
})

test('store: an OS-store write failure keeps the route secret as the 0600 file fallback', async (t) => {
  const { home, store, logs } = await makeStore(t, { failWrite: true })
  const host = await addDevice(store)
  // The device password itself also fell back to plaintext (no backend write).
  const routeId = await addOwnRoute(store, host)
  const route = routeOf(store, host.id, routeId)
  assert.equal(route.auth.password, ROUTE_PW)
  assert.equal(route.auth.secretBackend, undefined)
  const disk = await diskState(home)
  assert.equal(disk.hosts[0].routes.find((row) => row.id === routeId).auth.password, ROUTE_PW)
  assert.ok(logs.join('\n').includes('线路'), 'the fallback is logged for the route')
  assert.ok(!logs.join('\n').includes(ROUTE_PW), 'the fallback log never includes the secret')
  assert.equal(JSON.stringify(publicHost(store.host(host.id))).includes(ROUTE_PW), false)
})

test('store: secretWrites:false never writes a route secret and leaves no OS-store marker', async (t) => {
  const { store, secrets } = await makeStore(t, { secretWrites: false })
  const host = await addDevice(store)
  const routeId = await addOwnRoute(store, host)
  assert.equal(secrets.data.has(routeSecretId(host.id, routeId)), false)
  assert.equal(routeOf(store, host.id, routeId).auth.secretBackend, undefined)
  assert.equal(routeOf(store, host.id, routeId).auth.password, ROUTE_PW)
})

test('store: clearing, switching to agent, dropping the route and removing the device all clean up OS entries', async (t) => {
  const { store, secrets } = await makeStore(t)
  const host = await addDevice(store)
  const routeId = await addOwnRoute(store, host)
  const key = routeSecretId(host.id, routeId)

  const cleared = updateRoute(store.host(host.id).routes, { id: routeId, auth: null }, {})
  await store.patchHost(host.id, { routes: cleared.routes })
  assert.equal(secrets.data.has(key), false, 'clearing to inherit removes the entry')
  assert.equal(Object.hasOwn(routeOf(store, host.id, routeId), 'auth'), false)

  // Put a fresh own password back, then switch the route to agent auth.
  const again = updateRoute(store.host(host.id).routes, { id: routeId, auth: { kind: 'password', password: ROUTE_PW } }, {})
  await store.patchHost(host.id, { routes: again.routes })
  assert.equal(secrets.data.has(key), true)
  const agent = updateRoute(store.host(host.id).routes, { id: routeId, auth: { kind: 'agent' } }, {})
  await store.patchHost(host.id, { routes: agent.routes })
  assert.equal(secrets.data.has(key), false, 'switching to agent removes the entry')
  assert.deepEqual(routeOf(store, host.id, routeId).auth, { kind: 'agent' })

  // Fresh password, then drop the route from the list entirely.
  const third = updateRoute(store.host(host.id).routes, { id: routeId, auth: { kind: 'password', password: ROUTE_PW } }, {})
  await store.patchHost(host.id, { routes: third.routes })
  assert.equal(secrets.data.has(key), true)
  const removed = removeRoute(store.host(host.id).routes, store.host(host.id).activeRouteId, routeId)
  await store.patchHost(host.id, { routes: removed.routes, activeRouteId: removed.activeRouteId })
  assert.equal(secrets.data.has(key), false, 'removing the route removes the entry')

  // Password again, then remove the whole device.
  const lastRouteId = await addOwnRoute(store, store.host(host.id))
  assert.equal(secrets.data.has(routeSecretId(host.id, lastRouteId)), true)
  await store.removeHost(host.id, { cascade: true })
  assert.equal(secrets.data.has(routeSecretId(host.id, lastRouteId)), false, 'removing the device removes route entries')
  assert.equal(secrets.data.has(host.id), false, 'and the device entry')
})

test('store: a route key switch overwrites the same entry instead of deleting the new value', async (t) => {
  const { store, secrets } = await makeStore(t)
  const host = await addDevice(store)
  const routeId = await addOwnRoute(store, host, 'old-password')
  const key = routeSecretId(host.id, routeId)

  const switched = updateRoute(store.host(host.id).routes, {
    id: routeId,
    auth: { kind: 'key', privateKeyPath: '/keys/line', passphrase: 'new-passphrase' }
  }, {})
  await store.patchHost(host.id, { routes: switched.routes })
  assert.deepEqual(secrets.data.get(key), { password: '', passphrase: 'new-passphrase' })
  assert.equal(routeOf(store, host.id, routeId).auth.secretBackend, 'windows')
  assert.ok(!secrets.calls.some((call) => call[0] === 'remove' && call[1] === key), 'no remove after the overwrite')
})

// ── HTTP wire ───────────────────────────────────────────────────────────────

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

async function call(routes, req) {
  const route = routes.find((row) => row.path === PREFIX)
  assert.ok(route, `missing route ${PREFIX}`)
  const res = fakeResponse()
  await route.handler(req, res)
  return { status: res.statusCode, raw: res.body, body: JSON.parse(res.body) }
}

test('API: add/update responses and GET never carry the route password; disk does not either', async (t) => {
  const { home, store, secrets } = await makeStore(t)
  const host = await addDevice(store)
  const routes = createRouteRoutes({ store, pool: { closeHost() {} } })

  const added = await call(routes, postRequest(PREFIX, {
    hostId: host.id,
    op: 'add',
    route: ownRouteInput(ROUTE_PW)
  }))
  assert.equal(added.status, 200)
  assert.ok(!added.raw.includes(ROUTE_PW), 'POST add must not echo the password')
  assert.equal(added.body.route.auth.mode, 'own')
  assert.equal(added.body.route.auth.hasPassword, true)
  assert.equal(Object.hasOwn(added.body.route.auth, 'password'), false)
  const routeId = added.body.route.id
  assert.equal(secrets.data.get(routeSecretId(host.id, routeId)).password, ROUTE_PW)

  const got = await call(routes, { method: 'GET', url: `${PREFIX}?hostId=${encodeURIComponent(host.id)}` })
  assert.equal(got.status, 200)
  assert.ok(!got.raw.includes(ROUTE_PW))
  assert.equal(got.body.routes.find((row) => row.id === routeId).auth.hasPassword, true)
  assert.ok(!(await stateText(home)).includes(ROUTE_PW))

  const updated = await call(routes, postRequest(PREFIX, {
    hostId: host.id,
    op: 'update',
    route: { id: routeId, name: '改名', auth: { kind: 'password', password: 'route-pw-next' } }
  }))
  assert.equal(updated.status, 200)
  assert.ok(!updated.raw.includes('route-pw-next'), 'POST update must not echo the new password')
  assert.equal(updated.body.route.auth.hasPassword, true)
  assert.equal(secrets.data.get(routeSecretId(host.id, routeId)).password, 'route-pw-next')
  assert.ok(!(await stateText(home)).includes('route-pw-next'))

  const cleared = await call(routes, postRequest(PREFIX, {
    hostId: host.id,
    op: 'update',
    route: { id: routeId, auth: null }
  }))
  assert.equal(cleared.status, 200)
  assert.equal(Object.hasOwn(cleared.body.route, 'auth'), false)
  assert.equal(secrets.data.has(routeSecretId(host.id, routeId)), false)
})

test('API: an invalid route credential shape is a 400, not a 500 or a write', async (t) => {
  const { store, secrets } = await makeStore(t)
  const host = await addDevice(store)
  const routes = createRouteRoutes({ store, pool: { closeHost() {} } })
  const before = [...secrets.data.keys()]
  const bad = await call(routes, postRequest(PREFIX, {
    hostId: host.id,
    op: 'add',
    route: ownRouteInput('x', { auth: 'not-an-object' })
  }))
  assert.equal(bad.status, 400)
  assert.deepEqual([...secrets.data.keys()], before)
  assert.equal(store.host(host.id).routes.length, 1)
})

test('API: /hosts/save rejects a route key path with a control character before writing the device', async (t) => {
  const { store } = await makeStore(t)
  const host = await addDevice(store)
  const handlers = new Map()
  registerHostRoutes({
    route: (path, handler) => handlers.set(path, handler),
    ctx: { get: () => null },
    store,
    pool: { closeHost() {} },
    manager: {},
    jobs: { start: () => ({ id: 'job-1' }) },
    bridge: {},
    log: () => {}
  })
  const handler = handlers.get('/ssh-remote/hosts/save')
  assert.ok(handler, 'missing /ssh-remote/hosts/save handler')
  const payload = {
    id: host.id,
    kind: 'ssh',
    name: 'renamed',
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    auth: { kind: 'password', password: DEVICE_PW },
    routes: [{ ...host.routes[0], auth: { kind: 'key', privateKeyPath: '/keys/line\nrm -rf' } }]
  }
  const req = {
    method: 'POST',
    url: '/ssh-remote/hosts/save',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ host: payload }), 'utf8')
    }
  }
  const res = fakeResponse()
  await handler(req, res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 400)
  assert.match(String(body.error), /线路私钥路径/u)
  assert.equal(store.host(host.id).name, 'dev-1', 'the invalid save must not commit')
})

// ── transport: per-line connect config ──────────────────────────────────────

test('ssh: connectConfig uses the line credential when present and the device credential otherwise', async (t) => {
  const { pool } = makePool(t)
  const own = sshRoute('r1', { auth: { kind: 'password', password: 'route-pw-ssh' } })
  const inherited = sshRoute('r2')
  const host = sshDevice([own, inherited])
  const cfgOwn = await pool.connectConfig(host, own)
  assert.equal(cfgOwn.password, 'route-pw-ssh')
  const cfgInherited = await pool.connectConfig(host, inherited)
  assert.equal(cfgInherited.password, 'device-pw')
  const cfgDevice = await pool.connectConfig(host)
  assert.equal(cfgDevice.password, 'device-pw')
})

test('ssh: a lazy route secret hydrates through hydrateSecret(host, routeId) once and is then used', async (t) => {
  const { pool } = makePool(t, {
    hydrateSecret: async (host, routeId) => {
      pool._calls = (pool._calls || []).concat(String(routeId || ''))
      const route = host.routes.find((row) => row.id === routeId)
      if (route?.auth?.kind === 'password') route.auth.password = 'vault-route-pw'
    }
  })
  const route = sshRoute('r1', { auth: { kind: 'password', password: '', secretBackend: 'fake' } })
  const host = sshDevice([route])
  const cfg = await pool.connectConfig(host, route)
  assert.equal(cfg.password, 'vault-route-pw')
  assert.deepEqual(pool._calls, ['r1'])
  const again = await pool.connectConfig(host, route)
  assert.equal(again.password, 'vault-route-pw')
  assert.deepEqual(pool._calls, ['r1'], 'the second dial does not re-read the store')
})

test('ssh: a route key hydrates its passphrase and reads the key file; a missing vault entry is a route-specific error', async (t) => {
  const home = await makeHome(t)
  const keyFile = join(home, 'id_test')
  await writeFile(keyFile, 'dummy-key-material', 'utf8')
  const { pool } = makePool(t, {
    hydrateSecret: async (host, routeId) => {
      const route = host.routes.find((row) => row.id === routeId)
      if (route?.auth?.kind === 'key') route.auth.passphrase = 'vault-pass'
    }
  })
  const route = sshRoute('r1', { auth: { kind: 'key', privateKeyPath: keyFile, passphrase: '', secretBackend: 'fake' } })
  const host = sshDevice([route])
  const cfg = await pool.connectConfig(host, route)
  assert.equal(cfg.passphrase, 'vault-pass')
  assert.equal(Buffer.isBuffer(cfg.privateKey), true)
  assert.equal(cfg.privateKey.toString('utf8'), 'dummy-key-material')

  // No vault value came back: the message must name the route, not the device.
  const { pool: dry } = makePool(t)
  const missing = sshRoute('r2', { auth: { kind: 'password', password: '', secretBackend: 'fake' } })
  await withAgentSock(undefined, async () => {
    await assert.rejects(() => dry.connectConfig(sshDevice([missing]), missing), /该线路的密码/u)
  })
})

test('ssh: a route with agent auth refuses to fall back to a password or empty login', async (t) => {
  const { pool } = makePool(t)
  const route = sshRoute('r1', { auth: { kind: 'agent' } })
  await withAgentSock(undefined, async () => {
    await assert.rejects(() => pool.connectConfig(sshDevice([route]), route), (error) => error.code === 'ssh-agent-unavailable')
  })
  await withAgentSock('C:/fake/agent.sock', async () => {
    const cfg = await pool.connectConfig(sshDevice([route]), route)
    assert.equal(cfg.agent, 'C:/fake/agent.sock')
    assert.equal(cfg.password, undefined)
  })
})

test('ssh: failover hands each line its own auth object, never the previous line or the device', async (t) => {
  const { pool } = makePool(t)
  const first = sshRoute('r1', { auth: { kind: 'password', password: 'route-pw-1' } })
  const second = sshRoute('r2', { auth: { kind: 'password', password: 'route-pw-2' } })
  const host = sshDevice([first, second])
  const attempts = []
  const winning = { tag: 'r2', end() {}, destroy() {} }
  pool.connectOnce = async (target, key, where, options) => {
    attempts.push({ key, route: options.route, targetAuth: target.auth?.password })
    if (key === 'host-a#r1') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    return winning
  }
  const client = await pool.client(host)
  assert.equal(client, winning)
  assert.deepEqual(attempts.map((row) => row.route.auth.password), ['route-pw-1', 'route-pw-2'])
  assert.deepEqual(attempts.map((row) => row.targetAuth), ['device-pw', 'device-pw'])
})

test('ssh: a jump device dials with its own device/route credentials, not the owner line credential', async (t) => {
  const jump = {
    id: 'jump',
    kind: 'ssh',
    name: '跳板',
    host: 'jump.example.com',
    port: 22,
    username: 'jumper',
    auth: { kind: 'password', password: 'jump-device-pw' },
    hostKeyMode: 'off',
    activeRouteId: 'jr1',
    routes: [sshRoute('jr1', { host: 'jump-line.example.com', username: 'jumper', auth: { kind: 'password', password: 'jump-route-pw' } })],
    forwards: []
  }
  const ownerRoute = sshRoute('tr1', {
    host: 'target-line.example.com',
    username: 'deploy',
    auth: { kind: 'password', password: 'target-route-pw' },
    via: { deviceId: 'jump' }
  })
  const owner = sshDevice([ownerRoute], { id: 'target', name: '目标', host: 'target.example.com', username: 'root' })
  const { pool } = makePool(t, { resolveDevice: async (id) => (id === 'jump' ? jump : null) })
  pool.forwardChain = async () => ({ destroy() {} })
  const attempts = []
  const fake = { end() {}, destroy() {} }
  pool.connectOnce = async (target, key, where, options) => {
    attempts.push({ key, routeId: options.route?.id || '', password: options.route?.auth?.password || '' })
    return fake
  }
  const client = await pool.clientForRoute(owner, ownerRoute, { timeoutMs: 30000 })
  assert.equal(client, fake)
  const jumpAttempt = attempts.find((row) => row.key === 'jump#jr1')
  const targetAttempt = attempts.find((row) => row.key === 'target#tr1')
  assert.ok(jumpAttempt, 'the jump dialed its own route')
  assert.equal(jumpAttempt.password, 'jump-route-pw')
  assert.equal(targetAttempt.password, 'target-route-pw')
})

// ── client source (static; the bundle is rebuilt by the integrator) ─────────

test('client: the route dialog offers inherit / own credentials with paired copy and no echoed secret', async () => {
  const source = await readFile(new URL('../lib/client/45-device-ops.js', import.meta.url), 'utf8')
  const dialogStart = source.indexOf('function RouteFormDialog')
  const dialogEnd = source.indexOf('// G.3 multi-line block', dialogStart)
  assert.ok(dialogStart > 0 && dialogEnd > dialogStart)
  const dialog = source.slice(dialogStart, dialogEnd)
  for (const key of [
    'routes.authSource', 'routes.authInherit', 'routes.authOwn', 'routes.authInheritHint', 'routes.authOwnHint',
    'routes.authKind', 'routes.passwordKeepPlaceholder', 'routes.passphraseKeepPlaceholder',
    'routes.passwordRequired', 'routes.keyRequired', 'routes.keyInvalid', 'routes.keyTooLong',
    'z.passwordPlaceholder', 'z.keyPlaceholder', 'z.passphrasePlaceholder', 'z.authAgentHint'
  ]) {
    assert.ok(source.includes(`'${key}'`) || dialog.includes(`'${key}'`), `missing i18n key ${key}`)
  }
  assert.ok(dialog.includes("authMode: route?.auth?.mode === 'own' ? 'own' : 'inherit'"))
  assert.ok(dialog.includes('const routeAuth = form.authMode === \'inherit\' ? null :'))
  assert.ok(dialog.includes('auth: routeAuth'))
  assert.ok(dialog.includes("authKind: route?.auth?.kind === 'key' || route?.auth?.kind === 'agent'"))
  assert.ok(!dialog.includes('route?.auth?.password'), 'the dialog never reads a stored plaintext password')
  assert.ok(!dialog.includes('route.auth.password'))

  const validatorStart = source.indexOf('function deviceRouteFormError')
  const validatorEnd = source.indexOf('function RouteFormDialog', validatorStart)
  const validator = source.slice(validatorStart, validatorEnd)
  assert.ok(!/\bvia\b/u.test(validator), 'the pre-existing via guard: validator must stay via-free')
  assert.ok(validator.includes("t('routes.passwordRequired')"))
  assert.ok(validator.includes("t('routes.keyRequired')"))
  assert.ok(validator.includes("t('routes.keyInvalid')"))
  assert.ok(validator.includes("t('routes.keyTooLong')"))
  assert.ok(validator.includes("form.savedAuthKind === 'password' && form.savedPassword"))
})

test('client: the route row marks own credentials, and the hint no longer claims credentials are always reused', async () => {
  const source = await readFile(new URL('../lib/client/45-device-ops.js', import.meta.url), 'utf8')
  assert.ok(source.includes("route.auth ? h(Tag, { tone: 'neutral' }, t('routes.usesOwnAuth')) : null"))
  assert.ok(source.includes("'routes.dialogHint': '线路可覆盖地址、端口和用户名；登录凭据可以沿用设备，也可以为这条线路单独设置。'"))
  assert.ok(source.includes("'routes.dialogHint': 'A route can override host, port and user; it can reuse the device credentials or set its own.'"))
})
