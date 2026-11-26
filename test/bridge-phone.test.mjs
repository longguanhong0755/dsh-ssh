// M7c (spec I.2.6): the phone side of the bridge.
//
// agents-anywhere never renders our UI: it reads the same
// `ctx.workspaceRegistry` the desktop sidebar reads, and creates sessions
// through the same registry. Its call sites (plugin
// @agents-anywhere/dsh-bridge-next, read-only, lib/index.js) are:
//
//   listWorkspaces -> workspaceRegistry.list().map(w => ({
//                       id: w.id, title: w.title, path: w.path,
//                       sessionIds: [...w.sessionIds] }))          (line 7121)
//   create session -> const path = await realpath(cwd)             (line 7264)
//                     sessionController.create({ sessionId, cwd: path })
//                     (await workspaceRegistry.create(path))
//                       .attachSession(id)                         (line 7307)
//   session lists -> sessionQuery.listSessions() + header.cwd      (line 5809/8322)
//
// So the acceptance questions are answerable offline: does each remote project
// stay ONE registry row, does that row carry the readable project name, is the
// anchor path the row `path` (never a title), and does `create(anchor)` reuse
// the row instead of painting a duplicate.
//
// The fake registry below models `@deepseek-ai/dsh-workspace` (the DSH
// implementation, read from the installed app.asar reference) because the real
// service needs the whole DSH kernel:
//   - the one uniqueness canon is `fs.realpath` (src/paths.ts:52-57), so
//     `create` canonicalizes, requires a directory, then reuses an existing
//     entity with that canonical path and keeps its title
//     (src/index.ts:238-260 + createCanonical:532-535);
//   - `resolveByPath(path)` never creates (src/index.ts:524-530);
//   - `WorkspaceEntity.attachSession` validates that the session header cwd
//     realpath-normalizes to the record path and dedupes membership; a new id
//     is prepended (src/entity.ts:110-150);
//   - `sessionIds` is filtered through the registry header index
//     (`candidateMatches`, src/index.ts:201).
// Everything asserted about *our* projection goes through the real
// lib/native.js + lib/routes/hosts.js; only the DSH service is modelled.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'

import { attachAnchorSessions, reconcileNativeWorkspaces, workspaceForAnchor } from '../lib/native.js'
import { registerHostRoutes } from '../lib/routes/hosts.js'
import { safeId } from '../lib/util.js'

const OVERVIEW = '/ssh-remote/overview'

/**
 * dsh-workspace `realpathNormalize` (src/paths.ts): `fs.realpath` and nothing
 * else — no lowercasing, no `resolve` fallback for the canon. The fallback here
 * only serves headers whose directory is gone, which never reach
 * `attachSession`.
 */
async function canonicalize(value) {
  const absolute = resolve(String(value ?? ''))
  try {
    return await realpath(absolute)
  } catch {
    return absolute
  }
}

/**
 * Reference model of one `WorkspaceEntity` (dsh-workspace src/entity.ts).
 */
function makeEntity(registry, id, path, title) {
  const record = { id, path, title, sessionIds: [] }
  return {
    get id() { return record.id },
    get path() { return record.path },
    get title() { return record.title },
    get sessionIds() {
      return record.sessionIds.filter((sessionId) => registry.sessionPaths.get(sessionId) === record.path)
    },
    async setTitle(next) {
      record.title = String(next)
      registry.calls.push({ kind: 'setTitle', id: record.id, title: record.title })
    },
    async attachSession(sessionId) {
      const id = String(sessionId)
      const header = registry.headers.get(id)
      if (!header) throw new Error(`cannot attach session '${id}': no stored header`)
      const cwd = await canonicalize(header.cwd)
      if (cwd !== record.path) {
        throw new Error(`cannot attach session '${id}': its cwd resolves to '${cwd}'`)
      }
      registry.sessionPaths.set(id, record.path)
      if (!record.sessionIds.includes(id)) record.sessionIds = [id, ...record.sessionIds]
      registry.calls.push({ kind: 'attachSession', id: record.id, sessionId: id })
    }
  }
}

/** Reference model of `@deepseek-ai/dsh-workspace` WorkspaceRegistry. */
class ReferenceWorkspaceRegistry {
  constructor() {
    this.entities = new Map()
    this.order = []
    this.headers = new Map()
    this.sessionPaths = new Map()
    this.calls = []
  }

  list() {
    return this.order.map((id) => this.entities.get(id)).filter(Boolean)
  }

  get(id) {
    return this.entities.get(String(id))
  }

