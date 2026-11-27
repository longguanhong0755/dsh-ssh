// 0.6.0 B-02 = W3a-2: the ProxyJump *model* half.
//
// Guards `route.via = { deviceId, routeId? }` where it is written, persisted,
// pruned and projected:
//
// - `lib/ssh-routes.js` validates the reference on input (`normalizeVia`), keeps
//   it off the record when absent ("direct"), and checks the prospective jump
//   graph before a write (existence, kind, cycles, depth ≤ 3);
// - `lib/store.js` keeps the field through v2→v3 and round-trips it untouched,
//   and drops every reference to a device that is deleted (no dangling id);
// - `lib/routes/support.js` projects only the two opaque ids (`publicHost`);
// - `lib/client/50-panel-store.js` knows the `edit-jump` action token in zh+en.
//
// How a jump is actually dialed (channel over channel, per-hop attribution,
// budget deduction) is the transport layer's job and is covered by
// test/0.6.0-proxyjump-transport.test.mjs — not here.

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  VIA_LIMITS,
  addRoute,
  normalizeNewRoute,
  normalizeRoutePatch,
  normalizeVia,
  routeView,
  updateRoute,
  validateRouteVias,
  viaView
} from '../lib/ssh-routes.js'
import { publicHost } from '../lib/routes/support.js'
import { createRouteRoutes } from '../lib/routes/route-routes.js'
import { RemoteStore } from '../lib/store.js'
import { collectDictionaries } from './i18n-parity.test.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const clientDir = join(here, '..', 'lib', 'client')
const PANEL_STORE = readFileSync(join(clientDir, '50-panel-store.js'), 'utf8')

// --- fixtures ---------------------------------------------------------------

