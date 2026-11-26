// 0.5.0 file panel + local editor: failure-first tests.
//
// Everything here drives the real EditorManager and the real route module against
// an in-memory remote filesystem. The failures that matter are the ones that used
// to be silent: a remote that changed between two saves, a write that provably did
// not run versus one that may have landed, a preview that cuts a multibyte
// character in half, and any answer that carries a local anchor path.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  EditorManager,
  PREVIEW_MAX_BYTES,
  decodeUtf8Prefix,
  readRemotePrefix,
  utf8PrefixEnd
} from '../lib/editor.js'
import { registerFileExtraRoutes } from '../lib/routes/files-extra.js'

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')
const TEMP_FILE = /\.dsh-ssh-edit-[A-Za-z0-9]+$/u

/**
 * An in-memory remote filesystem behind a fake SFTP channel plus `exec`, with
 * per-operation fault injection so a test can fail exactly one step of a save.
 */
function makeRemote(files = {}) {
  const rows = new Map()
  const events = []
  const faults = new Map()
  let execFault = null
  let clock = Date.now() - 60_000
  const bump = () => {
    clock += 2000
    return clock
  }
  const put = (path, data, mode = 0o644, sizeOverride = null) => {
    const row = { data: Buffer.from(data), mode, mtime: bump() }
    if (sizeOverride != null) row.reportedSize = sizeOverride
    rows.set(String(path), row)
  }
  for (const [path, value] of Object.entries(files)) {
    if (typeof value === 'string') put(path, value)
    else if (Buffer.isBuffer(value)) put(path, value)
    else if (value && value.dir) rows.set(path, { dir: true, data: Buffer.alloc(0), mode: 0o755, mtime: bump() })
    else put(path, value?.data ?? '', value?.mode ?? 0o644, value?.size ?? null)
  }

  const fault = (op) => faults.get(op) || null
  const sftp = {
    stat(path, callback) {
      const broken = fault('stat')
      if (broken) return callback(broken)
      const row = rows.get(String(path))
      if (!row) return callback(Object.assign(new Error(`No such file: ${path}`), { code: 'ENOENT' }))
      callback(null, {
        size: row.reportedSize != null ? row.reportedSize : row.data.length,
        mtime: Math.floor(row.mtime / 1000),
        mode: row.mode,
        isDirectory: () => row.dir === true
      })
    },
    open(path, _flags, callback) {
      const broken = fault('open')
      if (broken) return callback(broken)
      if (!rows.has(String(path))) return callback(Object.assign(new Error('No such file'), { code: 'ENOENT' }))
      callback(null, { path: String(path) })
    },
    read(handle, buffer, bufferOffset, length, position, callback) {
      const broken = fault('read')
      if (broken) return callback(broken)
      const row = rows.get(handle.path)
      if (!row) return callback(new Error('stale handle'))
      const chunk = row.data.subarray(position, position + length)
      chunk.copy(buffer, bufferOffset)
      callback(null, chunk.length)
    },
    close(_handle, callback) {
      callback(null)
    },
    writeFile(path, data, options, callback) {
      const broken = fault('writeFile')
      if (broken) return callback(broken)
      events.push(['write', String(path)])
      const mode = typeof options === 'number' ? options : Number(options?.mode ?? 0o600)
      put(path, data, mode)
      callback(null)
    },
    chmod(path, mode, callback) {
      const broken = fault('chmod')
      if (broken) return callback(broken)
      events.push(['chmod', String(path), mode])
      const row = rows.get(String(path))
      if (row) row.mode = mode
      callback(null)
    },
    unlink(path, callback) {
      const broken = fault('unlink')
      if (broken) return callback(broken)
      events.push(['unlink', String(path)])
      rows.delete(String(path))
      callback(null)
    },
    end() {}
  }
  const client = {
    sftp(callback) {
      callback(null, sftp)
    }
  }
  const exec = (command) => {
    events.push(['exec', command])
    if (execFault) {
      const answer = execFault(command)
      if (answer) return answer
    }
    if (command === 'uname -s') return { code: 0, stdout: 'Linux\n', stderr: '' }
    if (command === 'cmd /c ver') return { code: 1, stdout: '', stderr: '' }
    const move = /^mv -f '([^']*)' '([^']*)'$/u.exec(command)
    if (move) {
      const [, from, to] = move
      const row = rows.get(from)
      if (!row) return { code: 1, stdout: '', stderr: 'mv: cannot stat' }
      rows.delete(from)
      rows.set(to, { ...row, mtime: bump() })
      events.push(['mv', from, to])
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  return {
    rows,
    events,
    sftp,
    client,
    exec,
    fail(op, error) {
      faults.set(op, error)
    },
    clear(op) {
      faults.delete(op)
    },
    failExec(matcher, handler) {
      execFault = (command) => (matcher.test(command) ? handler(command) : null)
    },
    clearExec() {
      execFault = null
    },
    count(kind) {
      return events.filter((row) => row[0] === kind).length
    },
    read(path) {
      const row = rows.get(String(path))
      return row ? row.data.toString('utf8') : null
    },
    tempPaths() {
      return [...rows.keys()].filter((path) => TEMP_FILE.test(path))
    },
    mode(path) {
      return rows.get(String(path))?.mode ?? null
    },
    /** Replace content but keep size+mtime untouched: the mtime guard cannot see it. */
    setSameMeta(path, data) {
      const row = rows.get(String(path))
      rows.set(String(path), { ...row, data: Buffer.from(data) })
    },
    mutate(path, data, mode = rows.get(String(path))?.mode ?? 0o644) {
      put(path, data, mode)
      return rows.get(String(path))
    }
  }
}

async function makeHarness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-files-'))
  const remote = makeRemote(options.files || {})
  const launches = []
  const logs = []
  const store = {
    root,
    settings: { localEditor: '', ...(options.settings || {}) },
    host(id) {
      return String(id || '') === HOST.id ? HOST : null
    }
  }
  const manager = new EditorManager({
    store,
    targets: {
      kind: () => options.kind || 'ssh',
      exec: async (_host, command) => remote.exec(command)
    },
    ssh: { client: async () => remote.client },
    spawn: (command, args, spawnOptions) => {
      launches.push({ command, args, options: spawnOptions })
      return { on() {}, unref() {} }
    },
    spawnSync: () => ({ status: 0 }),
    fs: { watch: () => ({ on() {}, close() {} }) },
    log: (level, text) => logs.push({ level, text }),
    platform: 'linux',
    env: {},
    homedir: () => root,
    now: () => Date.now()
  })
  return { root, remote, manager, launches, logs, store }
}

async function cleanup(t, harness) {
  t.after(async () => {
    await harness.manager.dispose()
    await rm(harness.root, { recursive: true, force: true })
  })
}

const HOST = {
  id: 'h-1',
  kind: 'ssh',
  label: 'dev',
  // Anchor-looking fields on the host object must never reach an answer or a log.
  nativePath: 'C:\\Users\\u\\.dsh\\anchors\\ws-abc123\\files',
  workspaceKey: 'ws-abc123'
}

async function changeLocal(file, text) {
  await writeFile(file, text, 'utf8')
  const when = new Date(Date.now() + 5000)
  await utimes(file, when, when)
}

async function openOne(harness, remotePath = '/r/a.txt') {
  return harness.manager.openLocal(HOST, remotePath)
}

/** Register the real routes against the harness and return a fetch-like caller. */
function makeRoutes(harness) {
  const routes = new Map()
  const pool = {
    kind: () => 'ssh',
    exec: async (_host, command) => harness.remote.exec(command),
    readFile: async () => ({ text: '', truncated: false, binary: false })
  }
  registerFileExtraRoutes({
    route: (path, handler) => routes.set(path, handler),
    store: harness.store,
    pool,
    editor: harness.manager,
    log: () => {}
  })
  return async function call(method, routePath, { query = null, body = null } = {}) {
    const handler = routes.get(routePath)
    assert.ok(handler, `route not registered: ${routePath}`)
    const search = query ? `?${new URLSearchParams(query).toString()}` : ''
    let req = { method, url: `${routePath}${search}`, on() {} }
    if (body !== null) {
      req = Readable.from([Buffer.from(JSON.stringify(body))])
      req.method = method
      req.url = `${routePath}${search}`
    }
    const res = {
      statusCode: 200,
      headers: {},
      payload: null,
      setHeader(name, value) {
        this.headers[String(name).toLowerCase()] = value
      },
      end(value) {
        this.payload = String(value ?? '')
      }
    }
    await handler(req, res)
    return { status: res.statusCode, headers: res.headers, body: JSON.parse(res.payload) }
  }
}

const uploadConflict = (error) => {
  assert.equal(error.code, 'file-remote-changed')
  return true
}

test('save: a same-size, same-mtime remote edit still blocks the overwrite', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)

  const opened = await openOne(harness)
  // Same byte length and identical mtime: the stat-based guard alone would push.
  harness.remote.setSameMeta('/r/a.txt', 'bbbb')
  await changeLocal(opened.localPath, 'cccc')

  const writesBefore = harness.remote.count('write')
  await assert.rejects(() => harness.manager.upload(opened.editId), uploadConflict)
  assert.equal(harness.remote.read('/r/a.txt'), 'bbbb', 'the concurrent edit is untouched')
  assert.equal(harness.remote.count('write'), writesBefore, 'a conflict must not write anything')
  assert.equal(harness.remote.count('mv'), 0)

  const status = harness.manager.status(opened.editId)
  assert.equal(status.state, 'conflict')
  assert.equal(status.conflict.remoteSha256, sha256Hex('bbbb'))
  assert.equal(status.conflict.localSha256, sha256Hex('cccc'))
  assert.equal(status.conflict.localSize, 4)
  assert.equal(status.conflict.remoteSize, 4)

  // The explicit overwrite is the only way through.
  const saved = await harness.manager.upload(opened.editId, true)
  assert.equal(saved.state, 'saved')
  assert.equal(harness.remote.read('/r/a.txt'), 'cccc')
  assert.equal(harness.manager.status(opened.editId).state, 'saved')
})

