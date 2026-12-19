// 0.7.0 tmux-backed terminal persistence (aggregate Host only).
//
// Contract under test:
//   * when the pool can `exec` and the remote has tmux, open() creates a
//     detached tmux session `dsh-ssh-<term id>` and attaches the PTY to it;
//     the payload says `persistent: true` + `remoteName`;
//   * without tmux (or without an exec-capable pool) open() falls back to a
//     plain PTY, says `persistent: false` and writes no record;
//   * dispose() (plugin unload / app exit) never kills tmux: records become
//     `detached` and a new manager can `resume(id)` into the same tmux session;
//   * explicit close() removes the record and kills ONLY the exact owned
//     `dsh-ssh-<id>` tmux session (never `kill-server`, never foreign names);
//   * a tmux session that is gone makes resume fail `terminal-closed` and
//     drops the record; invalid ids never reach the shell;
//   * expired (> 7 days), hostless and over-cap (9th per host) records are
//     pruned on load and their tmux sessions killed;
//   * a tmux attach process that ends keeps the record only when tmux says the
//     session is still alive (Ctrl-b d detach), otherwise the record is dropped.
//
// No real SSH host or tmux binary is involved: `exec` and `shellPty` are fakes
// and the record file lives in a temp directory. Real-host tmux behaviour is
// NOT covered by this file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { TerminalManager } from '../lib/terminal.js'
import { TerminalRecordStore, TERMINAL_RECORD_TTL_MS } from '../lib/terminal-store.js'
import {
  TERMINAL_TMUX_PREFIX,
  terminalIsTmuxId,
  terminalTmuxName,
  terminalShellQuote,
  terminalTmuxProbeCommand,
  terminalTmuxNewSessionCommand,
  terminalTmuxAttachCommand,
  terminalTmuxAttachInput,
  terminalTmuxHasSessionCommand,
  terminalTmuxKillSessionCommand,
  terminalTmuxListSessionsCommand,
  terminalTmuxIdsFromList
} from '../lib/terminal-tmux.js'
import { createTerminalRoutes } from '../lib/routes/terminal.js'

const START = 1700000000000
const HOST = { id: 'h1', name: 'dev-1', host: 'example.test', username: 'user', port: 22, defaultPath: '/home/user' }
const PROJECT = { id: 'ws1', hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }
const PREFIX = '/ssh-remote/terminal'

async function waitFor(predicate, label, ms = 3000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(2)
  }
}

function makeStream() {
  const stream = new EventEmitter()
  stream.written = []
  stream.closed = false
  stream.write = (chunk) => {
    stream.written.push(Buffer.from(chunk))
    return true
  }
  stream.close = () => {
    if (stream.closed) return
    stream.closed = true
    stream.emit('close')
  }
  return stream
}

function makeTmux() {
  return {
    installed: true,
    failNew: false,
    sessions: new Set(),
    commands: [],
    async exec(host, command) {
      this.commands.push({ host: host.id, command })
      if (command.includes('tmux -V')) {
        return this.installed
          ? { stdout: 'tmux 3.4\n', stderr: '', code: 0 }
          : { stdout: '', stderr: 'tmux: command not found', code: 127 }
      }
      let match = command.match(/^tmux new-session -d -s '([^']+)'/u)
      if (match) {
        if (!this.installed || this.failNew) return { stdout: '', stderr: 'boom', code: 1 }
        this.sessions.add(match[1])
        return { stdout: '', stderr: '', code: 0 }
      }
      match = command.match(/^tmux has-session -t '=([^']+)'/u)
      if (match) return { stdout: '', stderr: '', code: this.sessions.has(match[1]) ? 0 : 1 }
      match = command.match(/^tmux kill-session -t '=([^']+)'/u)
      if (match) {
        const had = this.sessions.delete(match[1])
        return { stdout: '', stderr: '', code: had ? 0 : 1 }
      }
      return { stdout: '', stderr: 'unexpected command', code: 1 }
    },
    kills() {
      return this.commands.filter((row) => row.command.startsWith('tmux kill-session'))
    }
  }
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-term-persist-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function makeManager(t, { tmux, root, clock, limits = {}, exec = true, host = HOST, available = () => true } = {}) {
  const streams = []
  const pool = {
    async client() {
      return { setNoDelay() {} }
    },
    async shellPty() {
      const stream = makeStream()
      streams.push(stream)
      return { stream, where: 'user@example.test:22', setWindow() {}, close() { stream.close() } }
    }
  }
  if (exec) pool.exec = (target, command) => tmux.exec(target, command)
  const terminal = new TerminalManager({
    pool,
    store: {
      root,
      get workspaces() { return [PROJECT] },
      host(id) { return id === host.id && available() ? host : null }
    },
    log: () => {},
    now: () => clock.value,
    autoReap: false,
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [], ...limits }
  })
  t.after(async () => {
    terminal.dispose()
    await terminal.records?.flush()
  })
  return { terminal, streams }
}

