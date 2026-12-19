// 0.6.0 (W4c B-04): resumable transfers.
//
// W4a wrote every file to a `.part` with a *random* suffix and deleted it on
// failure, so a retry always started at byte 0. W4c makes the suffix a digest of
// the source identity + expected size (+ mtime), appends to the part that is
// already there, and hands the `.part` over to `sweep()` instead of deleting it
// on every failure/cancel.
//
// This file pins that contract end to end through the same seams as the core
// test: a fake SFTP-shaped `remote` (now a real append-capable store), a fake
// clock, scripted local readers, and real temp directories for the local side.
// No socket, no real machine.
//
// The cases:
//   * the resume-key formula itself (identity + size + mtime, 8 hex);
//   * upload retry: same `.part` name, `flags: 'a'`, `{ start }`, progress from
//     the bytes already on the remote;
//   * the planned `.part` name across tasks, and its change when the source
//     changes size or mtime;
//   * a `.part` at/over the expected size is stale → dropped, fresh `'w'` write;
//   * a resumed upload whose total is short fails transfer-verify-failed and
//     leaves the old target untouched;
//   * download retry: `{ start }` on the remote read + `flags: 'a'` locally;
//   * a stale local `.part` is dropped, a short resumed download never renames;
//   * `sweep()` deletes the `.part` of an expired record (remote and local), and
//     spares a part a live task still owns;
//   * a cancel keeps the `.part` until the sweep;
//   * `createSshRemote` forwards `{ start }` / `flags` to the SFTP streams.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createWriteStream as nodeCreateWriteStream } from 'node:fs'
import {
  mkdtemp,
  readFile,
  rm,
  stat as nodeStat,
  utimes,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'

import {
  TRANSFER_PART_TAG,
  TransferManager,
  createSshRemote,
  transferResumeKey
} from '../lib/transfer.js'

const BASE_NOW = Date.UTC(2026, 0, 1, 12, 0, 0)

// ── fixtures ──────────────────────────────────────────────────────────────

function makeClock(start = BASE_NOW) {
  const state = { now: start }
  return {
    state,
    now: () => state.now,
    advance(ms) {
      state.now += ms
    }
  }
}

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-transfer-resume-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeManager(t, options = {}) {
  const manager = new TransferManager({ log: () => {}, ...options })
  t.after(() => manager.dispose())
  return manager
}

async function settleOf(manager, id) {
  const snapshot = await manager.whenSettled(id)
  assert.ok(snapshot, `task ${id} settled with a snapshot`)
  return snapshot
}

async function waitFor(predicate, { label = 'condition', timeoutMs = 2000, stepMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, stepMs))
  }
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

/**
 * A reader that delivers `limit` bytes and then fails on the next pull, so the
 * sink has flushed them: this is the "died half way" attempt whose bytes must
 * survive on disk for the retry.
 */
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

function idleReader() {
  return new Readable({ read() {} })
}

/**
 * An in-memory SFTP-shaped remote that really stores bytes. `openWrite` honours
 * `flags` (`'w'` truncates at open, `'a'` keeps what is there) and appends each
 * chunk as it arrives, so a stream that dies mid-flight leaves the partial file
 * behind exactly like SFTP does. `openRead` honours `{ start }`.
 *
 * `options.readStream(path, start, index)` and `options.writeError` are the
 * failure hooks; `options.files` seeds paths.
 */