test('save: a failed temp write is reported as not executed and leaves the remote byte-identical', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)

  const opened = await openOne(harness)
  await changeLocal(opened.localPath, 'cccc')
  harness.remote.fail('writeFile', Object.assign(new Error('磁盘已满'), { code: 'runtime-disk-low' }))

  await assert.rejects(() => harness.manager.upload(opened.editId), (error) => {
    assert.equal(error.outcome, 'not-executed')
    assert.equal(error.code, 'runtime-disk-low')
    assert.match(error.hint, /空间不足/u)
    return true
  })
  assert.equal(harness.remote.read('/r/a.txt'), 'aaaa')
  assert.equal(harness.remote.count('mv'), 0)
  assert.deepEqual(harness.remote.tempPaths(), [], 'the temp file is cleaned up')

  const status = harness.manager.status(opened.editId)
  assert.equal(status.state, 'error')
  assert.equal(status.outcome, 'not-executed')
  assert.equal(status.code, 'runtime-disk-low')
  assert.ok(status.hint.length > 0, 'the status carries the catalog hint')
  assert.match(status.message, /磁盘已满/u)

  // A retry after the fault clears is user-initiated and safe.
  harness.remote.clear('writeFile')
  const saved = await harness.manager.upload(opened.editId)
  assert.equal(saved.state, 'saved')
  assert.equal(harness.remote.read('/r/a.txt'), 'cccc')
})

