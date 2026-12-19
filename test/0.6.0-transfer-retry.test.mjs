// 0.6.0 (W4c-2a): retry a transfer task.
//
// W4a could only *enqueue again*: the client had no way to say "try that failed
// one once more", and re-enqueueing re-planned the whole task, so it could pick a
// different target (`dsh (1).log`) and started at byte 0. W4c made the `.part`
// suffix deterministic so the bytes of a failed attempt can be reused; W4c-2
// turns that into a first-class move: `TransferManager.retry(id)` clones the
// items that never committed — keeping `sourcePath`, `targetDir`, `targetPath`,
// `resumeKey` and `partPath` — and `POST /ssh-remote/transfer/retry` exposes it.
//
// This file pins that contract through the same seams as `0.6.0-transfer-core` /
// `0.6.0-transfer-resume`: a fake SFTP-shaped `remote` that really stores bytes
// and honours `flags`, a scripted local reader, and real temp directories. No
// socket, no real machine.
//
// The cases:
//   * upload retry: new id, `queued` -> `done`, second `openWrite` with
//     `flags:'a'` on the *same* `.part`, progress starting at the bytes already
//     there (the "retry is a resume" evidence);
//   * only uncommitted items are cloned (`files.total`, `totalBytes`), and a
//     file that landed is not read/moved a second time;
//   * retry of a queued or running task -> `transfer-busy` (no new record);
//   * retry of an unknown id -> `null` (the route's 404);
//   * retry of a `done` task -> the original snapshot, no new record;
//   * a full queue -> `transfer-busy`;
//   * download retry resumes on the local side (`flags:'a'`) and asks the remote
//     for `{ start }`;
//   * the route: 200 `{ok, task}` (key `task`, never `job`), 404
//     `transfer-not-found` with the status hint, 409 `transfer-busy` for a live
//     task and for a full queue, 400 for a missing id, 405 for GET, and the
//     route table row (`POST`).
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createWriteStream as nodeCreateWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'

import { TransferManager } from '../lib/transfer.js'
import { createTransferRoutes } from '../lib/routes/transfer.js'

const PREFIX = '/ssh-remote/transfer'

// ── fixtures ──────────────────────────────────────────────────────────────

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-transfer-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeManager(t, options = {}) {
  const manager = new TransferManager({ log: () => {}, ...options })
  t.after(() => manager.dispose())
  return manager
}

/** A settable clock, so the retention window can be walked past on demand. */
function makeClock(start = Date.UTC(2026, 0, 1, 12, 0, 0)) {
  const state = { now: start }
  return {
    state,
    now: () => state.now,
    advance(ms) {
      state.now += ms
    }
  }
}

async function settleOf(manager, id) {
  const snapshot = await manager.whenSettled(id)
  assert.ok(snapshot, `task ${id} settled with a snapshot`)
  return snapshot
}

/** Poll a real file until it reached `size` (a destroyed write flushes lazily). */
async function waitForFileSize(path, size, label = `${path} to reach ${size} bytes`) {
  const deadline = Date.now() + 2000
  for (;;) {
    const content = await readFile(path).catch(() => null)
    if (content?.length === size) return content
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
  }
}

function missingError(path) {
  return Object.assign(new Error(`no such file or directory: ${path}`), { code: 2 })
}

function transportError() {
  return Object.assign(new Error('connection lost'), { code: 'ECONNRESET' })
}

/** A reader that hands out `content` from `start`, 5 bytes at a time. */
function bufferReader(content, { start = 0 } = {}) {
  const data = Buffer.from(content).subarray(start)
  let offset = 0
  return new Readable({
    read() {
      if (offset >= data.length) {
        this.push(null)
        return
      }
      const end = Math.min(offset + 5, data.length)
      this.push(data.subarray(offset, end))
      offset = end
    }
  })
}

