import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteStore } from '../lib/store.js'

// The on-disk contract this file guards. Bumping STORE_VERSION must be a
// deliberate edit here too, not an accident.
const EXPECTED_VERSION = 3

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-store-v3-'))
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

/** A device record shaped exactly like a real 0.4.x state file. */
function v2Host(overrides = {}) {
  return {
    id: 'host_alpha',
    kind: 'ssh',
    name: '构建机',
    host: 'build.example.com',
    port: 2222,
    username: 'alice',
    auth: { kind: 'password', password: 'p@ssw0rd', privateKeyPath: '', passphrase: '' },
    hostKeyMode: 'accept-new',
    assetInstallMode: 'local-download-upload',
    defaultPath: '~/work',
    serviceState: 'running',
    serviceLogs: [{ timestamp: '2026-01-01T00:00:00.000Z', level: 'info', message: 'started' }],
    lastSuccessAt: '2026-01-02T03:04:05.000Z',
    createdAt: '2025-12-01T00:00:00.000Z',
    updatedAt: '2026-01-02T03:04:05.000Z',
    ...overrides
  }
}

function v2State(hosts) {
  return {
    version: 2,
    settings: {
      // Stops the store from importing this machine's real ~/.dsh/dsh-ssh.json.
      zcodeImportDone: true,
      pollIntervalMs: 5000,
      defaultHostId: 'host_alpha'
    },
    hosts,
    workspaces: []
  }
}

test('a v2 state file gains the implicit default route without touching credentials', async (t) => {
  const home = await makeHome(t)
  await seedState(home, v2State([v2Host()]))
  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()

  const host = store.host('host_alpha')
  assert.ok(host, 'the device survived migration')
  assert.equal(host.routes.length, 1)
  const [route] = host.routes
  assert.deepEqual(route, {
    id: 'r1',
    name: '默认',
    host: 'build.example.com',
    port: 2222,
    username: 'alice',
    priority: 0,
    // The old record's success time is the line's last-known-good time.
    lastOkAt: '2026-01-02T03:04:05.000Z',
    lastErrorAt: '',
    failCount: 0,
    source: 'manual',
    sourceAlias: ''
  })
  assert.equal(host.activeRouteId, 'r1')
  assert.deepEqual(host.forwards, [])
  // Credentials are preserved verbatim: migration must never drop a password.
  assert.equal(host.auth.kind, 'password')
  assert.equal(host.auth.password, 'p@ssw0rd')
  assert.equal(host.auth.privateKeyPath, '')
  assert.equal(host.auth.passphrase, '')

  // The migrated state is written as v3, routes included.
  const saved = await readDisk(home)
  assert.equal(saved.version, EXPECTED_VERSION)
  assert.equal(saved.hosts[0].routes[0].id, 'r1')
  assert.equal(saved.hosts[0].activeRouteId, 'r1')
  assert.deepEqual(saved.hosts[0].forwards, [])
})

test('migration is idempotent: a second and third start keep exactly one route', async (t) => {
  const home = await makeHome(t)
  await seedState(home, v2State([v2Host()]))

  const first = new RemoteStore({ dshHome: home, secrets: false })
  await first.load()
  const firstRoutes = JSON.parse(JSON.stringify(first.host('host_alpha').routes))

  // Same process, same file: this is the "app restarted twice" case.
  const second = new RemoteStore({ dshHome: home, secrets: false })
  await second.load()
  assert.equal(second.host('host_alpha').routes.length, 1, 'no duplicate default line')
  assert.equal(second.host('host_alpha').activeRouteId, 'r1')
  assert.deepEqual(second.host('host_alpha').routes, firstRoutes)

  const third = new RemoteStore({ dshHome: home, secrets: false })
  await third.load()
  assert.deepEqual(third.host('host_alpha').routes, firstRoutes)
  assert.deepEqual(third.host('host_alpha').forwards, [])
  assert.equal((await readDisk(home)).version, EXPECTED_VERSION)
})