test('save: a rename rejected by the remote shell is definitive, not a silent retry', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)

  const opened = await openOne(harness)
  await changeLocal(opened.localPath, 'cccc')
  harness.remote.failExec(/^mv -f /u, () => ({ code: 1, stdout: '', stderr: 'mv: Permission denied' }))

  await assert.rejects(() => harness.manager.upload(opened.editId), (error) => {
    assert.equal(error.outcome, 'not-executed')
    assert.match(error.message, /Permission denied/u, 'the user sees the rename reason')
    return true
  })
  assert.equal(harness.remote.read('/r/a.txt'), 'aaaa')
  assert.equal(harness.remote.count('mv'), 0)
  assert.deepEqual(harness.remote.tempPaths(), [])

  harness.remote.clearExec()
  const saved = await harness.manager.upload(opened.editId)
  assert.equal(saved.state, 'saved')
})

test('save: a transport loss during the rename is "unknown", never auto-retried, and recoverable by checking', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)

  const opened = await openOne(harness)
  await changeLocal(opened.localPath, 'cccc')
  harness.remote.failExec(/^mv -f /u, () => {
    throw new Error('connection lost')
  })

  await assert.rejects(() => harness.manager.upload(opened.editId), (error) => {
    assert.equal(error.outcome, 'unknown')
    assert.match(error.message, /connection lost/u)
    return true
  })
  const status = harness.manager.status(opened.editId)
  assert.equal(status.state, 'error')
  assert.equal(status.outcome, 'unknown')

  // The watcher must not fire another attempt on its own: the bytes may already
  // be on the remote, so retrying blind could clobber a concurrent edit.
  const record = harness.manager.edits.get(opened.editId)
  const execsBefore = harness.remote.count('exec')
  const writesBefore = harness.remote.count('write')
  await harness.manager.syncRecord(record, { fromWatcher: true })
  assert.equal(harness.remote.count('exec'), execsBefore)
  assert.equal(harness.remote.count('write'), writesBefore)

  // Once the link is back, one explicit attempt reconciles it.
  harness.remote.clearExec()
  const saved = await harness.manager.upload(opened.editId)
  assert.equal(saved.state, 'saved')
  assert.equal(harness.remote.read('/r/a.txt'), 'cccc')
  assert.equal(harness.remote.count('mv'), 1)
})