  /** Reuse by canonical path; only a new record can set a title. */
  async create(path, title) {
    const canonical = await canonicalize(path)
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error(`cannot create a workspace at '${canonical}': path is not a directory`)
    }
    this.calls.push({ kind: 'create', path: canonical, title: title === undefined ? null : String(title) })
    const existing = await this.resolveByPath(canonical)
    if (existing) return existing
    const id = `native-${this.entities.size + 1}`
    const entity = makeEntity(this, id, canonical, title === undefined ? canonical.split(sep).pop() : String(title))
    this.entities.set(id, entity)
    this.order.unshift(id)
    return entity
  }

  async resolveByPath(path) {
    const canonical = await canonicalize(path)
    return this.list().find((entity) => entity.path === canonical) || undefined
  }

  async delete(id) {
    const key = String(id)
    if (!this.entities.has(key)) return false
    this.entities.delete(key)
    this.order = this.order.filter((item) => item !== key)
    return true
  }

  /** The header index DSH rebuilds from session persistence. */
  async listStoredHeaders() {
    return [...this.headers.values()]
  }

  async indexHeaders(rows) {
    for (const header of rows || []) {
      if (header && header.id !== undefined) this.headers.set(String(header.id), header)
    }
  }

  async seedHeader(header) {
    this.headers.set(String(header.id), header)
    this.sessionPaths.set(String(header.id), await canonicalize(header.cwd))
  }

  /** A durable row as DSH would reload it from its storage. */
  async seedRow(id, path, title) {
    const entity = makeEntity(this, String(id), await canonicalize(path), String(title))
    this.entities.set(String(id), entity)
    this.order.push(String(id))
    return entity
  }

  async rowFor(path) {
    const canonical = await canonicalize(path)
    return this.list().find((entity) => entity.path === canonical) || null
  }
}

function makeStore(workspaces, root) {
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

/** The `listWorkspaces` RPC payload (agents-anywhere index.js:7121). */
function phoneWorkspaces(registry) {
  return registry.list().map((row) => ({
    id: row.id,
    title: row.title,
    path: row.path,
    sessionIds: [...row.sessionIds]
  }))
}

/**
 * Temp roots are canonicalized before use: DSH stores `fs.realpath` of the
 * anchor, so a test root reached through an 8.3 short name would compare a
 * different spelling than the registry does. The short-name case is a separate
 * finding (see analysis/0.5.0-phone-report.md).
 */
async function withRoot(name, body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `dsh-ssh-phone-${name}-`)))
  try {
    return await body(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('the phone lists one readable row per remote project', async () => {
  await withRoot('list', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([
      workspace('list-a', { name: 'Reading Room', remotePath: '/srv/reading' }),
      workspace('list-b', { name: 'Second Project', remotePath: '/srv/second' })
    ], root)

    const result = await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    assert.equal(result.available, true)

    const rows = phoneWorkspaces(registry)
    assert.equal(rows.length, 2, `one row per project, got ${JSON.stringify(rows)}`)
    assert.deepEqual(rows.map((row) => row.title).sort(), ['Reading Room', 'Second Project'])
    for (const row of rows) {
      assert.ok(!row.title.includes('anchors'), 'the phone title must never be the anchor directory')
      assert.ok(row.path.includes(`${sep}anchors${sep}`), 'the row path is the plugin anchor handle')
      // The anchor tail (safeId of the record id) is not the project name either.
      assert.notEqual(row.title, row.path.split(/[\\/]+/u).filter(Boolean).pop())
      assert.equal(await realpath(row.path), row.path, 'the row path is a real directory')
    }

    const { status, body } = await overviewOf(store)
    assert.equal(status, 200)
    // The desktop projection and the phone agree row for row.
    const byId = new Map(body.workspaces.map((row) => [row.id, row]))
    assert.equal(byId.size, 2)
    for (const row of rows) {
      const projected = [...byId.values()].find((item) => item.nativeWorkspaceId === row.id)
      assert.ok(projected, `overview must carry the phone row ${row.id}`)
      assert.equal(await realpath(projected.anchorPath), row.path)
      assert.equal(projected.name, row.title)
    }
  })
})

test('a phone session in a project reuses the row and adds none', async () => {
  await withRoot('create', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([workspace('create-a', { name: 'Reading Room', remotePath: '/srv/reading' })], root)
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })

    const before = phoneWorkspaces(registry)
    assert.equal(before.length, 1)
    const row = before[0]

    // agents-anywhere resolves the phone's chosen cwd, then calls
    // workspaceRegistry.create(path) for it (index.js:7264/7307).
    const path = await realpath(row.path)
    const entity = await registry.create(path)
    assert.equal(entity.id, row.id, 'create(anchor) must return the projected row')
    assert.equal(registry.list().length, before.length, 'no duplicate workspace row')
    assert.equal(entity.title, 'Reading Room', 'reuse must not change the title')

    const sessionId = 'session-phone-1'
    await registry.seedHeader({ id: sessionId, cwd: row.path, createdAt: '2026-01-01T00:00:00.000Z' })
    await entity.attachSession(sessionId)
    await entity.attachSession(sessionId)
    assert.deepEqual([...entity.sessionIds], [sessionId], 'attaching twice must not duplicate')

    // The bridge can still resolve the anchor back to the store record.
    assert.equal(workspaceForAnchor(store, row.path)?.id, 'create-a')
    assert.equal(workspaceForAnchor(store, path)?.id, 'create-a')

    const after = phoneWorkspaces(registry)
    assert.equal(after.length, 1)
    assert.deepEqual(after[0].sessionIds, [sessionId])
  })
})

