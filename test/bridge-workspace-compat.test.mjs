// I.2.6: agents-anywhere reads the same workspace projection as the desktop
// sidebar. A remote project must stay one readable row: the anchor directory is
// an internal handle (never a title or a path in UI copy), and a stale store
// record that resolves to the same anchor must not paint the project twice.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'

import { reconcileNativeWorkspaces, workspaceForAnchor } from '../lib/native.js'
import { registerHostRoutes } from '../lib/routes/hosts.js'
import { safeId } from '../lib/util.js'

const OVERVIEW = '/ssh-remote/overview'

function makeStore(workspaces, root = join(tmpdir(), 'dsh-ssh-bridge-fixture')) {
  const hosts = []
  return {
    root,
    hosts,
    workspaces,
    settings: {},
    host: (id) => hosts.find((row) => row.id === id) || null,
    workspace: (id) => workspaces.find((row) => row.id === id) || null,
    async patchWorkspace(id, patch) {
      const row = workspaces.find((item) => item.id === id)
      if (row) Object.assign(row, patch)
      return row || null
    }
  }
}

function workspace(id, extra = {}) {
  return { id, name: id, hostId: 'h1', remotePath: `/srv/${id}`, ...extra }
}

/** Drive the registered overview handler with a fake Node response. */
function overviewOf(store) {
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
  const handler = routes.get(OVERVIEW)
  assert.equal(typeof handler, 'function', 'the overview route must stay registered')
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) {
        try {
          resolve({ status: this.statusCode, body: JSON.parse(text) })
        } catch (error) {
          reject(error)
        }
      }
    }
    Promise.resolve(handler({ method: 'GET', url: OVERVIEW }, res)).catch(reject)
  })
}

test('a stale record that resolves to the same anchor is projected once', async () => {
  const anchor = join(tmpdir(), 'dsh-anchors', 'proj')
  const store = makeStore([
    workspace('ws-first', { name: 'My Project', nativePath: anchor }),
    // Same directory, written differently: the projection compares resolved
    // paths, and on Windows also ignores case.
    workspace('ws-duplicate', { name: 'My Project (old)', nativePath: `${anchor}${sep}sub${sep}..` }),
    workspace('ws-other', { name: 'Other Project', nativePath: join(tmpdir(), 'dsh-anchors', 'other') })
  ])

  const { status, body } = await overviewOf(store)

  assert.equal(status, 200)
  assert.deepEqual(body.workspaces.map((row) => row.id), ['ws-first', 'ws-other'])
  assert.equal(body.workspaces[0].anchorPath, anchor)
})

test('windows paths that differ only by case are one project', { skip: process.platform !== 'win32' }, async () => {
  const anchor = join(tmpdir(), 'dsh-anchors', 'Proj')
  const store = makeStore([
    workspace('ws-first', { nativePath: anchor }),
    workspace('ws-case', { nativePath: anchor.toUpperCase() })
  ])

  const { body } = await overviewOf(store)

  assert.deepEqual(body.workspaces.map((row) => row.id), ['ws-first'])
})

test('different anchors with the same basename are never collapsed', async () => {
  const base = join(tmpdir(), 'dsh-anchors')
  const store = makeStore([
    workspace('ws-a', { nativePath: join(base, 'team-a', 'proj') }),
    workspace('ws-b', { nativePath: join(base, 'team-b', 'proj') })
  ])

  const { body } = await overviewOf(store)

  assert.deepEqual(body.workspaces.map((row) => row.id), ['ws-a', 'ws-b'])
})

test('every projected workspace carries its anchor, prefixed by the store root', async () => {
  const root = join(tmpdir(), 'dsh-anchors-root')
  const projected = join(tmpdir(), 'registry-moved', 'proj')
  const store = makeStore([
    workspace('ws-moved', { nativePath: projected }),
    workspace('ws-fresh', { nativePath: '' })
  ], root)

  const { body } = await overviewOf(store)

  assert.equal(body.workspaces.length, 2)
  assert.equal(body.workspaces[0].anchorPath, projected)
  assert.equal(body.workspaces[1].anchorPath, join(root, 'anchors', safeId('ws-fresh')))
  for (const row of body.workspaces) {
    assert.ok(row.anchorPath, `${row.id} needs an anchorPath`)
  }
  // The fallback (no registry path yet) lives under the plugin's own anchor root.
  assert.ok(body.workspaces[1].anchorPath.includes(`${sep}anchors${sep}`) || body.workspaces[1].anchorPath.includes('/anchors/'))
})