test('save: a post-rename failure is "unknown" but the explicit check adopts the landed bytes', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)

  const opened = await openOne(harness)
  await changeLocal(opened.localPath, 'cccc')
  // The rename succeeds, then the mode restore/chmod loses the connection.
  harness.remote.fail('chmod', Object.assign(new Error('远端连接已断开'), { code: 'remote-connection-closed' }))

  await assert.rejects(() => harness.manager.upload(opened.editId), (error) => {
    assert.equal(error.outcome, 'unknown')
    assert.equal(error.code, 'remote-connection-closed')
    return true
  })
  assert.equal(harness.remote.read('/r/a.txt'), 'cccc', 'the write really did land')
  assert.equal(harness.manager.status(opened.editId).outcome, 'unknown')

  const before = harness.remote.count('mv')
  harness.remote.clear('chmod')
  const checked = await harness.manager.upload(opened.editId)
  assert.equal(checked.state, 'clean', 'content already matches: adopt, do not rewrite')
  assert.equal(harness.remote.count('mv'), before, 'no second rename on the check')

  // Editing continues normally from the adopted baseline.
  await changeLocal(opened.localPath, 'dddd')
  const saved = await harness.manager.upload(opened.editId)
  assert.equal(saved.state, 'saved')
  assert.equal(harness.remote.read('/r/a.txt'), 'dddd')
})

test('save: a delete/rename failure does not mask the rename error, and a failed temp unlink is best effort', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)

  const opened = await openOne(harness)
  await changeLocal(opened.localPath, 'cccc')
  harness.remote.failExec(/^mv -f /u, () => ({ code: 1, stdout: '', stderr: 'mv: cannot move' }))
  harness.remote.fail('unlink', Object.assign(new Error('unlink failed'), { code: 'EACCES' }))

  await assert.rejects(() => harness.manager.upload(opened.editId), (error) => {
    assert.equal(error.outcome, 'not-executed')
    assert.match(error.message, /cannot move/u)
    assert.doesNotMatch(error.message, /unlink failed/u)
    return true
  })
  assert.equal(harness.remote.read('/r/a.txt'), 'aaaa')
  // The unlink failure is swallowed, so the temp file stays but nothing else broke.
  assert.equal(harness.remote.tempPaths().length, 1)

  harness.remote.clearExec()
  harness.remote.clear('unlink')
  const saved = await harness.manager.upload(opened.editId)
  assert.equal(saved.state, 'saved')
  assert.equal(harness.remote.read('/r/a.txt'), 'cccc')
})