test('an anchor session created elsewhere is re-attached to its project row', async () => {
  await withRoot('attach', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([workspace('attach-a', { name: 'Reading Room', remotePath: '/srv/reading' })], root)
    const anchor = join(root, 'anchors', safeId('attach-a'))
    const sessions = [
      { id: 's-new', cwd: anchor, createdAt: '2026-02-02T00:00:00.000Z' },
      { id: 's-other', cwd: join(root, 'somewhere-else') },
      { id: 's-old', cwd: anchor, createdAt: '2026-02-01T00:00:00.000Z' }
    ]
    for (const header of sessions) await registry.seedHeader(header)

    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    const entity = await registry.rowFor(anchor)
    assert.ok(entity, 'the row must exist')
    // Both anchor sessions belong to the row, attached oldest first so the
    // entity prepends them into newest-first (sidebar) order. The foreign cwd
    // session stays out.
    assert.deepEqual([...entity.sessionIds], ['s-new', 's-old'])

    // A refresh pass must not duplicate the membership.
    const again = await attachAnchorSessions({
      registry,
      ctx: ctxFor(registry),
      entity,
      path: anchor,
      headers: await registry.listStoredHeaders(),
      log: () => {}
    })
    assert.equal(again.attached, 0)
    assert.deepEqual([...entity.sessionIds], ['s-new', 's-old'])
    assert.equal(registry.calls.filter((call) => call.kind === 'attachSession').length, 2)
  })
})

test('a registry reload (plugin re-enable, refresh) keeps one row and its title', async () => {
  await withRoot('reload', async (root) => {
    const first = new ReferenceWorkspaceRegistry()
    const store = makeStore([workspace('reload-a', { name: 'Reading Room', remotePath: '/srv/reading' })], root)
    await reconcileNativeWorkspaces({ ctx: ctxFor(first), store, log: () => {} })
    const before = phoneWorkspaces(first)
    const nativeId = store.workspaces[0].nativeWorkspaceId
    assert.equal(before.length, 1)
    assert.equal(before[0].id, nativeId)
    assert.equal(store.workspaces[0].nativePath, before[0].path)

    // DSH reloads the durable records: a new registry instance holds the same
    // row (dsh-workspace persists records + registry order).
    const second = new ReferenceWorkspaceRegistry()
    await second.seedRow(nativeId, before[0].path, before[0].title)

    await reconcileNativeWorkspaces({ ctx: ctxFor(second), store, log: () => {} })
    const after = phoneWorkspaces(second)
    assert.equal(after.length, 1, 'a reload must not add a second row')
    assert.equal(after[0].id, nativeId)
    assert.equal(after[0].title, 'Reading Room')
    assert.equal(after[0].path, before[0].path)
  })
})

test('a renamed project is retitled once, without a second row', async () => {
  await withRoot('rename', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([workspace('rename-a', { name: 'Reading Room', remotePath: '/srv/reading' })], root)
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    const nativeId = store.workspaces[0].nativeWorkspaceId

    store.workspaces[0].name = 'Reading Room 2'
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })

    const rows = phoneWorkspaces(registry)
    assert.equal(rows.length, 1, 'a rename must not create a row')
    assert.equal(rows[0].id, nativeId)
    assert.equal(rows[0].title, 'Reading Room 2')
    assert.equal(registry.calls.filter((call) => call.kind === 'create').length, 2)
  })
})

test('a project without a store record leaves no ghost row for the phone', async () => {
  await withRoot('ghost', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([workspace('ghost-a', { name: 'Reading Room', remotePath: '/srv/reading' })], root)
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    assert.equal(phoneWorkspaces(registry).length, 1)

    // The user removed the remote project through the plugin.
    store.workspaces.splice(0, store.workspaces.length)
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })

    assert.equal(phoneWorkspaces(registry).length, 0, 'the phone must not keep a ghost project')
  })
})