/** Delivers `limit` bytes and then fails, so the sink flushed them to disk. */
function partialReader(content, { limit, error }) {
  const slice = Buffer.from(content).subarray(0, limit)
  let sent = false
  return new Readable({
    read() {
      if (!sent) {
        sent = true
        this.push(slice)
        return
      }
      this.destroy(error)
    }
  })
}

/** A reader that never produces a byte: the task stays `running`. */
function idleReader() {
  return new Readable({ read() {} })
}

/**
 * In-memory SFTP-shaped remote (same seam as 0.6.0-transfer-resume.test.mjs):
 * `openWrite` honours `flags` (`'w'` truncates, `'a'` appends), `openRead`
 * honours `{ start }`, and every call is recorded so the test can assert the
 * exact wire the engine used.
 */
function memoryRemote(options = {}) {
  const files = new Map()
  for (const [path, content] of Object.entries(options.files || {})) {
    files.set(path, Buffer.from(content))
  }
  const calls = []
  let reads = 0
  return {
    files,
    calls,
    callsOf(name) {
      return calls.filter(([call]) => call === name)
    },
    async stat(host, remotePath) {
      calls.push(['stat', remotePath])
      const content = files.get(remotePath)
      if (content === undefined) throw missingError(remotePath)
      return { size: content.length, dir: false, mode: 0o644 }
    },
    async exists(host, remotePath) {
      calls.push(['exists', remotePath])
      return files.has(remotePath)
    },
    async openRead(host, remotePath, readOptions) {
      const verify = readOptions?.start === 0
      calls.push([verify ? 'verifyRead' : 'openRead', remotePath, readOptions])
      const content = files.get(remotePath)
      if (content === undefined) throw missingError(remotePath)
      const start = Number(readOptions?.start) || 0
      if (!verify) reads += 1
      const stream = !verify && options.readStream
        ? options.readStream(remotePath, start, reads)
        : bufferReader(content, { start })
      return { stream, close() { stream.destroy() } }
    },
    async openWrite(host, remotePath, writeOptions) {
      calls.push(['openWrite', remotePath, writeOptions])
      const flags = writeOptions?.flags || 'w'
      if (flags === 'w') files.set(remotePath, Buffer.alloc(0))
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          const current = files.get(remotePath) || Buffer.alloc(0)
          files.set(remotePath, Buffer.concat([current, Buffer.from(chunk)]))
          callback()
        }
      })
      return { stream, close() { stream.destroy() } }
    },
    async moveIntoPlace(host, from, to) {
      calls.push(['moveIntoPlace', from, to])
      const content = files.get(from)
      if (content === undefined) throw new Error(`mv: cannot stat '${from}'`)
      files.delete(from)
      files.set(to, content)
    },
    async unlink(host, remotePath) {
      calls.push(['unlink', remotePath])
      files.delete(remotePath)
    },
    async platform() {
      return 'posix'
    }
  }
}

/** Local `createWriteStream` that records the options and delegates to node. */
function recordingWrites() {
  const calls = []
  return {
    calls,
    createWriteStream(path, writeOptions) {
      calls.push({ path, options: writeOptions })
      return nodeCreateWriteStream(path, writeOptions)
    }
  }
}

/** One scripted `createReadStream` per open (the last script is reused). */
function scriptedReads(scripts) {
  const calls = []
  let index = 0
  return {
    calls,
    createReadStream(path, readOptions) {
      calls.push({ path, options: readOptions })
      const script = scripts[Math.min(index, scripts.length - 1)]
      index += 1
      return script({ path, start: Number(readOptions?.start) || 0 })
    }
  }
}

/** The `openWrite` rows for one path, in order. */
function writesFor(remote, partPath) {
  return remote.callsOf('openWrite').filter(([, path]) => path === partPath)
}

// ── route fixtures (same carrier as 0.6.0-transfer-routes.test.mjs) ───────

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

