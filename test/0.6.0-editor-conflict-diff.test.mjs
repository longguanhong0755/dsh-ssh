// 0.6.0 W5a (B-06): the server half of the editor conflict diff.
//
// The manager already holds both versions of a conflicted file: the baseline
// bytes it downloaded at open, and the remote bytes it re-read when the remote
// moved. This suite pins what `conflictDiff()` and
// `GET /ssh-remote/files/conflict-diff` may answer:
//   * a real line diff (ctx/del/add, 1-based line numbers, <= DIFF_CONTEXT lines
//     of context per side, deletions before additions inside a block);
//   * every "cannot diff" case as 200 + `available:false` with a fixed reason --
//     never a 500 and never a new error code;
//   * memory discipline: exactly one retained baseline copy per session, plus a
//     conflict-side copy only while the conflict is open. Discard/save swap the
//     baseline the new agreed bytes (so a later conflict still diffs), stop
//     releases both, and nothing over MAX_DIFF_BYTES is decoded or kept;
//   * the routing edge: an unknown edit id keeps edit-status' 404 body, POST is
//     405, and reading the diff never touches the network.
//
// Empty-diff decision (locked below): two copies without a line-level difference
// answer `available:true, hunks:[]`. The sync loop cannot produce that (a
// conflict implies different bytes), but a CRLF/LF-only or trailing-newline-only
// change would. "No changed lines" is then the honest statement; `no-baseline`
// would claim a copy is missing while it is actually present.
//
// Everything runs against an in-memory remote and a fake watcher: no SSH server,
// no editor process, no real conflict on a device.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  DIFF_CONTEXT,
  EditorManager,
  MAX_DIFF_BYTES,
  MAX_DIFF_LINES
} from '../lib/editor.js'
import { registerFileExtraRoutes } from '../lib/routes/files-extra.js'

const CONFLICT_DIFF = '/ssh-remote/files/conflict-diff'
const UNAVAILABLE_KEYS = ['available', 'hunks', 'ok', 'reason', 'truncated']
const AVAILABLE_KEYS = ['available', 'baselineLines', 'hunks', 'ok', 'reason', 'remoteLines', 'truncated']
const HUNK_KEYS = ['after', 'before', 'op', 'text']

/** An in-memory remote filesystem behind a fake SFTP channel plus `exec`. */
function makeRemote(files = {}) {
  const rows = new Map()
  const events = []
  let clock = Date.now() - 60_000
  const bump = () => {
    clock += 2000
    return clock
  }
  const put = (path, data, mode = 0o644) => {
    rows.set(String(path), { data: Buffer.from(data), mode, mtime: bump() })
  }
  for (const [path, value] of Object.entries(files)) {
    if (typeof value === 'string') put(path, value)
    else if (Buffer.isBuffer(value)) put(path, value)
    else if (value && value.dir) rows.set(path, { dir: true, data: Buffer.alloc(0), mode: 0o755, mtime: bump() })
    else put(path, value?.data ?? '', value?.mode ?? 0o644)
  }

  const sftp = {
    stat(path, callback) {
      const row = rows.get(String(path))
      if (!row) return callback(Object.assign(new Error(`No such file: ${path}`), { code: 'ENOENT' }))
      callback(null, {
        size: row.data.length,
        mtime: Math.floor(row.mtime / 1000),
        mode: row.mode,
        isDirectory: () => row.dir === true
      })
    },
    open(path, _flags, callback) {
      if (!rows.has(String(path))) return callback(Object.assign(new Error('No such file'), { code: 'ENOENT' }))
      callback(null, { path: String(path) })
    },
    read(handle, buffer, bufferOffset, length, position, callback) {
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
      events.push(['write', String(path)])
      const mode = typeof options === 'number' ? options : Number(options?.mode ?? 0o600)
      put(path, data, mode)
      callback(null)
    },
    chmod(path, mode, callback) {
      events.push(['chmod', String(path), mode])
      const row = rows.get(String(path))
      if (row) row.mode = mode
      callback(null)
    },
    unlink(path, callback) {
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
    client,
    exec,
    count(kind) {
      return events.filter((row) => row[0] === kind).length
    },
    read(path) {
      const row = rows.get(String(path))
      return row ? row.data.toString('utf8') : null
    },
    mutate(path, data, mode = rows.get(String(path))?.mode ?? 0o644) {
      put(path, data, mode)
      return rows.get(String(path))
    }
  }
}

const HOST = {
  id: 'h-1',
  kind: 'ssh',
  label: 'dev',
  // Anchor-looking fields must never reach a diff answer (the file *content* may
  // spell anything, so the fixtures below keep such tokens out of the files).
  nativePath: 'C:\\Users\\u\\.dsh\\anchors\\ws-abc123\\files',
  workspaceKey: 'ws-abc123'
}

async function makeHarness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-editor-diff-'))
  const remote = makeRemote(options.files || {})
  const store = {
    root,
    settings: { localEditor: '' },
    host(id) {
      return String(id || '') === HOST.id ? HOST : null
    }
  }
  const manager = new EditorManager({
    store,
    targets: {
      kind: () => 'ssh',
      exec: async (_host, command) => remote.exec(command)
    },
    ssh: { client: async () => remote.client },
    spawn: () => ({ on() {}, unref() {} }),
    spawnSync: () => ({ status: 0 }),
    // The only replaced fs call: real temp files are still written, so the local
    // change detection path below stays the production one.
    fs: { watch: () => ({ on() {}, close() {} }) },
    log: () => {},
    platform: 'linux',
    env: {},
    homedir: () => root,
    now: () => Date.now()
  })
  return { root, remote, store, manager }
}