function assertOwnedCommands(commands) {
  for (const row of commands) {
    assert.ok(!/kill-server|kill-session -a|kill-session -t '[^=]/u.test(row.command), `unsafe tmux command: ${row.command}`)
    if (row.command.includes('kill-session')) {
      const match = row.command.match(/^tmux kill-session -t '=dsh-ssh-(term-[a-z0-9]{1,16}-[a-f0-9]{6,32})'$/u)
      assert.ok(match, `kill must target one exact owned name: ${row.command}`)
    }
  }
}

// -- pure helpers ------------------------------------------------------------

test('tmux helpers: ids, quoting, commands and list parsing are strict', () => {
  assert.equal(terminalIsTmuxId('term-m1abc2-0a1b2c'), true)
  assert.equal(terminalIsTmuxId('../../etc/passwd'), false)
  assert.equal(terminalIsTmuxId('term-x-zzzzzz'), false)
  assert.equal(terminalIsTmuxId(''), false)
  assert.throws(() => terminalTmuxName('other-session'), /invalid terminal id/u)
  assert.equal(terminalTmuxName('term-m1abc2-0a1b2c'), `${TERMINAL_TMUX_PREFIX}term-m1abc2-0a1b2c`)
  assert.equal(terminalShellQuote("a'b"), "'a'\\''b'")
  assert.equal(terminalTmuxProbeCommand(), 'command -v tmux >/dev/null 2>&1 && tmux -V')
  assert.equal(terminalTmuxNewSessionCommand('dsh-ssh-term-a-abcdef', '/srv/app'), "tmux new-session -d -s 'dsh-ssh-term-a-abcdef' -c '/srv/app'")
  assert.equal(terminalTmuxNewSessionCommand('dsh-ssh-term-a-abcdef', '~'), "tmux new-session -d -s 'dsh-ssh-term-a-abcdef'")
  assert.equal(terminalTmuxNewSessionCommand('dsh-ssh-term-a-abcdef', ''), "tmux new-session -d -s 'dsh-ssh-term-a-abcdef'")
  assert.equal(terminalTmuxAttachCommand('dsh-ssh-term-a-abcdef'), "exec tmux attach-session -t '=dsh-ssh-term-a-abcdef'")
  assert.equal(terminalTmuxAttachInput('dsh-ssh-term-a-abcdef'), "exec tmux attach-session -t '=dsh-ssh-term-a-abcdef'\r")
  assert.equal(terminalTmuxHasSessionCommand('dsh-ssh-term-a-abcdef'), "tmux has-session -t '=dsh-ssh-term-a-abcdef'")
  assert.equal(terminalTmuxKillSessionCommand('dsh-ssh-term-a-abcdef'), "tmux kill-session -t '=dsh-ssh-term-a-abcdef'")
  assert.ok(!terminalTmuxKillSessionCommand('dsh-ssh-term-a-abcdef').includes('kill-server'))
  assert.ok(terminalTmuxListSessionsCommand().includes('list-sessions'))
  assert.deepEqual(
    terminalTmuxIdsFromList(`dsh-ssh-term-m1abc2-0a1b2c\nother-session\ndsh-ssh-../../bad\ndsh-ssh-term-z9-abcdef\n`),
    ['term-m1abc2-0a1b2c', 'term-z9-abcdef']
  )
})

// -- open / dispose / resume -------------------------------------------------

test('open with tmux creates a detached session, attaches the PTY and writes a record', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const { terminal, streams } = makeManager(t, { tmux, root, clock })
  const opened = await terminal.open('h1', { cwd: '/srv/app', cols: 100, rows: 30 })
  assert.equal(opened.persistent, true)
  assert.equal(opened.resumed, undefined)
  assert.equal(opened.remoteName, `dsh-ssh-${opened.id}`)
  assert.equal(tmux.sessions.has(opened.remoteName), true)
  assert.ok(tmux.commands.some((row) => row.command === `tmux new-session -d -s '${opened.remoteName}' -c '/srv/app'`))
  // The PTY stream received the attach command (only after the channel opened).
  const written = Buffer.concat(streams[0].written).toString('utf8')
  assert.equal(written, `exec tmux attach-session -t '=${opened.remoteName}'\r`)
  await terminal.records.flush()
  const record = terminal.records.get(opened.id)
  assert.equal(record.status, 'active')
  assert.equal(record.hostId, 'h1')
  assert.equal(record.cwd, '/srv/app')
  assert.equal(record.title, 'Web App · dev-1')
  assert.equal(record.remoteName, opened.remoteName)
  const onDisk = JSON.parse(readFileSync(join(root, 'terminals.json'), 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.records.length, 1)
  assert.equal(onDisk.records[0].id, opened.id)
  assertOwnedCommands(tmux.commands)
})

test('open without tmux (or with a failing new-session) falls back to a plain terminal', async (t) => {
  const tmux = makeTmux()
  tmux.installed = false
  const clock = { value: START }
  const root = tempRoot(t)
  const { terminal, streams } = makeManager(t, { tmux, root, clock })
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  assert.equal(opened.persistent, false)
  assert.equal(opened.remoteName, undefined)
  assert.equal(tmux.sessions.size, 0)
  assert.equal(streams[0].written.length, 0, 'plain terminal must not receive an attach command')
  assert.equal(terminal.records.get(opened.id), null)
  assert.ok(!tmux.commands.some((row) => row.command.startsWith('tmux new-session')))

  // tmux exists but cannot create the session: still open a plain terminal.
  const tmux2 = makeTmux()
  tmux2.failNew = true
  const { terminal: second } = makeManager(t, { tmux: tmux2, root: tempRoot(t), clock })
  const fallback = await second.open('h1', { cwd: '/srv/app' })
  assert.equal(fallback.persistent, false)
  assert.equal(second.records.get(fallback.id), null)
})

test('a pool without exec keeps the old payload shape and never runs tmux', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const { terminal } = makeManager(t, { tmux, root: tempRoot(t), clock, exec: false })
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  assert.equal(opened.persistent, false)
  assert.equal(tmux.commands.length, 0)
  assert.equal(terminal.records.get(opened.id), null)
})