function memoryRemote(options = {}) {
  const files = new Map()
  for (const [path, content] of Object.entries(options.files || {})) {
    files.set(path, Buffer.from(content))
  }
  const calls = []
  let reads = 0
  const record = (...entry) => calls.push(entry)
  return {
    files,
    calls,
    callsOf(name) {
      return calls.filter(([call]) => call === name)
    },
    async stat(host, remotePath) {
      record('stat', remotePath)
      const content = files.get(remotePath)
      if (content === undefined) throw missingError(remotePath)
      return { size: content.length, dir: false, mode: 0o644 }
    },
    async exists(host, remotePath) {
      record('exists', remotePath)
      return files.has(remotePath)
    },
    async openRead(host, remotePath, readOptions) {
      const verify = readOptions?.start === 0
      record(verify ? 'verifyRead' : 'openRead', remotePath, readOptions)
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
      record('openWrite', remotePath, writeOptions)
      const flags = writeOptions?.flags || 'w'
      if (flags === 'w') files.set(remotePath, Buffer.alloc(0))
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          if (options.writeError) {
            callback(options.writeError)
            return
          }
          const current = files.get(remotePath) || Buffer.alloc(0)
          files.set(remotePath, Buffer.concat([current, Buffer.from(chunk)]))
          callback()
        }
      })
      return { stream, close() { stream.destroy() } }
    },
    async moveIntoPlace(host, from, to) {
      record('moveIntoPlace', from, to)
      const content = files.get(from)
      if (content === undefined) throw new Error(`mv: cannot stat '${from}'`)
      files.delete(from)
      files.set(to, content)
    },
    async unlink(host, remotePath) {
      record('unlink', remotePath)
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

function plannedPart(manager, id, index = 0) {
  return manager.tasks.get(id).items[index].partPath
}

/** The upload `.part` path the documented formula predicts for `sourcePath`. */
async function uploadPartFor(sourcePath, remoteDir, remoteName) {
  const stats = await nodeStat(sourcePath)
  const key = transferResumeKey(resolve(sourcePath), stats.size, stats.mtimeMs)
  return { key, partPath: `${remoteDir}/${remoteName}${TRANSFER_PART_TAG}${key}` }
}

// ── the resume key ────────────────────────────────────────────────────────

test('transferResumeKey is the documented 8-hex digest of identity/size/mtime', () => {
  const identity = '/srv/out/report.bin'
  const size = 1234
  const mtimeMs = 1700000000123
  const expected = createHash('sha1')
    .update(`${identity}\0${size}\0${mtimeMs}`)
    .digest('hex')
    .slice(0, 8)

  assert.equal(transferResumeKey(identity, size, mtimeMs), expected)
  assert.match(expected, /^[0-9a-f]{8}$/u)

  // Same source, same size, same mtime: the retry lands on the same part.
  assert.equal(transferResumeKey(identity, size, mtimeMs), expected)
  // A different source, size or mtime must not reuse the old bytes.
  assert.notEqual(transferResumeKey(`${identity}2`, size, mtimeMs), expected)
  assert.notEqual(transferResumeKey(identity, size + 1, mtimeMs), expected)
  assert.notEqual(transferResumeKey(identity, size, mtimeMs + 1000), expected)
  // The mtime is floored: sub-millisecond noise cannot split a retry.
  assert.equal(transferResumeKey(identity, size, mtimeMs + 0.7), expected)

  // A download has no mtime to trust; identity + size must be enough and stable.
  const download = transferResumeKey('h1|/srv/out/report.bin', size)
  assert.equal(download, transferResumeKey('h1|/srv/out/report.bin', size))
  assert.notEqual(transferResumeKey('h2|/srv/out/report.bin', size), download)
})

// ── upload resume ─────────────────────────────────────────────────────────

test('a retried upload appends to the same .part and counts the bytes already there', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'data.bin')
  const content = Buffer.from('0123456789')
  await writeFile(sourcePath, content)
  const { partPath } = await uploadPartFor(sourcePath, '/srv/out', 'data.bin')

  const reads = scriptedReads([
    // Attempt 1 dies after 4 bytes.
    () => partialReader(content, { limit: 4, error: transportError() }),
    // Attempt 2 is the resumed read: it must start at byte 4.
    ({ start }) => bufferReader(content, { start })
  ])
  const remote = memoryRemote()
  const snapshots = []
  const manager = makeManager(t, {
    remote,
    fs: { createReadStream: reads.createReadStream },
    onProgress: (snapshot) => snapshots.push(snapshot)
  })

  const first = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  assert.equal(plannedPart(manager, first.id), partPath, 'the plan knows the part up front')
  const firstFinal = await settleOf(manager, first.id)
  assert.equal(firstFinal.state, 'failed')
  assert.equal(firstFinal.error.code, 'transfer-connection-lost')
  // The failure keeps what it wrote: that is the whole resume premise.
  assert.equal(remote.files.get(partPath).length, 4)
  assert.deepEqual(remote.callsOf('unlink'), [], 'a failure keeps the .part')

  // Same source, unchanged size and mtime: the retry must plan the same part.
  const second = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  assert.equal(plannedPart(manager, second.id), partPath, 'a retry lands on the same .part')
  const secondFinal = await settleOf(manager, second.id)

  assert.equal(secondFinal.state, 'done')
  assert.equal(secondFinal.progress.totalBytes, content.length)
  // Honest progress: 4 bytes were already on the remote, so the first reported
  // byte of the retry is 4, not 0, and the total ends exactly at the size.
  assert.equal(secondFinal.progress.transferredBytes, content.length)
  const retrySnapshots = snapshots.filter((snapshot) => snapshot.id === second.id)
  assert.ok(retrySnapshots.length > 0)
  assert.equal(retrySnapshots[0].progress.transferredBytes, 4, 'progress starts at the existing bytes')
  assert.ok(
    retrySnapshots.every((snapshot) => snapshot.progress.transferredBytes >= 4),
    'progress never drops back to 0 mid-retry'
  )

  // The SFTP side really appended and really read from the offset.
  const secondOpen = remote.calls.filter(
    ([call, path, opts]) => call === 'openWrite' && path === partPath && opts?.flags === 'a'
  )
  assert.equal(secondOpen.length, 1, 'the retry opened the .part with flags "a"')
  assert.equal(remote.callsOf('openWrite')[0][2].flags, 'w', 'the fresh attempt truncated')
  assert.deepEqual(reads.calls[1], { path: sourcePath, options: { start: 4 } })
  assert.deepEqual(reads.calls[0], { path: sourcePath, options: undefined })

  // The committed target is the whole source; the part is gone via the move.
  assert.equal(remote.files.get('/srv/out/data.bin').toString(), content.toString())
  assert.equal(remote.files.has(partPath), false)
  // Both attempts counted the 4 resumed bytes exactly once.
  assert.equal(manager.tasks.get(second.id).items[0].transferredBytes, 4)
})

