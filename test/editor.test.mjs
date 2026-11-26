// Local editor bridge: session lifecycle, conflict handling and temp hygiene.
//
// These tests never touch a real SSH server or a real editor: the manager takes
// injected `ssh`, `targets`, `spawn`, `spawnSync` and `fs.watch`, so every test
// drives an in-memory remote filesystem and records the calls that matter
// (temp file + `mv -f` ordering, chmod restore, launch command, probe order).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EDIT_ID_RE, EDIT_TTL_MS, EditorManager, MAX_EDIT_BYTES } from '../lib/editor.js'

const POSIX_MODES = process.platform !== 'win32'

/** An in-memory remote filesystem exposed through a fake SFTP channel + exec. */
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
    sftp,
    client,
    exec,
    read(path) {
      const row = rows.get(String(path))
      return row ? row.data.toString('utf8') : null
    },
    mode(path) {
      return rows.get(String(path))?.mode ?? null
    },
    mutate(path, data, mode = rows.get(String(path))?.mode ?? 0o644) {
      put(path, data, mode)
      return rows.get(String(path))
    }
  }
}

async function makeHarness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-editor-'))
  const remote = makeRemote(options.files || {})
  const commands = []
  const probes = []
  const launches = []
  const probe = options.probe || ((command, args) => `${command}:${args[0]}` === 'which:code')
  const manager = new EditorManager({
    store: { root, settings: { localEditor: '', ...(options.settings || {}) } },
    targets: {
      kind: () => options.kind || 'ssh',
      exec: async (_host, command) => {
        commands.push(command)
        return remote.exec(command)
      }
    },
    ssh: { client: async () => remote.client },
    spawn: (command, args, spawnOptions) => {
      launches.push({ command, args, options: spawnOptions })
      return { on() {}, unref() {} }
    },
    spawnSync: (command, args, spawnOptions) => {
      probes.push({ command, args, options: spawnOptions })
      return { status: probe(command, args) ? 0 : 1 }
    },
    // The watcher is the only fs call replaced: real temp files are written so
    // permissions and cleanup are asserted against the actual filesystem.
    fs: { watch: () => ({ on() {}, close() {} }) },
    log: () => {},
    platform: options.platform || 'linux',
    env: {},
    homedir: () => root,
    now: options.now || (() => Date.now())
  })
  return { root, remote, manager, commands, probes, launches }
}

const host = { id: 'h-1', kind: 'ssh' }

async function editRootEntries(root) {
  try {
    return await readdir(join(root, 'edit'))
  } catch {
    return []
  }
}

async function changeLocal(file, text) {
  await writeFile(file, text, 'utf8')
  const when = new Date(Date.now() + 5000)
  await utimes(file, when, when)
}

async function openOne(harness, remotePath, files) {
  if (files) for (const [path, value] of Object.entries(files)) harness.remote.mutate(path, value)
  const result = await harness.manager.openLocal(host, remotePath)
  return result
}

test('open-local refuses binary, oversized, missing and directory targets', async (t) => {
  const oversized = { data: Buffer.alloc(MAX_EDIT_BYTES + 1), mode: 0o644 }
  const harness = await makeHarness({
    files: {
      '/r/binary.dat': Buffer.from([0x41, 0x42, 0x00, 0x43]),
      '/r/huge.txt': oversized,
      '/r/dir': { dir: true }
    }
  })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })

  await assert.rejects(() => harness.manager.openLocal(host, '/r/binary.dat'), (error) => {
    assert.equal(error.code, 'file-binary')
    return true
  })
  await assert.rejects(() => harness.manager.openLocal(host, '/r/huge.txt'), (error) => {
    assert.equal(error.code, 'file-too-large')
    return true
  })
  await assert.rejects(() => harness.manager.openLocal(host, '/r/missing.txt'), (error) => {
    assert.equal(error.code, 'file-missing')
    return true
  })
  await assert.rejects(() => harness.manager.openLocal(host, '/r/dir'), (error) => {
    assert.equal(error.code, 'file-is-directory')
    return true
  })
  // Every failed open must sweep its temp directory.
  assert.deepEqual(await editRootEntries(harness.root), [])
})