test('dispose detaches without killing tmux; a new manager lists and resumes the session', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const first = makeManager(t, { tmux, root, clock })
  const opened = await first.terminal.open('h1', { cwd: '/srv/app', cols: 100, rows: 30 })
  first.terminal.dispose()
  await first.terminal.records.flush()
  assert.equal(tmux.sessions.has(opened.remoteName), true, 'dispose must leave the tmux session alive')
  assert.equal(tmux.kills().length, 0)
  assert.equal(first.terminal.records.get(opened.id).status, 'detached')

  // "DSH restarted": a fresh manager on the same state root.
  const second = makeManager(t, { tmux, root, clock })
  await second.terminal.recordsReady
  const rows = second.terminal.list('h1')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, opened.id)
  assert.equal(rows[0].state, 'detached')
  assert.equal(rows[0].persistent, true)
  assert.equal(second.terminal.countFor('h1'), 1, 'a persisted terminal still occupies a slot')

  const resumed = await second.terminal.resume(opened.id, { cols: 120, rows: 40 })
  assert.equal(resumed.id, opened.id)
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.persistent, true)
  assert.equal(resumed.remoteName, opened.remoteName)
  assert.equal(resumed.cols, 120)
  assert.equal(resumed.rows, 40)
  assert.equal(second.streams.length, 1)
  assert.equal(Buffer.concat(second.streams[0].written).toString('utf8'), `exec tmux attach-session -t '=${opened.remoteName}'\r`)
  assert.equal(second.terminal.records.get(opened.id).status, 'active')
  const snap = await second.terminal.snapshot(opened.id)
  assert.equal(snap.state, 'live')
  assertOwnedCommands(tmux.commands)

  // Resuming again while attached is idempotent: no second channel.
  const again = await second.terminal.resume(opened.id, { cols: 90, rows: 25 })
  assert.equal(again.resumed, true)
  assert.equal(again.id, opened.id)
  assert.equal(second.streams.length, 1)
})

test('resume of a tmux session that is gone is terminal-closed and drops the record', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const first = makeManager(t, { tmux, root, clock })
  const opened = await first.terminal.open('h1', { cwd: '/srv/app' })
  first.terminal.dispose()
  await first.terminal.records.flush()
  tmux.sessions.delete(opened.remoteName)

  const second = makeManager(t, { tmux, root, clock })
  await assert.rejects(() => second.terminal.resume(opened.id), (error) => error.code === 'terminal-closed')
  assert.equal(second.terminal.records.get(opened.id), null)
  assert.equal(second.streams.length, 0)
})