test('the planned .part is stable for one source and changes when the source changes', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'data.bin')
  await writeFile(sourcePath, Buffer.from('0123456789'))
  const clock = makeClock()
  // `global: 0` keeps every task queued, so this is a pure planning test.
  const manager = makeManager(t, {
    remote: memoryRemote(),
    now: clock.now,
    limits: { global: 0 }
  })

  const enqueue = () =>
    manager.enqueueUpload({ host: { id: 'h1' }, localPaths: [sourcePath], remoteDir: '/srv/out' })

  const one = await enqueue()
  const two = await enqueue()
  const firstKey = manager.tasks.get(one.id).items[0].resumeKey
  assert.match(firstKey, /^[0-9a-f]{8}$/u)
  assert.equal(secondKey(manager, two), firstKey)
  assert.equal(plannedPart(manager, two.id), plannedPart(manager, one.id))
  assert.equal(plannedPart(manager, one.id), (await uploadPartFor(sourcePath, '/srv/out', 'data.bin')).partPath)

  // Size changes (mtime does too): different part.
  await writeFile(sourcePath, Buffer.from('0123456789abc'))
  const resized = await enqueue()
  assert.notEqual(manager.tasks.get(resized.id).items[0].resumeKey, firstKey)
  assert.notEqual(plannedPart(manager, resized.id), plannedPart(manager, one.id))

  // Same size, different mtime: still a different part (a touched file must not
  // be resumed).
  const size = Buffer.byteLength('0123456789')
  await writeFile(sourcePath, Buffer.alloc(size, 'z'))
  await utimes(sourcePath, new Date(1700000000000), new Date(1700000000000))
  const touchedA = await enqueue()
  await utimes(sourcePath, new Date(1700000100000), new Date(1700000100000))
  const touchedB = await enqueue()
  assert.equal(manager.tasks.get(touchedA.id).items[0].size, size)
  assert.equal(manager.tasks.get(touchedB.id).items[0].size, size)
  assert.notEqual(
    manager.tasks.get(touchedA.id).items[0].resumeKey,
    manager.tasks.get(touchedB.id).items[0].resumeKey
  )
})

