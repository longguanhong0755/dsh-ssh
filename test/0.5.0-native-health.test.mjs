// 0.5.0 M2 (native workspace surface), Stage A: no local path on a
// user-visible surface (spec S.8).
//
// `/ssh-remote/health` answered with the store root and with every anchor's
// absolute path. Both are this machine's layout: they leaked `<root>/anchors/`
// and `nativePath` spelling into screenshots, copied diagnostics and support
// requests. The payload keeps answering *whether* an anchor exists, and every
// other diagnostic field must keep working.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildHealth } from '../lib/health.js'
import { anchorPath } from '../lib/native.js'
import { registerMiscRoutes } from '../lib/routes/misc.js'

async function makeStore(workspaces) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-health-leak-'))
  const hosts = [{ id: 'h1', kind: 'ssh', name: 'dev-1', host: '192.0.2.10', username: 'u', port: 22, auth: { kind: 'password' } }]
  for (const workspace of workspaces) {
    await mkdir(anchorPath({ root }, workspace), { recursive: true })
  }
  return {
    root,
    hosts,
    workspaces,
    host: (id) => hosts.find((row) => row.id === id) || null
  }
}

function assertNoLocalPath(payload, root) {
  const text = JSON.stringify(payload)
  assert.ok(!text.includes(root), 'the store root leaked into the payload')
  assert.ok(!/ssh-remote[\\/]+anchors/iu.test(text), 'an anchor path leaked into the payload')
  assert.ok(!text.includes('nativePath'), 'nativePath leaked into the payload')
  assert.ok(!/\bpath\b/u.test(text), 'a raw `path` field leaked into the payload')
  assert.ok(!text.includes('anchors/'), 'an `anchors/` directory spelling leaked into the payload')
}

test('S.8: buildHealth answers anchor presence without a path or a root', async () => {
  const workspace = { id: 'w1', name: 'dev-1 · proj', hostId: 'h1', remotePath: '/srv/proj' }
  const store = await makeStore([workspace])
  const report = await buildHealth({
    store,
    bridge: { sessions: new Map(), journal: {} },
    ctx: { get: () => null }
  })

  assert.equal(report.anchors.length, 1)
  assert.deepEqual(Object.keys(report.anchors[0]).sort(), ['name', 'nativeId', 'present', 'workspaceId'])
  assert.equal(report.anchors[0].present, true)
  // The anchor check keeps its logical counters instead of the store root.
  const anchorCheck = report.checks.find((item) => item.id === 'anchor')
  assert.equal(anchorCheck.state, 'warn', 'a missing registry still warns')
  assert.deepEqual(
    { workspaces: anchorCheck.workspaces, missing: anchorCheck.missing, registry: anchorCheck.registry },
    { workspaces: 1, missing: 0, registry: false }
  )
  assertNoLocalPath(report, store.root)
})

test('S.8: the /ssh-remote/health response is an explicit field list', async () => {
  const workspace = { id: 'w1', name: 'dev-1 · proj', hostId: 'h1', remotePath: '/srv/proj' }
  const store = await makeStore([workspace])
  const routes = new Map()
  registerMiscRoutes({
    route: (path, handler) => routes.set(path, handler),
    ctx: { get: () => null },
    store,
    pool: {},
    manager: {},
    jobs: {},
    bridge: { sessions: new Map(), journal: {} },
    log: () => {}
  })
  const handler = routes.get('/ssh-remote/health')
  assert.equal(typeof handler, 'function', 'the health route must stay registered')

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
    Promise.resolve(handler({ method: 'GET', url: '/ssh-remote/health' }, res)).catch(reject)
  })

  assert.deepEqual(Object.keys(body).sort(), [
    'anchors',
    'bridge',
    'checks',
    'counts',
    'generatedAt',
    'ok',
    'plugin',
    'revisions',
    'uptimeSec'
  ])
  // Every other diagnostic field still works.
  assert.ok(Array.isArray(body.checks) && body.checks.length > 0)
  assert.equal(typeof body.counts, 'object')
  assert.equal(typeof body.revisions.native, 'string')
  assert.ok(body.revisions.native.length > 0)
  assert.equal(body.anchors.length, 1)
  assertNoLocalPath(body, store.root)
})

test('S.8: a deep report stays free of local paths', async () => {
  const workspace = { id: 'w1', name: 'dev-1 · proj', hostId: 'h1', remotePath: '/srv/proj' }
  const store = await makeStore([workspace])
  const report = await buildHealth({
    store,
    bridge: { sessions: new Map(), journal: {} },
    ctx: { get: () => null },
    manager: { status: async () => ({ state: 'running' }) },
    deep: true,
    deepTimeoutMs: 50
  })
  assert.equal(report.anchors[0].present, true)
  assertNoLocalPath(report, store.root)
})