test('resume rejects malformed ids without running any command', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const { terminal } = makeManager(t, { tmux, root, clock })
  await assert.rejects(() => terminal.resume('../../etc/passwd'), (error) => error.code === 'terminal-closed')
  await assert.rejects(() => terminal.resume('dsh-ssh-foreign'), (error) => error.code === 'terminal-closed')
  await assert.rejects(() => terminal.resume(''), (error) => error.code === 'terminal-closed')
  assert.equal(tmux.commands.length, 0)
  // close of an unknown / foreign id is a no-op success and never kills anything.
  assert.deepEqual(terminal.close('other-session'), { id: 'other-session', state: 'closed' })
  assert.equal(tmux.kills().length, 0)
})

// -- explicit close ----------------------------------------------------------

test('explicit close kills only the exact owned tmux session and removes the record', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const { terminal, streams } = makeManager(t, { tmux, root, clock })
  tmux.sessions.add('someone-elses-session')
  tmux.sessions.add('dsh-ssh-foreign-session')
  const first = await terminal.open('h1', { cwd: '/srv/app' })
  const second = await terminal.open('h1', { cwd: '/srv/app' })
  assert.equal(tmux.sessions.size, 4)
  assert.deepEqual(terminal.close(first.id), { id: first.id, state: 'closed' })
  await waitFor(() => tmux.kills().length === 1, 'kill-session for closed terminal')
  await terminal.records.flush()
  assert.equal(tmux.kills()[0].command, `tmux kill-session -t '=${first.remoteName}'`)
  assert.equal(tmux.sessions.has(first.remoteName), false)
  assert.equal(tmux.sessions.has(second.remoteName), true)
  assert.equal(tmux.sessions.has('someone-elses-session'), true)
  assert.equal(tmux.sessions.has('dsh-ssh-foreign-session'), true)
  assert.equal(terminal.records.get(first.id), null)
  assert.equal(terminal.records.get(second.id).status, 'active')
  assert.equal(streams[0].closed, true)
  assertOwnedCommands(tmux.commands)
})

test('device deletion: list() then removeHost then close() still kills the owned tmux sessions', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  let present = true
  const { terminal } = makeManager(t, { tmux, root, clock, available: () => present })
  const first = await terminal.open('h1', { cwd: '/srv/app' })
  const second = await terminal.open('h1', { cwd: '/srv/app' })
  // lib/index.js order: collect the ids from list(), remove the host, then close each id.
  const ids = terminal.list('h1').map((row) => row.id)
  assert.deepEqual(ids.sort(), [first.id, second.id].sort())
  present = false
  for (const id of ids) assert.deepEqual(terminal.close(id), { id, state: 'closed' })
  await waitFor(() => tmux.kills().length === 2, 'tmux kills after host removal')
  await terminal.records.flush()
  assert.equal(tmux.sessions.size, 0)
  assert.deepEqual(tmux.kills().map((row) => row.command).sort(), [
    `tmux kill-session -t '=${first.remoteName}'`,
    `tmux kill-session -t '=${second.remoteName}'`
  ].sort())
  assert.equal(terminal.records.list().length, 0)
  assertOwnedCommands(tmux.commands)
})

test('close after a restart kills a persisted-only terminal', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const first = makeManager(t, { tmux, root, clock })
  const opened = await first.terminal.open('h1', { cwd: '/srv/app' })
  first.terminal.dispose()
  await first.terminal.records.flush()

  const second = makeManager(t, { tmux, root, clock })
  await second.terminal.recordsReady
  assert.deepEqual(second.terminal.close(opened.id), { id: opened.id, state: 'closed' })
  await waitFor(() => tmux.kills().length === 1, 'kill for persisted-only close')
  await second.terminal.records.flush()
  assert.equal(tmux.kills()[0].command, `tmux kill-session -t '=${opened.remoteName}'`)
  assert.equal(tmux.sessions.has(opened.remoteName), false)
  assert.equal(second.terminal.records.get(opened.id), null)
})

// -- retention / pruning -----------------------------------------------------

