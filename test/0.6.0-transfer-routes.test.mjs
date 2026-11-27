// 0.6.0 (W4a, B-01): the HTTP side of transfers.
//
// `lib/transfer.js` is covered by 0.6.0-transfer-core.test.mjs; this file pins
// what a client actually sees:
//   * the exact route table (the five endpoints — `retry` is W4c-2's resume
//     route, W4a deliberately shipped it absent), and that
//     `lib/routes.js` mounts the group right after the file routes;
//   * the request/response shapes of enqueue/status/list/cancel, including the
//     "paths only, never bytes" upload contract;
//   * the 400/404/405 mapping, with the transfer codes (W4a-3 gives a gone id
//     its own `transfer-not-found` code);
//   * the redaction boundary the plan §九 draws: `local/list-files` *answers*
//     with this machine's absolute paths (that is what the upload panel picks
//     from), while every failure body, hint and log line goes through
//     `redactText` and never spells one.
//
// The manager is a fake throughout: no socket, no SFTP session, no real device.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { REDACTED_PATH } from '../lib/util.js'
import { createRoutes } from '../lib/routes.js'
import { createTransferRoutes, registerTransferRoutes, sendRedactedError } from '../lib/routes/transfer.js'
import { registerFileRoutes } from '../lib/routes/files.js'

const PREFIX = '/ssh-remote/transfer'
const LIST_FILES = '/ssh-remote/local/list-files'

// ── fixtures ─────────────────────────────────────────────────────────────

function codedError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

function getRequest(url) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = url
  return req
}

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

function payload(res) {
  return JSON.parse(res.body)
}

/**
 * Does the JSON body spell this value? A Windows path reaches the wire with
 * doubled backslashes, so `body.includes(path)` would pass vacuously and a leak
 * would go unnoticed — hence the escaped spelling is checked too.
 */
function bodySpells(res, value) {
  const text = String(value || '')
  if (!text) return false
  return res.body.includes(text) || res.body.includes(JSON.stringify(text).slice(1, -1))
}

/** The frozen W4a snapshot, exactly as `TransferManager.project()` returns it. */
function snapshot(overrides = {}) {
  return {
    id: 'transfer-m1-aa11',
    op: 'upload',
    hostId: 'h1',
    state: 'queued',
    createdAt: '2026-01-01T12:00:00.000Z',
    startedAt: null,
    endedAt: null,
    files: { total: 2, done: 0 },
    progress: {
      totalBytes: 4096,
      transferredBytes: 0,
      bytesPerSec: 0,
      etaSec: null,
      filesDone: 0,
      filesTotal: 2,
      currentFile: ''
    },
    error: { code: '', message: '', hint: '', hintEn: '', retryable: false },
    attempts: 0,
    ...overrides
  }
}

function fakeStore({ hosts = { h1: { id: 'h1', name: '构建机' } }, root = join(tmpdir(), 'dsh-transfer-store') } = {}) {
  return {
    root,
    hosts: [],
    workspaces: [],
    settings: {},
    host(id) {
      return hosts[String(id || '')] || null
    },
    patchHost() {}
  }
}

function fakeTransfer(overrides = {}) {
  const host = { id: 'h1', name: '构建机' }
  const calls = { enqueueUpload: [], enqueueDownload: [], snapshot: [], list: 0, cancel: [] }
  return {
    host,
    calls,
    async enqueueUpload(options) {
      calls.enqueueUpload.push(options)
      if (overrides.enqueueUpload) return overrides.enqueueUpload(options)
      return snapshot()
    },
    async enqueueDownload(options) {
      calls.enqueueDownload.push(options)
      if (overrides.enqueueDownload) return overrides.enqueueDownload(options)
      return snapshot({ id: 'transfer-m2-bb22', op: 'download' })
    },
    snapshot(id) {
      calls.snapshot.push(id)
      if (overrides.snapshot) return overrides.snapshot(id)
      return snapshot({ id })
    },
    list() {
      calls.list += 1
      if (overrides.list) return overrides.list()
      return [snapshot(), snapshot({ id: 'transfer-m2-bb22', op: 'download', state: 'done' })]
    },
    cancel(id) {
      calls.cancel.push(id)
      if (overrides.cancel) return overrides.cancel(id)
      return snapshot({ id, state: 'cancelled', endedAt: '2026-01-01T12:00:05.000Z' })
    }
  }
}