/** One stored line; `via` is added only by the tests that mean it. */
function routeOf(deviceId, routeId = 'r1', overrides = {}) {
  return {
    id: routeId,
    name: '默认',
    host: `${deviceId.replace(/^host_/u, '')}.example.com`,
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

/** An SSH device whose single line dials directly unless `via` is given. */
function sshHost(id, { routes = [routeOf(id)], kind = 'ssh', ...overrides } = {}) {
  return {
    id,
    kind,
    name: `设备 ${id}`,
    host: `${id.replace(/^host_/u, '')}.example.com`,
    port: 22,
    username: 'root',
    activeRouteId: routes[0]?.id || 'r1',
    routes,
    ...overrides
  }
}

function wslHost(id) {
  return sshHost(id, { kind: 'wsl', routes: [] })
}

/** Wire shape of one line for the API tests. */
function routeBody(id, via) {
  return { id, ...(via === undefined ? {} : { via }) }
}

// --- lib/ssh-routes.js: input validation ------------------------------------

test('normalizeVia accepts { deviceId, routeId? } and treats absent as direct', () => {
  assert.equal(normalizeVia(undefined), null)
  assert.equal(normalizeVia(null), null)
  assert.equal(normalizeVia(''), null)
  assert.deepEqual(normalizeVia({ deviceId: ' host_b ' }), { deviceId: 'host_b' })
  assert.deepEqual(
    normalizeVia({ deviceId: 'host_b', routeId: 'r2' }),
    { deviceId: 'host_b', routeId: 'r2' }
  )
  // An empty routeId means "the jump device picks its own active line".
  assert.deepEqual(normalizeVia({ deviceId: 'host_b', routeId: '  ' }), { deviceId: 'host_b' })
})

test('normalizeVia drops every field that is not an id (no credential rides along)', () => {
  assert.deepEqual(
    normalizeVia({
      deviceId: 'host_b',
      routeId: 'r2',
      host: 'attacker.example.com',
      auth: { kind: 'password', password: 'p@ss' },
      port: 22
    }),
    { deviceId: 'host_b', routeId: 'r2' }
  )
})

test('normalizeVia rejects malformed references with the file\'s own error style', () => {
  assert.throws(() => normalizeVia('host_b'), /跳板设置格式不正确/u)
  assert.throws(() => normalizeVia(['host_b']), /跳板设置格式不正确/u)
  assert.throws(() => normalizeVia({}), /跳板设备不能为空/u)
  assert.throws(() => normalizeVia({ deviceId: '   ' }), /跳板设备不能为空/u)
  assert.throws(() => normalizeVia({ deviceId: 'a b' }), /跳板设备标识不合法/u)
  assert.throws(() => normalizeVia({ deviceId: 'a\u0000b' }), /跳板设备标识不合法/u)
  assert.throws(() => normalizeVia({ deviceId: 'x'.repeat(VIA_LIMITS.id + 1) }), /跳板设备标识不合法/u)
  assert.throws(() => normalizeVia({ deviceId: 'host_b', routeId: 'a b' }), /跳板线路标识不合法/u)
  assert.throws(
    () => normalizeVia({ deviceId: 'host_b', routeId: 'x'.repeat(VIA_LIMITS.id + 1) }),
    /跳板线路标识不合法/u
  )
})

test('viaView is the lenient read: a hand-edited record degrades to direct, never throws', () => {
  assert.equal(viaView(undefined), null)
  assert.equal(viaView(null), null)
  assert.equal(viaView('nonsense'), null)
  assert.equal(viaView([]), null)
  assert.equal(viaView({ deviceId: '' }), null)
  assert.deepEqual(viaView({ deviceId: ' host_b ', routeId: ' r2 ', host: 'x' }), {
    deviceId: 'host_b',
    routeId: 'r2'
  })
})

test('normalizeNewRoute/normalizeRoutePatch carry via; absent keeps the stored one', () => {
  const created = normalizeNewRoute({ host: '10.0.0.9', via: { deviceId: 'host_b' } }, { username: 'root' })
  assert.deepEqual(created.via, { deviceId: 'host_b' })
  // A direct line keeps the pre-0.6.0 field set: no `via` key at all.
  assert.equal('via' in normalizeNewRoute({ host: '10.0.0.9' }, { username: 'root' }), false)

  assert.deepEqual(normalizeRoutePatch({ via: { deviceId: 'host_b', routeId: 'r2' } }, {}), {
    via: { deviceId: 'host_b', routeId: 'r2' }
  })
  assert.deepEqual(normalizeRoutePatch({ via: null }, {}), { via: null })
  assert.deepEqual(normalizeRoutePatch({ via: '' }, {}), { via: null })
  // Not sending `via` at all is not an edit: the caller keeps the stored value.
  assert.deepEqual(normalizeRoutePatch({ name: '主线' }, {}), { name: '主线' })
})

// --- lib/ssh-routes.js: write shape ----------------------------------------

test('addRoute stores via and routeView shows it; direct lines keep the old wire shape', () => {
  const hosts = [sshHost('host_a'), sshHost('host_b')]
  const result = addRoute(
    hosts[0].routes,
    { host: '10.0.0.9', via: { deviceId: 'host_b' } },
    { port: 22, username: 'root', activeRouteId: 'r1', hosts, hostId: 'host_a' }
  )
  const added = result.routes.find((route) => route.id === 'r2')
  assert.deepEqual(added.via, { deviceId: 'host_b' })
  assert.deepEqual(result.route.via, { deviceId: 'host_b' })

  const direct = routeView(routeOf('host_a'))
  assert.equal('via' in direct, false)
})

test('updateRoute replaces a jump, clears it on null, and keeps it when absent', () => {
  const hosts = [sshHost('host_a'), sshHost('host_b'), sshHost('host_c')]
  const stored = [routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } })]
  const base = { hosts, hostId: 'host_a' }

  const moved = updateRoute(stored, { id: 'r1', via: { deviceId: 'host_c', routeId: 'r1' } }, base)
  assert.deepEqual(moved.routes[0].via, { deviceId: 'host_c', routeId: 'r1' })

  const kept = updateRoute(stored, { id: 'r1', name: '主线' }, base)
  assert.deepEqual(kept.routes[0].via, { deviceId: 'host_b' })

  const cleared = updateRoute(stored, { id: 'r1', via: null }, base)
  assert.equal('via' in cleared.routes[0], false, 'direct again means the field is gone')
  assert.equal('via' in cleared.route, false)
  // Nothing but the reference changed.
  assert.equal(cleared.routes[0].name, stored[0].name)
  assert.equal(cleared.routes[0].lastOkAt, stored[0].lastOkAt)
})

// --- lib/ssh-routes.js: graph validation -----------------------------------