test('a host that already carries routes is completed field by field, never duplicated', async (t) => {
  const home = await makeHome(t)
  await seedState(home, v2State([
    v2Host({
      // A partially written route list (hand-edited file, or a future writer
      // that saved fewer fields). Migration fills gaps only.
      routes: [
        { id: 'r1', host: 'a.example.com', port: 2200 },
        { id: 'r2', name: '备用', host: 'b.example.com', port: 22, username: 'bob', priority: 1, lastOkAt: '2025-12-31T00:00:00.000Z', failCount: 2, lastErrorAt: '2025-12-30T00:00:00.000Z', source: 'manual', sourceAlias: '' }
      ],
      activeRouteId: 'r2',
      forwards: [{ id: 'fw1', bindHost: '127.0.0.1', bindPort: 8080, targetHost: '127.0.0.1', targetPort: 3000 }]
    })
  ]))
  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()

  const host = store.host('host_alpha')
  assert.equal(host.routes.length, 2, 'existing lines are kept as they are')
  assert.deepEqual(host.routes.map((route) => route.id), ['r1', 'r2'])
  const [primary, backup] = host.routes
  // Missing fields inherit the device address and pick sane defaults.
  assert.equal(primary.name, '默认')
  assert.equal(primary.username, 'alice')
  assert.equal(primary.host, 'a.example.com')
  assert.equal(primary.port, 2200)
  assert.equal(primary.priority, 0)
  assert.equal(primary.failCount, 0)
  assert.equal(primary.source, 'manual')
  // Fields that were already present survive untouched.
  assert.equal(backup.name, '备用')
  assert.equal(backup.username, 'bob')
  assert.equal(backup.priority, 1)
  assert.equal(backup.lastOkAt, '2025-12-31T00:00:00.000Z')
  assert.equal(backup.failCount, 2)
  assert.equal(host.activeRouteId, 'r2', 'a valid selection stays selected')
  assert.equal(host.forwards.length, 1)
  assert.equal(host.forwards[0].id, 'fw1')

  // And a reload does not append a third, implicit line.
  const again = new RemoteStore({ dshHome: home, secrets: false })
  await again.load()
  assert.equal(again.host('host_alpha').routes.length, 2)
})

test('settings carry the v3 defaults, including an empty local editor', async (t) => {
  const home = await makeHome(t)
  // Empty install: no state.json at all.
  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()
  assert.equal(store.state.version, EXPECTED_VERSION)
  assert.equal(store.settings.localEditor, '')
  const saved = await readDisk(home)
  assert.equal(saved.version, EXPECTED_VERSION)
  assert.equal(saved.settings.localEditor, '')

  // An old file with its own settings keeps them and gains the new field.
  const home2 = await makeHome(t)
  await seedState(home2, v2State([v2Host({ routes: undefined, activeRouteId: undefined })]))
  const migrated = new RemoteStore({ dshHome: home2, secrets: false })
  await migrated.load()
  assert.equal(migrated.settings.pollIntervalMs, 5000)
  assert.equal(migrated.settings.defaultHostId, 'host_alpha')
  assert.equal(migrated.settings.localEditor, '')
  assert.equal(migrated.settings.zcodeImportDone, true)
})

test('the route list reaches disk and machines.json is left alone', async (t) => {
  const home = await makeHome(t)
  // A neighbouring file the plugin must never rewrite.
  const machines = join(home, 'ssh-remote', 'machines.json')
  await writeFile(machines, '{"machines":[{"id":"m1","label":"keep me"}]}\n')
  await seedState(home, v2State([v2Host()]))

  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()
  // A route health update, exactly what the transport writes on success.
  const host = store.host('host_alpha')
  host.routes[0].lastOkAt = '2026-02-03T04:05:06.000Z'
  host.routes[0].failCount = 0
  host.activeRouteId = host.routes[0].id
  await store.save()

  const saved = await readDisk(home)
  assert.equal(saved.hosts[0].routes[0].lastOkAt, '2026-02-03T04:05:06.000Z')
  assert.equal(await readFile(machines, 'utf8'), '{"machines":[{"id":"m1","label":"keep me"}]}\n')
  assert.equal(existsSync(join(home, 'ssh-remote', 'state.json.corrupt')), false)
})