function build({ overrides = {}, store = null, log = () => {} } = {}) {
  const transfer = fakeTransfer(overrides)
  // The route resolves the device through the store and hands that record to the
  // manager, so the fake store must hold the very object the fake manager names.
  const resolved = store || fakeStore({ hosts: { [transfer.host.id]: transfer.host } })
  const routes = createTransferRoutes({ transfer, store: resolved, log })
  const byPath = new Map(routes.map((route) => [route.path, route]))
  const call = async (path, req) => {
    const res = fakeResponse()
    await byPath.get(path).handler(req, res)
    return res
  }
  return { transfer, store: resolved, routes, byPath, call }
}

/** The files group, so the new sibling route is exercised where it is mounted. */
function buildFiles({ store = fakeStore(), log = () => {} } = {}) {
  const registered = []
  registerFileRoutes({
    route: (path, handler, methods) => registered.push({ path, handler, methods }),
    ctx: { get: () => null },
    store,
    pool: {},
    manager: {},
    jobs: {},
    bridge: {},
    log
  })
  const route = registered.find((row) => row.path === LIST_FILES)
  assert.ok(route, 'registerFileRoutes must mount /ssh-remote/local/list-files')
  const call = async (req) => {
    const res = fakeResponse()
    await route.handler(req, res)
    return res
  }
  return { store, registered, route, call }
}

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-transfer-routes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

// ── route table ───────────────────────────────────────────────────────────

test('the transfer table is exactly the five endpoints, with their verbs (retry added by W4c-2)', () => {
  const { routes, byPath } = build({})
  assert.equal(routes.length, 5)
  assert.deepEqual(
    routes.map((route) => [route.path.slice(PREFIX.length + 1), route.methods.join(',')]),
    [
      ['enqueue', 'POST'],
      ['status', 'GET'],
      ['list', 'GET'],
      ['cancel', 'POST'],
      ['retry', 'POST']
    ]
  )
  for (const route of routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(typeof route.handler, 'function')
    assert.ok(route.path.startsWith(`${PREFIX}/`))
  }
  // W4c-2 adds `retry` on top of the deterministic `.part` names, so it is a
  // resume and not a second enqueue; the row must be there and it must be POST.
  assert.equal(byPath.has(`${PREFIX}/retry`), true)
  assert.deepEqual(byPath.get(`${PREFIX}/retry`).methods, ['POST'])
})

test('createTransferRoutes requires a TransferManager', () => {
  assert.throws(() => createTransferRoutes(), /TransferManager/u)
  assert.throws(() => createTransferRoutes({ transfer: {} }), /TransferManager/u)
})

test('registerTransferRoutes adapts to the register.route convention', () => {
  const transfer = fakeTransfer()
  const registered = []
  const routes = registerTransferRoutes({
    route: (path, handler, methods) => registered.push({ path, handler, methods }),
    transfer,
    store: fakeStore(),
    log: () => {}
  })
  assert.equal(routes.length, 5)
  assert.deepEqual(registered.map((row) => row.path), routes.map((row) => row.path))
  assert.deepEqual(registered.map((row) => row.methods), routes.map((row) => row.methods))
  for (const row of registered) assert.equal(typeof row.handler, 'function')
  // The bare-array form is returned even without a route() hook.
  assert.equal(registerTransferRoutes({ transfer, store: fakeStore() }).length, 5)
})

