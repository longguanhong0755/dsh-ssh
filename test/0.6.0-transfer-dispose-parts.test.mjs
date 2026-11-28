// 0.6.0 W4c-3: `TransferManager.dispose()` clears the local `.part` files of the
// tasks it cancels — and nothing else.
//
// Why a shutdown cleans up at all: `cancel()` deliberately keeps a cancelled
// part, because a retry of the same source appends to it (see `lib/transfer.js`
// rules 1/2 and `sweep()`). `dispose()` is the one cancel that cannot be retried:
// the manager is going away and `tasks` is cleared, so the bytes on disk are a
// pure leftover. Every case below is a real temp directory with real files (no
// `fs` mock), because the whole point is what happens on disk.
//
// The file pins the five boundaries of that cleanup:
//   1. a download cancelled by `dispose()` loses its local `.part`, and the
//      target file it never touched survives;
//   2. a `done` record is left alone (its part was renamed into the target);
//   3. the `.part` guard: a record whose `partPath` lost the suffix deletes
//      nothing, so a bad path can never eat the user's committed file;
//   4. an upload's `.part` is remote — `dispose()` performs no deletion at all
//      (no remote unlink, no local unlink). Remote parts are kept on purpose
//      (BACKLOG B-39: the next attempt resumes from them);
//   5. `dispose()` is idempotent and never throws.
//
// Cleanup is a dropped promise (`void … .catch(…)`), because `dispose()` must stay
// synchronous: the plugin's disposer chain does not await it. So the assertions
// wait a short, explicitly-commented moment before checking the disk.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TRANSFER_PART_TAG, TransferManager, transferResumeKey } from '../lib/transfer.js'

// How long the dropped unlink gets to land. `dispose()` returns before the
// unlink resolves by design; one macrotask is enough on every platform, and this
// margin keeps the test honest without measuring scheduling luck.
const CLEANUP_MS = 200

const PART_CONTENT = 'half of the file'
const TARGET_CONTENT = 'the file the user already had'

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-transfer-dispose-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/**
 * The SFTP-shaped seam. Nothing here should be reached: the manager below is
 * built with `global: 0`, so the queue never starts a task — `dispose()` is the
 * only thing that acts on it. `unlink` still records its calls, because the
 * upload case has to prove a *remote* delete was not attempted.
 */
function stubRemote() {
  const unlinks = []
  return {
    unlinks,
    async unlink(host, remotePath) {
      unlinks.push(remotePath)
    },
    async stat() {
      throw new Error('stub remote: stat is not expected in this test')
    },
    async exists() {
      return false
    },
    async openRead() {
      throw new Error('stub remote: openRead is not expected in this test')
    },
    async openWrite() {
      throw new Error('stub remote: openWrite is not expected in this test')
    },
    async moveIntoPlace() {
      throw new Error('stub remote: moveIntoPlace is not expected in this test')
    }
  }
}

function makeManager(t, options = {}) {
  // `global: 0` keeps every created task `queued`, so each test decides exactly
  // which state `dispose()` finds — no transfer ever starts on its own.
  const manager = new TransferManager({
    log: () => {},
    remote: stubRemote(),
    limits: { global: 0, perHost: 0 },
    ...options
  })
  t.after(() => manager.dispose())
  return manager
}

/** A queued record whose items are exactly the paths the test handed in. */
async function queueTask(manager, { op, item }) {
  const snapshot = await manager.createTask({
    op,
    host: { id: 'h1', name: 'build-box' },
    hostId: 'h1',
    items: [{ transferredBytes: 0, skipped: false, committed: false, size: 12, ...item }],
    totalBytes: 12,
    transferredBytes: 0
  })
  const record = manager.tasks.get(snapshot.id)
  assert.ok(record, 'createTask registered the record')
  assert.equal(record.state, 'queued', 'global: 0 keeps the task queued until dispose')
  return record
}

/** The `.part` sibling name the planner would choose for a download (8-hex key). */
function downloadPartPath(dir, name, remoteKey, size = 12) {
  return join(dir, `${name}${TRANSFER_PART_TAG}${transferResumeKey(`h1|${remoteKey}`, size)}`)
}

test('dispose() deletes the local .part of the download it cancelled, and never the target', async (t) => {
  const dir = await makeTempDir(t)
  const manager = makeManager(t)
  const targetPath = join(dir, 'report.bin')
  const partPath = downloadPartPath(dir, 'report.bin', '/srv/out/report.bin')
  await writeFile(partPath, PART_CONTENT)
  await writeFile(targetPath, TARGET_CONTENT)
  await queueTask(manager, {
    op: 'download',
    item: {
      sourcePath: '/srv/out/report.bin',
      targetPath,
      targetDir: dir,
      partPath,
      resumeKey: 'abcd1234',
      name: 'report.bin'
    }
  })

  manager.dispose()
  await delay(CLEANUP_MS)

  assert.equal(existsSync(partPath), false, 'the cancelled download must not leave its local .part behind')
  assert.equal(await readFile(targetPath, 'utf8'), TARGET_CONTENT, 'the target file is never the .part cleanup target')
  assert.equal(manager.tasks.size, 0, 'dispose() clears the queue')
})