function retryRouteOf(manager) {
  const routes = createTransferRoutes({ transfer: manager, log: () => {} })
  const route = routes.find((row) => row.path === `${PREFIX}/retry`)
  assert.ok(route, `${PREFIX}/retry must be registered`)
  assert.deepEqual(route.methods, ['POST'])
  return { routes, route }
}

/**
 * A failed one-file upload plus the seams its retry needs: attempt 1 dies after
 * 4 bytes, attempt 2 (the retry) is scripted to continue from wherever it is
 * asked to start.
 */
async function failedUploadFixture(t, name = 'data.bin', extra = {}) {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, name)
  const content = Buffer.from('0123456789')
  await writeFile(sourcePath, content)
  const remote = memoryRemote()
  const reads = scriptedReads([
    () => partialReader(content, { limit: 4, error: transportError() }),
    ({ start }) => bufferReader(content, { start })
  ])
  const manager = makeManager(t, { remote, fs: { createReadStream: reads.createReadStream }, ...extra })
  const first = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  const firstFinal = await settleOf(manager, first.id)
  assert.equal(firstFinal.state, 'failed', 'the fixture needs a failed record')
  return { dir, sourcePath, content, remote, reads, manager, first, firstFinal }
}

// ── upload retry is a resume ──────────────────────────────────────────────

test('retry() re-queues a failed upload and the second openWrite appends to the same .part', async (t) => {
  const { content, remote, reads, manager, first, firstFinal } = await failedUploadFixture(t)
  const partPath = manager.tasks.get(first.id).items[0].partPath
  assert.equal(remote.files.get(partPath).length, 4, 'the failed attempt kept its 4 bytes')

  const retry = await manager.retry(first.id)
  assert.notEqual(retry.id, first.id, 'a retry is a new record, not a re-run of the old one')
  assert.deepEqual(retry.files, { total: 1, done: 0 })
  assert.equal(retry.progress.totalBytes, content.length)
  // The record was built with `transferredBytes: 0`, `attempts: 0`; a default
  // queue starts it before the snapshot is taken, so those two are pinned by
  // the "free slot" case below, where the retry is observably still `queued`.
  assert.equal(manager.snapshot(first.id).state, 'failed', 'the failed record is left alone')

  const retryFinal = await settleOf(manager, retry.id)
  assert.equal(retryFinal.state, 'done')
  assert.deepEqual(retryFinal.files, { total: 1, done: 1 })

  // The wire evidence: attempt 1 truncated with 'w', the retry appended to the
  // very same `.part` name and read the source from byte 4, not byte 0.
  const writes = writesFor(remote, partPath)
  assert.equal(writes.length, 2, 'both attempts wrote the same .part')
  assert.equal(writes[0][2].flags, 'w', 'the first attempt opened a fresh part')
  assert.equal(writes[1][2].flags, 'a', 'the retry appended to the existing part')
  assert.deepEqual(reads.calls[1], { path: manager.tasks.get(retry.id).items[0].sourcePath, options: { start: 4 } })
  assert.equal(manager.tasks.get(retry.id).items[0].transferredBytes, 4, 'the resumed bytes are counted')

  // Honest progress: the retry's first reported byte is 4, and it ends at 10.
  assert.equal(retryFinal.progress.transferredBytes, content.length)
  assert.equal(remote.files.get('/srv/out/data.bin').toString(), content.toString())
  assert.equal(remote.files.has(partPath), false, 'the commit renamed the part away')
})