test('records older than 7 days are pruned on load and their tmux sessions killed', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const first = makeManager(t, { tmux, root, clock })
  const opened = await first.terminal.open('h1', { cwd: '/srv/app' })
  first.terminal.dispose()
  await first.terminal.records.flush()
  clock.value = START + TERMINAL_RECORD_TTL_MS + 1000

  const second = makeManager(t, { tmux, root, clock })
  await second.terminal.recordsReady
  await waitFor(() => tmux.kills().length === 1, 'expired tmux kill')
  await second.terminal.records.flush()
  assert.equal(second.terminal.records.get(opened.id), null)
  assert.equal(tmux.kills()[0].command, `tmux kill-session -t '=${opened.remoteName}'`)
  assert.equal(tmux.sessions.has(opened.remoteName), false)
})

test('at most 8 records per host survive; the oldest is pruned and killed', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const ids = Array.from({ length: 9 }, (_, index) => `term-a${index}-00000${index + 1}`)
  const records = ids.map((id, index) => {
    tmux.sessions.add(`dsh-ssh-${id}`)
    return {
      id,
      hostId: 'h1',
      cwd: '/srv/app',
      title: `t${index}`,
      remoteName: `dsh-ssh-${id}`,
      createdAt: new Date(START + index * 1000).toISOString(),
      lastUsedAt: new Date(START + index * 1000).toISOString(),
      status: 'detached'
    }
  })
  writeFileSync(join(root, 'terminals.json'), JSON.stringify({ version: 1, records }), 'utf8')
  const { terminal } = makeManager(t, { tmux, root, clock })
  await terminal.recordsReady
  await waitFor(() => tmux.kills().length === 1, 'over-cap kill')
  await terminal.records.flush()
  assert.equal(terminal.records.list().length, 8)
  assert.equal(terminal.records.get(ids[0]), null)
  for (const id of ids.slice(1)) assert.ok(terminal.records.get(id), `${id} kept`)
  assert.equal(tmux.kills()[0].command, `tmux kill-session -t '=dsh-ssh-${ids[0]}'`)
  assert.equal(tmux.sessions.has(`dsh-ssh-${ids[0]}`), false)
  assert.equal(tmux.sessions.size, 8)
})

test('records of a deleted host are pruned on load', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const id = 'term-gone-abcdef'
  tmux.sessions.add(`dsh-ssh-${id}`)
  writeFileSync(join(root, 'terminals.json'), JSON.stringify({
    version: 1,
    records: [{ id, hostId: 'h-deleted', cwd: '/srv/app', title: 'gone', createdAt: new Date(START).toISOString(), lastUsedAt: new Date(START).toISOString(), status: 'detached' }]
  }), 'utf8')
  const { terminal } = makeManager(t, { tmux, root, clock })
  await terminal.recordsReady
  await terminal.records.flush()
  assert.equal(terminal.records.get(id), null)
  assert.equal(tmux.kills().length, 0, 'a deleted host has no transport to kill through')
})

// -- attach process ending ---------------------------------------------------

test('a remote exit drops the record; a tmux detach keeps it as detached', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const { terminal, streams } = makeManager(t, { tmux, root, clock })
  const first = await terminal.open('h1', { cwd: '/srv/app' })
  // Ctrl-b d: the attach client exits, the tmux session stays alive.
  streams[0].emit('exit', 0)
  streams[0].close()
  await waitFor(() => terminal.records.get(first.id)?.status === 'detached', 'detached record after tmux detach')
  assert.equal(tmux.sessions.has(first.remoteName), true)
  assert.equal(tmux.kills().length, 0)

  const second = await terminal.open('h1', { cwd: '/srv/app' })
  // `exit` inside tmux: the session is gone, then the attach client exits.
  tmux.sessions.delete(second.remoteName)
  streams[1].emit('exit', 0)
  streams[1].close()
  await waitFor(() => terminal.records.get(second.id) === null, 'record removed after remote exit')
  assert.equal(tmux.kills().length, 0, 'a session that already ended is not killed again')
})

// -- store unit --------------------------------------------------------------