test('hidden projects never reappear, and 在侧栏显示 brings the row back', async () => {
  await withRoot('hidden', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([workspace('hidden-a', { name: 'Reading Room', remotePath: '/srv/reading' })], root)
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    const nativeId = store.workspaces[0].nativeWorkspaceId
    assert.equal(phoneWorkspaces(registry).length, 1)

    // 从侧栏隐藏: the record stays, the row must not.
    store.workspaces[0].nativeHidden = true
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    assert.equal(phoneWorkspaces(registry).length, 0)
    // A refresh pass must not resurrect it.
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    assert.equal(phoneWorkspaces(registry).length, 0)

    // 在侧栏显示: the same readable row comes back, without a store edit.
    store.workspaces[0].nativeHidden = false
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    const rows = phoneWorkspaces(registry)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, nativeId)
    assert.equal(rows[0].title, 'Reading Room')
  })
})

test('disabling the plugin leaves the phone rows readable', async () => {
  await withRoot('disabled', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([workspace('off-a', { name: 'Reading Room', remotePath: '/srv/reading' })], root)
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })

    // With the plugin disabled nothing runs; agents-anywhere still reads the
    // durable registry rows and their stored titles.
    const rows = phoneWorkspaces(registry)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].title, 'Reading Room')
    assert.ok(!rows[0].title.includes('anchors'))
    // The anchor is still an absolute, existing directory the phone can pass
    // back as a session cwd.
    assert.equal(await realpath(rows[0].path), rows[0].path)
    // Re-enabling reconciles onto the same row.
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })
    assert.equal(phoneWorkspaces(registry).length, 1)
  })
})

test('the anchor path never reaches a phone-visible copy field', async () => {
  await withRoot('copy', async (root) => {
    const registry = new ReferenceWorkspaceRegistry()
    const store = makeStore([
      workspace('copy-a', { name: 'Reading Room', hostName: 'dev-box', remotePath: '/srv/reading', host: '10.0.0.9', username: 'dev' })
    ], root)
    await reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: () => {} })

    const { body } = await overviewOf(store)
    const row = body.workspaces[0]
    const { anchorPath: _anchor, ...copyFields } = row
    for (const [key, value] of Object.entries(copyFields)) {
      if (typeof value !== 'string') continue
      assert.ok(!value.includes('anchors'), `field ${key} leaked the anchor path: ${value}`)
      assert.ok(!value.includes(root), `field ${key} leaked the local state root: ${value}`)
    }
    // The phone payload carries the anchor only as the internal row handle.
    const phoneRow = phoneWorkspaces(registry)[0]
    assert.deepEqual(Object.keys(phoneRow).sort(), ['id', 'path', 'sessionIds', 'title'])
    assert.equal(phoneRow.title, 'Reading Room')
  })
})

test('our client never touches the agents-anywhere slots or ids', async () => {
  const apply = await readFile(new URL('../lib/client/90-apply.js', import.meta.url), 'utf8')
  assert.ok(!/sidebar\.footer\.action/u.test(apply),
    'agents-anywhere owns sidebar.footer.action; dsh-ssh must not register there')
  const parts = ['90-apply.js', '86-row-decoration.js', '87-hover-patch.js', '82-row-projection.js']
  for (const part of parts) {
    const source = await readFile(new URL(`../lib/client/${part}`, import.meta.url), 'utf8')
    for (const needle of ['agents-anywhere', 'agentsAnywhere', 'dsh-bridge']) {
      assert.ok(!source.includes(needle), `${part} must not depend on ${needle}`)
    }
  }
})

test('row decoration only ever touches the plugin\'s own workspace rows', async () => {
  const source = await readFile(new URL('../lib/client/86-row-decoration.js', import.meta.url), 'utf8')
  // Match by native workspace id from data-row-key; anything else is skipped.
  assert.match(source, /const workspace = byNativeId\.get\(key\.slice\('workspace:'\.length\)\)/u)
  assert.match(source, /if \(!workspace\) continue/u)
  // The hover patch matches literal anchor paths only.
  const hover = await readFile(new URL('../lib/client/87-hover-patch.js', import.meta.url), 'utf8')
  assert.match(hover, /function hoverAnchorRegex\(anchorPath\)/u)
  assert.ok(!/includes\(['"]anchors/u.test(hover), 'no fuzzy "contains anchors" matching')
})