test('createRoutes mounts the transfer group right after the file routes', () => {
  // The composition test for lib/routes.js: the integrator file is the only place
  // the group is spliced in, and the position is part of the contract (specific
  // paths before the broad ones). Stubs are enough — registration only builds
  // handlers, nothing here connects to a device.
  const store = fakeStore()
  const noop = () => {}
  const transfer = fakeTransfer()
  const routes = createRoutes({
    ctx: { get: () => null },
    store,
    pool: {},
    manager: { installing: new Map(), store },
    jobs: {},
    bridge: {},
    terminal: { open: noop, read: noop, list: () => [], snapshot: noop, close: noop, input: noop, resize: noop },
    forwards: { list: () => [], open: noop, close: noop, start: noop, stop: noop, stopAll: noop },
    transfer,
    log: () => {}
  })
  const paths = routes.map((route) => route.path)
  assert.equal(paths.length, new Set(paths).size, 'no path may be mounted twice')
  for (const suffix of ['enqueue', 'status', 'list', 'cancel', 'retry']) {
    assert.ok(paths.includes(`${PREFIX}/${suffix}`), `${suffix} must be mounted`)
  }
  assert.ok(paths.includes(LIST_FILES), 'the sibling file picker route must be mounted')
  const fileIndex = paths.indexOf('/ssh-remote/local/list')
  const transferIndex = paths.indexOf(`${PREFIX}/enqueue`)
  assert.ok(fileIndex >= 0 && transferIndex > fileIndex, 'transfer routes come after the file routes')
  // W4c-2 (retry) rides in the same group, still behind the file routes.
  assert.ok(paths.includes(`${PREFIX}/retry`), 'retry must be mounted')
  assert.ok(paths.indexOf(`${PREFIX}/retry`) > fileIndex, 'retry comes after the file routes too')
})

// ── enqueue: upload ──────────────────────────────────────────────────────

test('enqueue upload forwards the local paths and answers the manager snapshot', async () => {
  const localDir = join(tmpdir(), 'dsh-transfer-src')
  const localPaths = [join(localDir, 'dsh.log'), join(localDir, 'notes.txt')]
  const { call, transfer } = build({})
  const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
    hostId: ' h1 ',
    op: 'upload',
    localPaths,
    remoteDir: '/home/u/logs',
    conflict: 'overwrite'
  }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(payload(res), { ok: true, task: snapshot() })
  assert.equal(transfer.calls.enqueueUpload.length, 1)
  const forwarded = transfer.calls.enqueueUpload[0]
  assert.equal(forwarded.host, transfer.host)
  assert.equal(forwarded.hostId, 'h1')
  assert.deepEqual(forwarded.localPaths, localPaths)
  assert.equal(forwarded.remoteDir, '/home/u/logs')
  assert.equal(forwarded.conflict, 'overwrite')
  // The success body carries no path at all: the snapshot is the id/state half,
  // the panel reads paths from the fields it rendered itself.
  assert.equal(bodySpells(res, localDir), false)
})

test('enqueue upload defaults to the manager when no conflict strategy is named', async () => {
  const { call, transfer } = build({})
  const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
    hostId: 'h1',
    op: 'upload',
    localPaths: [join(tmpdir(), 'dsh-transfer-src', 'a.txt')],
    remoteDir: '/srv/app'
  }))
  assert.equal(res.statusCode, 200)
  // '' is "not named": lib/transfer.js normalizeConflict() turns it into
  // `rename`, so the strategy stays a manager decision.
  assert.equal(transfer.calls.enqueueUpload[0].conflict, '')
})

test('enqueue upload refuses relative or ~ source paths before the manager runs', async () => {
  const { call, transfer } = build({})
  for (const bad of [['report.txt'], ['./report.txt'], ['~/Desktop/report.txt'], ['../up.txt'], ['C:report.txt']]) {
    const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
      hostId: 'h1',
      op: 'upload',
      localPaths: bad,
      remoteDir: '/srv/app'
    }))
    assert.equal(res.statusCode, 400, `relative source must be refused: ${JSON.stringify(bad)}`)
    const body = payload(res)
    assert.equal(body.ok, false)
    assert.equal(body.code, 'transfer-source-missing')
    assert.ok(body.hint.length > 0)
    assert.ok(body.hintEn.length > 0)
  }
  assert.equal(transfer.calls.enqueueUpload.length, 0)
})

test('enqueue upload refuses a list that is not an array of strings', async () => {
  const { call, transfer } = build({})
  for (const bad of [undefined, null, join(tmpdir(), 'one-string.txt'), [42], [{}]]) {
    const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
      hostId: 'h1',
      op: 'upload',
      localPaths: bad,
      remoteDir: '/srv/app'
    }))
    assert.equal(res.statusCode, 400)
    assert.equal(payload(res).ok, false)
  }
  assert.equal(transfer.calls.enqueueUpload.length, 0)
})