test('a line cannot jump through itself', () => {
  const hosts = [sshHost('host_a')]
  assert.throws(
    () => validateRouteVias({ hosts, hostId: 'host_a', routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_a' } })] }),
    { code: 'proxy-hop-loop' }
  )
})

test('two-hop and three-hop cycles are rejected with the device path in the message', () => {
  // A→B→A: the cycle is on B's own line, which A's new reference reaches.
  const ab = [
    sshHost('host_a', { routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } })] }),
    sshHost('host_b', { routes: [routeOf('host_b', 'r1', { via: { deviceId: 'host_a' } })] })
  ]
  assert.throws(
    () => validateRouteVias({ hosts: ab, hostId: 'host_a', routes: ab[0].routes }),
    (error) => error.code === 'proxy-hop-loop' && /跳板链路形成环/u.test(error.message)
  )

  // A→B→C→A: the loop closes only after two further hops.
  const triangle = [
    sshHost('host_a', { routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } })] }),
    sshHost('host_b', { routes: [routeOf('host_b', 'r1', { via: { deviceId: 'host_c' } })] }),
    sshHost('host_c', { routes: [routeOf('host_c', 'r1', { via: { deviceId: 'host_a' } })] })
  ]
  assert.throws(
    () => validateRouteVias({ hosts: triangle, hostId: 'host_a', routes: triangle[0].routes }),
    { code: 'proxy-hop-loop' }
  )
})

test('a cycle hidden on a second line is still a cycle (failover tries every line)', () => {
  const hosts = [
    sshHost('host_a', {
      routes: [
        routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } }),
        routeOf('host_a', 'r2', { port: 2222 })
      ]
    }),
    sshHost('host_b', {
      routes: [
        routeOf('host_b', 'r1', { port: 2200 }),
        // The backup line is what closes the loop; the walk must see it too.
        routeOf('host_b', 'r2', { via: { deviceId: 'host_a' } })
      ]
    })
  ]
  assert.throws(
    () => validateRouteVias({ hosts, hostId: 'host_a', routes: hosts[0].routes }),
    { code: 'proxy-hop-loop' }
  )
})

test('depth is capped at 3 jump devices, and exactly 3 is allowed', () => {
  // A→B→C→D is three jumps: accepted.
  const three = [
    sshHost('host_a', { routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } })] }),
    sshHost('host_b', { routes: [routeOf('host_b', 'r1', { via: { deviceId: 'host_c' } })] }),
    sshHost('host_c', { routes: [routeOf('host_c', 'r1', { via: { deviceId: 'host_d' } })] }),
    sshHost('host_d')
  ]
  assert.equal(VIA_LIMITS.depth, 3)
  assert.doesNotThrow(() => validateRouteVias({ hosts: three, hostId: 'host_a', routes: three[0].routes }))

  // A→B→C→D→E is four: rejected.
  const four = [...three, sshHost('host_e')]
  four[3] = sshHost('host_d', { routes: [routeOf('host_d', 'r1', { via: { deviceId: 'host_e' } })] })
  assert.throws(
    () => validateRouteVias({ hosts: four, hostId: 'host_a', routes: four[0].routes }),
    (error) => error.code === 'proxy-hop-loop' && /超过 3 跳/u.test(error.message)
  )
})

test('diamonds and shared jump devices are not mistaken for loops', () => {
  // A's two lines go through B and C; both land on D. Nothing repeats on a path.
  const hosts = [
    sshHost('host_a', {
      routes: [
        routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } }),
        routeOf('host_a', 'r2', { via: { deviceId: 'host_c' } })
      ]
    }),
    sshHost('host_b', { routes: [routeOf('host_b', 'r1', { via: { deviceId: 'host_d' } })] }),
    sshHost('host_c', { routes: [routeOf('host_c', 'r1', { via: { deviceId: 'host_d' } })] }),
    sshHost('host_d')
  ]
  assert.doesNotThrow(() => validateRouteVias({ hosts, hostId: 'host_a', routes: hosts[0].routes }))
})

test('an unknown jump device, a non-SSH jump and an unknown jump line are rejected', () => {
  const hosts = [sshHost('host_a'), wslHost('host_wsl'), sshHost('host_b')]
  assert.throws(
    () => validateRouteVias({ hosts, hostId: 'host_a', routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_ghost' } })] }),
    (error) => error.code === 'proxy-jump-missing' && /跳板设备不存在/u.test(error.message)
  )
  // wsl/docker devices are not a dialable jump: they have no sshd of their own.
  assert.throws(
    () => validateRouteVias({ hosts, hostId: 'host_a', routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_wsl' } })] }),
    /跳板必须是 SSH 设备/u
  )
  assert.throws(
    () => validateRouteVias({
      hosts,
      hostId: 'host_a',
      routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b', routeId: 'r9' } })]
    }),
    /没有线路/u
  )
  // The jump device's real line is accepted.
  assert.doesNotThrow(() => validateRouteVias({
    hosts,
    hostId: 'host_a',
    routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b', routeId: 'r1' } })]
  }))
})

test('addRoute/updateRoute enforce the graph only when the device list is supplied', () => {
  const ab = [
    sshHost('host_a', { routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } })] }),
    sshHost('host_b', { routes: [routeOf('host_b', 'r1', { via: { deviceId: 'host_a' } })] })
  ]
  const input = { id: 'r1', via: { deviceId: 'host_b' } }
  assert.throws(
    () => updateRoute(ab[0].routes, input, { hosts: ab, hostId: 'host_a' }),
    { code: 'proxy-hop-loop' }
  )
  // Without `hosts` the helper stays a pure transform (what route-routes did
  // before the graph arrived); the strict check is the API path's job.
  assert.doesNotThrow(() => updateRoute(ab[0].routes, input))
})