test('a retry waits for a free slot (queued) and still ends done', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'data.bin')
  const content = Buffer.from('0123456789')
  await writeFile(sourcePath, content)
  // `readStream` only affects downloads, so the stalled blocker below cannot
  // interfere with the upload's local reads.
  const remote = memoryRemote({
    files: { '/srv/src/blocker.bin': 'xxxx' },
    readStream: () => idleReader()
  })
  const reads = scriptedReads([
    () => partialReader(content, { limit: 4, error: transportError() }),
    ({ start }) => bufferReader(content, { start })
  ])
  // One running task per manager: the stalled download holds the only slot, so
  // the retry is observably `queued` instead of racing into `running`.
  const manager = makeManager(t, {
    remote,
    fs: { createReadStream: reads.createReadStream },
    limits: { global: 1 }
  })
  const first = await manager.enqueueUpload({ host: { id: 'h1' }, localPaths: [sourcePath], remoteDir: '/srv/out' })
  assert.equal((await settleOf(manager, first.id)).state, 'failed')

  const blocker = await manager.enqueueDownload({
    host: { id: 'h2' },
    remotePaths: ['/srv/src/blocker.bin'],
    localDir: dir,
    conflict: 'overwrite'
  })
  assert.equal(manager.snapshot(blocker.id).state, 'running', 'the blocker holds the slot')

  const retry = await manager.retry(first.id)
  assert.equal(retry.state, 'queued', 'a retry is just another queued task')
  // The record is built as a fresh attempt: no bytes counted, no attempt yet.
  assert.deepEqual(retry.files, { total: 1, done: 0 })
  assert.equal(retry.progress.totalBytes, content.length)
  assert.equal(retry.progress.transferredBytes, 0, 'the new record starts its byte count at 0')
  assert.equal(retry.attempts, 0)

  manager.cancel(blocker.id)
  const retryFinal = await settleOf(manager, retry.id)
  assert.equal(retryFinal.state, 'done')
  assert.equal(retryFinal.progress.transferredBytes, content.length)
})

test('retry() clones only the items that never committed', async (t) => {
  const dir = await makeTempDir(t)
  const aPath = join(dir, 'a.bin')
  const bPath = join(dir, 'b.bin')
  const aContent = Buffer.from('aaa')
  const bContent = Buffer.from('bbbbb')
  await writeFile(aPath, aContent)
  await writeFile(bPath, bContent)

  const remote = memoryRemote()
  const reads = scriptedReads([
    () => bufferReader(aContent),
    () => partialReader(bContent, { limit: 2, error: transportError() }),
    ({ start }) => bufferReader(bContent, { start })
  ])
  const manager = makeManager(t, { remote, fs: { createReadStream: reads.createReadStream } })

  const first = await manager.enqueueUpload({ host: { id: 'h1' }, localPaths: [aPath, bPath], remoteDir: '/srv/out' })
  const firstFinal = await settleOf(manager, first.id)
  assert.equal(firstFinal.state, 'failed', 'the second file dies after its first bytes')
  assert.deepEqual(firstFinal.files, { total: 2, done: 1 }, 'a.bin landed before b.bin failed')

  const items = manager.tasks.get(first.id).items
  assert.equal(items[0].committed, true, 'a.bin is marked committed')
  assert.equal(items[1].committed, false, 'b.bin is still resumable')
  const aPart = items[0].partPath
  const bPart = items[1].partPath
  const bTarget = items[1].targetPath
  assert.equal(remote.files.get(bPart).length, 2)
  const movesBefore = remote.callsOf('moveIntoPlace').length
  assert.equal(movesBefore, 1, 'only a.bin was committed')

  const retry = await manager.retry(first.id)
  assert.deepEqual(retry.files, { total: 1, done: 0 }, 'a committed file is not re-queued')
  assert.equal(retry.progress.totalBytes, bContent.length, 'totalBytes counts only the clone')
  const cloned = manager.tasks.get(retry.id).items
  assert.equal(cloned.length, 1)
  assert.equal(cloned[0].sourcePath, bPath)
  assert.equal(cloned[0].partPath, bPart, 'the clone resumes from the very same .part')
  assert.equal(cloned[0].targetPath, bTarget, 'the clone keeps the planned target (no second conflict pass)')
  assert.equal(cloned[0].resumeKey, items[1].resumeKey)

  const retryFinal = await settleOf(manager, retry.id)
  assert.equal(retryFinal.state, 'done')
  assert.deepEqual(retryFinal.files, { total: 1, done: 1 })
  // a.bin was neither read nor (re)written nor moved a second time.
  assert.equal(reads.calls.filter((call) => call.path === aPath).length, 1, 'a.bin is read once')
  assert.equal(writesFor(remote, aPart).length, 1, 'a.bin keeps a single openWrite')
  assert.equal(remote.callsOf('moveIntoPlace').length, movesBefore + 1, 'only b.bin is moved by the retry')
  assert.equal(remote.callsOf('moveIntoPlace')[1][2], bTarget)
  assert.equal(writesFor(remote, bPart)[1][2].flags, 'a', 'b.bin resumes its 2 bytes')
  assert.deepEqual(reads.calls[2], { path: bPath, options: { start: 2 } })
  assert.equal(remote.files.get(bTarget).toString(), 'bbbbb')
})