test('enqueue upload refuses inline content: bytes never travel through JSON', async () => {
  const localPath = join(tmpdir(), 'dsh-transfer-src', 'dsh.log')
  const bodies = [
    { content: 'hello' },
    { data: 'aGVsbG8=' },
    { base64: 'aGVsbG8=' },
    { contents: { text: 'hello' } },
    { files: [{ path: localPath, content: 'hello' }] }
  ]
  for (const extra of bodies) {
    const { call, transfer } = build({})
    const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
      hostId: 'h1',
      op: 'upload',
      localPaths: [localPath],
      remoteDir: '/srv/app',
      ...extra
    }))
    assert.equal(res.statusCode, 400, `inline content must be refused: ${JSON.stringify(Object.keys(extra))}`)
    const body = payload(res)
    assert.equal(body.ok, false)
    assert.match(body.error, /路径/u)
    assert.match(body.error, /不接受文件内容/u)
    assert.equal(transfer.calls.enqueueUpload.length, 0)
  }
})

test('enqueue maps a missing or unknown device, and an unknown op, to request errors', async () => {
  const { call, transfer } = build({
    store: fakeStore({ hosts: { h1: { id: 'h1', name: '构建机' } } })
  })
  const missing = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
    op: 'upload',
    localPaths: [join(tmpdir(), 'a.txt')],
    remoteDir: '/srv'
  }))
  assert.equal(missing.statusCode, 400)
  assert.equal(payload(missing).code, 'missing-host-id')

  const unknown = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
    hostId: 'nope',
    op: 'upload',
    localPaths: [join(tmpdir(), 'a.txt')],
    remoteDir: '/srv'
  }))
  assert.equal(unknown.statusCode, 404)
  assert.equal(payload(unknown).code, 'host-not-found')

  const badOp = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
    hostId: 'h1',
    op: 'upload-please',
    localPaths: [join(tmpdir(), 'a.txt')],
    remoteDir: '/srv'
  }))
  assert.equal(badOp.statusCode, 400)
  assert.equal(payload(badOp).ok, false)
  // No code is invented for an unknown verb: it is a client bug the panel never
  // sends, so the body stays a plain 400 with a readable message.
  assert.equal(payload(badOp).code, '')
  assert.match(payload(badOp).error, /upload 或 download/u)

  assert.equal(transfer.calls.enqueueUpload.length, 0)
  assert.equal(transfer.calls.enqueueDownload.length, 0)
})

// ── enqueue: download ────────────────────────────────────────────────────

test('enqueue download forwards remote paths plus the local folder', async () => {
  const localDir = join(tmpdir(), 'dsh-transfer-out')
  const remotePaths = ['/var/log/big.log', '/srv/app/archive.tar']
  const { call, transfer } = build({})
  const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
    hostId: 'h1',
    op: 'download',
    remotePaths,
    localDir,
    conflict: 'skip'
  }))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(payload(res), { ok: true, task: snapshot({ id: 'transfer-m2-bb22', op: 'download' }) })
  const forwarded = transfer.calls.enqueueDownload[0]
  assert.equal(forwarded.hostId, 'h1')
  assert.equal(forwarded.host, transfer.host)
  assert.deepEqual(forwarded.remotePaths, remotePaths)
  assert.equal(forwarded.localDir, localDir)
  assert.equal(forwarded.conflict, 'skip')
})

test('enqueue download refuses a remote list that is not an array of strings', async () => {
  const { call, transfer } = build({})
  for (const bad of [undefined, null, 'big.log', [null], [42]]) {
    const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
      hostId: 'h1',
      op: 'download',
      remotePaths: bad,
      localDir: join(tmpdir(), 'dsh-transfer-out')
    }))
    assert.equal(res.statusCode, 400, `remote list must be refused: ${JSON.stringify(bad)}`)
    assert.equal(payload(res).ok, false)
  }
  assert.equal(transfer.calls.enqueueDownload.length, 0)
})

test('enqueue download trims blanks out of the remote list and lets the manager judge it', async () => {
  const { call, transfer } = build({})
  const res = await call(`${PREFIX}/enqueue`, postRequest(`${PREFIX}/enqueue`, {
    hostId: 'h1',
    op: 'download',
    remotePaths: ['  /var/log/big.log  ', ''],
    localDir: join(tmpdir(), 'dsh-transfer-out')
  }))
  assert.equal(res.statusCode, 200)
  // An empty list is the manager's `file-missing`, not a route rule: the route
  // only normalizes the spelling it forwards.
  assert.deepEqual(transfer.calls.enqueueDownload[0].remotePaths, ['/var/log/big.log'])
})