test('preview: the 256 KiB cap is exact, truncation is explicit and a split UTF-8 tail is not mojibake', async (t) => {
  const exact = Buffer.alloc(PREVIEW_MAX_BYTES, 0x61)
  const oneMore = Buffer.alloc(PREVIEW_MAX_BYTES + 1, 0x62)
  // 262143 ASCII bytes plus a 3-byte character: the byte cap lands mid-character.
  const split = Buffer.concat([Buffer.alloc(PREVIEW_MAX_BYTES - 1, 0x61), Buffer.from('汉', 'utf8')])
  const harness = await makeHarness({
    files: {
      '/r/exact.txt': exact,
      '/r/one-more.txt': oneMore,
      '/r/split.txt': split,
      '/r/empty.txt': '',
      '/r/blob.bin': Buffer.from([0x41, 0x00, 0x42]),
      '/r/dir': { dir: true }
    }
  })
  await cleanup(t, harness)

  // Direct helper: only the cap + 1 byte is ever fetched, even for a huge file.
  const { buffer: prefix } = await readRemotePrefix(harness.manager.ssh, HOST, '/r/one-more.txt')
  assert.equal(prefix.length, PREVIEW_MAX_BYTES + 1)

  const exactPreview = await readRemotePrefix(harness.manager.ssh, HOST, '/r/exact.txt')
  const exactDecoded = decodeUtf8Prefix(exactPreview.buffer, PREVIEW_MAX_BYTES)
  assert.equal(exactDecoded.truncated, false)
  assert.equal(exactDecoded.bytes, PREVIEW_MAX_BYTES)
  assert.equal(exactDecoded.text.length, PREVIEW_MAX_BYTES)

  const morePreview = await readRemotePrefix(harness.manager.ssh, HOST, '/r/one-more.txt')
  const moreDecoded = decodeUtf8Prefix(morePreview.buffer, PREVIEW_MAX_BYTES)
  assert.equal(moreDecoded.truncated, true)
  assert.equal(moreDecoded.bytes, PREVIEW_MAX_BYTES)

  const splitPreview = await readRemotePrefix(harness.manager.ssh, HOST, '/r/split.txt')
  const splitDecoded = decodeUtf8Prefix(splitPreview.buffer, PREVIEW_MAX_BYTES)
  assert.equal(splitDecoded.truncated, true)
  assert.equal(splitDecoded.bytes, PREVIEW_MAX_BYTES - 1, 'the partial character is dropped')
  assert.equal(splitDecoded.text.includes('\uFFFD'), false, 'no replacement character at the cut')
  assert.equal(splitDecoded.text, 'a'.repeat(PREVIEW_MAX_BYTES - 1))

  // The raw byte trimmer is also directly testable: it never cuts a complete rune.
  assert.equal(utf8PrefixEnd(Buffer.from('汉字', 'utf8'), 4), 3)
  assert.equal(utf8PrefixEnd(Buffer.from('汉字', 'utf8'), 3), 3)
  assert.equal(utf8PrefixEnd(Buffer.from('abc', 'utf8'), 2), 2)
  assert.equal(utf8PrefixEnd(Buffer.from([0xff, 0xff]), 2), 2, 'invalid bytes are left to the decoder')

  await assert.rejects(() => readRemotePrefix(harness.manager.ssh, HOST, '/r/dir'), (error) => error.code === 'file-is-directory')
  await assert.rejects(() => readRemotePrefix(harness.manager.ssh, HOST, '/r/missing.txt'), (error) => error.code === 'file-missing')
})

test('preview route: cap, binary flag, empty file, missing path and directory are all explicit', async (t) => {
  const split = Buffer.concat([Buffer.alloc(PREVIEW_MAX_BYTES - 1, 0x61), Buffer.from('汉', 'utf8')])
  const harness = await makeHarness({
    files: {
      '/r/split.txt': split,
      '/r/one-more.txt': Buffer.alloc(PREVIEW_MAX_BYTES + 1, 0x62),
      '/r/empty.txt': '',
      '/r/blob.bin': Buffer.from([0x41, 0x00, 0x42]),
      '/r/dir': { dir: true }
    }
  })
  await cleanup(t, harness)
  const call = makeRoutes(harness)

  const normal = await call('GET', '/ssh-remote/files/preview', { query: { hostId: 'h-1', path: '/r/empty.txt' } })
  assert.equal(normal.status, 200)
  assert.equal(normal.body.ok, true)
  assert.equal(normal.body.text, '')
  assert.equal(normal.body.truncated, false)
  assert.equal(normal.body.binary, false)
  assert.equal(normal.body.limit, PREVIEW_MAX_BYTES)
  assert.equal(normal.body.name, 'empty.txt')

  const splitBody = (await call('GET', '/ssh-remote/files/preview', { query: { hostId: 'h-1', path: '/r/split.txt' } })).body
  assert.equal(splitBody.truncated, true)
  assert.equal(splitBody.text.includes('\uFFFD'), false)
  assert.equal(splitBody.bytes, PREVIEW_MAX_BYTES - 1)

  const capped = (await call('GET', '/ssh-remote/files/preview', {
    query: { hostId: 'h-1', path: '/r/one-more.txt', maxBytes: String(64 * 1024 * 1024) }
  })).body
  assert.equal(capped.limit, PREVIEW_MAX_BYTES, 'the client cannot raise the cap')

  const binary = (await call('GET', '/ssh-remote/files/preview', { query: { hostId: 'h-1', path: '/r/blob.bin' } })).body
  assert.equal(binary.binary, true)

  const missing = await call('GET', '/ssh-remote/files/preview', { query: { hostId: 'h-1', path: '/r/missing.txt' } })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, undefined, 'E.2 keeps missing files code-free')

  const directory = await call('GET', '/ssh-remote/files/preview', { query: { hostId: 'h-1', path: '/r/dir' } })
  assert.equal(directory.status, 400)
  assert.match(directory.body.error, /目录/u)
})