async function cleanup(t, harness) {
  t.after(async () => {
    await harness.manager.dispose()
    await rm(harness.root, { recursive: true, force: true })
  })
}

async function changeLocal(file, text) {
  await writeFile(file, text, 'utf8')
  const when = new Date(Date.now() + 5000)
  await utimes(file, when, when)
}

/** Open a file, move the remote and the local copy, then land in `conflict`. */
async function openConflict(harness, remotePath, remoteData) {
  const opened = await harness.manager.openLocal(HOST, remotePath)
  harness.remote.mutate(remotePath, remoteData)
  await changeLocal(opened.localPath, 'local edit\n')
  await assert.rejects(
    () => harness.manager.upload(opened.editId),
    (error) => {
      assert.equal(error.code, 'file-remote-changed')
      return true
    }
  )
  return opened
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

const diffOf = (harness, opened) => harness.manager.conflictDiff(opened.editId)

// ── the diff itself ───────────────────────────────────────────────────────

test('a pure addition answers only add lines plus context', async (t) => {
  const harness = await makeHarness({ files: { '/r/add.txt': 'one\ntwo\nthree\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/add.txt', 'one\ntwo\nadded\nthree\n')

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  assert.equal(diff.reason, '')
  assert.equal(diff.truncated, false)
  assert.equal(diff.baselineLines, 3)
  assert.equal(diff.remoteLines, 4)
  assert.deepEqual(diff.hunks, [
    { op: 'ctx', before: 1, after: 1, text: 'one' },
    { op: 'ctx', before: 2, after: 2, text: 'two' },
    { op: 'add', before: null, after: 3, text: 'added' },
    { op: 'ctx', before: 3, after: 4, text: 'three' }
  ])
})

test('a pure deletion answers a del line with the baseline line number', async (t) => {
  const harness = await makeHarness({ files: { '/r/del.txt': 'one\ntwo\nthree\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/del.txt', 'one\nthree\n')

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  assert.equal(diff.baselineLines, 3)
  assert.equal(diff.remoteLines, 2)
  assert.deepEqual(diff.hunks, [
    { op: 'ctx', before: 1, after: 1, text: 'one' },
    { op: 'del', before: 2, after: null, text: 'two' },
    { op: 'ctx', before: 3, after: 2, text: 'three' }
  ])
})

test('a mixed change keeps order and both line numbers, deletions first in a block', async (t) => {
  const harness = await makeHarness({
    files: { '/r/mixed.txt': 'a\nb\nc\nd\ne\nf\ng\nh\n' }
  })
  await cleanup(t, harness)
  // Replace line 2 and line 8, and append a line: two change blocks that merge
  // into one window because 5 unchanged lines sit between them (<= 2*context).
  const opened = await openConflict(harness, '/r/mixed.txt', 'a\nB\nc\nd\ne\nf\ng\nh2\nnew\n')

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  assert.deepEqual(diff.hunks, [
    { op: 'ctx', before: 1, after: 1, text: 'a' },
    { op: 'del', before: 2, after: null, text: 'b' },
    { op: 'add', before: null, after: 2, text: 'B' },
    { op: 'ctx', before: 3, after: 3, text: 'c' },
    { op: 'ctx', before: 4, after: 4, text: 'd' },
    { op: 'ctx', before: 5, after: 5, text: 'e' },
    { op: 'ctx', before: 6, after: 6, text: 'f' },
    { op: 'ctx', before: 7, after: 7, text: 'g' },
    { op: 'del', before: 8, after: null, text: 'h' },
    { op: 'add', before: null, after: 8, text: 'h2' },
    { op: 'add', before: null, after: 9, text: 'new' }
  ])
  assert.equal(diff.baselineLines, 8)
  assert.equal(diff.remoteLines, 9)
})

test('context is at most DIFF_CONTEXT lines and never runs past a file edge', async (t) => {
  const baseline = Array.from({ length: 10 }, (_, index) => `l${index + 1}`).join('\n') + '\n'
  const harness = await makeHarness({ files: { '/r/edge.txt': baseline } })
  await cleanup(t, harness)
  const remote = ['X', ...Array.from({ length: 8 }, (_, index) => `l${index + 2}`), 'Z'].join('\n') + '\n'
  const opened = await openConflict(harness, '/r/edge.txt', remote)

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  // Two separate blocks (8 unchanged lines between the changes > 2*context), so
  // two windows: no leading context on window one, no trailing on window two.
  assert.equal(diff.hunks.length, 2 * (DIFF_CONTEXT + 2))
  const text = diff.hunks.map((line) => line.text)
  assert.deepEqual(text, ['l1', 'X', 'l2', 'l3', 'l4', 'l7', 'l8', 'l9', 'l10', 'Z'])
  assert.equal(diff.hunks[0].op, 'del')
  assert.equal(diff.hunks[1].op, 'add')
  assert.equal(diff.hunks[2].op, 'ctx')
  assert.equal(diff.hunks[diff.hunks.length - 1].op, 'add')
})

test('CRLF is normalised before splitting: no line text carries a carriage return', async (t) => {
  const harness = await makeHarness({ files: { '/r/crlf.txt': 'a\r\nb\r\nc\r\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/crlf.txt', 'a\r\nB\r\nc\r\n')

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  assert.equal(diff.baselineLines, 3)
  assert.equal(diff.remoteLines, 3)
  for (const line of diff.hunks) assert.equal(line.text.includes('\r'), false)
  assert.deepEqual(
    diff.hunks.filter((line) => line.op !== 'ctx').map((line) => [line.op, line.text]),
    [['del', 'b'], ['add', 'B']]
  )
})

test('identical copies answer available:true with an empty hunks list', async (t) => {
  const harness = await makeHarness({ files: { '/r/same.txt': 'a\nb\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/same.txt', 'a\nc\n')
  const record = harness.manager.edits.get(opened.editId)

  // A conflict always implies different bytes, so the sync loop cannot produce
  // this state; the empty-diff decision is pinned by handing the manager the same
  // text on both sides (the CRLF-only / trailing-newline-only shape it stands for).
  record.diffRemote = { text: record.diffBase.text, truncated: false, binary: false }
  assert.deepEqual(diffOf(harness, opened), {
    available: true,
    reason: '',
    hunks: [],
    truncated: false,
    baselineLines: 2,
    remoteLines: 2
  })
})

test('a baseline over 512 KiB refuses the diff before decoding it', async (t) => {
  const huge = `${'x'.repeat(MAX_DIFF_BYTES + 1)}\n`
  const harness = await makeHarness({ files: { '/r/huge-base.txt': huge } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/huge-base.txt', 'short\n')
  const record = harness.manager.edits.get(opened.editId)
  assert.equal(record.diffBase.truncated, true)
  assert.equal(record.diffBase.text, '', 'nothing over the cap is decoded or kept')

  const diff = diffOf(harness, opened)
  assert.deepEqual(diff, { available: false, reason: 'too-large', hunks: [], truncated: false })
})

test('a remote side over 512 KiB also answers too-large', async (t) => {
  const harness = await makeHarness({ files: { '/r/huge-remote.txt': 'a\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/huge-remote.txt', `${'y'.repeat(MAX_DIFF_BYTES + 1)}\n`)
  assert.equal(harness.manager.edits.get(opened.editId).diffRemote.truncated, true)

  assert.equal(diffOf(harness, opened).reason, 'too-large')
})

test('more than MAX_DIFF_LINES on one side answers too-large', async (t) => {
  const baseline = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, index) => `line ${index}`).join('\n') + '\n'
  const harness = await makeHarness({ files: { '/r/many-lines.txt': baseline } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/many-lines.txt', baseline.replace('line 0\n', 'CHANGED\n'))

  const diff = diffOf(harness, opened)
  assert.deepEqual(diff, { available: false, reason: 'too-large', hunks: [], truncated: false })
})

test('exactly MAX_DIFF_LINES still diffs, so the line cap is a real boundary', async (t) => {
  const lines = Array.from({ length: MAX_DIFF_LINES }, (_, index) => `line ${index}`)
  const harness = await makeHarness({ files: { '/r/at-cap.txt': `${lines.join('\n')}\n` } })
  await cleanup(t, harness)
  const changed = [...lines]
  changed[2500] = 'CHANGED'
  const opened = await openConflict(harness, '/r/at-cap.txt', `${changed.join('\n')}\n`)

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  assert.equal(diff.baselineLines, MAX_DIFF_LINES)
  assert.equal(diff.remoteLines, MAX_DIFF_LINES)
  assert.deepEqual(
    diff.hunks.map((line) => [line.op, line.before, line.after]),
    [
      ['ctx', 2498, 2498],
      ['ctx', 2499, 2499],
      ['ctx', 2500, 2500],
      ['del', 2501, null],
      ['add', null, 2501],
      ['ctx', 2502, 2502],
      ['ctx', 2503, 2503],
      ['ctx', 2504, 2504]
    ]
  )
})

test('two completely rewritten 3000-line files answer too-large instead of an O(n*m) stall', async (t) => {
  const before = Array.from({ length: 3000 }, (_, index) => `A${index}`).join('\n') + '\n'
  const after = Array.from({ length: 3000 }, (_, index) => `B${index}`).join('\n') + '\n'
  const harness = await makeHarness({ files: { '/r/rewrite.txt': before } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/rewrite.txt', after)

  // 3001 * 3001 LCS cells is over the internal cell budget: the answer is honest
  // "cannot diff" rather than a request that blocks the event loop.
  assert.deepEqual(diffOf(harness, opened), {
    available: false,
    reason: 'too-large',
    hunks: [],
    truncated: false
  })
})

test('a NUL byte on the remote answers binary', async (t) => {
  const harness = await makeHarness({ files: { '/r/nul.txt': 'alpha\nbeta\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/nul.txt', Buffer.from('alpha\n\u0000beta\n', 'utf8'))
  assert.equal(harness.manager.edits.get(opened.editId).diffRemote.binary, true)

  assert.deepEqual(diffOf(harness, opened), {
    available: false,
    reason: 'binary',
    hunks: [],
    truncated: false
  })
})

test('a baseline that is not valid UTF-8 answers binary, not mojibake', async (t) => {
  // 0xff has no NUL byte, so `openLocal` accepts it as a text file; the strict
  // decode used for the diff copy is what rejects it later.
  const harness = await makeHarness({ files: { '/r/latin1.txt': Buffer.from([0x61, 0x0a, 0xff, 0x0a]) } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/latin1.txt', 'a\nb\n')
  assert.equal(harness.manager.edits.get(opened.editId).diffBase.binary, true)

  assert.equal(diffOf(harness, opened).reason, 'binary')
})

test('a clean session answers not-in-conflict and the call touches no network', async (t) => {
  const harness = await makeHarness({ files: { '/r/clean.txt': 'hello\n' } })
  await cleanup(t, harness)
  const opened = await harness.manager.openLocal(HOST, '/r/clean.txt')
  const eventsBefore = harness.remote.events.length

  assert.deepEqual(diffOf(harness, opened), {
    available: false,
    reason: 'not-in-conflict',
    hunks: [],
    truncated: false
  })
  assert.equal(harness.remote.events.length, eventsBefore, 'the diff route is offline')
})

// ── memory discipline ─────────────────────────────────────────────────────

test('discard-local and save swap in the new baseline; stop releases both copies', async (t) => {
  const harness = await makeHarness({
    files: {
      '/r/discard.txt': 'one\ntwo\n',
      '/r/save.txt': 'one\ntwo\n',
      '/r/stop.txt': 'one\ntwo\n'
    }
  })
  await cleanup(t, harness)

  const discarded = await openConflict(harness, '/r/discard.txt', 'one\nremote\n')
  const discardRecord = harness.manager.edits.get(discarded.editId)
  assert.equal(discardRecord.diffBase.text, 'one\ntwo\n')
  assert.equal(discardRecord.diffRemote.text, 'one\nremote\n')
  await harness.manager.discardLocal(discarded.editId)
  // Swap, not append: the pulled bytes become the one retained baseline copy and
  // the conflict-side copy is gone, so the next conflict in this session diffs
  // against 'one\nremote\n' rather than 'one\ntwo\n'.
  assert.equal(discardRecord.diffBase.text, 'one\nremote\n')
  assert.equal(discardRecord.diffRemote, null)
  assert.equal(diffOf(harness, discarded).reason, 'not-in-conflict')

  const saved = await openConflict(harness, '/r/save.txt', 'one\nremote\n')
  const saveRecord = harness.manager.edits.get(saved.editId)
  assert.equal(saveRecord.diffRemote.text, 'one\nremote\n')
  await harness.manager.upload(saved.editId, true)
  assert.equal(saveRecord.state, 'saved')
  assert.equal(saveRecord.diffBase.text, 'local edit\n', 'the pushed bytes are the new baseline')
  assert.equal(saveRecord.diffRemote, null)

  const stopped = await openConflict(harness, '/r/stop.txt', 'one\nremote\n')
  const stopRecord = harness.manager.edits.get(stopped.editId)
  assert.ok(stopRecord.diffBase.text.length > 0)
  assert.ok(stopRecord.diffRemote.text.length > 0)
  await harness.manager.stop(stopped.editId)
  assert.equal(stopRecord.diffBase, null)
  assert.equal(stopRecord.diffRemote, null)
})

test('a forced save re-seeds the baseline, so the next conflict diffs the new pair', async (t) => {
  const harness = await makeHarness({ files: { '/r/reseed.txt': 'one\ntwo\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/reseed.txt', 'one\nremote\n')
  await harness.manager.upload(opened.editId, true)
  const record = harness.manager.edits.get(opened.editId)
  assert.equal(record.diffBase.text, 'local edit\n')

  // Second conflict in the same session: baseline is now the forced push
  // ('local edit\n'), remote is 'local edit\nplus\n'. The diff must describe that
  // pair -- an old baseline ('one\ntwo\n') surviving here would be a bug.
  harness.remote.mutate('/r/reseed.txt', 'local edit\nplus\n')
  await changeLocal(opened.localPath, 'local edit again\n')
  await assert.rejects(() => harness.manager.upload(opened.editId), (error) => error.code === 'file-remote-changed')

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  assert.equal(diff.baselineLines, 1)
  assert.equal(diff.remoteLines, 2)
  assert.deepEqual(diff.hunks, [
    { op: 'ctx', before: 1, after: 1, text: 'local edit' },
    { op: 'add', before: null, after: 2, text: 'plus' }
  ])
  assert.equal(diff.hunks.some((line) => line.text === 'one' || line.text === 'two'), false)
})

test('after discard-local a later conflict diffs the pulled bytes', async (t) => {
  const harness = await makeHarness({ files: { '/r/again.txt': 'one\ntwo\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/again.txt', 'one\nremote\n')
  await harness.manager.discardLocal(opened.editId)

  harness.remote.mutate('/r/again.txt', 'one\nremote-v2\n')
  await changeLocal(opened.localPath, 'local again\n')
  await assert.rejects(() => harness.manager.upload(opened.editId), (error) => error.code === 'file-remote-changed')

  const diff = diffOf(harness, opened)
  assert.equal(diff.available, true)
  assert.equal(diff.baselineLines, 2)
  assert.deepEqual(diff.hunks, [
    { op: 'ctx', before: 1, after: 1, text: 'one' },
    { op: 'del', before: 2, after: null, text: 'remote' },
    { op: 'add', before: null, after: 2, text: 'remote-v2' }
  ])
})

test('an over-cap save or discard records the size but keeps no text to diff', async (t) => {
  const huge = `${'x'.repeat(MAX_DIFF_BYTES + 1)}\n`
  const harness = await makeHarness({
    files: { '/r/big-save.txt': 'small\n', '/r/big-discard.txt': 'a\n' }
  })
  await cleanup(t, harness)

  const saving = await harness.manager.openLocal(HOST, '/r/big-save.txt')
  await changeLocal(saving.localPath, huge)
  harness.remote.mutate('/r/big-save.txt', 'remote\n')
  await assert.rejects(() => harness.manager.upload(saving.editId), (error) => error.code === 'file-remote-changed')
  await harness.manager.upload(saving.editId, true)
  const saveRecord = harness.manager.edits.get(saving.editId)
  assert.equal(saveRecord.diffBase.truncated, true)
  assert.equal(saveRecord.diffBase.text, '', 'nothing over the cap is decoded or kept')
  harness.remote.mutate('/r/big-save.txt', 'other\n')
  await changeLocal(saving.localPath, 'local\n')
  await assert.rejects(() => harness.manager.upload(saving.editId), (error) => error.code === 'file-remote-changed')
  assert.deepEqual(diffOf(harness, saving), {
    available: false,
    reason: 'too-large',
    hunks: [],
    truncated: false
  })

  const pulling = await openConflict(harness, '/r/big-discard.txt', huge)
  assert.equal(pulling !== null, true)
  const pullRecord = harness.manager.edits.get(pulling.editId)
  await harness.manager.discardLocal(pulling.editId)
  assert.equal(pullRecord.diffBase.truncated, true, 'the pulled baseline is not decoded either')
  assert.equal(pullRecord.diffBase.text, '')
  assert.equal(pullRecord.diffRemote, null)
  harness.remote.mutate('/r/big-discard.txt', 'next\n')
  await changeLocal(pulling.localPath, 'again\n')
  await assert.rejects(() => harness.manager.upload(pulling.editId), (error) => error.code === 'file-remote-changed')
  assert.equal(diffOf(harness, pulling).reason, 'too-large')
})

test('a conflict record without a baseline copy still answers no-baseline', async (t) => {
  const harness = await makeHarness({ files: { '/r/lost.txt': 'one\ntwo\n' } })
  await cleanup(t, harness)
  const opened = await openConflict(harness, '/r/lost.txt', 'one\nremote\n')
  // Defensive branch: the contract keeps `no-baseline` for a record whose
  // baseline text was never retained (a restored record, or a future path that
  // forgets to seed). It must not guess at a diff from a missing side.
  harness.manager.edits.get(opened.editId).diffBase = null

  assert.deepEqual(diffOf(harness, opened), {
    available: false,
    reason: 'no-baseline',
    hunks: [],
    truncated: false
  })
})

// ── the route ─────────────────────────────────────────────────────────────

test('the route answers a real conflict with the frozen key set and line entries', async (t) => {
  const harness = await makeHarness({ files: { '/r/route.txt': 'one\ntwo\nthree\n' } })
  await cleanup(t, harness)
  const call = makeRoutes(harness)
  const opened = await openConflict(harness, '/r/route.txt', 'one\ntwo\nadded\nthree\n')

  const res = await call('GET', CONFLICT_DIFF, { query: { editId: opened.editId } })
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.deepEqual(Object.keys(res.body).sort(), AVAILABLE_KEYS)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.available, true)
  assert.equal(res.body.reason, '')
  assert.equal(res.body.truncated, false)
  assert.equal(res.body.baselineLines, 3)
  assert.equal(res.body.remoteLines, 4)
  assert.ok(Array.isArray(res.body.hunks))
  for (const line of res.body.hunks) assert.deepEqual(Object.keys(line).sort(), HUNK_KEYS)
  assert.deepEqual(res.body.hunks.map((line) => line.op), ['ctx', 'ctx', 'add', 'ctx'])
})

test('the route answers 200 + available:false for every "cannot diff" case', async (t) => {
  const huge = `${'x'.repeat(MAX_DIFF_BYTES + 1)}\n`
  const harness = await makeHarness({
    files: { '/r/clean.txt': 'a\n', '/r/huge.txt': huge, '/r/nul.txt': 'a\nb\n' }
  })
  await cleanup(t, harness)
  const call = makeRoutes(harness)

  const clean = await harness.manager.openLocal(HOST, '/r/clean.txt')
  const notInConflict = await call('GET', CONFLICT_DIFF, { query: { editId: clean.editId } })
  assert.equal(notInConflict.status, 200)
  assert.deepEqual(Object.keys(notInConflict.body).sort(), UNAVAILABLE_KEYS)
  assert.equal(notInConflict.body.ok, true)
  assert.equal(notInConflict.body.available, false)
  assert.equal(notInConflict.body.reason, 'not-in-conflict')

  const oversized = await openConflict(harness, '/r/huge.txt', 'short\n')
  const tooLarge = await call('GET', CONFLICT_DIFF, { query: { editId: oversized.editId } })
  assert.equal(tooLarge.status, 200)
  assert.equal(tooLarge.body.code, undefined, 'no new error code, no 500')
  assert.equal(tooLarge.body.available, false)
  assert.equal(tooLarge.body.reason, 'too-large')

  const binary = await openConflict(harness, '/r/nul.txt', Buffer.from('a\n\u0000b\n', 'utf8'))
  const binaryBody = await call('GET', CONFLICT_DIFF, { query: { editId: binary.editId } })
  assert.equal(binaryBody.status, 200)
  assert.equal(binaryBody.body.reason, 'binary')
})

test('the route reuses edit-status\' failure path for an unknown id', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'a\n' } })
  await cleanup(t, harness)
  const call = makeRoutes(harness)

  for (const editId of ['edit-missing-1', 'x', '']) {
    const res = await call('GET', CONFLICT_DIFF, { query: { editId } })
    assert.equal(res.status, 404, `unknown edit id must stay a 404: ${JSON.stringify(editId)}`)
    // Byte-for-byte the edit-status failure: no code, no invented diff error.
    assert.deepEqual(res.body, { ok: false, error: '编辑会话不存在或已结束' })
  }
})

test('the route refuses anything but GET and never leaks a local path', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'one\ntwo\n' } })
  await cleanup(t, harness)
  const call = makeRoutes(harness)
  const opened = await openConflict(harness, '/r/a.txt', 'one\nremote\n')

  const wrongVerb = await call('POST', CONFLICT_DIFF, { body: { editId: opened.editId } })
  assert.equal(wrongVerb.status, 405)
  assert.deepEqual(wrongVerb.body, { ok: false, error: 'method not allowed' })

  const res = await call('GET', CONFLICT_DIFF, { query: { editId: opened.editId } })
  const bodyText = JSON.stringify(res.body)
  assert.equal(res.status, 200)
  assert.equal(bodyText.includes('anchors'), false)
  assert.equal(bodyText.includes('nativePath'), false)
  assert.equal(bodyText.includes('ws-abc123'), false)
  // The local temp dir (this machine's absolute path) must never travel, in raw
  // or JSON-escaped spelling (Windows backslashes double on the wire).
  assert.equal(bodyText.includes(harness.root), false)
  assert.equal(bodyText.includes(JSON.stringify(harness.root).slice(1, -1)), false)
  // File content is explicitly allowed to travel: the whole point of the route.
  assert.ok(bodyText.includes('"text":"remote"'))

  // The additive diff never leaks into the status projection either.
  const status = await call('GET', '/ssh-remote/files/edit-status', { query: { editId: opened.editId } })
  assert.equal(status.status, 200)
  assert.equal('diffBase' in status.body, false)
  assert.equal('diffRemote' in status.body, false)
})