function secondKey(manager, task) {
  return manager.tasks.get(task.id).items[0].resumeKey
}

test('a .part longer than the source is stale: dropped, then written from the start', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'data.bin')
  const content = Buffer.from('0123456789')
  await writeFile(sourcePath, content)
  const { partPath } = await uploadPartFor(sourcePath, '/srv/out', 'data.bin')

  const reads = scriptedReads([() => bufferReader(content)])
  const remote = memoryRemote({ files: { [partPath]: Buffer.alloc(content.length + 10, 'x') } })
  const manager = makeManager(t, {
    remote,
    fs: { createReadStream: reads.createReadStream },
    limits: { terminalRetentionMs: 10000 }
  })

  const created = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  const final = await settleOf(manager, created.id)
  assert.equal(final.state, 'done')

  // The over-long part was removed before the fresh write, not appended to.
  const unlinkIndex = remote.calls.findIndex(([call, path]) => call === 'unlink' && path === partPath)
  const openIndex = remote.calls.findIndex(([call, path]) => call === 'openWrite' && path === partPath)
  assert.ok(unlinkIndex >= 0, 'the stale part was dropped')
  assert.ok(openIndex > unlinkIndex, 'the stale part was dropped before the write')
  assert.equal(remote.calls[openIndex][2]?.flags, 'w', 'a stale part is rewritten, not appended')
  // A fresh attempt reads the source from byte 0 (no `start` option at all).
  assert.deepEqual(reads.calls[0], { path: sourcePath, options: undefined })
  assert.equal(remote.files.get('/srv/out/data.bin').toString(), content.toString())
  assert.equal(remote.files.has(partPath), false)
})

test('a resumed upload whose total is short fails transfer-verify-failed before the move', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'data.bin')
  const content = Buffer.from('0123456789')
  await writeFile(sourcePath, content)
  const { partPath } = await uploadPartFor(sourcePath, '/srv/out', 'data.bin')

  const reads = scriptedReads([
    // The resumed source now only has 3 more bytes: the part ends short.
    ({ start }) => bufferReader(content.subarray(start, start + 3))
  ])
  const remote = memoryRemote({
    files: {
      '/srv/out/data.bin': 'SENTINEL',
      [partPath]: content.subarray(0, 4)
    }
  })
  const manager = makeManager(t, { remote, fs: { createReadStream: reads.createReadStream } })

  const created = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out',
    conflict: 'overwrite'
  })
  const final = await settleOf(manager, created.id)

  assert.equal(final.state, 'failed')
  assert.equal(final.error.code, 'transfer-verify-failed')
  assert.equal(final.error.message, '传输后大小校验不一致')
  assert.equal(final.error.retryable, false)
  // The verify ran on the part, before the move, so the target was never
  // replaced and the (short) part is kept for yet another attempt.
  assert.deepEqual(remote.callsOf('moveIntoPlace'), [], 'a resumed mismatch never commits')
  assert.equal(remote.files.get('/srv/out/data.bin').toString(), 'SENTINEL')
  assert.equal(remote.files.get(partPath).length, 7)
  // 4 resumed bytes + the 3 short bytes were honestly counted.
  assert.equal(final.progress.transferredBytes, 7)
})

// ── download resume ───────────────────────────────────────────────────────