// ── the three non-building answers ────────────────────────────────────────

test('retry() of a queued or running task answers transfer-busy and creates no record', async (t) => {
  const dir = await makeTempDir(t)
  const remote = memoryRemote({
    files: { '/srv/src/one.bin': 'abcd', '/srv/src/two.bin': 'efgh' },
    readStream: () => idleReader()
  })
  const manager = makeManager(t, { remote, limits: { global: 1 } })
  const running = await manager.enqueueDownload({ host: { id: 'h1' }, remotePaths: ['/srv/src/one.bin'], localDir: dir })
  const queued = await manager.enqueueDownload({ host: { id: 'h2' }, remotePaths: ['/srv/src/two.bin'], localDir: dir })
  assert.equal(manager.snapshot(running.id).state, 'running')
  assert.equal(manager.snapshot(queued.id).state, 'queued')
  const sizeBefore = manager.tasks.size

  for (const [label, id] of [['running', running.id], ['queued', queued.id]]) {
    await assert.rejects(
      manager.retry(id),
      (error) => {
        assert.equal(error.code, 'transfer-busy', `${label}: the code is the existing busy code`)
        assert.equal(error.message, '这个传输任务还没结束')
        assert.equal(error.hint, '任务还在跑：等它结束，或者先取消它再重试。')
        assert.ok(error.hintEn.length > 0)
        return true
      },
      `retry of a ${label} task must be refused`
    )
  }
  assert.equal(manager.tasks.size, sizeBefore, 'a refused retry leaves the queue untouched')
  manager.cancel(running.id)
  manager.cancel(queued.id)
})

test('retry() of an unknown id answers null (the route turns that into 404)', async (t) => {
  const manager = makeManager(t, { remote: memoryRemote() })
  assert.equal(await manager.retry('transfer-does-not-exist'), null)
  assert.equal(await manager.retry(''), null)
  assert.equal(manager.tasks.size, 0)
})

test('retry() of a done task answers the original snapshot and creates no record', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'done.bin')
  const content = Buffer.from('12345678')
  await writeFile(sourcePath, content)
  const remote = memoryRemote()
  const reads = scriptedReads([() => bufferReader(content)])
  const manager = makeManager(t, { remote, fs: { createReadStream: reads.createReadStream } })
  const first = await manager.enqueueUpload({ host: { id: 'h1' }, localPaths: [sourcePath], remoteDir: '/srv/out' })
  const done = await settleOf(manager, first.id)
  assert.equal(done.state, 'done')
  const writesBefore = remote.callsOf('openWrite').length
  const movesBefore = remote.callsOf('moveIntoPlace').length
  const readsBefore = reads.calls.length

  const again = await manager.retry(first.id)
  // Idempotent no-op: the same record and its own (terminal) snapshot.
  assert.equal(again.id, done.id)
  assert.equal(again.state, 'done')
  assert.equal(again.createdAt, done.createdAt)
  assert.equal(again.endedAt, done.endedAt)
  assert.equal(again.attempts, done.attempts)
  assert.deepEqual(again.files, done.files)
  assert.deepEqual(again.progress.transferredBytes, done.progress.transferredBytes)
  assert.equal(manager.tasks.size, 1, 'no second record')
  assert.equal(remote.callsOf('openWrite').length, writesBefore, 'nothing is written again')
  assert.equal(remote.callsOf('moveIntoPlace').length, movesBefore, 'nothing is moved again')
  assert.equal(reads.calls.length, readsBefore, 'nothing is read again')
})