// --- lib/routes/support.js: the wire projection ----------------------------

test('publicHost exposes via as exactly { deviceId, routeId? } and nothing else', () => {
  const host = sshHost('host_a', {
    routes: [
      routeOf('host_a', 'r1', {
        via: {
          deviceId: 'host_b',
          routeId: 'r2',
          // A hand-edited record can hold anything; the projection is the gate.
          host: 'jump.example.com',
          auth: { kind: 'password', password: 'p@ss' }
        }
      }),
      routeOf('host_a', 'r2', { port: 2222 })
    ]
  })
  const row = publicHost(host)
  assert.deepEqual(row.routes[0].via, { deviceId: 'host_b', routeId: 'r2' })
  assert.deepEqual(Object.keys(row.routes[0].via).sort(), ['deviceId', 'routeId'])
  assert.equal(JSON.stringify(row).includes('p@ss'), false, 'no credential may ride along')
  // A direct line keeps the shape older clients already know.
  assert.equal('via' in row.routes[1], false)
  assert.deepEqual(Object.keys(row.routes[1]).sort(), [
    'failCount', 'host', 'id', 'lastErrorAt', 'lastOkAt', 'name', 'port',
    'priority', 'source', 'sourceAlias', 'username'
  ])
  // A malformed reference is read as "direct" instead of throwing a GET.
  assert.equal('via' in publicHost(sshHost('host_a', { routes: [routeOf('host_a', 'r1', { via: { deviceId: '' } })] })).routes[0], false)
})

// --- lib/routes/route-routes.js: the write path ----------------------------

function fakeGraphStore(hosts) {
  const calls = []
  return {
    calls,
    get hosts() {
      return hosts
    },
    host: (id) => hosts.find((row) => row.id === id) || null,
    async patchHost(id, patch) {
      calls.push({ id, patch })
      const host = hosts.find((row) => row.id === id)
      if (!host) return null
      Object.assign(host, patch)
      return host
    }
  }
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

function postRequest(url, body) {
  const stream = Readable.from([Buffer.from(JSON.stringify(body ?? {}))])
  stream.method = 'POST'
  stream.url = url
  return stream
}

async function callPost(store, body) {
  const route = createRouteRoutes({ store }).find((row) => row.path === '/ssh-remote/hosts/routes')
  assert.ok(route, 'missing /ssh-remote/hosts/routes')
  const res = fakeResponse()
  await route.handler(postRequest('/ssh-remote/hosts/routes', body), res)
  return { status: res.statusCode, body: JSON.parse(res.body) }
}

test('POST routes update rejects A→B→A with 400 before anything is written', async () => {
  const hosts = [
    sshHost('host_a', { routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b' } })] }),
    sshHost('host_b', { routes: [routeOf('host_b', 'r1', { via: { deviceId: 'host_a' } })] })
  ]
  const store = fakeGraphStore(hosts)
  const before = JSON.stringify(hosts)
  const { status, body } = await callPost(store, {
    hostId: 'host_a',
    op: 'update',
    route: routeBody('r1', { deviceId: 'host_b' })
  })
  assert.equal(status, 400)
  assert.equal(body.code, 'proxy-hop-loop')
  assert.equal(store.calls.length, 0, 'a rejected edit must not reach patchHost')
  assert.equal(JSON.stringify(hosts), before, 'the in-memory list is untouched')
})

test('POST routes add rejects a deleted jump device and a non-SSH jump', async () => {
  const hosts = [sshHost('host_a'), wslHost('host_wsl')]
  const store = fakeGraphStore(hosts)
  const ghost = await callPost(store, {
    hostId: 'host_a',
    op: 'add',
    route: { host: '10.0.0.9', via: { deviceId: 'host_ghost' } }
  })
  assert.equal(ghost.status, 400)
  assert.equal(ghost.body.code, 'proxy-jump-missing')

  const wsl = await callPost(store, {
    hostId: 'host_a',
    op: 'add',
    route: { host: '10.0.0.9', via: { deviceId: 'host_wsl' } }
  })
  assert.equal(wsl.status, 400)
  assert.match(wsl.body.error, /跳板必须是 SSH 设备/u)
  assert.equal(store.calls.length, 0)
})

test('POST routes update persists a valid jump and GET echoes only the two ids', async () => {
  const hosts = [sshHost('host_a'), sshHost('host_b')]
  const store = fakeGraphStore(hosts)
  const { status, body } = await callPost(store, {
    hostId: 'host_a',
    op: 'update',
    route: routeBody('r1', { deviceId: 'host_b', routeId: 'r1', host: 'sneaky' })
  })
  assert.equal(status, 200)
  assert.deepEqual(body.route.via, { deviceId: 'host_b', routeId: 'r1' })
  assert.deepEqual(hosts[0].routes[0].via, { deviceId: 'host_b', routeId: 'r1' })
  assert.equal('host' in hosts[0].routes[0].via, false, 'unknown keys are dropped before the write')

  // Clearing is a valid edit too: the stored record goes back to "direct".
  const cleared = await callPost(store, { hostId: 'host_a', op: 'update', route: routeBody('r1', null) })
  assert.equal(cleared.status, 200)
  assert.equal('via' in hosts[0].routes[0], false)
})

// --- lib/store.js: persistence ---------------------------------------------

const STORE_VERSION = 3

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-proxyjump-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'ssh-remote'), { recursive: true })
  return home
}