test('a retried download reads from the part offset and appends to the local .part', async (t) => {
  const localDir = await makeTempDir(t)
  const content = Buffer.from('0123456789')
  const partKey = transferResumeKey('h1|/srv/out/data.bin', content.length)
  const partPath = join(localDir, `data.bin${TRANSFER_PART_TAG}${partKey}`)

  const remote = memoryRemote({
    files: { '/srv/out/data.bin': content },
    // Attempt 1 ends short (the server stopped at 4 bytes): the verify fails and
    // the local part stays. Attempt 2 must resume from that offset.
    readStream: (path, start, index) => (index === 1
      ? bufferReader(content.subarray(0, 4))
      : bufferReader(content, { start }))
  })
  const writes = recordingWrites()
  const snapshots = []
  const manager = makeManager(t, {
    remote,
    fs: { createWriteStream: writes.createWriteStream },
    onProgress: (snapshot) => snapshots.push(snapshot)
  })

  const first = await manager.enqueueDownload({
    host: { id: 'h1' },
    remotePaths: ['/srv/out/data.bin'],
    localDir
  })
  assert.equal(plannedPart(manager, first.id), partPath)
  const firstFinal = await settleOf(manager, first.id)
  assert.equal(firstFinal.state, 'failed')
  assert.equal(firstFinal.error.code, 'transfer-verify-failed')
  assert.equal((await waitForFileSize(partPath, 4, 'the failed attempt to keep 4 local bytes')).length, 4)

  const second = await manager.enqueueDownload({
    host: { id: 'h1' },
    remotePaths: ['/srv/out/data.bin'],
    localDir
  })
  const secondFinal = await settleOf(manager, second.id)
  assert.equal(secondFinal.state, 'done')
  assert.equal(secondFinal.progress.transferredBytes, content.length)
  const retrySnapshots = snapshots.filter((snapshot) => snapshot.id === second.id)
  assert.equal(retrySnapshots[0].progress.transferredBytes, 4, 'progress starts at the local part size')

  // The remote read started at 4 and the local write appended.
  const reads = remote.callsOf('openRead')
  assert.deepEqual(reads[0][2], undefined, 'the first attempt read from byte 0')
  assert.deepEqual(reads[1][2], { start: 4 }, 'the retry asked for the missing tail')
  assert.deepEqual(writes.calls.map((call) => call.options), [undefined, { flags: 'a' }])
  assert.equal(await readFile(join(localDir, 'data.bin'), 'utf8'), content.toString())
  assert.equal(await nodeStat(partPath).then(() => true).catch(() => false), false, 'renamed, not left behind')
})

test('a local .part longer than the source is stale: dropped, then rewritten', async (t) => {
  const localDir = await makeTempDir(t)
  const content = Buffer.from('0123456789')
  const partPath = join(
    localDir,
    `data.bin${TRANSFER_PART_TAG}${transferResumeKey('h1|/srv/out/data.bin', content.length)}`
  )
  await writeFile(partPath, Buffer.alloc(content.length + 5, 'x'))

  const remote = memoryRemote({ files: { '/srv/out/data.bin': content } })
  const writes = recordingWrites()
  const manager = makeManager(t, { remote, fs: { createWriteStream: writes.createWriteStream } })

  const created = await manager.enqueueDownload({
    host: { id: 'h1' },
    remotePaths: ['/srv/out/data.bin'],
    localDir
  })
  const final = await settleOf(manager, created.id)
  assert.equal(final.state, 'done')

  assert.deepEqual(remote.callsOf('openRead')[0][2], undefined, 'no offset for a stale part')
  assert.equal(writes.calls[0].options, undefined, 'the stale part is truncated, not appended to')
  assert.equal(await readFile(join(localDir, 'data.bin'), 'utf8'), content.toString())
  assert.equal(await nodeStat(partPath).then(() => true).catch(() => false), false)
})