test('stat/download routes: metadata, base64 fallback and the size ceiling are correct', async (t) => {
  const harness = await makeHarness({
    files: {
      '/r/a.txt': { data: 'hello', mode: 0o640 },
      '/r/dir': { dir: true },
      '/r/large.bin': { data: '', size: 25 * 1024 * 1024 + 1 }
    }
  })
  await cleanup(t, harness)
  const call = makeRoutes(harness)

  const stat = await call('GET', '/ssh-remote/files/stat', { query: { hostId: 'h-1', path: '/r/a.txt' } })
  assert.equal(stat.status, 200)
  assert.equal(stat.body.name, 'a.txt')
  assert.equal(stat.body.size, 5)
  assert.equal(stat.body.mode, '640')
  assert.equal(stat.body.dir, false)
  assert.match(stat.body.mtime, /^\d{4}-\d\d-\d\dT/u)

  const dirStat = await call('GET', '/ssh-remote/files/stat', { query: { hostId: 'h-1', path: '/r/dir' } })
  assert.equal(dirStat.status, 200)
  assert.equal(dirStat.body.dir, true)
  assert.equal(dirStat.body.size, null)

  const missing = await call('GET', '/ssh-remote/files/stat', { query: { hostId: 'h-1', path: '/r/missing.txt' } })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, undefined)

  const download = await call('GET', '/ssh-remote/files/download', { query: { hostId: 'h-1', path: '/r/a.txt' } })
  assert.equal(download.status, 200)
  assert.equal(download.body.name, 'a.txt')
  assert.equal(download.body.size, 5)
  assert.equal(Buffer.from(download.body.data, 'base64').toString('utf8'), 'hello')

  const tooLarge = await call('GET', '/ssh-remote/files/download', { query: { hostId: 'h-1', path: '/r/large.bin' } })
  assert.equal(tooLarge.status, 400)
  assert.equal(tooLarge.body.code, 'file-too-large')
  assert.ok(tooLarge.body.hint.length > 0)
  assert.equal(tooLarge.body.retryable, false)

  const dirDownload = await call('GET', '/ssh-remote/files/download', { query: { hostId: 'h-1', path: '/r/dir' } })
  assert.equal(dirDownload.status, 400)
  assert.match(dirDownload.body.error, /目录/u)
})

test('upload route: 409 carries code, hint and both sides; 200 is a real save', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)
  const call = makeRoutes(harness)
  const opened = await openOne(harness)
  harness.remote.setSameMeta('/r/a.txt', 'bbbb')
  await changeLocal(opened.localPath, 'cccc')

  const conflict = await call('POST', '/ssh-remote/files/upload', { body: { editId: opened.editId } })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.ok, false)
  assert.equal(conflict.body.code, 'file-remote-changed')
  assert.match(conflict.body.error, /远端文件已变化/u)
  assert.ok(conflict.body.hint.length > 0)
  assert.equal(conflict.body.retryable, true)
  assert.equal(conflict.body.localSha256, sha256Hex('cccc'))
  assert.equal(conflict.body.localSize, 4)
  assert.equal(conflict.body.remoteSha256, sha256Hex('bbbb'))
  assert.equal(conflict.body.remoteSize, 4)
  assert.equal(harness.remote.read('/r/a.txt'), 'bbbb')

  const forced = await call('POST', '/ssh-remote/files/upload', { body: { editId: opened.editId, force: true } })
  assert.equal(forced.status, 200)
  assert.equal(forced.body.ok, true)
  assert.equal(forced.body.state, 'saved')
  assert.equal(forced.body.bytes, 4)
  assert.equal(harness.remote.read('/r/a.txt'), 'cccc')
})