test('open-local downloads the file, records the baseline and launches the editor', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': { data: 'hello\n', mode: 0o640 } } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })

  const result = await harness.manager.openLocal(host, '/r/a.txt')
  assert.match(result.editId, EDIT_ID_RE)
  assert.equal(result.size, 6)
  assert.equal(result.baseline.size, 6)
  assert.match(result.baseline.sha256, /^[0-9a-f]{64}$/u)
  assert.equal(result.editor.kind, 'code')
  assert.equal(result.localPath, join(harness.root, 'edit', result.editId, 'a.txt'))
  assert.equal(await readFile(result.localPath, 'utf8'), 'hello\n')

  const status = harness.manager.status(result.editId)
  assert.equal(status.state, 'clean')
  assert.equal(status.baseline.size, 6)
  assert.equal(status.remoteMtimeMs, result.baseline.mtimeMs)

  assert.equal(harness.launches.length, 1)
  assert.equal(harness.launches[0].command, 'code')
  assert.deepEqual(harness.launches[0].args, [result.localPath])
  assert.equal(harness.launches[0].options.detached, true)

  if (POSIX_MODES) {
    assert.equal((await stat(result.localPath)).mode & 0o777, 0o600)
    assert.equal((await stat(join(harness.root, 'edit', result.editId))).mode & 0o777, 0o700)
  }

  assert.deepEqual(await harness.manager.stop(result.editId), { stopped: true })
  assert.equal(existsSync(result.localPath), false)
  assert.throws(() => harness.manager.status(result.editId), (error) => error.code === 'edit-not-found')
})

test('editor detection order: settings → code → cursor → platform default', async (t) => {
  // A configured path wins over everything and is launched verbatim.
  const configured = join(await mkdtemp(join(tmpdir(), 'dsh-fake-exe-')), 'my-editor')
  await writeFile(configured, '', 'utf8')
  const custom = await makeHarness({
    files: { '/r/a.txt': 'x' },
    settings: { localEditor: configured },
    probe: () => false
  })
  t.after(async () => { await custom.manager.dispose(); await rm(custom.root, { recursive: true, force: true }) })
  const customResult = await custom.manager.openLocal(host, '/r/a.txt')
  assert.equal(customResult.editor.kind, 'system')
  assert.equal(customResult.editor.command, configured)
  assert.equal(custom.launches[0].command, configured)
  assert.equal(custom.probes.length, 0)

  // No settings: `code` is preferred.
  const codeHarness = await makeHarness({ files: { '/r/a.txt': 'x' } })
  t.after(async () => { await codeHarness.manager.dispose(); await rm(codeHarness.root, { recursive: true, force: true }) })
  assert.equal((await codeHarness.manager.openLocal(host, '/r/a.txt')).editor.kind, 'code')

  // Without `code`, `cursor` is next.
  const cursorHarness = await makeHarness({
    files: { '/r/a.txt': 'x' },
    probe: (command, args) => `${command}:${args[0]}` === 'which:cursor'
  })
  t.after(async () => { await cursorHarness.manager.dispose(); await rm(cursorHarness.root, { recursive: true, force: true }) })
  const cursorResult = await cursorHarness.manager.openLocal(host, '/r/a.txt')
  assert.equal(cursorResult.editor.kind, 'cursor')
  assert.equal(cursorResult.editor.command, 'cursor')

  // A platform default is the last resort (Windows: notepad).
  const winHarness = await makeHarness({
    files: { '/r/a.txt': 'x' },
    platform: 'win32',
    probe: (command, args) => `${command}:${args[0]}` === 'where:notepad'
  })
  t.after(async () => { await winHarness.manager.dispose(); await rm(winHarness.root, { recursive: true, force: true }) })
  const winResult = await winHarness.manager.openLocal(host, '/r/a.txt')
  assert.equal(winResult.editor.kind, 'system')
  assert.equal(winResult.editor.command, 'notepad')
  assert.deepEqual(winHarness.launches[0].options, { detached: true, stdio: 'ignore', windowsHide: true })
})

test('a unavailable editor is reported with a settings hint and leaks nothing', async (t) => {
  const missingPath = join(tmpdir(), 'dsh-does-not-exist', 'editor.exe')
  const harness = await makeHarness({
    files: { '/r/a.txt': 'x' },
    settings: { localEditor: missingPath },
    platform: 'linux'
  })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })

  await assert.rejects(() => harness.manager.openLocal(host, '/r/a.txt'), (error) => {
    assert.equal(error.code, 'editor-unavailable')
    assert.match(error.message, /本机编辑器/u)
    assert.match(error.hint, /设置/u)
    return true
  })
  assert.deepEqual(await editRootEntries(harness.root), [])

  // Nothing found on PATH at all: the platform fallback also fails.
  const bare = await makeHarness({ files: { '/r/a.txt': 'x' }, probe: () => false, platform: 'linux' })
  t.after(async () => { await bare.manager.dispose(); await rm(bare.root, { recursive: true, force: true }) })
  await assert.rejects(() => bare.manager.openLocal(host, '/r/a.txt'), (error) => {
    assert.equal(error.code, 'editor-unavailable')
    assert.match(error.hint, /VS Code|设置/u)
    return true
  })
})