async function seedState(home, state) {
  await writeFile(join(home, 'ssh-remote', 'state.json'), `${JSON.stringify(state, null, 2)}\n`)
}

async function readDisk(home) {
  return JSON.parse(await readFile(join(home, 'ssh-remote', 'state.json'), 'utf8'))
}

function stateOf(version, hosts) {
  return {
    version,
    // Stops the store from importing this machine's real ~/.dsh/dsh-ssh.json.
    settings: { zcodeImportDone: true, pollIntervalMs: 5000 },
    hosts,
    workspaces: []
  }
}

test('a v3 record round-trips via unchanged and never bumps the store version', async (t) => {
  const home = await makeHome(t)
  const host = sshHost('host_a', {
    routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b', routeId: 'r2' } })],
    auth: { kind: 'password', password: 'p@ss', privateKeyPath: '', passphrase: '' }
  })
  await seedState(home, stateOf(STORE_VERSION, [host]))

  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()
  assert.equal(store.state.version, STORE_VERSION)
  assert.deepEqual(store.host('host_a').routes[0].via, { deviceId: 'host_b', routeId: 'r2' })

  await store.save()
  const saved = await readDisk(home)
  assert.equal(saved.version, STORE_VERSION)
  assert.deepEqual(saved.hosts[0].routes[0].via, { deviceId: 'host_b', routeId: 'r2' })
  // Only the two ids reached the file: no jump address, no jump credential.
  assert.deepEqual(Object.keys(saved.hosts[0].routes[0].via).sort(), ['deviceId', 'routeId'])
})

test('a pre-0.6.0 v3 state file loads and saves with no via field appearing', async (t) => {
  const home = await makeHome(t)
  const host = sshHost('host_a')
  await seedState(home, stateOf(STORE_VERSION, [host]))

  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()
  const loaded = store.host('host_a').routes[0]
  assert.deepEqual(loaded, routeOf('host_a'))
  assert.equal('via' in loaded, false, 'absent stays absent: no default is invented')

  await store.save()
  const saved = await readDisk(home)
  assert.equal(JSON.stringify(saved).includes('"via"'), false)
  assert.deepEqual(saved.hosts[0].routes[0], routeOf('host_a'))
})