test('a retry into a full queue answers transfer-busy (maxTasks)', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'busy.bin')
  const content = Buffer.from('abcdef')
  await writeFile(sourcePath, content)
  const remote = memoryRemote()
  const reads = scriptedReads([
    () => partialReader(content, { limit: 2, error: transportError() }),
    () => bufferReader(content)
  ])
  const manager = makeManager(t, {
    remote,
    fs: { createReadStream: reads.createReadStream },
    limits: { maxTasks: 1 }
  })
  const first = await manager.enqueueUpload({ host: { id: 'h1' }, localPaths: [sourcePath], remoteDir: '/srv/out' })
  assert.equal((await settleOf(manager, first.id)).state, 'failed')

  await assert.rejects(
    manager.retry(first.id),
    (error) => {
      assert.equal(error.code, 'transfer-busy')
      assert.equal(error.hint, '队列已满：等当前任务结束后再重试，或者先取消一个任务。')
      assert.ok(error.hintEn.length > 0)
      return true
    },
    'the failed record itself fills maxTasks'
  )
  assert.equal(manager.tasks.size, 1, 'the refused retry created no record')
  assert.equal(reads.calls.length, 1, 'the refused retry never opened the source')
})

// ── one click is one task (dedupe) ────────────────────────────────────────

test('retry() is idempotent per record: a second click answers the same new task', async (t) => {
  const { remote, manager, first } = await failedUploadFixture(t)
  const partPath = manager.tasks.get(first.id).items[0].partPath

  const firstRetry = await manager.retry(first.id)
  const secondRetry = await manager.retry(first.id)
  assert.equal(secondRetry.id, firstRetry.id, 'the second click answers the task the first click created')
  assert.equal(manager.tasks.size, 2, 'the failed record plus exactly one retry')

  const settled = await settleOf(manager, firstRetry.id)
  assert.equal(settled.state, 'done')
  // One send, not two: a forked twin would have found the part gone, re-sent
  // everything and overwritten the target again.
  assert.equal(writesFor(remote, partPath).length, 2, 'the fresh attempt plus one resumed attempt')
  assert.equal(remote.callsOf('moveIntoPlace').length, 1, 'the target was replaced once')

  // The link is internal: no snapshot grows a field for it, and the cloned
  // record starts with an empty one.
  assert.equal('retriedTaskId' in firstRetry, false)
  assert.equal(manager.tasks.get(firstRetry.id).retriedTaskId, '', 'the clone carries no link of its own')
  assert.equal(manager.tasks.get(first.id).retriedTaskId, firstRetry.id)
})

test('a retry whose task was swept is retried afresh, and a swept source answers null', async (t) => {
  const clock = makeClock()
  const { manager, first } = await failedUploadFixture(t, 'swept.bin', {
    now: clock.now,
    limits: { terminalRetentionMs: 1000 }
  })
  const retried = await manager.retry(first.id)
  assert.equal((await settleOf(manager, retried.id)).state, 'done')

  // Stand in for the two rows expiring at different moments: the source record
  // still has its ten minutes, the finished retry does not.
  const source = manager.tasks.get(first.id)
  source.expireAt = clock.now() + 10 * 60 * 1000
  clock.advance(2000)
  manager.sweep()
  assert.equal(manager.tasks.has(retried.id), false, 'the finished retry was swept')
  assert.equal(manager.tasks.has(first.id), true, 'the failed record is still listed')
  assert.equal(source.retriedTaskId, retried.id, 'the link is stale, `sweep()` does not prune it')

  const again = await manager.retry(first.id)
  assert.notEqual(again.id, retried.id, 'a swept link lets a fresh retry through')
  assert.equal(manager.tasks.get(first.id).retriedTaskId, again.id, 'the link now names the new task')
  assert.equal((await settleOf(manager, again.id)).state, 'done')

  // Once the source row itself expires there is nothing left to name.
  clock.advance(20 * 60 * 1000)
  manager.sweep()
  assert.equal(manager.tasks.size, 0, 'every terminal record expired')
  assert.equal(await manager.retry(first.id), null, 'the route turns this into transfer-not-found')
})

