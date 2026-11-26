// R2 (M7c acceptance): DSH identifies a native workspace by `fs.realpath`.
// Our anchor projection used to compare `resolve()+toLowerCase()` and stored
// whatever spelling it passed to `registry.create`. When `~/.dsh` sits behind
// a junction, a symlink, a subst drive or an 8.3 short name (`ADMINI~1` vs
// `Administrator`), the same anchor has two spellings: the store keeps one,
// DSH keeps the realpath, and anchor sessions stop grouping / the bridge does
// not attach / the hover patch misses its row.
//
// These tests build a real directory whose two spellings differ (the temp root
// itself is enough on Windows when os.tmpdir() is an 8.3 name; otherwise a
// directory junction/symlink is used, and the test is skipped only when the
// platform gives us no alias at all). DSH itself is modelled by a fake
// registry that canonicalises on `create`, the same way `dsh-workspace` does.
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import {
  attachAnchorSessions,
  canonicalLocalPath,
  forgetNativeWorkspace,
  reconcileNativeWorkspaces,
  renameNativeWorkspace,
  workspaceForAnchor
} from '../lib/native.js'
import { registerHostRoutes } from '../lib/routes/hosts.js'
import { safeId } from '../lib/util.js'

const OVERVIEW = '/ssh-remote/overview'

function makeStore(workspaces, root) {
  const hosts = []
  const rows = workspaces.map((workspace) => ({ hostId: 'h1', ...workspace }))
  return {
    root,
    hosts,
    get workspaces() {
      return rows
    },
    settings: {},
    host: (id) => hosts.find((row) => row.id === id) || null,
    workspace: (id) => rows.find((row) => row.id === id) || null,
    async patchWorkspace(id, patch) {
      const row = rows.find((item) => item.id === id)
      if (row) Object.assign(row, patch)
      return row || null
    }
  }
}

function workspace(id, extra = {}) {
  return { id, name: id, hostId: 'h1', remotePath: `/srv/${id}`, ...extra }
}

/**
 * A store root reachable through two different spellings. On Windows the
 * process temp directory is usually the 8.3 `ADMINI~1` form, so every child
 * already has a distinct realpath. When it does not (long temp path, POSIX),
 * create a directory junction/symlink alias for the very same directory.
 * Returns null when neither route works, so the caller can skip honestly.
 */