// ── the redaction boundary ────────────────────────────────────────────────

test('a failed upload never spells the source path in the body or the log', async () => {
  const source = join(tmpdir(), 'dsh-transfer-src', 'private-report.txt')
  const logs = []
  const transfer = fakeTransfer()
  // A raw fs-style failure carrying the path is what the manager would raise for
  // an unusable source; the route must redact it rather than forward it.
  transfer.enqueueUpload = async () => {
    throw new Error(`EACCES: permission denied, open '${source}'`)
  }
  const routes = createTransferRoutes({
    transfer,
    store: fakeStore(),
    log: (level, message) => logs.push({ level, message })
  })
  const handler = routes.find((row) => row.path === `${PREFIX}/enqueue`).handler
  const res = fakeResponse()
  await handler(postRequest(`${PREFIX}/enqueue`, {
    hostId: 'h1',
    op: 'upload',
    localPaths: [source],
    remoteDir: '/srv/app'
  }), res)
  assert.equal(res.statusCode, 400)
  assert.equal(bodySpells(res, source), false, 'the failure body must not spell the local source')
  assert.ok(res.body.includes(REDACTED_PATH), 'the masked marker must stand where the path was')
  assert.equal(logs.length, 1)
  assert.equal(logs[0].level, 'warn')
  assert.equal(String(logs[0].message).includes(source), false, 'the log line must not spell the local source')
  assert.ok(String(logs[0].message).includes(REDACTED_PATH))
})

test('a failed download masks this machine folder but keeps the remote path readable', async () => {
  const localDir = join(tmpdir(), 'dsh-transfer-out')
  const logs = []
  const transfer = fakeTransfer()
  transfer.enqueueDownload = async () => {
    throw new Error(`ENOSPC: no space left on device, write '${join(localDir, 'big.log.dsh-part-abcd1234')}'`)
  }
  const routes = createTransferRoutes({
    transfer,
    store: fakeStore(),
    log: (level, message) => logs.push({ level, message })
  })
  const handler = routes.find((row) => row.path === `${PREFIX}/enqueue`).handler
  const res = fakeResponse()
  await handler(postRequest(`${PREFIX}/enqueue`, {
    hostId: 'h1',
    op: 'download',
    remotePaths: ['/var/log/big.log'],
    localDir
  }), res)
  assert.equal(res.statusCode, 400)
  assert.equal(bodySpells(res, localDir), false)
  assert.ok(res.body.includes(REDACTED_PATH))
  assert.equal(logs.length, 1)
  assert.equal(String(logs[0].message).includes(localDir), false)
})

test('sendRedactedError redacts message, hint and hintEn against the named paths', () => {
  const secretDir = join(tmpdir(), 'dsh-transfer-secret')
  const res = fakeResponse()
  const error = Object.assign(new Error(`cannot write ${join(secretDir, 'a.txt')}`), {
    code: 'transfer-local-disk-full',
    hint: `free space under ${secretDir}`,
    hintEn: `free space under ${secretDir}`
  })
  sendRedactedError(res, 400, error, { store: fakeStore(), paths: [secretDir] })
  assert.equal(res.statusCode, 400)
  assert.equal(bodySpells(res, secretDir), false)
  const body = payload(res)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'transfer-local-disk-full')
  assert.ok(body.hint.startsWith('free space under'))
  assert.ok(body.hintEn.startsWith('free space under'))
  assert.ok(body.retryable === true, 'the catalog keeps the retryable flag')
})

// ── status ───────────────────────────────────────────────────────────────

test('status answers one snapshot and forwards the task id', async () => {
  const { call, transfer } = build({})
  const res = await call(`${PREFIX}/status`, getRequest(`${PREFIX}/status?id=transfer-m1-aa11`))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(payload(res), { ok: true, task: snapshot({ id: 'transfer-m1-aa11' }) })
  assert.deepEqual(transfer.calls.snapshot, ['transfer-m1-aa11'])
})