// ── a download retry resumes too ──────────────────────────────────────────

test('retry() of a failed download resumes the local .part and asks for { start }', async (t) => {
  const dir = await makeTempDir(t)
  const content = Buffer.from('0123456789')
  const remotePath = '/srv/src/data.bin'
  const remote = memoryRemote({
    files: { [remotePath]: content },
    // Attempt 1 ends short (the server stopped at 4 bytes), so the verify fails
    // and the local part stays; attempt 2 is the retry and must resume from it.
    readStream: (path, start, index) => (index === 1
      ? bufferReader(content.subarray(0, 4))
      : bufferReader(content, { start }))
  })
  const local = recordingWrites()
  const manager = makeManager(t, { remote, fs: { createWriteStream: local.createWriteStream } })

  const first = await manager.enqueueDownload({ host: { id: 'h1' }, remotePaths: [remotePath], localDir: dir })
  const firstFinal = await settleOf(manager, first.id)
  assert.equal(firstFinal.state, 'failed')
  assert.equal(firstFinal.error.code, 'transfer-verify-failed')
  const partPath = manager.tasks.get(first.id).items[0].partPath
  const target = manager.tasks.get(first.id).items[0].targetPath
  assert.equal((await waitForFileSize(partPath, 4, 'the failed download to keep 4 local bytes')).length, 4)

  const retry = await manager.retry(first.id)
  assert.notEqual(retry.id, first.id)
  assert.deepEqual(retry.files, { total: 1, done: 0 })
  assert.equal(manager.tasks.get(retry.id).items[0].partPath, partPath, 'the same local part is resumed')
  const retryFinal = await settleOf(manager, retry.id)
  assert.equal(retryFinal.state, 'done')

  const opens = remote.callsOf('openRead')
  assert.equal(opens.length, 2)
  assert.deepEqual(opens[1][2], { start: 4 }, 'the retry asks the remote for the missing tail')
  assert.equal(local.calls.length, 2)
  assert.equal(local.calls[1].path, partPath)
  assert.deepEqual(local.calls[1].options, { flags: 'a' }, 'the retry appends to the local part')
  assert.equal((await readFile(target)).toString(), content.toString())
})

// ── the route ─────────────────────────────────────────────────────────────

test('POST /transfer/retry answers 200 {ok, task} with the NEW task snapshot', async (t) => {
  const { content, remote, manager, first } = await failedUploadFixture(t, 'wire.bin')
  const { route } = retryRouteOf(manager)

  const res = fakeResponse()
  await route.handler(postRequest(`${PREFIX}/retry`, { id: first.id }), res)
  assert.equal(res.statusCode, 200)
  const body = payload(res)
  assert.equal(body.ok, true)
  assert.ok(body.task, 'the body carries `task`')
  assert.equal(body.job, undefined, 'never `job`: enqueue/status spell it `task`')
  assert.notEqual(body.task.id, first.id, 'the answer describes the new record')
  assert.ok(['queued', 'running'].includes(body.task.state), `unexpected state ${body.task.state}`)
  assert.deepEqual(body.task.files, { total: 1, done: 0 })

  // A double click on the same row answers the same task, so the wire cannot
  // fork two records over one `.part`.
  const clickedAgain = fakeResponse()
  await route.handler(postRequest(`${PREFIX}/retry`, { id: first.id }), clickedAgain)
  assert.equal(clickedAgain.statusCode, 200)
  assert.equal(payload(clickedAgain).task.id, body.task.id)

  const settled = await settleOf(manager, body.task.id)
  assert.equal(settled.state, 'done')
  assert.equal(remote.files.get('/srv/out/wire.bin').toString(), content.toString())
  // The route really reached the resuming path: the second write appended.
  assert.equal(remote.callsOf('openWrite')[1][2].flags, 'a')
})