async function makeAliasedRoot() {
  const base = await mkdtemp(join(tmpdir(), 'dsh-ssh-native-realpath-'))
  const realBase = realpathSync.native(base)
  if (realBase !== base) {
    return { storeRoot: base, realRoot: realBase, cleanup: () => rm(base, { recursive: true, force: true }) }
  }
  const alias = join(base, 'alias')
  try {
    await symlink(base, alias, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    await rm(base, { recursive: true, force: true })
    return null
  }
  return { storeRoot: alias, realRoot: realBase, cleanup: () => rm(base, { recursive: true, force: true }) }
}

/** Create one anchor directory whose stored spelling differs from its realpath. */
async function makeFixture(t, id = 'ws-a') {
  const root = await makeAliasedRoot()
  if (!root) {
    t.skip('no junction/symlink/8.3 alias available on this platform')
    return null
  }
  const anchor = join(root.storeRoot, 'anchors', safeId(id))
  await mkdir(anchor, { recursive: true })
  const canonicalAnchor = realpathSync.native(anchor)
  if (canonicalAnchor === anchor) {
    await root.cleanup()
    t.skip('the temp directory did not produce two spellings for the same directory')
    return null
  }
  return { ...root, anchor, canonicalAnchor }
}

function canonical(value) {
  const absolute = resolve(String(value ?? ''))
  try {
    return realpathSync.native(absolute)
  } catch {
    return absolute
  }
}

/**
 * Minimal model of `@deepseek-ai/dsh-workspace`: `create` canonicalises with
 * fs.realpath, reuses an entity for the same canonical path, and an entity
 * only accepts a session whose header cwd canonicalises to its own path.
 */
function makeRegistry() {
  const rows = new Map()
  const headers = new Map()
  let nextId = 0

  function entity(record) {
    return {
      get id() {
        return record.id
      },
      get path() {
        return record.path
      },
      get title() {
        return record.title
      },
      get sessionIds() {
        return record.sessionIds
      },
      async setTitle(value) {
        record.title = String(value)
      },
      async attachSession(sessionId) {
        const id = String(sessionId)
        const header = headers.get(id)
        if (!header) throw new Error(`cannot attach session '${id}': no stored header`)
        if (canonical(header.cwd) !== record.path) {
          throw new Error(`cannot attach session '${id}': its cwd resolves to '${canonical(header.cwd)}'`)
        }
        if (!record.sessionIds.includes(id)) record.sessionIds = [id, ...record.sessionIds]
      }
    }
  }

  return {
    headers,
    get(id) {
      return rows.get(String(id))
    },
    list() {
      return [...rows.values()]
    },
    async create(path, title) {
      const target = canonical(path)
      const existing = [...rows.values()].find((row) => row.path === target)
      if (existing) return existing
      nextId += 1
      const item = entity({ id: `native-${nextId}`, path: target, title, sessionIds: [] })
      rows.set(item.id, item)
      return item
    },
    async delete(id) {
      return rows.delete(String(id))
    },
    async resolveByPath(path) {
      const target = canonical(path)
      return [...rows.values()].find((row) => row.path === target) || null
    },
    async listStoredHeaders() {
      return [...headers.values()]
    },
    async indexHeaders(list) {
      for (const header of list || []) {
        if (header && header.id !== undefined) headers.set(String(header.id), header)
      }
    }
  }
}

function ctxFor(registry) {
  return { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }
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
  return new Promise((resolveBody, reject) => {
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) {
        try {
          resolveBody({ status: this.statusCode, body: JSON.parse(text) })
        } catch (error) {
          reject(error)
        }
      }
    }
    Promise.resolve(handler({ method: 'GET', url: OVERVIEW }, res)).catch(reject)
  })
}

test('workspaceForAnchor matches a legacy spelling against the realpath cwd', async (t) => {
  const fixture = await makeFixture(t)
  if (!fixture) return
  try {
    // old store: nativePath was saved in the spelling we happened to pass to
    // DSH; the session header carries DSH's realpath form.
    const store = makeStore([workspace('ws-a', { name: 'Project', nativePath: fixture.anchor })], fixture.storeRoot)
    assert.equal(workspaceForAnchor(store, fixture.canonicalAnchor)?.id, 'ws-a')
    assert.equal(workspaceForAnchor(store, fixture.anchor)?.id, 'ws-a')

    // new store: nativePath is canonical, the cwd may still be the old spelling
    // (e.g. the anchor path cached by an older client).
    store.workspaces[0].nativePath = fixture.canonicalAnchor
    assert.equal(workspaceForAnchor(store, fixture.anchor)?.id, 'ws-a')

    // repeated resolution is a pure read: no duplicate store row, no mutation.
    const before = store.workspaces.length
    assert.equal(workspaceForAnchor(store, fixture.canonicalAnchor)?.id, 'ws-a')
    assert.equal(workspaceForAnchor(store, fixture.canonicalAnchor)?.id, 'ws-a')
    assert.equal(store.workspaces.length, before)

    // an unrelated anchor under the same root must never match.
    assert.equal(workspaceForAnchor(store, join(fixture.storeRoot, 'anchors', 'unknown')), null)
  } finally {
    await fixture.cleanup()
  }
})

test('anchor sessions attach across the two spellings of one anchor', async (t) => {
  const fixture = await makeFixture(t)
  if (!fixture) return
  try {
    const entity = {
      id: 'native-1',
      path: fixture.canonicalAnchor,
      sessionIds: [],
      async attachSession(sessionId) {
        this.sessionIds = [sessionId, ...this.sessionIds]
      }
    }
    const registry = { async indexHeaders() {} }
    const headers = [
      { id: 's-old', cwd: fixture.canonicalAnchor, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 's-new', cwd: fixture.anchor, createdAt: '2026-02-01T00:00:00.000Z' },
      { id: 's-other', cwd: join(fixture.storeRoot, 'elsewhere'), createdAt: '2026-03-01T00:00:00.000Z' }
    ]

    const result = await attachAnchorSessions({
      registry,
      entity,
      path: fixture.anchor,
      headers,
      log: () => {}
    })

    assert.equal(result.wanted, 2, 'both spellings belong to the same anchor')
    assert.equal(result.attached, 2)
    // Oldest first, then prepended by attachSession -> sidebar (newest first) order.
    assert.deepEqual([...entity.sessionIds], ['s-new', 's-old'])
  } finally {
    await fixture.cleanup()
  }
})