test('upload route: an unknown result is explicit, not a bare error', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'aaaa' } })
  await cleanup(t, harness)
  const call = makeRoutes(harness)
  const opened = await openOne(harness)
  await changeLocal(opened.localPath, 'cccc')
  harness.remote.fail('chmod', Object.assign(new Error('远端连接已断开'), { code: 'remote-connection-closed' }))

  const answer = await call('POST', '/ssh-remote/files/upload', { body: { editId: opened.editId } })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.outcome, 'unknown')
  assert.equal(answer.body.code, 'remote-connection-closed')
  assert.match(answer.body.error, /远端连接已断开/u)
  assert.ok(answer.body.hint.length > 0)

  const status = await call('GET', '/ssh-remote/files/edit-status', { query: { editId: opened.editId } })
  assert.equal(status.status, 200)
  assert.equal(status.body.state, 'error')
  assert.equal(status.body.outcome, 'unknown')
  assert.equal(status.body.code, 'remote-connection-closed')
  assert.ok(status.body.hint.length > 0)
  assert.equal(status.body.localPath, undefined, 'status never exposes a local path')

  const unknownEdit = await call('GET', '/ssh-remote/files/edit-status', { query: { editId: 'edit-missing-1' } })
  assert.equal(unknownEdit.status, 404)
  assert.equal(unknownEdit.body.code, undefined)
})

test('path-zero-leak: anchor fields and native paths stay out of answers, status and logs', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'hello' } })
  await cleanup(t, harness)
  const call = makeRoutes(harness)

  const opened = await openOne(harness)
  const answers = []
  answers.push(await call('GET', '/ssh-remote/files/stat', { query: { hostId: 'h-1', path: '/r/a.txt' } }))
  answers.push(await call('GET', '/ssh-remote/files/preview', { query: { hostId: 'h-1', path: '/r/a.txt' } }))
  answers.push(await call('GET', '/ssh-remote/files/edit-status', { query: { editId: opened.editId } }))
  answers.push(await call('GET', '/ssh-remote/files/edit-status', { query: { editId: 'edit-missing-1' } }))

  // The failure that used to echo the temp path: delete the local copy mid-save.
  await changeLocal(opened.localPath, 'hello2')
  await rm(opened.localPath, { force: true })
  const failed = await call('POST', '/ssh-remote/files/upload', { body: { editId: opened.editId } })
  assert.equal(failed.body.outcome, 'not-executed')
  assert.doesNotMatch(JSON.stringify(failed.body), /dsh-ssh-files-/u, 'no local temp path in the error')

  answers.push(await call('POST', '/ssh-remote/files/stop-edit', { body: { editId: opened.editId } }))

  const texts = answers.map((answer) => JSON.stringify(answer.body || {}))
  texts.push(JSON.stringify(opened), JSON.stringify(harness.logs))
  for (const text of texts) {
    assert.doesNotMatch(text, /anchors/iu)
    assert.doesNotMatch(text, /nativePath/u)
    assert.doesNotMatch(text, /ws-abc123/u)
  }
})

test('client part: no anchor tab fallback, no native path, i18n pairs for the new states', () => {
  const source = readFileSync(new URL('../lib/client/84-remote-files.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /anchors/iu)
  assert.doesNotMatch(source, /nativePath/u)
  assert.doesNotMatch(source, /openTab\(\s*['"]files['"]/u, 'never fall back to the native files tab')
  assert.match(source, /'editor\.state\.unknown'/u)
  assert.match(source, /'editor\.recheck'/u)
  assert.match(source, /'files\.emptyFile'/u)
  assert.match(source, /'editor\.unavailable'/u)
  assert.match(source, /Object\.assign\(DICT\.zh/u)
  assert.match(source, /Object\.assign\(DICT\.en/u)
  // Preview uses the bounded preview route, not the generic read route.
  assert.match(source, /\/ssh-remote\/files\/preview/u)
  assert.doesNotMatch(source, /\/ssh-remote\/remote\/read/u)
})