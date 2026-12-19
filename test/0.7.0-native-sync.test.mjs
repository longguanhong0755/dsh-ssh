import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { anchorPath, reconcileNativeWorkspaces } from '../lib/native.js'
import { RemoteStore } from '../lib/store.js'

function gate() {
  let release
  const wait = new Promise((resolve) => { release = resolve })
  return { wait, release }
}

async function fixture(t, writeJson = async () => {}) {
  const dshHome = await mkdtemp(join(tmpdir(), 'ssh-native-sync-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  const store = new RemoteStore({ dshHome, writeJson })
  const workspace = { id: 'project', name: 'Project' }
  store.workspaces.push(workspace)
  const row = {
    id: 'row', title: workspace.name, path: anchorPath(store, workspace), sessionIds: [],
    async attachSession(id) { this.sessionIds.unshift(id) }
  }
  const registry = { create: async () => row, get: () => row }
  const ctx = { get: (key) => key === 'workspaceRegistry' ? registry : undefined }
  return { sync: () => reconcileNativeWorkspaces({ ctx, store }), store, registry, row, workspace }
}

test('all overlapping native syncs see the failed commit and a fresh sync can retry', async (t) => {
  const failure = new Error('refused write')
  let writes = 0
  const { sync, store, workspace, registry, row } = await fixture(t, async () => {
    if (++writes === 1) throw failure
  })
  const entered = gate()
  const resume = gate()
  registry.create = async () => {
    entered.release()
    await resume.wait
    return row
  }
  const first = sync()
  await entered.wait
  const done = Promise.allSettled([first, sync()])
  await setImmediate()
  resume.release()
  const results = await done
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected'])
  for (const result of results) assert.equal(result.reason, failure)
  assert.equal(writes, 1)
  assert.equal(store.batchDepth, 0)
  assert.equal(workspace.nativeWorkspaceId, undefined)
  assert.equal(workspace.nativeTitle, undefined)
  assert.equal((await sync()).rows[0].nativeId, row.id)
  assert.equal(writes, 2)
  assert.equal(workspace.nativeWorkspaceId, row.id)
})

test('a burst during commit waits for one follow-up scan that sees the new session', async (t) => {
  const entered = gate()
  const resume = gate()
  const { sync, registry, row } = await fixture(t, async () => {
    entered.release()
    await resume.wait
  })
  const headers = []
  let scans = 0
  registry.listStoredHeaders = async () => { scans++; return [...headers] }
  const first = sync()
  await entered.wait
  headers.push({ id: 'arrived', cwd: row.path })
  const others = Array.from({ length: 8 }, () => sync())
  await setImmediate()
  const duringWrite = scans
  resume.release()
  const results = await Promise.all([first, ...others])
  assert.equal(duringWrite, 1)
  assert.equal(scans, 2)
  assert.deepEqual(row.sessionIds, ['arrived'])
  for (const result of results) assert.equal(result.rows[0].sessions, 1)
})

test('callbacks in one store cannot block native sync in another store', async (t) => {
  const a = await fixture(t)
  const b = await fixture(t)
  const entered = gate()
  const resume = gate()
  a.registry.create = async () => { entered.release(); await resume.wait; return a.row }
  const first = a.sync()
  await entered.wait
  const other = await b.sync()
  resume.release()
  assert.equal((await first).rows[0].nativePath, a.row.path)
  assert.equal(other.rows[0].nativePath, b.row.path)
})

test('a nested registry callback must not wait for itself or announce success', async (t) => {
  const { sync, registry, row } = await fixture(t)
  let nested
  let calls = 0
  registry.create = async () => {
    if (++calls === 1) nested = await sync()
    return row
  }
  assert.equal((await sync()).available, true)
  assert.equal(nested.available, false)
  assert.equal(calls, 2)
})

test('matching workspace ids in independent stores are not sidebar deletions', async (t) => {
  const a = await fixture(t)
  const b = await fixture(t)
  await a.sync()
  b.registry.get = () => null
  assert.equal((await b.sync()).rows.length, 1)
  assert.notEqual(b.workspace.nativeHidden, true)
})