test('a resumed download that ends short never replaces the target and keeps the part', async (t) => {
  const localDir = await makeTempDir(t)
  const content = Buffer.from('0123456789')
  const targetPath = join(localDir, 'data.bin')
  const partPath = join(
    localDir,
    `data.bin${TRANSFER_PART_TAG}${transferResumeKey('h1|/srv/out/data.bin', content.length)}`
  )
  await writeFile(targetPath, 'SENTINEL')
  await writeFile(partPath, content.subarray(0, 4))

  const remote = memoryRemote({
    files: { '/srv/out/data.bin': content },
    // Only 3 of the 6 missing bytes arrive.
    readStream: (path, start) => bufferReader(content.subarray(start, start + 3))
  })
  const manager = makeManager(t, { remote })

  const created = await manager.enqueueDownload({
    host: { id: 'h1' },
    remotePaths: ['/srv/out/data.bin'],
    localDir,
    conflict: 'overwrite'
  })
  const final = await settleOf(manager, created.id)

  assert.equal(final.state, 'failed')
  assert.equal(final.error.code, 'transfer-verify-failed')
  assert.equal(await readFile(targetPath, 'utf8'), 'SENTINEL', 'the old target was not replaced')
  assert.equal((await readFile(partPath)).length, 7, 'the short part is kept for the next attempt')
  assert.equal(final.progress.transferredBytes, 7)
})

// ── sweep owns the .part cleanup ──────────────────────────────────────────

test('sweep deletes the remote .part of an expired failed upload', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'data.bin')
  const content = Buffer.from('0123456789')
  await writeFile(sourcePath, content)
  const { partPath } = await uploadPartFor(sourcePath, '/srv/out', 'data.bin')

  const clock = makeClock()
  const reads = scriptedReads([() => partialReader(content, { limit: 4, error: transportError() })])
  const remote = memoryRemote()
  const manager = makeManager(t, {
    remote,
    now: clock.now,
    limits: { terminalRetentionMs: 1000 },
    fs: { createReadStream: reads.createReadStream }
  })

  const created = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  const final = await settleOf(manager, created.id)
  assert.equal(final.state, 'failed')
  // Still inside the retention window: a retry can still resume from it.
  assert.equal(remote.files.get(partPath).length, 4)
  assert.deepEqual(remote.callsOf('unlink'), [])

  clock.advance(1000)
  assert.equal(manager.snapshot(created.id), null, 'the terminal record expired')
  await waitFor(() => !remote.files.has(partPath), { label: 'the sweep .part cleanup' })
  assert.deepEqual(remote.callsOf('unlink').map(([, path]) => path), [partPath])
})

test('sweep deletes the local .part of an expired failed download', async (t) => {
  const localDir = await makeTempDir(t)
  const content = Buffer.from('0123456789')
  const partPath = join(
    localDir,
    `data.bin${TRANSFER_PART_TAG}${transferResumeKey('h1|/srv/out/data.bin', content.length)}`
  )
  const clock = makeClock()
  const remote = memoryRemote({
    files: { '/srv/out/data.bin': content },
    // The download ends short: the verify fails and the local part is kept.
    readStream: () => bufferReader(content.subarray(0, 4))
  })
  const manager = makeManager(t, {
    remote,
    now: clock.now,
    limits: { terminalRetentionMs: 1000 }
  })

  const created = await manager.enqueueDownload({
    host: { id: 'h1' },
    remotePaths: ['/srv/out/data.bin'],
    localDir
  })
  const final = await settleOf(manager, created.id)
  assert.equal(final.state, 'failed')
  assert.equal(final.error.code, 'transfer-verify-failed')
  assert.equal((await waitForFileSize(partPath, 4, 'the part to survive the failure')).length, 4)

  clock.advance(1000)
  assert.equal(manager.snapshot(created.id), null)
  await waitFor(
    () => nodeStat(partPath).then(() => false).catch(() => true),
    { label: 'the local sweep cleanup' }
  )
})