test('the v2→v3 rebuild copies via and leaves the migration skeleton alone', async (t) => {
  const home = await makeHome(t)
  await seedState(home, stateOf(2, [
    sshHost('host_a', {
      routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b', routeId: 'r1' } })],
      auth: { kind: 'password', password: 'p@ss', privateKeyPath: '', passphrase: '' }
    }),
    // No routes at all: migration must still materialise the one implicit line.
    { id: 'host_b', kind: 'ssh', name: '设备 host_b', host: 'b.example.com', port: 22, username: 'root' }
  ]))

  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()
  assert.equal(store.state.version, STORE_VERSION)
  // The skeleton is frozen: one implicit line, the old address, credentials kept.
  const implicit = store.host('host_b').routes
  assert.equal(implicit.length, 1)
  assert.equal(implicit[0].id, 'r1')
  assert.equal(implicit[0].name, '默认')
  assert.equal(implicit[0].host, 'b.example.com')
  assert.equal('via' in implicit[0], false)
  assert.equal(store.host('host_b').activeRouteId, 'r1')
  // The rebuild keeps a jump reference that was already in the record.
  assert.deepEqual(store.host('host_a').routes[0].via, { deviceId: 'host_b', routeId: 'r1' })
  const saved = await readDisk(home)
  assert.equal(saved.version, STORE_VERSION)
  assert.deepEqual(saved.hosts[0].routes[0].via, { deviceId: 'host_b', routeId: 'r1' })
})

test('removeHost clears every reference to the deleted device instead of leaving a dangling id', async (t) => {
  const home = await makeHome(t)
  const hosts = [
    sshHost('host_a', { routes: [routeOf('host_a', 'r1', { via: { deviceId: 'host_b', routeId: 'r1' } })] }),
    sshHost('host_b'),
    sshHost('host_c', {
      routes: [
        routeOf('host_c', 'r1', { port: 2222 }),
        routeOf('host_c', 'r2', { port: 2200, via: { deviceId: 'host_b' } })
      ]
    })
  ]
  await seedState(home, stateOf(STORE_VERSION, hosts))

  const logs = []
  const store = new RemoteStore({
    dshHome: home,
    secrets: false,
    log: (level, message) => logs.push({ level, message })
  })
  await store.load()
  await store.removeHost('host_b')

  assert.equal(store.host('host_b'), null)
  assert.equal('via' in store.host('host_a').routes[0], false)
  assert.equal('via' in store.host('host_c').routes[1], false)
  // Only the reference is gone; the line keeps its own address and counters.
  assert.equal(store.host('host_c').routes[1].port, 2200)
  assert.equal(store.host('host_c').routes[1].lastOkAt, '')
  // The user is told what changed, in one line naming the affected lines.
  const cleared = logs.filter((entry) => /跳板设置/u.test(entry.message))
  assert.equal(cleared.length, 1)
  assert.equal(cleared[0].level, 'info')
  assert.match(cleared[0].message, /已清除 2 条/u)
  assert.match(cleared[0].message, /设备 host_a 的线路 r1/u)
  assert.match(cleared[0].message, /设备 host_c 的线路 r2/u)

  const saved = await readDisk(home)
  assert.equal(JSON.stringify(saved).includes('"via"'), false, 'no dangling id reaches the disk')
  assert.deepEqual(saved.hosts.map((row) => row.id), ['host_a', 'host_c'])
})

test('removeHost logs nothing when no line pointed at the device', async (t) => {
  const home = await makeHome(t)
  await seedState(home, stateOf(STORE_VERSION, [sshHost('host_a'), sshHost('host_b')]))
  const logs = []
  const store = new RemoteStore({
    dshHome: home,
    secrets: false,
    log: (level, message) => logs.push({ level, message })
  })
  await store.load()
  await store.removeHost('host_b')
  assert.deepEqual(logs, [])
  assert.equal(JSON.stringify(await readDisk(home)).includes('"via"'), false)
})

// --- lib/client/50-panel-store.js: the edit-jump action --------------------

test('the panel knows the edit-jump action token in both languages', () => {
  const languages = collectDictionaries(clientDir)
  assert.ok(languages.zh.has('error.action.editJump'), 'zh label missing')
  assert.ok(languages.en.has('error.action.editJump'), 'en label missing')
  assert.ok(languages.zh.has('error.action.editCredentials'), 'existing labels must stay')
  // The whitelist is what turns a wire token into that key; a token without an
  // entry renders no next step at all.
  assert.match(PANEL_STORE, /'edit-jump': 'error\.action\.editJump'/u)
  // Copy must say "jump settings", not reuse the credential wording.
  const zh = /'error\.action\.editJump': '([^']+)'/u.exec(PANEL_STORE)
  const en = /'error\.action\.editJump': '([^']+)'[^]*?'error\.action\.editJump': '([^']+)'/u.exec(PANEL_STORE)
  assert.ok(zh && en, 'editJump labels not found in source')
  assert.match(zh[1], /跳板/u)
  assert.match(en[2], /jump/iu)
})