test('rename and forget find a row through the other spelling of its path', async (t) => {
  const fixture = await makeFixture(t)
  if (!fixture) return
  try {
    const registry = makeRegistry()
    const entity = await registry.create(fixture.anchor, 'Old title')
    const store = makeStore([
      workspace('ws-a', { name: 'New title', nativePath: fixture.anchor })
    ], fixture.storeRoot)

    // No nativeWorkspaceId: the row is found by path, which must canonicalise.
    assert.equal(await renameNativeWorkspace({
      ctx: ctxFor(registry),
      store,
      workspace: store.workspace('ws-a'),
      log: () => {}
    }), true)
    assert.equal(entity.title, 'New title')

    assert.equal(await forgetNativeWorkspace({
      ctx: ctxFor(registry),
      store,
      workspace: store.workspace('ws-a'),
      log: () => {}
    }), true)
    assert.equal(registry.list().length, 0)
  } finally {
    await fixture.cleanup()
  }
})

test('reconcile stores the registry realpath form of the anchor', async (t) => {
  const fixture = await makeFixture(t)
  if (!fixture) return
  try {
    const store = makeStore([
      workspace('ws-a', { name: 'Project', nativePath: fixture.anchor })
    ], fixture.storeRoot)
    const registry = makeRegistry()
    registry.headers.set('s-old', {
      id: 's-old',
      cwd: fixture.canonicalAnchor,
      createdAt: '2026-01-01T00:00:00.000Z'
    })

    const result = await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })

    assert.equal(result.available, true)
    assert.equal(store.workspace('ws-a').nativeWorkspaceId, registry.list()[0].id)
    // The store now keeps DSH's canonical spelling, not the input spelling.
    assert.equal(store.workspace('ws-a').nativePath, fixture.canonicalAnchor)
    assert.equal(result.rows[0].nativePath, fixture.canonicalAnchor)
    // The anchor session was grouped even though its header uses the realpath
    // spelling while the store record started with the 8.3 spelling.
    assert.deepEqual([...registry.list()[0].sessionIds], ['s-old'])
  } finally {
    await fixture.cleanup()
  }
})

test('two spellings of one anchor project one row and report the realpath form', async (t) => {
  const fixture = await makeFixture(t)
  if (!fixture) return
  try {
    const store = makeStore([
      workspace('ws-first', { name: 'My Project', nativePath: fixture.anchor }),
      workspace('ws-duplicate', { name: 'My Project (old)', nativePath: fixture.canonicalAnchor })
    ], fixture.storeRoot)

    const { status, body } = await overviewOf(store)

    assert.equal(status, 200)
    // Both records resolve to the same realpath, so only the first paints a row.
    assert.deepEqual(body.workspaces.map((row) => row.id), ['ws-first'])
    // The hover patch matches against DSH's realpath spelling, so /overview must
    // hand it that spelling even though the record still says `nativePath: A`.
    assert.equal(body.workspaces[0].anchorPath, fixture.canonicalAnchor)
    assert.equal(store.workspaces[0].nativePath, fixture.anchor, 'reading /overview must not migrate the store')
  } finally {
    await fixture.cleanup()
  }
})

test('a missing anchor path falls back to its absolute spelling', () => {
  const missing = join(tmpdir(), 'dsh-ssh-native-realpath-missing', 'anchors', 'ws-a')
  assert.equal(canonicalLocalPath(missing), missing)
  assert.equal(canonicalLocalPath(`${missing}${resolve('/') === '/' ? '/' : '\\'}`), missing)
})