test('status answers 404 with the transfer-not-found code for an unknown/expired id', async () => {
  const logs = []
  const { call } = build({
    log: (level, message) => logs.push({ level, message }),
    overrides: { snapshot: () => null }
  })
  const res = await call(`${PREFIX}/status`, getRequest(`${PREFIX}/status?id=transfer-gone-0000`))
  assert.equal(res.statusCode, 404)
  const body = payload(res)
  assert.equal(body.ok, false)
  // Terminal tasks are swept after 10 minutes, so "gone" means the id is not
  // found (unknown or expired) — its own code, not the cancelled one.
  assert.equal(body.code, 'transfer-not-found')
  assert.match(body.error, /不存在或已过期/u)
  assert.ok(body.hint.length > 0)
  assert.ok(body.hintEn.length > 0)
  // This route is polled every ~900 ms; a 404 must not become log spam.
  assert.equal(logs.length, 0)
})

test('status answers 400 when the id is missing entirely', async () => {
  const { call, transfer } = build({})
  for (const url of [`${PREFIX}/status`, `${PREFIX}/status?id=`, `${PREFIX}/status?id=%20`]) {
    const res = await call(`${PREFIX}/status`, getRequest(url))
    assert.equal(res.statusCode, 400)
    assert.equal(payload(res).ok, false)
  }
  assert.equal(transfer.calls.snapshot.length, 0)
})

test('status redacts a snapshot error that carries a local path', async () => {
  // Under this machine's home on purpose: `status` only knows the task id, so the
  // store/home heuristics are the safety net here (a POSIX /tmp path would not be
  // covered by them, which is why the enqueue call sites also pass the paths the
  // request named).
  const home = join(homedir(), '.dsh-transfer-status')
  const { call } = build({
    overrides: {
      snapshot: (id) => snapshot({
        id,
        state: 'failed',
        error: {
          code: '',
          message: `EIO: cannot open '${join(home, 'dsh.log.dsh-part-abcd1234')}'`,
          hint: `check ${home}`,
          hintEn: `check ${home}`,
          retryable: false
        }
      })
    }
  })
  const res = await call(`${PREFIX}/status`, getRequest(`${PREFIX}/status?id=transfer-1`))
  assert.equal(res.statusCode, 200)
  assert.equal(bodySpells(res, home), false, 'a snapshot error must not spell a local path')
  const body = payload(res)
  assert.ok(body.task.error.message.includes(REDACTED_PATH))
  assert.ok(body.task.error.hint.includes(REDACTED_PATH))
})

// ── list / cancel ────────────────────────────────────────────────────────

test('list answers every live task, redacted', async () => {
  const { call, transfer } = build({
    overrides: {
      list: () => [
        snapshot(),
        snapshot({
          id: 'transfer-m3-cc33',
          state: 'failed',
          error: { code: 'transfer-connection-lost', message: '传输过程中连接中断', hint: '', hintEn: '', retryable: true }
        })
      ]
    }
  })
  const res = await call(`${PREFIX}/list`, getRequest(`${PREFIX}/list`))
  assert.equal(res.statusCode, 200)
  const body = payload(res)
  assert.equal(body.ok, true)
  assert.equal(body.tasks.length, 2)
  assert.equal(body.tasks[0].id, 'transfer-m1-aa11')
  assert.equal(body.tasks[1].state, 'failed')
  assert.equal(body.tasks[1].error.code, 'transfer-connection-lost')
  assert.equal(transfer.calls.list, 1)
})

test('list answers an empty queue without inventing fields', async () => {
  const { call } = build({ overrides: { list: () => [] } })
  const res = await call(`${PREFIX}/list`, getRequest(`${PREFIX}/list`))
  assert.deepEqual(payload(res), { ok: true, tasks: [] })
})

test('list filters by the optional hostId when the panel asks for one device', async () => {
  const { call } = build({
    overrides: {
      list: () => [
        snapshot({ id: 'transfer-h1', hostId: 'h1' }),
        snapshot({ id: 'transfer-h2', hostId: 'h2', op: 'download' })
      ]
    }
  })
  const all = payload(await call(`${PREFIX}/list`, getRequest(`${PREFIX}/list`)))
  assert.deepEqual(all.tasks.map((task) => task.id), ['transfer-h1', 'transfer-h2'])
  const one = payload(await call(`${PREFIX}/list`, getRequest(`${PREFIX}/list?hostId=h2`)))
  assert.deepEqual(one.tasks.map((task) => task.id), ['transfer-h2'])
  const none = payload(await call(`${PREFIX}/list`, getRequest(`${PREFIX}/list?hostId=nope`)))
  assert.deepEqual(none.tasks, [])
})