test('non-SSH targets cannot open the local editor', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'x' }, kind: 'wsl' })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  await assert.rejects(() => harness.manager.openLocal(host, '/r/a.txt'), (error) => {
    assert.equal(error.code, 'editor-unavailable')
    assert.match(error.hint, /WSL/u)
    return true
  })
})

test('upload without a local change does not write the remote', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'hello\n' } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const result = await harness.manager.openLocal(host, '/r/a.txt')
  const before = harness.remote.rows.get('/r/a.txt').mtime

  const uploaded = await harness.manager.upload(result.editId)
  assert.equal(uploaded.state, 'clean')
  assert.equal(uploaded.bytes, 6)
  assert.equal(harness.remote.rows.get('/r/a.txt').mtime, before)
  assert.deepEqual(harness.remote.events.filter((event) => event[0] === 'write'), [])
  assert.deepEqual(harness.remote.events.filter((event) => event[0] === 'mv'), [])
})

test('upload writes a temp file, moves it into place and restores the mode', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': { data: 'hello\n', mode: 0o640 } } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const result = await harness.manager.openLocal(host, '/r/a.txt')
  await changeLocal(result.localPath, 'changed!\n')

  const uploaded = await harness.manager.upload(result.editId)
  assert.equal(uploaded.state, 'saved')
  assert.equal(uploaded.bytes, 9)
  assert.equal(harness.remote.read('/r/a.txt'), 'changed!\n')
  assert.equal(harness.remote.mode('/r/a.txt'), 0o640)

  const writes = harness.remote.events.filter((event) => event[0] === 'write')
  assert.equal(writes.length, 1)
  const tempPath = writes[0][1]
  assert.match(tempPath, /^\/r\/a\.txt\.dsh-ssh-edit-[A-Za-z0-9_-]{5}$/u)
  assert.notEqual(tempPath, '/r/a.txt')

  const moves = harness.remote.events.filter((event) => event[0] === 'mv')
  assert.deepEqual(moves, [['mv', tempPath, '/r/a.txt']])
  assert.deepEqual(harness.remote.events.filter((event) => event[0] === 'chmod'), [['chmod', '/r/a.txt', 0o640]])
  assert.equal(harness.remote.rows.has(tempPath), false)

  const order = harness.remote.events.map((event) => event[0])
  assert.ok(order.indexOf('write') < order.indexOf('mv'), 'temp write must precede the move')
  assert.ok(order.indexOf('mv') < order.indexOf('chmod'), 'mode restore runs after the move')

  const status = harness.manager.status(result.editId)
  assert.equal(status.state, 'saved')
  assert.equal(status.baseline.size, 9)
  assert.ok(Date.parse(status.lastSyncedAt) > 0)
})

test('a changed remote without force reports a conflict and keeps remote bytes', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'v1\n' } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const result = await harness.manager.openLocal(host, '/r/a.txt')
  const external = harness.remote.mutate('/r/a.txt', 'remote-new\n')
  await changeLocal(result.localPath, 'local-new\n')

  await assert.rejects(() => harness.manager.upload(result.editId), (error) => {
    assert.equal(error.code, 'file-remote-changed')
    assert.match(error.localSha256, /^[0-9a-f]{64}$/u)
    assert.equal(error.remoteSize, 11)
    assert.equal(error.remoteMtimeMs, Math.floor(external.mtime / 1000) * 1000)
    return true
  })
  assert.equal(harness.remote.read('/r/a.txt'), 'remote-new\n')
  assert.deepEqual(harness.remote.events.filter((event) => event[0] === 'mv'), [])

  const status = harness.manager.status(result.editId)
  assert.equal(status.state, 'conflict')
  assert.match(status.message, /远端/u)
  assert.match(status.conflict.localSha256, /^[0-9a-f]{64}$/u)
  assert.match(status.conflict.remoteSha256, /^[0-9a-f]{64}$/u)
  assert.equal(status.conflict.remoteSize, 11)
  assert.equal(status.conflict.localSize, 10)
})