test('dispose() leaves a done record alone: the committed target file survives', async (t) => {
  const dir = await makeTempDir(t)
  const manager = makeManager(t)
  const targetPath = join(dir, 'done.bin')
  const partPath = downloadPartPath(dir, 'done.bin', '/srv/out/done.bin')
  const record = await queueTask(manager, {
    op: 'download',
    item: {
      sourcePath: '/srv/out/done.bin',
      targetPath,
      targetDir: dir,
      partPath,
      resumeKey: 'abcd1234',
      name: 'done.bin'
    }
  })
  // The real commit: the part was verified and renamed into the target, so the
  // part path no longer exists and the record is terminal.
  await writeFile(targetPath, TARGET_CONTENT)
  manager.settle(record, 'done')
  assert.equal(record.state, 'done')

  manager.dispose()
  await delay(CLEANUP_MS)

  assert.equal(existsSync(targetPath), true, "a done record's target is not touched by dispose()")
  assert.equal(await readFile(targetPath, 'utf8'), TARGET_CONTENT)
  assert.equal(existsSync(partPath), false, 'the committed part was renamed away, nothing recreates it')
})

test('dispose() honours the .part guard: a partPath without the suffix deletes nothing', async (t) => {
  const dir = await makeTempDir(t)
  const manager = makeManager(t)
  // The defensive case: `partPath` has been pointed at the target itself, i.e.
  // a path that does not carry the `.dsh-part-<key>` marker.
  const targetPath = join(dir, 'guarded.bin')
  await writeFile(targetPath, TARGET_CONTENT)
  await queueTask(manager, {
    op: 'download',
    item: {
      sourcePath: '/srv/out/guarded.bin',
      targetPath,
      targetDir: dir,
      partPath: targetPath,
      resumeKey: 'abcd1234',
      name: 'guarded.bin'
    }
  })

  manager.dispose()
  await delay(CLEANUP_MS)

  assert.equal(existsSync(targetPath), true, 'a path without the .part suffix must never be unlinked')
  assert.equal(await readFile(targetPath, 'utf8'), TARGET_CONTENT)
})

test('dispose() performs no deletion for an upload: the remote .part is kept on purpose', async (t) => {
  const dir = await makeTempDir(t)
  const remote = stubRemote()
  const manager = makeManager(t, { remote })
  // The upload's part lives on the remote host; the test reuses one local file at
  // the same path string to prove that **no local unlink** happens either.
  const remotePartPath = join(dir, `sent.bin${TRANSFER_PART_TAG}abcd1234`)
  const targetPath = join(dir, 'sent.bin')
  await writeFile(remotePartPath, PART_CONTENT)
  await writeFile(targetPath, TARGET_CONTENT)
  await queueTask(manager, {
    op: 'upload',
    item: {
      sourcePath: join(dir, 'source.bin'),
      targetPath,
      targetDir: dir,
      partPath: remotePartPath,
      resumeKey: 'abcd1234',
      name: 'sent.bin'
    }
  })

  manager.dispose()
  await delay(CLEANUP_MS)

  // Remote `.part` files are intentionally kept (BACKLOG B-39): a re-enqueue of
  // the same source resumes from those bytes, and a shutdown may well be the
  // moment the connection died, so an unlink would only fail against a dead
  // channel. Nothing remote, and nothing local, may be deleted here.
  assert.deepEqual(remote.unlinks, [], 'dispose() must not attempt a remote unlink')
  assert.equal(existsSync(remotePartPath), true, 'an upload record has no local .part to delete')
  assert.equal(await readFile(targetPath, 'utf8'), TARGET_CONTENT)
})

test('dispose() is idempotent: a second call neither throws nor deletes more', async (t) => {
  const dir = await makeTempDir(t)
  const manager = makeManager(t)
  const partPath = downloadPartPath(dir, 'twice.bin', '/srv/out/twice.bin')
  await writeFile(partPath, PART_CONTENT)
  await queueTask(manager, {
    op: 'download',
    item: {
      sourcePath: '/srv/out/twice.bin',
      targetPath: join(dir, 'twice.bin'),
      targetDir: dir,
      partPath,
      resumeKey: 'abcd1234',
      name: 'twice.bin'
    }
  })

  manager.dispose()
  await delay(CLEANUP_MS)
  assert.equal(existsSync(partPath), false, 'the first dispose() cleaned the part')

  // A fresh part after the shutdown would belong to nothing this manager knows,
  // so the second call has nothing to do — and must not throw.
  await writeFile(partPath, PART_CONTENT)
  assert.doesNotThrow(() => manager.dispose())
  await delay(CLEANUP_MS)
  assert.equal(existsSync(partPath), true, 'a second dispose() finds no record to clean')
})