test('cancel settles the task and answers its snapshot', async () => {
  const { call, transfer } = build({})
  const res = await call(`${PREFIX}/cancel`, postRequest(`${PREFIX}/cancel`, { id: 'transfer-m1-aa11' }))
  assert.equal(res.statusCode, 200)
  const body = payload(res)
  assert.equal(body.ok, true)
  assert.equal(body.task.id, 'transfer-m1-aa11')
  assert.equal(body.task.state, 'cancelled')
  assert.deepEqual(transfer.calls.cancel, ['transfer-m1-aa11'])
})

test('cancel answers 404 for an id the queue no longer holds', async () => {
  const { call, transfer } = build({ overrides: { cancel: () => null } })
  const res = await call(`${PREFIX}/cancel`, postRequest(`${PREFIX}/cancel`, { id: 'transfer-gone-0000' }))
  assert.equal(res.statusCode, 404)
  assert.equal(payload(res).code, 'transfer-not-found')
  assert.deepEqual(transfer.calls.cancel, ['transfer-gone-0000'])
})

test('cancel without an id is a 400 and never reaches the manager', async () => {
  const { call, transfer } = build({})
  for (const body of [{}, { id: '' }, { id: '   ' }]) {
    const res = await call(`${PREFIX}/cancel`, postRequest(`${PREFIX}/cancel`, body))
    assert.equal(res.statusCode, 400)
    assert.equal(payload(res).ok, false)
  }
  assert.equal(transfer.calls.cancel.length, 0)
})

test('every transfer route answers 405 for the wrong verb', async () => {
  const { call, transfer } = build({})
  const wrong = [
    [`${PREFIX}/enqueue`, getRequest(`${PREFIX}/enqueue`)],
    [`${PREFIX}/status`, postRequest(`${PREFIX}/status`, {})],
    [`${PREFIX}/list`, postRequest(`${PREFIX}/list`, {})],
    [`${PREFIX}/cancel`, getRequest(`${PREFIX}/cancel`)]
  ]
  for (const [path, req] of wrong) {
    const res = await call(path, req)
    assert.equal(res.statusCode, 405, `${path} must refuse ${req.method}`)
    assert.deepEqual(payload(res), { ok: false, error: 'method not allowed' })
  }
  assert.equal(transfer.calls.enqueueUpload.length + transfer.calls.enqueueDownload.length, 0)
  assert.equal(transfer.calls.list, 0)
})

// ── local/list-files: the one route allowed to answer with local paths ────

test('local/list-files lists plain files only, with absolute paths, size and mtime', async (t) => {
  const dir = await makeTempDir(t)
  const inner = join(dir, 'picked')
  await mkdir(inner)
  await mkdir(join(inner, 'a-subfolder'))
  await writeFile(join(inner, 'notes.txt'), 'hello')
  await writeFile(join(inner, 'archive.tar'), 'x'.repeat(64))

  const { call } = buildFiles({ store: fakeStore({ root: dir }) })
  const res = await call(getRequest(`${LIST_FILES}?path=${encodeURIComponent(inner)}`))
  assert.equal(res.statusCode, 200)
  const body = payload(res)
  assert.equal(body.ok, true)
  assert.equal(body.path, resolve(inner))
  // Sorted by name, folders excluded, nothing else invented.
  assert.deepEqual(body.entries.map((entry) => entry.name), ['archive.tar', 'notes.txt'])
  for (const entry of body.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['mtime', 'name', 'path', 'size'])
    assert.equal(entry.path, join(resolve(inner), entry.name))
    assert.equal(isAbsolute(entry.path), true)
    assert.match(entry.mtime, /^\d{4}-\d{2}-\d{2}T/u)
  }
  const byName = new Map(body.entries.map((entry) => [entry.name, entry]))
  assert.equal(byName.get('notes.txt').size, 5)
  assert.equal(byName.get('archive.tar').size, 64)
  // The paths are the whole point of the route: this success body is the one
  // place a local absolute path is allowed to travel (plan §九).
  assert.equal(bodySpells(res, resolve(inner)), true, 'the picker needs the absolute paths it will upload')
})