test('a .part a live retry owns is spared when the older failed record is swept', async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'data.bin')
  const content = Buffer.from('0123456789')
  await writeFile(sourcePath, content)
  const { partPath } = await uploadPartFor(sourcePath, '/srv/out', 'data.bin')

  const clock = makeClock()
  const reads = scriptedReads([
    () => partialReader(content, { limit: 4, error: transportError() }),
    // The retry stalls: it is still running when the old record expires.
    () => idleReader()
  ])
  const remote = memoryRemote()
  const manager = makeManager(t, {
    remote,
    now: clock.now,
    limits: { terminalRetentionMs: 1000, idleTimeoutMs: 0, totalTimeoutMs: 0 },
    fs: { createReadStream: reads.createReadStream }
  })

  const failed = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  assert.equal((await settleOf(manager, failed.id)).state, 'failed')
  assert.equal(remote.files.get(partPath).length, 4)

  const running = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  assert.equal(manager.snapshot(running.id).state, 'running')

  clock.advance(1000)
  manager.list() // triggers the sweep
  // The failed record is gone, but its part belongs to the running retry.
  assert.equal(manager.snapshot(failed.id), null)
  assert.equal(remote.files.get(partPath).length, 4, 'the live task still owns its .part')
  assert.deepEqual(remote.callsOf('unlink'), [], 'the sweep spared the live part')

  manager.cancel(running.id)
})

test('a cancel keeps the .part until the sweep removes it', { timeout: 8000 }, async (t) => {
  const dir = await makeTempDir(t)
  const sourcePath = join(dir, 'slow.bin')
  await writeFile(sourcePath, 'some bytes to stall on')
  const clock = makeClock()
  const reads = scriptedReads([() => idleReader()])
  const remote = memoryRemote()
  const manager = makeManager(t, {
    remote,
    now: clock.now,
    limits: { terminalRetentionMs: 1000, idleTimeoutMs: 0, totalTimeoutMs: 0 },
    fs: { createReadStream: reads.createReadStream }
  })

  const created = await manager.enqueueUpload({
    host: { id: 'h1' },
    localPaths: [sourcePath],
    remoteDir: '/srv/out'
  })
  const partPath = plannedPart(manager, created.id)
  await waitFor(() => remote.files.has(partPath), { label: 'the .part to be opened' })

  const cancelled = manager.cancel(created.id)
  assert.equal(cancelled.state, 'cancelled')
  await settleOf(manager, created.id)
  assert.equal(remote.files.has(partPath), true, 'a cancelled .part is kept for a retry')

  clock.advance(1000)
  assert.equal(manager.snapshot(created.id), null)
  await waitFor(() => !remote.files.has(partPath), { label: 'the sweep .part cleanup' })
})

// ── adapter: the new options reach the SFTP streams ───────────────────────

test('createSshRemote forwards { start } to createReadStream and flags to createWriteStream', async () => {
  const readCalls = []
  const writeCalls = []
  const sftp = {
    createReadStream(path, options) {
      readCalls.push({ path, options })
      return bufferReader(Buffer.from('abc'))
    },
    createWriteStream(path, options) {
      writeCalls.push({ path, options })
      return new Writable({ write(_chunk, _encoding, callback) { callback() } })
    },
    end() {}
  }
  const ssh = {
    async client() {
      return { sftp(callback) { callback(null, sftp) } }
    }
  }
  const remote = createSshRemote({ ssh, targets: { async exec() { return { code: 0 } } } })

  const fresh = await remote.openRead({ id: 'h1' }, '/srv/out/a.bin')
  await remote.openRead({ id: 'h1' }, '/srv/out/a.bin', { start: 5 })
  await remote.openWrite({ id: 'h1' }, '/srv/out/a.bin.dsh-part-x', { flags: 'a' })
  fresh.close()

  assert.deepEqual(readCalls, [
    { path: '/srv/out/a.bin', options: undefined },
    { path: '/srv/out/a.bin', options: { start: 5 } }
  ])
  assert.deepEqual(writeCalls, [
    { path: '/srv/out/a.bin.dsh-part-x', options: { mode: 0o644, flags: 'a' } }
  ])
})