test('forced upload overwrites a changed remote', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': { data: 'v1\n', mode: 0o600 } } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const result = await harness.manager.openLocal(host, '/r/a.txt')
  harness.remote.mutate('/r/a.txt', 'remote-new\n')
  await changeLocal(result.localPath, 'local-new\n')

  const uploaded = await harness.manager.upload(result.editId, true)
  assert.equal(uploaded.state, 'saved')
  assert.equal(harness.remote.read('/r/a.txt'), 'local-new\n')
  assert.equal(harness.remote.mode('/r/a.txt'), 0o600)
  const status = harness.manager.status(result.editId)
  assert.equal(status.state, 'saved')
  assert.equal(status.conflict, null)
})

test('discard-local restores the remote bytes and swallows its own watcher event', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'v1\n' } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const result = await harness.manager.openLocal(host, '/r/a.txt')
  harness.remote.mutate('/r/a.txt', 'remote-new\n')
  await changeLocal(result.localPath, 'local-new\n')

  const status = await harness.manager.discardLocal(result.editId)
  assert.equal(status.state, 'clean')
  assert.equal(await readFile(result.localPath, 'utf8'), 'remote-new\n')
  const writesBefore = harness.remote.events.filter((event) => event[0] === 'write').length

  // The watcher event caused by the discard write must not push the file back.
  const record = harness.manager.edits.get(result.editId)
  assert.ok(record.suppress, 'discard-local records the write it wants to ignore')
  await harness.manager.runSync(record, { fromWatcher: true })
  assert.equal(harness.remote.events.filter((event) => event[0] === 'write').length, writesBefore)
  assert.equal(harness.remote.read('/r/a.txt'), 'remote-new\n')

  // A real edit afterwards still syncs (the suppression is consumed once).
  await changeLocal(result.localPath, 'after-discard\n')
  const uploaded = await harness.manager.upload(result.editId)
  assert.equal(uploaded.state, 'saved')
  assert.equal(harness.remote.read('/r/a.txt'), 'after-discard\n')
})

test('stop is idempotent, removes the temp directory and drops the session', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'x' } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const result = await harness.manager.openLocal(host, '/r/a.txt')

  assert.deepEqual(await harness.manager.stop(result.editId), { stopped: true })
  assert.equal(existsSync(join(harness.root, 'edit', result.editId)), false)
  // Unknown/synthetic ids are a no-op, not an error: the route is idempotent.
  assert.deepEqual(await harness.manager.stop(result.editId), { stopped: true })
  assert.deepEqual(await harness.manager.stop('not-a-real-edit'), { stopped: true })
  assert.deepEqual(await harness.manager.stop(''), { stopped: true })
})

test('cleanup only removes stale edit directories that no session owns', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'x' } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const root = join(harness.root, 'edit')
  const stale = join(root, 'edit-stale-0001')
  const recent = join(root, 'edit-recent-0002')
  const foreign = join(root, 'not-an-edit.0003')
  const other = join(harness.root, 'other-keep')
  for (const dir of [stale, recent, foreign, other]) await mkdir(dir, { recursive: true })
  const old = new Date(Date.now() - EDIT_TTL_MS - 60_000)
  await utimes(stale, old, old)
  await utimes(foreign, old, old)

  const result = await harness.manager.cleanup()
  assert.equal(result.removed, 1)
  assert.equal(existsSync(stale), false)
  assert.equal(existsSync(recent), true)
  assert.equal(existsSync(foreign), true, 'names outside the editId contract are never touched')
  assert.equal(existsSync(other), true, 'paths outside <root>/edit are never touched')

  // An open session keeps its directory even when its mtime looks stale.
  const open = await harness.manager.openLocal(host, '/r/a.txt')
  const sessionDir = join(harness.root, 'edit', open.editId)
  await utimes(sessionDir, old, old)
  const kept = await harness.manager.cleanup()
  assert.equal(kept.removed, 0)
  assert.equal(existsSync(sessionDir), true)
})

test('status polling is read-only and unknown edit ids are rejected', async (t) => {
  const harness = await makeHarness({ files: { '/r/a.txt': 'x' } })
  t.after(async () => { await harness.manager.dispose(); await rm(harness.root, { recursive: true, force: true }) })
  const result = await harness.manager.openLocal(host, '/r/a.txt')
  const eventsBefore = harness.remote.events.length
  for (let index = 0; index < 3; index += 1) harness.manager.status(result.editId)
  assert.equal(harness.remote.events.length, eventsBefore)
  assert.throws(() => harness.manager.status('x'), (error) => error.code === 'edit-not-found')
})