test('local/list-files answers an empty folder with an empty list', async (t) => {
  const dir = await makeTempDir(t)
  const { call } = buildFiles({ store: fakeStore({ root: dir }) })
  const res = await call(getRequest(`${LIST_FILES}?path=${encodeURIComponent(dir)}`))
  assert.deepEqual(payload(res), { ok: true, path: resolve(dir), entries: [] })
})

test('local/list-files rejects a missing or relative path with the file-panel code', async (t) => {
  const dir = await makeTempDir(t)
  const { call } = buildFiles({ store: fakeStore({ root: dir }) })
  for (const url of [
    LIST_FILES,
    `${LIST_FILES}?path=`,
    `${LIST_FILES}?path=${encodeURIComponent('some/relative/dir')}`,
    `${LIST_FILES}?path=${encodeURIComponent('./here')}`,
    `${LIST_FILES}?path=${encodeURIComponent('~/Desktop')}`
  ]) {
    const res = await call(getRequest(url))
    assert.equal(res.statusCode, 400, `must refuse: ${url}`)
    const body = payload(res)
    assert.equal(body.ok, false)
    assert.equal(body.code, 'file-missing')
    assert.ok(body.hint.length > 0)
    assert.ok(body.hintEn.length > 0)
  }
})

test('local/list-files masks the requested folder in a failure body', async (t) => {
  const dir = await makeTempDir(t)
  const missing = join(dir, 'no-such-folder')
  const { call } = buildFiles({ store: fakeStore({ root: dir }) })
  const res = await call(getRequest(`${LIST_FILES}?path=${encodeURIComponent(missing)}`))
  assert.equal(res.statusCode, 400)
  const body = payload(res)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'file-missing')
  // Stronger than masking: the fs error text (which spells the scandir path) is
  // replaced by a path-free message, so there is nothing to redact in the first
  // place -- and the folder never appears in the error or its hints.
  assert.equal(bodySpells(res, missing), false)
  assert.equal(bodySpells(res, dir), false)
  assert.equal(bodySpells(res, 'no-such-folder'), false)
  assert.equal(body.hint.includes(dir), false)
})

test('local/list-files answers 405 for anything but GET', async (t) => {
  const dir = await makeTempDir(t)
  const { call } = buildFiles({ store: fakeStore({ root: dir }) })
  const res = await call(postRequest(`${LIST_FILES}?path=${encodeURIComponent(dir)}`, { path: dir }))
  assert.equal(res.statusCode, 405)
  assert.deepEqual(payload(res), { ok: false, error: 'method not allowed' })
})

test('local/list-files is registered inside the existing file group', () => {
  const { registered } = buildFiles({})
  const paths = registered.map((row) => row.path)
  assert.ok(paths.includes('/ssh-remote/local/list'))
  assert.ok(paths.includes(LIST_FILES))
  assert.equal(paths.filter((path) => path === LIST_FILES).length, 1)
})

test('the file group still answers its older routes', async () => {
  // A cheap regression: adding a route must not have changed the neighbours.
  const { registered } = buildFiles({})
  for (const path of ['/ssh-remote/jobs', '/ssh-remote/remote/list', '/ssh-remote/local/list', '/ssh-remote/local/mkdir']) {
    assert.ok(registered.some((row) => row.path === path), `${path} must still be registered`)
  }
})

// The upload panel reads `hint`/`code` from this route the same way it does from
// the transfer group, so the failure body must be a coded, translated answer and
// not the fs text the readdir produced.
test('local/list-files answers a coded, translated failure', async (t) => {
  const dir = await makeTempDir(t)
  const { call } = buildFiles({ store: fakeStore({ root: dir }) })
  const res = await call(getRequest(`${LIST_FILES}?path=${encodeURIComponent(join(dir, 'nope'))}`))
  const body = payload(res)
  assert.equal(body.code, 'file-missing')
  assert.equal(body.error, '这个本机目录不存在或不可读')
  assert.equal(body.hintEn.length > 0, true)
  assert.equal(res.body.includes('scandir'), false, 'the raw fs text must not survive')
})