test('the anchor path never leaks into any UI copy field', async () => {
  const anchor = join(tmpdir(), 'dsh-anchors', 'proj')
  const store = makeStore([
    workspace('ws-a', { name: 'Readable Project', hostName: 'dev-box', nativePath: anchor })
  ])

  const { body } = await overviewOf(store)
  const row = body.workspaces[0]
  const copy = [row.name, row.hostName, row.remotePath, row.host, row.username, row.unit].filter((value) => typeof value === 'string')

  for (const value of copy) {
    assert.ok(!value.includes('anchors'), `UI copy must not show the anchor directory: ${value}`)
  }
  // Only the dedicated field may carry it; a future field must not copy it in.
  for (const [key, value] of Object.entries(row)) {
    if (key === 'anchorPath' || typeof value !== 'string') continue
    assert.ok(!value.includes(anchor), `field ${key} leaked the anchor path`)
  }
})

test('repeated createSession on an anchor reuses the workspace and adds no row', async () => {
  const root = join(tmpdir(), 'dsh-anchors-root')
  const store = makeStore([workspace('ws-a', { nativePath: join(root, 'anchors', 'ws-a') })], root)
  const anchor = store.workspaces[0].nativePath
  const before = store.workspaces.length

  const first = workspaceForAnchor(store, anchor)
  const second = workspaceForAnchor(store, anchor)

  assert.equal(first?.id, 'ws-a')
  assert.equal(second?.id, 'ws-a')
  assert.equal(store.workspaces.length, before)
  // An anchor the plugin does not know about must not create a store row either.
  assert.equal(workspaceForAnchor(store, join(root, 'anchors', 'unknown')), null)
  assert.equal(store.workspaces.length, before)
  const { body } = await overviewOf(store)
  assert.equal(body.workspaces.length, before)
})

test('the projected row title is readable and devices stay a subtitle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-native-'))
  const entity = { id: 'native-1', path: '', title: '', sessionIds: [], setTitle: async (next) => { entity.title = next } }
  const registry = {
    list: () => [entity],
    get: () => undefined,
    async create(pathValue, title) {
      entity.path = pathValue
      entity.title = title
      return entity
    },
    async listStoredHeaders() { return [] },
    async indexHeaders() {}
  }
  const store = makeStore([
    workspace('ws-a', { name: 'Readable Project', remotePath: '/srv/readable', nativePath: '' })
  ], root)

  try {
    await reconcileNativeWorkspaces({ ctx: { get: (name) => name === 'workspaceRegistry' ? registry : undefined }, store, log: () => {} })
    assert.equal(entity.title, 'Readable Project')
    assert.ok(!entity.title.includes('anchors'), 'the row title must never be the anchor directory')
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  // `hideProjectDeviceNames` has exactly two states in the row decorator: the
  // device label is either appended as a subtitle or hidden but kept on hover.
  // The native title text itself is never rewritten with the device label.
  const source = await readFile(new URL('../lib/client/86-row-decoration.js', import.meta.url), 'utf8')
  assert.match(source, /const hideDeviceName = rowMeta\.settings\?\.hideProjectDeviceNames === true/u)
  assert.match(source, /const label = workspace\.hostName \|\| workspace\.host \|\| ''/u)
  assert.match(source, /device\.textContent = label/u)
  assert.match(source, /device\.hidden = hideDeviceName/u)
  assert.match(source, /if \(hideDeviceName\) \{\s*\n\s*device\.title = label/u)
  assert.ok(!/title\.textContent\s*=/u.test(source), 'the project title must stay the readable name')
})