test('POST /transfer/retry answers 404 transfer-not-found with the status hint', async (t) => {
  const manager = makeManager(t, { remote: memoryRemote() })
  const { routes, route } = retryRouteOf(manager)

  const res = fakeResponse()
  await route.handler(postRequest(`${PREFIX}/retry`, { id: 'transfer-gone' }), res)
  const body = payload(res)
  assert.equal(res.statusCode, 404)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'transfer-not-found')
  assert.equal(body.error, '传输任务不存在或已过期')

  // Same code + same hint as `status` on an unknown id: one story for the user.
  const statusRoute = routes.find((row) => row.path === `${PREFIX}/status`)
  const statusRes = fakeResponse()
  await statusRoute.handler(getRequest(`${PREFIX}/status?id=transfer-gone`), statusRes)
  assert.equal(statusRes.statusCode, 404)
  assert.equal(payload(statusRes).code, body.code)
  assert.equal(payload(statusRes).hint, body.hint)
  assert.ok(body.hint.length > 0)
})

test('POST /transfer/retry answers 409 transfer-busy while the task is live', async (t) => {
  const dir = await makeTempDir(t)
  const remote = memoryRemote({ files: { '/srv/src/slow.bin': 'abcd' }, readStream: () => idleReader() })
  const manager = makeManager(t, { remote })
  const { route } = retryRouteOf(manager)
  const running = await manager.enqueueDownload({ host: { id: 'h1' }, remotePaths: ['/srv/src/slow.bin'], localDir: dir })
  assert.equal(manager.snapshot(running.id).state, 'running')

  const res = fakeResponse()
  await route.handler(postRequest(`${PREFIX}/retry`, { id: running.id }), res)
  const body = payload(res)
  assert.equal(res.statusCode, 409)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'transfer-busy')
  assert.equal(body.error, '这个传输任务还没结束')
  assert.equal(body.hint, '任务还在跑：等它结束，或者先取消它再重试。')
  assert.equal(body.retryable, true, 'the catalog says busy is retryable')
  assert.equal(manager.tasks.size, 1, '409 created no record')
  manager.cancel(running.id)
})

test('POST /transfer/retry answers 409 transfer-busy when the queue is full', async (t) => {
  const { manager, first } = await failedUploadFixture(t, 'full.bin')
  manager.limits.maxTasks = 1
  const { route } = retryRouteOf(manager)

  const res = fakeResponse()
  await route.handler(postRequest(`${PREFIX}/retry`, { id: first.id }), res)
  const body = payload(res)
  assert.equal(res.statusCode, 409)
  assert.equal(body.code, 'transfer-busy')
  assert.equal(body.hint, '队列已满：等当前任务结束后再重试，或者先取消一个任务。')
  assert.equal(manager.tasks.size, 1)
})

test('POST /transfer/retry keeps 400 for a missing id and 405 for the wrong verb', async (t) => {
  const manager = makeManager(t, { remote: memoryRemote() })
  const { route } = retryRouteOf(manager)

  const bad = fakeResponse()
  await route.handler(postRequest(`${PREFIX}/retry`, {}), bad)
  assert.equal(bad.statusCode, 400)
  assert.equal(payload(bad).ok, false)
  assert.equal(payload(bad).error, '缺少任务 id')

  const wrong = fakeResponse()
  await route.handler(getRequest(`${PREFIX}/retry?id=x`), wrong)
  assert.equal(wrong.statusCode, 405)
  assert.deepEqual(payload(wrong), { ok: false, error: 'method not allowed' })
})