test('record store: atomic write, 0700/0600 modes, serialized writes, corrupt file tolerated', async () => {
  const events = []
  const files = new Map()
  const fakeFs = {
    async readFile(path) {
      if (!files.has(path)) {
        const error = new Error('ENOENT')
        error.code = 'ENOENT'
        throw error
      }
      return files.get(path)
    },
    async mkdir(path, options) {
      events.push({ type: 'mkdir', path, options })
    },
    async writeFile(path, data, options) {
      events.push({ type: 'write', path, data, options })
      files.set(path, data)
    },
    async rename(from, to) {
      events.push({ type: 'rename', from, to })
      files.set(to, files.get(from))
      files.delete(from)
    }
  }
  const warnings = []
  const root = 'C:/fake-root'
  const store = new TerminalRecordStore({ root, fs: fakeFs, log: (level, text) => warnings.push(text), now: () => START })
  await store.load()
  assert.deepEqual(store.list(), [])
  const id = 'term-m1abc2-0a1b2c'
  store.upsert({ id, hostId: 'h1', cwd: '/srv/app', title: 'App', remoteName: 'ignored', createdAt: START, lastUsedAt: START, status: 'active' })
  store.upsert({ id, hostId: 'h1', cwd: '/srv/app', title: 'App 2', lastUsedAt: START + 1, status: 'detached' })
  await store.flush()
  const finalFile = join(root, 'terminals.json')
  const mkdir = events.find((row) => row.type === 'mkdir')
  assert.equal(mkdir.options.mode, 0o700)
  const writes = events.filter((row) => row.type === 'write')
  assert.equal(writes.length, 2)
  for (const write of writes) {
    assert.equal(write.options.mode, 0o600)
    assert.notEqual(write.path, finalFile, 'writes go to a temp file')
    assert.ok(write.path.startsWith(`${finalFile}.`))
  }
  const renames = events.filter((row) => row.type === 'rename')
  assert.equal(renames.length, 2)
  assert.ok(renames.every((row) => row.to === finalFile))
  assert.equal(JSON.parse(files.get(finalFile)).records[0].title, 'App 2')
  assert.equal(JSON.parse(files.get(finalFile)).records[0].createdAt, new Date(START).toISOString())

  // Corrupt file: logged, treated as empty, never throws.
  files.set(finalFile, '{not json')
  const corrupt = new TerminalRecordStore({ root, fs: fakeFs, log: (level, text) => warnings.push(text), now: () => START })
  await corrupt.load()
  assert.deepEqual(corrupt.list(), [])
  assert.ok(warnings.some((text) => text.includes('unreadable')))

  // Invalid records in the file are ignored.
  files.set(finalFile, JSON.stringify({
    version: 1,
    records: [
      { id: '../../escape', hostId: 'h1' },
      { id: 'term-m1abc2-0a1b2c', hostId: 'h1', cwd: '/srv/app', createdAt: new Date(START).toISOString(), lastUsedAt: new Date(START).toISOString() }
    ]
  }))
  const filtered = new TerminalRecordStore({ root, fs: fakeFs, now: () => START })
  await filtered.load()
  assert.deepEqual(filtered.list().map((row) => row.id), ['term-m1abc2-0a1b2c'])
})

// -- route -------------------------------------------------------------------

test('POST /ssh-remote/terminal/resume re-attaches and returns the open-like payload', async (t) => {
  const tmux = makeTmux()
  const clock = { value: START }
  const root = tempRoot(t)
  const first = makeManager(t, { tmux, root, clock })
  const opened = await first.terminal.open('h1', { cwd: '/srv/app', cols: 100, rows: 30 })
  first.terminal.dispose()
  await first.terminal.records.flush()

  const second = makeManager(t, { tmux, root, clock })
  await second.terminal.recordsReady
  const routes = createTerminalRoutes({ terminal: second.terminal })
  const resumeRoute = routes.find((route) => route.path === `${PREFIX}/resume`)
  assert.ok(resumeRoute)
  assert.deepEqual(resumeRoute.methods, ['POST'])
  const request = Readable.from([Buffer.from(JSON.stringify({ id: opened.id, cols: 132, rows: 43 }))])
  request.method = 'POST'
  request.url = `${PREFIX}/resume`
  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(text) { this.body = String(text ?? '') }
  }
  await resumeRoute.handler(request, response)
  assert.equal(response.statusCode, 200)
  const payload = JSON.parse(response.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.id, opened.id)
  assert.equal(payload.resumed, true)
  assert.equal(payload.persistent, true)
  assert.equal(payload.cols, 132)
  assert.equal(payload.rows, 43)
  assert.equal(typeof payload.snapshot?.base64, 'string')

  // Unknown id: 400 terminal-closed (not a 500), no tmux command.
  const before = tmux.commands.length
  const bad = Readable.from([Buffer.from(JSON.stringify({ id: 'term-missing-abcdef' }))])
  bad.method = 'POST'
  bad.url = `${PREFIX}/resume`
  const badResponse = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(text) { this.body = String(text ?? '') }
  }
  await resumeRoute.handler(bad, badResponse)
  assert.equal(badResponse.statusCode, 400)
  assert.equal(JSON.parse(badResponse.body).ok, false)
  assert.equal(tmux.commands.length, before)
})
