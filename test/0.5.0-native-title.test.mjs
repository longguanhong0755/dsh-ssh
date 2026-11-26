// 0.5.0 M2 (native workspace surface), Stage A: title identity and display
// fields (spec S.1/S.2).
//
// A remote project's sidebar title used to be a derived handle
// (`remote-<safeId>`) or the bare directory name. The user-facing identity is
// now `<设备> · <目录名>`, with `deviceName`/`displayName` stored on the record
// and `displayPath`/`displayCwd`/`deviceLabel` derived into /overview. The
// migration is display-only and idempotent (no store version bump): it must not
// move an anchor, change `nativePath`/`nativeWorkspaceId`, rebuild a session,
// or rewrite a title the user chose.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isLegacyAutoWorkspaceName,
  reconcileNativeWorkspaces,
  remoteDirectoryName,
  workspaceDeviceName,
  workspaceDisplayFields,
  workspaceDisplayTitle
} from '../lib/native.js'
import { RemoteStore } from '../lib/store.js'
import { registerHostRoutes } from '../lib/routes/hosts.js'
import { safeId } from '../lib/util.js'

const HOST = {
  id: 'host-1',
  kind: 'ssh',
  name: 'dev-1',
  host: '192.0.2.10',
  hostname: 'build',
  username: 'u',
  port: 22,
  auth: { kind: 'password' }
}

const LEGACY_PATH = '/home/u/projects/demo'
const LEGACY_NAME = `remote-${safeId(LEGACY_PATH)}`

function workspace(extra = {}) {
  return {
    id: 'ws-legacy',
    hostId: 'host-1',
    remotePath: LEGACY_PATH,
    name: LEGACY_NAME,
    // Anchor identity: the migration must leave all three untouched.
    nativeWorkspaceId: 'native-7',
    nativePath: join('C:', 'state', 'anchors', 'ws-legacy'),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...extra
  }
}

async function seedHome(rows = [workspace()], hosts = [HOST]) {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-ssh-title-'))
  const root = join(dshHome, 'ssh-remote')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'state.json'), JSON.stringify({
    version: 3,
    hosts,
    workspaces: rows,
    settings: {}
  }, null, 2), 'utf8')
  return dshHome
}

function openStore(dshHome) {
  return new RemoteStore({ dshHome, secrets: false, log: () => {} })
}

test('S.1: the default title is <设备> · <目录名>', () => {
  assert.equal(remoteDirectoryName('/home/u/projects/demo'), 'demo')
  assert.equal(remoteDirectoryName('/home/u/projects/demo/'), 'demo')
  assert.equal(remoteDirectoryName('D:\\work\\demo'), 'demo')
  assert.equal(remoteDirectoryName('D:\\work\\demo\\'), 'demo')
  assert.equal(remoteDirectoryName('~'), '~')
  assert.equal(remoteDirectoryName('/'), '')
  assert.equal(remoteDirectoryName(''), '')

  assert.equal(workspaceDeviceName(HOST, {}), 'dev-1')
  // A record whose host was removed keeps the device name it was saved with.
  assert.equal(workspaceDeviceName(null, { hostName: 'saved-device' }), 'saved-device')
  assert.equal(workspaceDeviceName({ host: '198.51.100.4' }, { hostId: 'host-2' }), '198.51.100.4')

  const fields = workspaceDisplayFields(HOST, { id: 'ws-a', remotePath: LEGACY_PATH, name: LEGACY_NAME })
  assert.deepEqual(fields, {
    deviceName: 'dev-1',
    remotePath: LEGACY_PATH,
    displayName: 'dev-1 · demo'
  })
  // Windows spelling is preserved verbatim, never rewritten to POSIX.
  assert.equal(workspaceDisplayFields(HOST, { remotePath: 'D:\\work\\demo' }).displayName, 'dev-1 · demo')
})

test('S.1: only the legacy derived name is auto-migrated', () => {
  assert.equal(isLegacyAutoWorkspaceName({ remotePath: LEGACY_PATH, name: LEGACY_NAME }), true)
  assert.equal(isLegacyAutoWorkspaceName({ remotePath: LEGACY_PATH, name: '我的应用' }), false)
  // A user name that merely looks similar is not the derived handle.
  assert.equal(isLegacyAutoWorkspaceName({ remotePath: LEGACY_PATH, name: 'remote-demo' }), false)
  assert.equal(isLegacyAutoWorkspaceName({ remotePath: '/srv/demo', name: LEGACY_NAME }), false)

  assert.equal(workspaceDisplayTitle({ remotePath: LEGACY_PATH, name: LEGACY_NAME }, HOST), 'dev-1 · demo')
  assert.equal(workspaceDisplayTitle({ remotePath: LEGACY_PATH, name: '我的应用' }, HOST), '我的应用')
  // No host record and no title: directory name, never the id.
  assert.equal(workspaceDisplayTitle({ id: 'ws-a', remotePath: '/srv/app', name: '' }), 'app')
})

test('S.1: loading a legacy state migrates the title once, display-only', async () => {
  const dshHome = await seedHome([
    workspace(),
    workspace({ id: 'ws-user', remotePath: '/srv/app', name: '我的应用', nativeWorkspaceId: '', nativePath: '' }),
    workspace({ id: 'ws-orphan', hostId: 'host-gone', remotePath: '/srv/orphan', name: `remote-${safeId('/srv/orphan')}` })
  ])
  const store = openStore(dshHome)
  await store.load()

  const migrated = store.workspace('ws-legacy')
  assert.equal(migrated.name, 'dev-1 · demo')
  assert.equal(migrated.deviceName, 'dev-1')
  assert.equal(migrated.displayName, 'dev-1 · demo')
  // Display-only: anchor identity, path and timestamps are untouched.
  assert.equal(migrated.nativeWorkspaceId, 'native-7')
  assert.equal(migrated.nativePath, join('C:', 'state', 'anchors', 'ws-legacy'))
  assert.equal(migrated.createdAt, '2026-01-01T00:00:00.000Z')
  assert.equal(migrated.updatedAt, '2026-01-02T00:00:00.000Z')
  assert.equal(isLegacyAutoWorkspaceName(migrated), false)

  // A user title is never rewritten; the display identity is still recorded.
  const renamed = store.workspace('ws-user')
  assert.equal(renamed.name, '我的应用')
  assert.equal(renamed.displayName, 'dev-1 · app')

  // A record whose host is gone still gets a display name from its directory.
  const orphan = store.workspace('ws-orphan')
  assert.equal(orphan.name, 'orphan')
  assert.equal(orphan.displayName, 'orphan')

  // No store version bump: the migration must keep v3.
  assert.equal(store.state.version, 3)

  // Idempotent: a second process loads the same file and changes nothing.
  const snapshot = JSON.parse(JSON.stringify(store.workspaces))
  const again = openStore(dshHome)
  await again.load()
  assert.deepEqual(JSON.parse(JSON.stringify(again.workspaces)), snapshot)
})

test('S.1: a newly created workspace is titled from its resolved identity', async () => {
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-ssh-title-new-'))
  const store = openStore(dshHome)
  await store.load()
  await store.upsertHost(HOST)
  const record = await store.upsertWorkspace({
    id: 'ws-new',
    hostId: 'host-1',
    remotePath: '/srv/app',
    name: ''
  })
  assert.equal(record.name, 'dev-1 · app')
  assert.equal(record.displayName, 'dev-1 · app')
  assert.equal(record.deviceName, 'dev-1')

  // A caller-provided title wins, but the display identity is still stored.
  const named = await store.upsertWorkspace({
    id: 'ws-named',
    hostId: 'host-1',
    remotePath: '/srv/other',
    name: '支付服务'
  })
  assert.equal(named.name, '支付服务')
  assert.equal(named.displayName, 'dev-1 · other')
})

test('S.1: the projected row title is the display name, not the derived handle', async () => {
  const rows = [workspace({ name: LEGACY_NAME })]
  const hosts = [HOST]
  const store = {
    root: join(tmpdir(), 'dsh-ssh-title-projection'),
    get workspaces() {
      return rows
    },
    get hosts() {
      return hosts
    },
    host: (id) => hosts.find((row) => row.id === id) || null,
    workspace: (id) => rows.find((row) => row.id === id) || null,
    async patchWorkspace(id, patch) {
      const row = rows.find((item) => item.id === id)
      if (row) Object.assign(row, patch)
      return row || null
    }
  }
  const created = []
  const registry = {
    get: (id) => created.find((entity) => entity.id === id),
    list: () => created,
    async create(path, title) {
      const entity = {
        id: `native-${created.length + 1}`,
        path,
        title,
        sessionIds: [],
        async setTitle(next) {
          this.title = String(next)
        }
      }
      created.push(entity)
      return entity
    },
    async delete() {
      return false
    },
    async resolveByPath() {
      return null
    },
    async listStoredHeaders() {
      return []
    },
    async indexHeaders() {}
  }
  const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }

  const result = await reconcileNativeWorkspaces({ ctx, store, log: () => {} })
  assert.equal(result.available, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].title, 'dev-1 · demo')
  assert.equal(result.rows[0].displayName, 'dev-1 · demo')
})

test('S.2: /overview carries displayPath/displayCwd/deviceLabel, never the anchor', async () => {
  const rows = [workspace({ name: '我的应用', remotePath: '/srv/app' })]
  const store = {
    root: join(tmpdir(), 'dsh-ssh-title-overview'),
    get workspaces() {
      return rows
    },
    get hosts() {
      return [HOST]
    },
    host: (id) => (id === 'host-1' ? HOST : null),
    workspace: (id) => rows.find((row) => row.id === id) || null,
    async patchWorkspace() {
      return null
    }
  }
  const routes = new Map()
  registerHostRoutes({
    route: (path, handler) => routes.set(path, handler),
    ctx: {},
    store,
    pool: {},
    manager: { installing: new Map() },
    jobs: {},
    bridge: {},
    log: () => {}
  })
  const handler = routes.get('/ssh-remote/overview')
  assert.equal(typeof handler, 'function')
  const body = await new Promise((resolveBody, reject) => {
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) {
        try {
          resolveBody(JSON.parse(text))
        } catch (error) {
          reject(error)
        }
      }
    }
    Promise.resolve(handler({ method: 'GET', url: '/ssh-remote/overview' }, res)).catch(reject)
  })

  const row = body.workspaces[0]
  assert.equal(row.id, 'ws-legacy')
  assert.equal(row.name, '我的应用')
  assert.equal(row.displayPath, '/srv/app')
  assert.equal(row.displayCwd, '/srv/app')
  assert.equal(row.deviceLabel, 'dev-1')
  // The anchor stays available for matching, and no display field carries it.
  assert.ok(row.anchorPath.includes('anchors'))
  for (const value of [row.displayPath, row.displayCwd, row.deviceLabel]) {
    assert.ok(!String(value).includes('anchors'))
  }
  assert.equal(Object.hasOwn(row, 'nativePath'), false, 'a local path must not reach the client')
})