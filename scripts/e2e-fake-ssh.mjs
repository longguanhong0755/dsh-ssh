// Deterministic end-to-end harness for the remote stack, with no real host.
//
// Everything here runs on loopback: `ssh2.Server` (the ssh2 dependency the
// plugin already ships) plays the remote, a temporary in-memory SFTP tree plays
// the remote filesystem, and the real plugin classes (`SSHPool`,
// `TerminalManager`, `EditorManager`, `ForwarderPool`, `FollowChannel`,
// `TransferManager`) drive it exactly like the plugin would. Nothing is written
// outside a temp dir, no credentials are read, and no network beyond 127.0.0.1
// is used.
//
// The in-memory SFTP server deliberately models the one OpenSSH behaviour the
// 0.6.0 transfer stack depends on: a handle opened with `SSH_FXF_APPEND` is
// O_APPEND, so a WRITE's request offset is **ignored** and the bytes always land
// at the current end of the file (see the `WRITE` handler). That is what
// OpenSSH's `sftp-server` does; the fake server cannot prove what a real sshd
// build does, so the APPEND behaviour of a live machine is still an open
// verification gap (BACKLOG B-39, `npm run e2e:live`).
//
//   node scripts/e2e-fake-ssh.mjs
//   node scripts/e2e-fake-ssh.mjs --scenarios terminal-echo,forward-local --verbose
//   node scripts/e2e-fake-ssh.mjs --list
//
// Cases that cannot be faked through ssh2.Server (a real remote dsh turn, the
// remote installer/systemd path, credential sync) are documented in
// `SKIPPED` below and covered by the deterministic bridge cases instead.
//
// Exit code 0 = every selected case passed; 1 = at least one failed.

import net from 'node:net'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat as statFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ssh2 from 'ssh2'

import { SSHPool } from '../lib/ssh.js'
import { TerminalManager } from '../lib/terminal.js'
import { EditorManager } from '../lib/editor.js'
import { ForwarderPool } from '../lib/forwards.js'
import { FollowChannel } from '../lib/bridge/follow.js'
import {
  TRANSFER_PART_TAG,
  TransferManager,
  transferResumeKey
} from '../lib/transfer.js'
import {
  buildMeta,
  createEnvelope,
  encodeEnvelope,
  parseMeta
} from '../lib/bridge/protocol.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SKIPPED = [
  {
    id: 'live-turn',
    reason: 'A real dsh turn needs the remote runtime + an LLM; ssh2.Server can only fake the transport. The bridge lifecycle cases below use FollowChannel directly (deterministic fake-pool fallback).'
  },
  {
    id: 'remote-install',
    reason: 'The fake harness does not exercise the runtime installer/systemd path; live lock testing is currently disabled, so remote installation remains unverified here.'
  },
  {
    id: 'credentials-sync',
    reason: 'Uploading real credentials is an explicit opt-in in the live harness; the fake harness never reads a credential file.'
  }
]

function listArg(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean)
}

function parseCli(argv) {
  const args = new Map()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const next = argv[index + 1]
    args.set(arg.slice(2), next && !next.startsWith('--') ? next : true)
  }
  return args
}

const netListen = (server, port = 0, host = '127.0.0.1') => new Promise((done, fail) => {
  server.once('error', fail)
  server.listen(port, host, () => {
    server.removeListener('error', fail)
    done(server.address().port)
  })
})

function writeTo(stream, text) {
  try {
    stream.write(text)
  } catch {
    // the channel may already be gone
  }
}

function exitStream(stream, code = 0) {
  try {
    stream.exit?.(code)
  } catch {
    // ignore
  }
  try {
    stream.end()
  } catch {
    // ignore
  }
}

// ── fake remote filesystem + SFTP server ───────────────────────────────────

function createRemoteFs() {
  const files = new Map()
  const dirs = new Set(['/tmp/fake', '/tmp/fake/home', '/tmp/fake/notes'])
  const clock = { now: 1_700_000_000_000 }
  let nextIno = 1
  const api = {
    files,
    dirs,
    home: '/tmp/fake/home',
    // Evidence logs for the transfer cases: which handles were opened with
    // APPEND, which offsets the READs asked for, and where each WRITE landed.
    opens: [],
    reads: [],
    writes: [],
    // Paths whose `rm --` fails in the fake shell, to exercise the C token
    // (target landed, temp name still present). Empty in normal runs.
    removeBlocked: new Set(),
    // A per-WRITE status delay, used by the cancel case to keep a transfer in
    // flight long enough to interrupt it deterministically. 0 = instant.
    writeDelayMs: 0,
    put(path, data, mode = 0o100644) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
      files.set(path, { data: buffer, mode, mtimeMs: clock.now, atimeMs: clock.now, ino: nextIno })
      nextIno += 1
      clock.now += 1000
      dirs.add(path.slice(0, path.lastIndexOf('/')))
      return buffer
    },
    read(path) {
      const entry = files.get(path)
      return entry ? entry.data : null
    },
    stat(path) {
      if (dirs.has(path)) {
        return { mode: 0o040755, size: 0, mtimeMs: clock.now, atimeMs: clock.now }
      }
      const entry = files.get(path)
      if (!entry) return null
      return { mode: entry.mode, size: entry.data.length, mtimeMs: entry.mtimeMs, atimeMs: entry.atimeMs }
    },
    touch(path, data) {
      const entry = files.get(path)
      if (!entry) return api.put(path, data)
      entry.data = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
      entry.mtimeMs = clock.now
      clock.now += 1000
      return entry.data
    },
    rename(from, to) {
      const entry = files.get(from)
      if (!entry) return false
      files.delete(from)
      files.set(to, entry)
      dirs.add(to.slice(0, to.lastIndexOf('/')))
      return true
    },
    // `ln -T -- from to` is the transfer's no-clobber commit link. It succeeds
    // only when the source file exists and the target name is completely free.
    // A hard link shares the source entry (and inode); the following `rm --`
    // is what removes the temporary name, so a failed link changes nothing.
    link(from, to) {
      const entry = files.get(from)
      if (!entry) return false
      if (files.has(to) || dirs.has(to)) return false
      if (from === to) return false
      const parent = to.slice(0, to.lastIndexOf('/'))
      if (!dirs.has(parent)) return false
      files.set(to, entry)
      return true
    },
    // `[ from -ef to ]`: both names are the same inode. This is what lets a
    // retried commit recognise the link it already made instead of treating
    // an existing target as a conflict.
    sameFile(from, to) {
      const a = files.get(from)
      const b = files.get(to)
      return Boolean(a && b && a.ino === b.ino)
    },
    // The fake shell's implementation of the POSIX commit script:
    // `ln || [ -ef ]`, then `rm` (Y = landed and cleaned, C = landed but the
    // temp name survived, N = not landed / another file owns the target).
    commitExclusive(from, to) {
      if (from === to) return 'N'
      if (!api.link(from, to) && !api.sameFile(from, to)) return 'N'
      return api.remove(from) ? 'Y' : 'C'
    },
    remove(path) {
      if (api.removeBlocked.has(path)) return false
      if (!files.delete(path)) return false
      return true
    },
    list(path) {
      const rows = []
      for (const name of files.keys()) {
        if (name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/')) rows.push({ name, file: true })
      }
      for (const name of dirs) {
        if (name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/')) rows.push({ name, file: false })
      }
      return rows
    }
  }
  api.put('/tmp/fake/notes/draft.txt', 'hello from the fake remote\n')
  return api
}

const SFTP_STATUS = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, FAILURE: 4 }
const OPEN_MODE = { READ: 1, WRITE: 2, APPEND: 4, CREAT: 8, TRUNC: 16, EXCL: 32 }

function attachSftp(sftp, remote) {
  const handles = new Map()
  let nextHandle = 1
  const handleFor = (kind, path, extra = {}) => {
    const handle = Buffer.alloc(4)
    handle.writeUInt32BE(nextHandle, 0)
    nextHandle += 1
    handles.set(handle.toString('hex'), { kind, path, offset: 0, ...extra })
    return handle
  }
  const entry = (handle) => handles.get(handle.toString('hex'))
  const attrsOf = (path) => {
    const info = remote.stat(path)
    if (!info) return null
    return {
      mode: info.mode,
      uid: 0,
      gid: 0,
      size: info.size,
      atime: new Date(info.atimeMs),
      mtime: new Date(info.mtimeMs)
    }
  }
  const replyStat = (reqid, path) => {
    const attrs = attrsOf(path)
    if (!attrs) sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE)
    else sftp.attrs(reqid, attrs)
  }

  sftp.on('REALPATH', (reqid, path) => {
    const name = String(path || '/tmp/fake')
    sftp.name(reqid, [{ filename: name, longname: name, attrs: {} }])
  })
  sftp.on('STAT', (reqid, path) => replyStat(reqid, path))
  sftp.on('LSTAT', (reqid, path) => replyStat(reqid, path))
  sftp.on('FSTAT', (reqid, handle) => {
    const item = entry(handle)
    if (!item) return sftp.status(reqid, SFTP_STATUS.FAILURE)
    const attrs = attrsOf(item.path)
    if (!attrs) return sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE)
    sftp.attrs(reqid, attrs)
  })
  sftp.on('OPEN', (reqid, path, flags) => {
    const known = remote.stat(path)
    if (!known) {
      if (!(flags & OPEN_MODE.CREAT)) return sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE)
      remote.put(path, '')
    }
    if (flags & OPEN_MODE.TRUNC) remote.touch(path, '')
    const writable = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND))
    const append = Boolean(flags & OPEN_MODE.APPEND)
    remote.opens.push({ path: String(path), flags, append })
    // `append` lives on the handle exactly like OpenSSH's per-handle O_APPEND.
    sftp.handle(reqid, handleFor(writable ? 'w' : 'r', String(path), { append }))
  })
  sftp.on('READ', (reqid, handle, offset, length) => {
    const item = entry(handle)
    if (!item) return sftp.status(reqid, SFTP_STATUS.FAILURE)
    remote.reads.push({ path: item.path, offset, length })
    const data = remote.read(item.path) || Buffer.alloc(0)
    if (offset >= data.length) return sftp.status(reqid, SFTP_STATUS.EOF)
    sftp.data(reqid, data.subarray(offset, Math.min(data.length, offset + length)))
  })
  sftp.on('WRITE', (reqid, handle, offset, data) => {
    const item = entry(handle)
    if (!item) return sftp.status(reqid, SFTP_STATUS.FAILURE)
    const current = remote.read(item.path) || Buffer.alloc(0)
    // OpenSSH's sftp-server keeps an SSH_FXF_APPEND handle in O_APPEND mode: the
    // WRITE's request offset is ignored and the data always goes to the current
    // end of the file. Reproducing that here is the whole point — a client that
    // opens a resume target with flags 'a' must not be able to overwrite the
    // bytes already in the `.part`, whatever offset it computed.
    const at = item.append === true ? current.length : offset
    const end = at + data.length
    const next = Buffer.alloc(Math.max(current.length, end))
    current.copy(next, 0)
    data.copy(next, at)
    remote.touch(item.path, next)
    remote.writes.push({ path: item.path, offset, landedAt: at, length: data.length, append: item.append === true })
    const reply = () => {
      try {
        sftp.status(reqid, SFTP_STATUS.OK)
      } catch {
        // the client aborted the transfer and the channel is already gone
      }
    }
    if (remote.writeDelayMs > 0) setTimeout(reply, remote.writeDelayMs)
    else reply()
  })
  sftp.on('SETSTAT', (reqid, path) => {
    if (!remote.stat(path)) return sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE)
    sftp.status(reqid, SFTP_STATUS.OK)
  })
  sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, SFTP_STATUS.OK))
  sftp.on('CLOSE', (reqid, handle) => {
    handles.delete(handle.toString('hex'))
    sftp.status(reqid, SFTP_STATUS.OK)
  })
  sftp.on('REMOVE', (reqid, path) => {
    remote.remove(path)
    sftp.status(reqid, SFTP_STATUS.OK)
  })
  sftp.on('MKDIR', (reqid, path) => {
    if (remote.dirs.has(path)) return sftp.status(reqid, SFTP_STATUS.FAILURE)
    remote.dirs.add(path)
    sftp.status(reqid, SFTP_STATUS.OK)
  })
  sftp.on('RMDIR', (reqid, path) => {
    remote.dirs.delete(path)
    sftp.status(reqid, SFTP_STATUS.OK)
  })
  sftp.on('OPENDIR', (reqid, path) => {
    if (!remote.dirs.has(path) && !remote.files.has(path)) return sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE)
    sftp.handle(reqid, handleFor('d', String(path), { sent: false }))
  })
  sftp.on('READDIR', (reqid, handle) => {
    const item = entry(handle)
    if (!item) return sftp.status(reqid, SFTP_STATUS.FAILURE)
    if (item.sent) return sftp.status(reqid, SFTP_STATUS.EOF)
    item.sent = true
    const names = remote.list(item.path).map((row) => ({
      filename: row.name.slice(row.name.lastIndexOf('/') + 1),
      longname: row.name,
      attrs: row.file ? (attrsOf(row.name) || {}) : { mode: 0o040755 }
    }))
    sftp.name(reqid, names)
  })
  sftp.on('CLOSEDIR', (reqid, handle) => {
    handles.delete(handle.toString('hex'))
    sftp.status(reqid, SFTP_STATUS.OK)
  })
}

// ── strict shell subset used by the transfer commit ───────────────────────
//
// lib/transfer.js talks to a POSIX shell, not to a shell-shaped regex. The
// fake answers only the exact grammar it emits, decodes the same single-quote
// spelling `posixQuote` builds, and rejects anything else instead of printing
// a fake success. That matters for `noClobber`: `mv -f` may replace a target,
// while the exclusive `ln -T -- from to || [ from -ef to ]` + `rm -- from`
// statement must fail (and change nothing) when another inode owns the target.

function fakeShellError(message) {
  throw new Error(message)
}

/** Decode one POSIX shell word built from single-quoted pieces. */
function fakeQuotedWord(text, at) {
  let value = ''
  let index = at
  let sawQuote = false
  while (index < text.length) {
    if (text[index] === "'") {
      sawQuote = true
      const close = text.indexOf("'", index + 1)
      if (close < 0) fakeShellError('unterminated single quote')
      value += text.slice(index + 1, close)
      index = close + 1
      continue
    }
    if (text[index] === '\\' && text[index + 1] === "'") {
      // posixQuote spells an apostrophe as: close quote, \', reopen quote.
      sawQuote = true
      value += "'"
      index += 2
      continue
    }
    break
  }
  if (!sawQuote) fakeShellError('argument is not POSIX-quoted')
  return { value, end: index }
}

function fakeExpectLiteral(text, at, literal) {
  if (!text.startsWith(literal, at)) fakeShellError(`expected ${JSON.stringify(literal)}`)
  return at + literal.length
}

function fakeArgument(text, at) {
  if (text[at] !== "'" && !(text[at] === '\\' && text[at + 1] === "'")) {
    fakeShellError('argument is not POSIX-quoted')
  }
  return fakeQuotedWord(text, at)
}

function fakeSpace(text, at) {
  if (text[at] !== ' ') fakeShellError('expected one space between arguments')
  return at + 1
}

function fakeParseMv(text, at) {
  const head = 'mv -f '
  if (!text.startsWith(head, at)) return null
  let index = at + head.length
  const from = fakeArgument(text, index)
  index = fakeSpace(text, from.end)
  const to = fakeArgument(text, index)
  return { kind: 'mv', from: from.value, to: to.value, end: to.end }
}

// New no-clobber commit shape (the leading `if ` has already been consumed):
//   ln -T -- 'F' 'T' 2>/dev/null || [ 'F' -ef 'T' ]; then
//     if rm -- 'F' 2>/dev/null; then printf Y; else printf C; fi;
//   else printf N; fi
// Y = landed and the temp name is gone, C = landed but rm failed, N = not
// landed (the target name belongs to another inode or the link failed).
function fakeParseExclusive(text, at) {
  const head = 'ln -T -- '
  if (!text.startsWith(head, at)) return null
  let index = at + head.length
  const from = fakeArgument(text, index)
  index = fakeSpace(text, from.end)
  const to = fakeArgument(text, index)
  index = fakeExpectLiteral(text, to.end, ' 2>/dev/null || [ ')
  const sameFrom = fakeArgument(text, index)
  if (sameFrom.value !== from.value) fakeShellError('[ -ef must name the link source')
  index = fakeExpectLiteral(text, sameFrom.end, ' -ef ')
  const sameTo = fakeArgument(text, index)
  if (sameTo.value !== to.value) fakeShellError('[ -ef must name the link target')
  index = fakeExpectLiteral(text, sameTo.end, ' ]; then if rm -- ')
  const source = fakeArgument(text, index)
  if (source.value !== from.value) fakeShellError('rm must remove exactly the link source')
  index = fakeExpectLiteral(text, source.end, ' 2>/dev/null; then printf Y; else printf C; fi; else printf N; fi')
  return { kind: 'exclusive', from: from.value, to: to.value, end: index }
}

function fakeParseTest(text, at) {
  const head = '[ -e '
  if (!text.startsWith(head, at)) return null
  const path = fakeArgument(text, at + head.length)
  return { kind: 'exists', path: path.value, end: fakeExpectLiteral(text, path.end, ' ]') }
}

function fakeParseTransferShell(text) {
  if (text.startsWith('if ')) {
    let index = 0
    const ops = []
    while (index < text.length) {
      index = fakeExpectLiteral(text, index, 'if ')
      let op
      if (text.startsWith('mv -f ', index)) {
        op = fakeParseMv(text, index)
        index = fakeExpectLiteral(text, op.end, ' 2>/dev/null; then printf Y; else printf N; fi')
      } else if (text.startsWith('ln -T -- ', index)) {
        op = fakeParseExclusive(text, index)
        // The exclusive statement owns its whole `if ... else ... fi`.
        index = op.end
      } else if (text.startsWith('[ -e ', index)) {
        op = fakeParseTest(text, index)
        index = fakeExpectLiteral(text, op.end, '; then printf Y; else printf N; fi')
      } else {
        fakeShellError('unsupported if command')
      }
      ops.push(op)
      if (index === text.length) break
      index = fakeExpectLiteral(text, index, '; ')
    }
    return { kind: 'batch', ops }
  }
  let op = null
  if (text.startsWith('mv -f ')) op = fakeParseMv(text, 0)
  else if (text.startsWith('ln -T -- ')) op = fakeParseExclusive(text, 0)
  else if (text.startsWith('rm -- ')) {
    const path = fakeArgument(text, 'rm -- '.length)
    op = { kind: 'rm', path: path.value, end: path.end }
  } else if (text.startsWith('[ -e ')) op = fakeParseTest(text, 0)
  if (!op) return null
  if (op.end !== text.length) fakeShellError('unexpected trailing command')
  return { kind: 'one', op }
}

function runTransferShell(text, remote) {
  let parsed
  try {
    parsed = fakeParseTransferShell(text)
  } catch (error) {
    return { code: 127, stdout: '', stderr: `fake-sh: ${error.message}\n` }
  }
  if (!parsed) return null
  const run = (op) => {
    if (op.kind === 'mv') return remote.rename(op.from, op.to) ? 'Y' : 'N'
    if (op.kind === 'exclusive') return remote.commitExclusive(op.from, op.to)
    if (op.kind === 'rm') return remote.remove(op.path) ? 'Y' : 'N'
    if (op.kind === 'exists') return remote.stat(op.path) ? 'Y' : 'N'
    return 'N'
  }
  if (parsed.kind === 'one') {
    return { code: run(parsed.op) === 'Y' ? 0 : 1, stdout: '', stderr: '' }
  }
  let stdout = ''
  for (const op of parsed.ops) stdout += run(op)
  return { code: 0, stdout, stderr: '' }
}

// ── fake SSH server ────────────────────────────────────────────────────────

const SSH_KEY = ssh2.utils.generateKeyPairSync('ed25519')

async function startFakeServer({ remote }) {
  const state = {
    remote,
    clients: new Set(),
    remoteForwards: new Map(),
    conns: new Set(),
    echoSize: 0
  }

  const handleExec = (command, stream) => {
    const text = String(command || '')
    if (/exec\s+"?\$\{SHELL/u.test(text) || /exec\s+sh\b/u.test(text)) {
      writeTo(stream, 'fake-shell:ready\r\n')
      stream.on('data', (chunk) => writeTo(stream, chunk))
      return
    }
    if (/^uname -s/u.test(text)) {
      writeTo(stream, 'Linux\n')
      return exitStream(stream, 0)
    }
    if (/printf %s "\$HOME"/u.test(text)) {
      writeTo(stream, `${remote.home}`)
      return exitStream(stream, 0)
    }
    if (/^echo unit-none/u.test(text)) {
      writeTo(stream, 'unit-none\n')
      return exitStream(stream, 0)
    }
    if (/^test -d /u.test(text)) {
      writeTo(stream, `${text.includes('/install.lock') ? 'dir-present' : 'dir-present'}\n`)
      return exitStream(stream, 0)
    }
    if (/^cat /u.test(text)) {
      const path = text.replace(/^cat\s+/u, '').replace(/^\$HOME/u, remote.home).trim()
      const data = remote.read(path)
      if (data) writeTo(stream, data)
      return exitStream(stream, data ? 0 : 1)
    }
    const transferShell = runTransferShell(text, remote)
    if (transferShell) {
      if (transferShell.stdout) writeTo(stream, transferShell.stdout)
      if (transferShell.stderr && stream.stderr) writeTo(stream.stderr, transferShell.stderr)
      return exitStream(stream, transferShell.code)
    }
    if (/^mkdir /u.test(text) || /^chmod /u.test(text) || /^rm -rf /u.test(text) || /^rm -f /u.test(text)) {
      return exitStream(stream, 0)
    }
    if (/^echo /u.test(text)) {
      writeTo(stream, `${text.slice(5)}\n`)
      return exitStream(stream, 0)
    }
    if (stream.stderr) writeTo(stream.stderr, `fake-sh: unsupported command: ${text.slice(0, 120)}\n`)
    exitStream(stream, 127)
  }

  const handleForwardIn = (accept, info, conn) => {
    const requested = Number(info.bindPort) || 0
    const servers = []
    const server = net.createServer((socket) => {
      state.echoSize += 1
      const localPort = state.remoteForwards.get(server)?.localPort || 0
      conn.forwardOut('127.0.0.1', server.address().port, '127.0.0.1', localPort, (error, channel) => {
        if (error) {
          socket.destroy()
          return
        }
        socket.pipe(channel)
        channel.pipe(socket)
      })
    })
    const fail = () => {
      try { accept?.() } catch { /* ignore */ }
    }
    server.once('error', () => fail())
    server.listen(requested, '127.0.0.1', () => {
      const port = server.address().port
      state.remoteForwards.set(server, { port, localPort: requested })
      servers.push(server)
      try {
        accept?.(port)
      } catch {
        // client may have cancelled
      }
    })
    return server
  }

  // Model the OpenSSH sftp-server the real transfer stack targets. Its banner
  // matters: ssh2's client picks a 260096-byte READ limit for OpenSSH and only
  // 31952 for a generic server, which changes how 64 KiB pipelined reads are
  // framed. Without it the fake server would exercise a different code path
  // than a real sshd.
  // ssh2 prepends "SSH-2.0-"; the bare ident is what makes the client treat
  // this server like OpenSSH.
  const server = new ssh2.Server({ hostKeys: [SSH_KEY.private], ident: 'OpenSSH_9.0' }, (client) => {
    state.clients.add(client)
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.password === 'e2e-pass') ctx.accept()
      else ctx.reject(['password'])
    })
    client.on('ready', () => {})
    client.on('session', (acceptSession) => {
      const session = acceptSession()
      session.on('pty', (accept) => accept?.())
      session.on('window-change', (accept) => accept?.())
      session.on('env', (accept) => accept?.())
      session.on('shell', (acceptShell) => {
        const stream = acceptShell()
        writeTo(stream, 'fake-shell:ready\r\n')
        stream.on('data', (chunk) => writeTo(stream, chunk))
      })
      session.on('exec', (acceptExec, rejectExec, info) => {
        const stream = acceptExec()
        handleExec(info?.command || '', stream)
      })
      session.on('sftp', (acceptSftp) => attachSftp(acceptSftp(), remote))
    })
    client.on('tcpip', (accept, reject, info) => {
      const channel = accept()
      const socket = net.connect({ host: String(info.destIP || '127.0.0.1'), port: Number(info.destPort) || 0 })
      socket.once('error', () => channel.destroy())
      socket.once('connect', () => {
        socket.pipe(channel)
        channel.pipe(socket)
      })
    })
    client.on('request', (accept, reject, name, info) => {
      if (name === 'tcpip-forward') {
        const srv = handleForwardIn(accept, info, client)
        if (srv) state.conns.add(srv)
      } else if (name === 'cancel-tcpip-forward') {
        try { accept?.() } catch { /* ignore */ }
      } else {
        try { accept?.() } catch { /* ignore */ }
      }
    })
    client.on('close', () => state.clients.delete(client))
  })

  const port = await netListen(server)
  return {
    port,
    state,
    host: { id: 'fake-host', name: 'fake', host: '127.0.0.1', port, username: 'e2e', auth: { kind: 'password', password: 'e2e-pass' }, os: 'linux' },
    async close() {
      for (const srv of state.conns) {
        try { srv.close() } catch { /* ignore */ }
      }
      for (const client of state.clients) {
        try { client.end() } catch { /* ignore */ }
      }
      await new Promise((done) => server.close(done))
    }
  }
}

// ── cases ──────────────────────────────────────────────────────────────────

async function withPool(server, root, fn) {
  const pool = new SSHPool({ knownHostsPath: join(root, 'known_hosts.json'), log: () => {} })
  try {
    return await fn(pool)
  } finally {
    try { pool.dispose() } catch { /* ignore */ }
  }
}

async function caseServerBasics(server) {
  return withPool(server, server.root, async (pool) => {
    const output = await pool.run(server.host, 'printf %s "$HOME"')
    if (String(output.stdout) !== server.state.remote.home) throw new Error(`unexpected HOME: ${JSON.stringify(output.stdout)}`)
    const uname = await pool.exec(server.host, 'uname -s')
    if (!/Linux/u.test(String(uname.stdout))) throw new Error(`unexpected uname: ${JSON.stringify(uname.stdout)}`)
    return 'password auth + exec + $HOME probe over ssh2.Server'
  })
}

async function caseTerminalEcho(server) {
  return withPool(server, server.root, async (pool) => {
    const terminals = new TerminalManager({ pool, autoReap: false })
    const opened = await terminals.open(server.host, { cols: 80, rows: 24 })
    try {
      const text = Buffer.from('echo hello-fake-e2e\n', 'utf8').toString('base64')
      terminals.input(opened.id, text)
      let cursor = opened.cursor
      let output = ''
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const read = await terminals.read(opened.id, { cursor, waitMs: 250 })
        cursor = read.cursor ?? cursor
        const chunks = Array.isArray(read.data) ? read.data : read.data ? [read.data] : []
        output += chunks.map((chunk) => Buffer.from(String(chunk || ''), 'base64').toString('utf8')).join('')
        if (output.includes('hello-fake-e2e')) break
      }
      if (!output.includes('hello-fake-e2e')) throw new Error('terminal never echoed the typed command')
      terminals.resize(opened.id, 100, 30)
      return 'PTY echo round-trip + resize + clean close'
    } finally {
      terminals.close(opened.id)
      terminals.dispose?.()
    }
  })
}

async function caseFilePreviewSave(server) {
  const remote = server.state.remote
  const localRoot = await mkdtemp(join(tmpdir(), 'dsh-e2e-editor-'))
  const remotePath = '/tmp/fake/notes/draft.txt'
  try {
    return await withPool(server, server.root, async (pool) => {
      const store = { root: localRoot, settings: { localEditor: 'fake-editor' }, host: () => null }
      const targets = {
        kind: () => 'ssh',
        ssh: pool,
        async exec(host, command) {
          const text = String(command || '')
          if (/^uname -s/u.test(text)) return { stdout: 'Linux\n', stderr: '', code: 0 }
          const move = text.match(/^mv -f '([^']+)' '([^']+)'/u)
          if (move) {
            const data = remote.read(move[1])
            remote.remove(move[1])
            remote.put(move[2], data || Buffer.alloc(0))
            return { stdout: '', stderr: '', code: 0 }
          }
          return { stdout: '', stderr: '', code: 0 }
        }
      }
      const editor = new EditorManager({
        store,
        targets,
        ssh: pool,
        spawn: () => ({ on() {}, unref() {} }),
        spawnSync: () => ({ status: 0 }),
        platform: 'linux'
      })
      try {
        const opened = await editor.openLocal(server.host, remotePath)
        if (!opened.editId) throw new Error('openLocal returned no editId')
        const preview = await readFile(opened.localPath, 'utf8')
        if (!preview.includes('hello from the fake remote')) throw new Error('preview did not download the remote bytes')
        if ((remote.read(remotePath) || Buffer.alloc(0)).toString() !== preview) throw new Error('preview bytes differ from the remote file')

        // Remote changes underneath the editor; a local edit is pending too.
        remote.touch(remotePath, 'remote changed while editing\n')
        await writeFile(opened.localPath, 'local edited copy\n')

        let conflict = null
        try {
          await editor.upload(opened.editId)
        } catch (error) {
          conflict = error
        }
        if (!conflict || conflict.code !== 'file-remote-changed') {
          throw new Error(`expected file-remote-changed, got ${conflict ? `${conflict.code}: ${conflict.message}` : 'success'}`)
        }
        if (!conflict.localSha256 || conflict.remoteSha256 === conflict.localSha256) {
          throw new Error('conflict payload is missing the local/remote digests')
        }

        const forced = await editor.upload(opened.editId, true)
        if (!forced || !['clean', 'saved'].includes(forced.state)) throw new Error(`force upload did not report a saved state: ${JSON.stringify(forced)}`)
        const landed = (remote.read(remotePath) || Buffer.alloc(0)).toString()
        if (landed !== 'local edited copy\n') throw new Error(`force upload wrote ${JSON.stringify(landed)}`)
        await editor.stop(opened.editId)
        return 'preview download + file-remote-changed conflict + forced save'
      } finally {
        await editor.dispose?.()
      }
    })
  } finally {
    await rm(localRoot, { recursive: true, force: true }).catch(() => {})
  }
}

function startEchoServer() {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(chunk))
  })
  return netListen(server).then((port) => ({ server, port }))
}

async function caseForwardLocal(server) {
  const { server: echo, port: echoPort } = await startEchoServer()
  return withPool(server, server.root, async (pool) => {
    const forwards = new ForwarderPool({ pool })
    try {
      const rule = { id: 'fwd-l', direction: 'local', localPort: 0, remoteHost: '127.0.0.1', remotePort: echoPort }
      const row = await forwards.start(server.host, rule)
      if (row.state !== 'listening' || !row.boundPort) throw new Error(`-L did not start: ${JSON.stringify(row)}`)
      const reply = await new Promise((done, fail) => {
        const socket = net.connect({ host: '127.0.0.1', port: row.boundPort })
        const timer = setTimeout(() => { socket.destroy(); fail(new Error('-L round-trip timed out')) }, 5000)
        let received = ''
        socket.on('connect', () => socket.write('ping-through-L\n'))
        socket.on('data', (chunk) => {
          received += chunk.toString()
          if (received.includes('ping-through-L')) {
            clearTimeout(timer)
            socket.destroy()
            done(received)
          }
        })
        socket.on('error', (error) => { clearTimeout(timer); fail(error) })
      })
      if (!reply.includes('ping-through-L')) throw new Error(`-L echo mismatch: ${reply}`)
      await forwards.stop(server.host, rule.id)
      return 'local listener -> direct-tcpip -> fake remote echo -> back'
    } finally {
      try { forwards.dispose?.() } catch { /* ignore */ }
    }
  }).finally(() => echo.close())
}

async function freePort() {
  const probe = net.createServer()
  const port = await netListen(probe)
  await new Promise((done) => probe.close(done))
  return port
}

async function caseForwardRemote(server) {
  const { server: echo, port: echoPort } = await startEchoServer()
  const remotePort = await freePort()
  return withPool(server, server.root, async (pool) => {
    const forwards = new ForwarderPool({ pool })
    try {
      const rule = { id: 'fwd-r', direction: 'remote', localPort: echoPort, remotePort }
      const row = await forwards.start(server.host, rule)
      if (row.state !== 'listening' || !row.boundPort) throw new Error(`-R did not start: ${JSON.stringify(row)}`)
      const reply = await new Promise((done, fail) => {
        const socket = net.connect({ host: '127.0.0.1', port: remotePort })
        const timer = setTimeout(() => { socket.destroy(); fail(new Error('-R round-trip timed out')) }, 5000)
        let received = ''
        socket.on('connect', () => socket.write('ping-through-R\n'))
        socket.on('data', (chunk) => {
          received += chunk.toString()
          if (received.includes('ping-through-R')) {
            clearTimeout(timer)
            socket.destroy()
            done(received)
          }
        })
        socket.on('error', (error) => { clearTimeout(timer); fail(error) })
      })
      if (!reply.includes('ping-through-R')) throw new Error(`-R echo mismatch: ${reply}`)
      await forwards.stop(server.host, rule.id)
      return 'fake remote listener -> forwarded channel -> local echo -> back'
    } finally {
      try { forwards.dispose?.() } catch { /* ignore */ }
    }
  }).finally(() => echo.close())
}

function envelope(sessionId, generation, seq, type, payload = {}) {
  return createEnvelope({ sessionId, generation, seq, type, payload })
}

function lineOf(envelopeValue) {
  return `${encodeEnvelope(envelopeValue)}\n`
}

async function caseBridgeFeedOrder() {
  const sessionId = 'sess-feed-order'
  const channel = new FollowChannel({ sessionId })
  channel.open({ generation: 1, baseSeq: 0 })
  const frames = [1, 2, 3, 4, 5].map((seq) => envelope(sessionId, 1, seq, 'turn/event', { index: seq }))
  const text = frames.map(lineOf).join('')
  const cuts = [1, 7, 19, 40, text.length]
  let start = 0
  const events = []
  for (const end of cuts) {
    const result = channel.feed(Buffer.from(text.slice(start, end)))
    events.push(...result.events)
    if (result.gap || result.dropped.length > 0) throw new Error(`clean feed reported gap/drop: ${JSON.stringify(result)}`)
    start = end
  }
  const seqs = events.map((item) => item.seq)
  if (JSON.stringify(seqs) !== JSON.stringify([1, 2, 3, 4, 5])) throw new Error(`order/duplicates broken: ${seqs}`)
  channel.close()
  return '5 events fed in 5 split chunks stay ordered and unique'
}

async function caseBridgeGapReconnect() {
  const sessionId = 'sess-gap'
  const channel = new FollowChannel({ sessionId })
  channel.open({ generation: 1, baseSeq: 0 })
  channel.feed(lineOf(envelope(sessionId, 1, 1, 'turn/event', { n: 1 })))
  channel.feed(lineOf(envelope(sessionId, 1, 2, 'turn/event', { n: 2 })))
  // seq 3-4 never rendered (a lost tail); forwarding seq 5 must be reported as
  // a gap, not silently projected.
  const gapResult = channel.feed(lineOf(envelope(sessionId, 1, 5, 'turn/event', { n: 5 })))
  if (!gapResult.gap || gapResult.gap.from !== 3 || gapResult.gap.to !== 4) {
    throw new Error(`gap not reported: ${JSON.stringify(gapResult.gap)}`)
  }
  if (gapResult.events.length !== 0) throw new Error('gap frame was emitted')
  const resync = channel.resyncFrom(5)
  if (resync.from !== 5) throw new Error(`resync did not target 5: ${JSON.stringify(resync)}`)
  const after = channel.feed(lineOf(envelope(sessionId, 1, 5, 'turn/event', { n: 5 })))
  const tail = channel.feed(lineOf(envelope(sessionId, 1, 6, 'turn/event', { n: 6 })))
  if (after.events.length !== 1 || tail.events[0]?.seq !== 6) throw new Error('replay after resync did not continue')
  channel.close()
  return 'gap 3-4 reported + resync 5 + replay 5/6 with no duplicate'
}

async function caseBridgeForceKill() {
  const sessionId = 'sess-kill'
  const channel = new FollowChannel({ sessionId })
  channel.open({ generation: 1, baseSeq: 0 })
  channel.feed(lineOf(envelope(sessionId, 1, 1, 'turn/event', { n: 1 })))
  channel.feed(lineOf(envelope(sessionId, 1, 2, 'turn/event', { n: 2 })))
  const meta = buildMeta({ generation: 2, baseSeq: 2, lastSeq: 2, sessionId })
  if (!parseMeta(meta)) throw new Error('rotate meta failed to parse')
  const rotated = channel.rotate(meta)
  if (rotated.generation !== 2 || rotated.fromSeq !== 3) throw new Error(`rotate landed at ${JSON.stringify(rotated)}`)
  const result = channel.feed(lineOf(envelope(sessionId, 2, 3, 'turn/event', { n: 3 })))
  if (result.events.length !== 1 || result.events[0].seq !== 3) throw new Error('new generation did not continue at seq 3')
  let backwards = null
  try {
    channel.rotate(buildMeta({ generation: 1, baseSeq: 0, lastSeq: 0, sessionId }))
  } catch (error) {
    backwards = error
  }
  if (!backwards || backwards.code !== 'bridge/generation') throw new Error('backwards generation was accepted')
  channel.close()
  return 'runner kill -> generation 2 adopted at seq 3; backwards generation rejected'
}

async function caseBridgeTransportBlip() {
  const sessionId = 'sess-blip'
  let clock = 1_000_000
  const channel = new FollowChannel({ sessionId, now: () => clock, staleMs: 60_000 })
  channel.open({ generation: 1, baseSeq: 0 })
  channel.feed(lineOf(envelope(sessionId, 1, 1, 'turn/event', { n: 1 })))
  clock += 29_000
  if (channel.checkLiveness(clock) === 'disconnected') throw new Error('29s silence was treated as a drop')
  clock += 32_000 // 61s > staleMs (60s), i.e. a 30s+ transport blip
  if (channel.checkLiveness(clock) !== 'disconnected') throw new Error('stale channel was not reported as disconnected')
  const snapshot = channel.snapshot()
  if (snapshot.status !== 'reconnecting') throw new Error(`status after blip: ${snapshot.status}`)
  if (snapshot.terminal) throw new Error('a transport blip must not end the turn')
  clock += channel.backoffMs()
  if (!channel.reconnectDue(clock)) throw new Error('reconnect was not due after backoff')
  const reconnected = channel.onReconnect(clock)
  if (reconnected.fromSeq !== 2) throw new Error(`reconnect resumed at ${reconnected.fromSeq}`)
  const result = channel.feed(lineOf(envelope(sessionId, 1, 2, 'turn/event', { n: 2 })))
  if (result.events.length !== 1 || result.events[0].seq !== 2) throw new Error('event after reconnect was lost')
  channel.close()
  return '31s silence -> reconnecting (turn alive) -> reconnect at seq 2 -> event projected'
}

// ── 0.6.0 transfer stack (W6-4) ─────────────────────────────────────────────

function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Deterministic bytes, so a mismatch is always the transfer's fault. */
function patternOf(size, seed = 7) {
  const buffer = Buffer.alloc(size)
  for (let index = 0; index < size; index += 1) buffer[index] = (index * 31 + seed) & 0xff
  return buffer
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

/** Byte-level compare with a readable diff: lengths, sha256, first mismatch. */
function assertBytes(actual, expected, label) {
  const value = Buffer.isBuffer(actual) ? actual : Buffer.from(actual || '')
  if (value.length === expected.length && value.equals(expected)) return
  let first = -1
  const span = Math.min(value.length, expected.length)
  for (let index = 0; index < span; index += 1) {
    if (value[index] !== expected[index]) {
      first = index
      break
    }
  }
  throw new Error(
    `${label}: expected ${expected.length} bytes (sha256 ${sha256Of(expected)}), `
    + `got ${value.length} bytes (sha256 ${sha256Of(value)}), first difference at byte ${first}`
  )
}

function remoteFilesUnder(remote, dir) {
  const prefix = `${dir}/`
  const rows = []
  for (const [name, entry] of remote.files) {
    if (name.startsWith(prefix)) rows.push({ name, data: entry.data })
  }
  return rows
}

function clearRemoteDir(remote, dir) {
  const prefix = `${dir}/`
  for (const name of [...remote.files.keys()]) {
    if (name.startsWith(prefix)) remote.files.delete(name)
  }
  for (const name of [...remote.dirs]) {
    if (name === dir || name.startsWith(prefix)) remote.dirs.delete(name)
  }
}

async function waitForCondition(predicate, { label = 'condition', timeoutMs = 5000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((done) => setTimeout(done, stepMs))
  }
}

/** Wait until a size stops changing for 100ms (a cancelled stream quiesced). */
async function waitForStableSize(sizeOf, { label = 'size to settle', timeoutMs = 5000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = -1
  let stableSince = Date.now()
  while (Date.now() < deadline) {
    const size = sizeOf()
    if (size !== last) {
      last = size
      stableSince = Date.now()
    } else if (Date.now() - stableSince >= 100) {
      return size
    }
    await new Promise((done) => setTimeout(done, stepMs))
  }
  throw new Error(`timed out waiting for ${label} (last size ${last})`)
}

/**
 * The plugin's real transfer wiring: SFTP through the shared pool and the
 * target's shell for the atomic `mv -f` commit. The fake sshd answers both, so
 * `lib/transfer.js` runs unmodified from plan to commit.
 */
async function withTransfer(server, fn) {
  return withPool(server, server.root, async (pool) => {
    const targets = {
      kind: () => 'ssh',
      ssh: pool,
      exec: (host, command, options) => pool.exec(host, command, options)
    }
    const manager = new TransferManager({ ssh: pool, targets, log: () => {} })
    try {
      return await fn(manager)
    } finally {
      try { manager.dispose() } catch { /* ignore */ }
    }
  })
}

async function caseTransferUploadFresh(server) {
  const remote = server.state.remote
  const remoteDir = '/tmp/fake/transfer/up-fresh'
  const localRoot = await mkdtemp(join(tmpdir(), 'dsh-e2e-transfer-up-'))
  const localPath = join(localRoot, 'fresh.bin')
  const content = patternOf(64 * 1024, 3)
  await writeFile(localPath, content)
  try {
    return await withTransfer(server, async (manager) => {
      const progress = []
      manager.onProgress = (snapshot) => progress.push(snapshot)
      const created = await manager.enqueueUpload({
        host: server.host,
        hostId: server.host.id,
        localPaths: [localPath],
        remoteDir
      })
      const final = await manager.whenSettled(created.id)
      assertEqual(final.state, 'done', 'final state')
      assertEqual(final.files.total, 1, 'files.total')
      assertEqual(final.files.done, 1, 'files.done')
      assertEqual(final.progress.totalBytes, content.length, 'progress.totalBytes')
      assertEqual(final.progress.transferredBytes, content.length, 'progress.transferredBytes')
      const landed = remoteFilesUnder(remote, remoteDir)
      assertEqual(landed.length, 1, `remote files under ${remoteDir} (a .part must not be left behind)`)
      assertEqual(landed[0].name, `${remoteDir}/fresh.bin`, 'committed remote file name')
      assertBytes(landed[0].data, content, 'committed remote bytes')
      if (progress.length === 0) throw new Error('no progress snapshots were emitted while streaming')
      return `64KiB upload over real SFTP: sha256 ${sha256Of(content).slice(0, 16)}…, `
        + `transferredBytes ${final.progress.transferredBytes}/${content.length}, 1 remote file, no .part residue`
    })
  } finally {
    clearRemoteDir(remote, remoteDir)
    await rm(localRoot, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseTransferUploadResumeAppends(server) {
  const remote = server.state.remote
  const remoteDir = '/tmp/fake/transfer/up-resume'
  const localRoot = await mkdtemp(join(tmpdir(), 'dsh-e2e-transfer-resume-'))
  const localPath = join(localRoot, 'resume.bin')
  const content = patternOf(48 * 1024, 11)
  const prefixBytes = 12_345
  await writeFile(localPath, content)
  const stats = await statFile(localPath)
  // The exact key the manager plans with: absolute source path + size + mtime.
  const resumeKey = transferResumeKey(resolve(localPath), stats.size, stats.mtimeMs)
  const partPath = `${remoteDir}/resume.bin${TRANSFER_PART_TAG}${resumeKey}`
  remote.put(partPath, content.subarray(0, prefixBytes))
  remote.opens.length = 0
  remote.writes.length = 0
  try {
    return await withTransfer(server, async (manager) => {
      const progress = []
      manager.onProgress = (snapshot) => progress.push(snapshot)
      const created = await manager.enqueueUpload({
        host: server.host,
        hostId: server.host.id,
        localPaths: [localPath],
        remoteDir
      })
      assertEqual(
        manager.tasks.get(created.id).items[0].partPath,
        partPath,
        'planned .part path (deterministic resume key)'
      )
      const final = await manager.whenSettled(created.id)
      assertEqual(final.state, 'done', 'final state')
      assertEqual(final.progress.transferredBytes, content.length, 'progress.transferredBytes')
      assertEqual(
        progress[0]?.progress?.transferredBytes,
        prefixBytes,
        'first progress snapshot starts at the existing .part size'
      )
      // 0.7.0 checks the reusable prefix first (a READ open), then opens the
      // same .part for the append write. Look for the write handle itself.
      const open = remote.opens.find((row) => row.path === partPath && row.append === true)
      assertEqual(open?.append, true, 'the resumed .part handle was opened with SSH_FXF_APPEND')
      const resumedWrites = remote.writes.filter((row) => row.path === partPath)
      if (resumedWrites.length === 0) {
        throw new Error('no WRITE ever landed on the resumed .part')
      }
      if (resumedWrites.some((row) => row.landedAt < prefixBytes)) {
        const bad = resumedWrites.find((row) => row.landedAt < prefixBytes)
        throw new Error(
          `a resumed WRITE landed at byte ${bad.landedAt}, before the ${prefixBytes}B already in the .part `
          + `(request offset ${bad.offset}, append=${bad.append})`
        )
      }
      const landed = remoteFilesUnder(remote, remoteDir)
      assertEqual(landed.length, 1, `remote files under ${remoteDir} (a .part must not be left behind)`)
      assertEqual(landed[0].name, `${remoteDir}/resume.bin`, 'committed remote file name')
      assertBytes(landed[0].data, content, 'committed remote bytes after append')
      assertEqual(remote.read(partPath), null, 'the .part was moved into place, not copied')
      return `resumed a ${prefixBytes}B .part: APPEND wrote the remaining ${content.length - prefixBytes}B, `
        + `final ${landed[0].data.length}B sha256 ${sha256Of(landed[0].data).slice(0, 16)}…, no .part residue`
    })
  } finally {
    clearRemoteDir(remote, remoteDir)
    await rm(localRoot, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseTransferDownloadResume(server) {
  const remote = server.state.remote
  const remoteDir = '/tmp/fake/transfer/down-resume'
  const remotePath = `${remoteDir}/download.bin`
  const content = patternOf(40 * 1024, 23)
  const prefixBytes = 10_000
  remote.put(remotePath, content)
  const localRoot = await mkdtemp(join(tmpdir(), 'dsh-e2e-transfer-down-'))
  const targetPath = join(localRoot, 'download.bin')
  // A download has no source mtime to trust: identity + size are the key.
  const resumeKey = transferResumeKey(`${server.host.id}|${remotePath}`, content.length)
  const partPath = join(localRoot, `download.bin${TRANSFER_PART_TAG}${resumeKey}`)
  await writeFile(partPath, content.subarray(0, prefixBytes))
  remote.reads.length = 0
  try {
    return await withTransfer(server, async (manager) => {
      const progress = []
      manager.onProgress = (snapshot) => progress.push(snapshot)
      const created = await manager.enqueueDownload({
        host: server.host,
        hostId: server.host.id,
        remotePaths: [remotePath],
        localDir: localRoot
      })
      assertEqual(manager.tasks.get(created.id).items[0].partPath, partPath, 'planned local .part path')
      const final = await manager.whenSettled(created.id)
      assertEqual(final.state, 'done', 'final state')
      assertEqual(final.progress.transferredBytes, content.length, 'progress.transferredBytes')
      assertEqual(
        progress[0]?.progress?.transferredBytes,
        prefixBytes,
        'first progress snapshot starts at the local .part size'
      )
      const reads = remote.reads.filter((row) => row.path === remotePath)
      assertEqual(reads[0]?.offset, 0, 'the prefix verification read started at offset 0')
      const resumedRead = reads.find((row) => row.offset === prefixBytes)
      assertEqual(resumedRead?.offset, prefixBytes, 'the SFTP transfer read started at the resume offset')
      assertBytes(await readFile(targetPath), content, 'downloaded local bytes')
      const left = await readdir(localRoot)
      assertEqual(left.join(','), 'download.bin', 'local folder after commit (.part renamed, not left behind)')
      return `resumed a local ${prefixBytes}B .part: SFTP READ started at offset ${resumedRead.offset}, `
        + `final ${content.length}B sha256 ${sha256Of(content).slice(0, 16)}…, no .part residue`
    })
  } finally {
    clearRemoteDir(remote, remoteDir)
    await rm(localRoot, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseTransferCancelAndRetry(server) {
  const remote = server.state.remote
  const remoteDir = '/tmp/fake/transfer/cancel-retry'
  const localRoot = await mkdtemp(join(tmpdir(), 'dsh-e2e-transfer-cancel-'))
  const localPath = join(localRoot, 'cancel.bin')
  const content = patternOf(2 * 1024 * 1024, 41)
  await writeFile(localPath, content)
  // The fake sshd acks each WRITE slowly, so the task is provably still in
  // flight when the cancel lands (a loopback transfer of 2MiB is otherwise
  // over before a test can click anything).
  remote.writeDelayMs = 12
  try {
    return await withTransfer(server, async (manager) => {
      const created = await manager.enqueueUpload({
        host: server.host,
        hostId: server.host.id,
        localPaths: [localPath],
        remoteDir
      })
      const partPath = manager.tasks.get(created.id).items[0].partPath
      // Cancel only after a real prefix landed, so "the .part is kept" has
      // something to keep and the retry has bytes to resume from.
      await waitForCondition(
        () => (remote.read(partPath) || Buffer.alloc(0)).length >= 4 * 64 * 1024,
        { label: 'the first chunks of the upload to reach the remote .part' }
      )
      const cancelled = manager.cancel(created.id)
      assertEqual(cancelled.state, 'cancelled', 'state right after cancel')
      await manager.whenSettled(created.id)
      // At most one WRITE can still be in its delayed ack; wait until it
      // quiesces so the retry's resume offset is a stable prefix.
      const cancelledSize = await waitForStableSize(
        () => (remote.read(partPath) || Buffer.alloc(0)).length,
        { label: 'the cancelled .part to stop growing' }
      )
      const partBefore = remote.read(partPath) || Buffer.alloc(0)
      if (cancelledSize <= 0 || cancelledSize >= content.length) {
        throw new Error(
          `cancelled .part has ${cancelledSize} of ${content.length} bytes; `
          + 'expected a non-empty prefix for the retry to resume'
        )
      }
      assertBytes(partBefore, content.subarray(0, partBefore.length), 'the kept .part is a prefix of the source')
      remote.writeDelayMs = 0
      const retried = await manager.retry(created.id)
      if (!retried || retried.id === created.id) {
        throw new Error(`retry did not create a new task: ${JSON.stringify(retried)}`)
      }
      assertEqual(manager.tasks.get(retried.id).items[0].partPath, partPath, 'the retry resumed the same .part')
      const final = await manager.whenSettled(retried.id)
      assertEqual(final.state, 'done', 'retried task final state')
      assertEqual(final.progress.transferredBytes, content.length, 'retried progress.transferredBytes')
      const landed = remoteFilesUnder(remote, remoteDir)
      assertEqual(landed.length, 1, `remote files under ${remoteDir} (a .part must not be left behind)`)
      assertEqual(landed[0].name, `${remoteDir}/cancel.bin`, 'committed remote file name after retry')
      assertBytes(landed[0].data, content, 'committed remote bytes after retry')
      return `cancelled mid-flight at ${partBefore.length}B/${content.length}B (state ${cancelled.state}, .part kept); `
        + `retry resumed from ${partBefore.length}B and committed ${landed[0].data.length}B `
        + `sha256 ${sha256Of(landed[0].data).slice(0, 16)}…, no .part residue`
    })
  } finally {
    remote.writeDelayMs = 0
    clearRemoteDir(remote, remoteDir)
    await rm(localRoot, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * The fake server's own APPEND semantics, proven directly: a low-level WRITE at
 * offset 0 on an `a` handle must land at EOF (OpenSSH O_APPEND), while the same
 * WRITE on an `r+` handle must overwrite byte 0. Without this probe the manager
 * cases would still pass on a server that honours the request offset, because
 * ssh2's WriteStream fstats an `a` handle and continues at the current size.
 */
async function caseTransferAppendSemantics(server) {
  const remote = server.state.remote
  const dir = '/tmp/fake/transfer/append-probe'
  const path = `${dir}/probe.bin`
  const base = Buffer.from('0123456789abcdef', 'utf8')
  const tail = Buffer.from('-TAIL', 'utf8')
  remote.put(path, base)
  remote.writes.length = 0
  try {
    return await withPool(server, server.root, async (pool) => {
      const client = await pool.client(server.host)
      const sftp = await new Promise((resolvePromise, reject) => {
        client.sftp((error, value) => (error ? reject(error) : resolvePromise(value)))
      })
      const call = (method, ...args) => new Promise((resolvePromise, reject) => {
        sftp[method](...args, (error, value) => (error ? reject(error) : resolvePromise(value)))
      })
      try {
        const appendHandle = await call('open', path, 'a')
        try {
          // Offset 0 on purpose: O_APPEND must ignore it.
          await call('write', appendHandle, tail, 0, tail.length, 0)
        } finally {
          await call('close', appendHandle).catch(() => {})
        }
        assertBytes(remote.read(path), Buffer.concat([base, tail]), 'APPEND handle ignored the request offset')
        const appendWrite = remote.writes[0]
        assertEqual(appendWrite?.append, true, 'the probe handle is an APPEND handle')
        assertEqual(appendWrite?.offset, 0, 'APPEND probe WRITE requested offset 0')
        assertEqual(appendWrite?.landedAt, base.length, 'APPEND probe WRITE landed at EOF')
        const plainHandle = await call('open', path, 'r+')
        try {
          await call('write', plainHandle, Buffer.from('XY'), 0, 2, 0)
        } finally {
          await call('close', plainHandle).catch(() => {})
        }
        assertBytes(
          remote.read(path),
          Buffer.concat([Buffer.from('XY'), base.subarray(2), tail]),
          'a non-append handle still writes at the request offset'
        )
        const plainWrite = remote.writes[1]
        assertEqual(plainWrite?.landedAt, 0, 'plain r+ probe WRITE landed at request offset 0')
        return `APPEND handle: requested offset ${appendWrite.offset} -> landed at ${appendWrite.landedAt} (EOF, ${base.length}); `
          + `r+ handle: requested offset ${plainWrite.offset} -> landed at ${plainWrite.landedAt} (OpenSSH O_APPEND simulated)`
      } finally {
        try { sftp.end() } catch { /* ignore */ }
      }
    })
  } finally {
    clearRemoteDir(remote, dir)
  }
}

async function caseTransferConflictSkip(server) {
  const remote = server.state.remote
  const remoteDir = '/tmp/fake/transfer/conflict-skip'
  const remotePath = `${remoteDir}/keep.bin`
  const existing = Buffer.from('do not replace me\n')
  remote.put(remotePath, existing)
  const localRoot = await mkdtemp(join(tmpdir(), 'dsh-e2e-transfer-skip-'))
  const localPath = join(localRoot, 'keep.bin')
  const content = patternOf(8 * 1024, 5)
  await writeFile(localPath, content)
  remote.opens.length = 0
  try {
    return await withTransfer(server, async (manager) => {
      const created = await manager.enqueueUpload({
        host: server.host,
        hostId: server.host.id,
        localPaths: [localPath],
        remoteDir,
        conflict: 'skip'
      })
      const record = manager.tasks.get(created.id)
      assertEqual(record.items[0].skipped, true, 'the plan marked the item skipped (real SFTP exists probe)')
      assertEqual(record.items[0].targetPath, remotePath, 'the existing target path was kept')
      const final = await manager.whenSettled(created.id)
      assertEqual(final.state, 'done', 'final state')
      assertEqual(final.files.done, 1, 'files.done')
      assertEqual(final.progress.transferredBytes, content.length, 'skipped bytes count as done')
      assertBytes(remote.read(remotePath), existing, 'the existing remote target was not overwritten')
      assertEqual(remote.opens.length, 0, 'a skipped upload never opened a .part for writing')
      const landed = remoteFilesUnder(remote, remoteDir)
      assertEqual(landed.length, 1, 'no extra file appeared next to the target')
      const strict = await verifyStrictTransferCommit(server, manager, remoteDir)
      return `conflict 'skip': existing ${existing.length}B target untouched, 0 SFTP opens, `
        + `transferredBytes ${final.progress.transferredBytes}/${content.length}; ${strict}`
    })
  } finally {
    clearRemoteDir(remote, remoteDir)
    await rm(localRoot, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Adversarial checks for the fake shell the commit phase depends on. The
 * transfer's conflict-skip path never reaches a no-clobber move itself, so
 * exercise the strict semantics directly against the same in-memory remote.
 */
async function verifyStrictTransferCommit(server, manager, remoteDir) {
  const remote = server.state.remote
  const existingPath = `${remoteDir}/keep.bin`
  const existing = Buffer.from(remote.read(existingPath))
  const blockedPart = `${remoteDir}/blocked.part`
  const blockedBytes = Buffer.from('must not replace the target\n')
  remote.put(blockedPart, blockedBytes)

  let rejected = null
  try {
    await manager.remote.moveIntoPlace(server.host, blockedPart, existingPath, { noClobber: true })
  } catch (error) {
    rejected = error
  }
  assertEqual(rejected?.code, 'transfer-target-changed', 'exclusive move into an existing target is rejected')
  assertBytes(remote.read(existingPath), existing, 'rejected exclusive move left the target untouched')
  assertBytes(remote.read(blockedPart), blockedBytes, 'rejected exclusive move left its source untouched')

  const freePart = `${remoteDir}/free.part`
  const freeBytes = Buffer.from('free target\n')
  remote.put(freePart, freeBytes)
  const answers = await manager.remote.moveIntoPlaceMany(server.host, [
    { from: freePart, to: `${remoteDir}/free.bin`, noClobber: true },
    { from: blockedPart, to: existingPath, noClobber: true }
  ])
  assertEqual(answers?.get(freePart), true, 'batch answer Y for the free target')
  assertEqual(answers?.get(blockedPart), false, 'batch answer N for the occupied target')
  assertBytes(remote.read(`${remoteDir}/free.bin`), freeBytes, 'batch moved the free target')
  assertEqual(remote.read(freePart), null, 'batch removed the free source part')
  assertBytes(remote.read(existingPath), existing, 'batch left the occupied target untouched')
  assertBytes(remote.read(blockedPart), blockedBytes, 'batch left the rejected source untouched')

  // A retry whose part and target are already the same inode: `ln` fails
  // because the name exists, `[ part -ef target ]` succeeds, and only the
  // temp name is removed. This is the Y path that makes a lost response safe.
  const retryPart = `${remoteDir}/retry.part`
  const retryTarget = `${remoteDir}/retry.bin`
  const retryBytes = Buffer.from('already linked by the previous attempt\n')
  remote.put(retryPart, retryBytes)
  remote.link(retryPart, retryTarget)
  await manager.remote.moveIntoPlace(server.host, retryPart, retryTarget, { noClobber: true })
  assertBytes(remote.read(retryTarget), retryBytes, 'same-inode retry kept the target')
  assertEqual(remote.read(retryPart), null, 'same-inode retry removed only the temp name')

  // C: the link landed but `rm` failed. The manager must accept it as committed
  // and leave the target intact; the temp name is post-commit cleanup debt.
  const cleanupPart = `${remoteDir}/cleanup.part`
  const cleanupTarget = `${remoteDir}/cleanup.bin`
  const cleanupBytes = Buffer.from('landed while the temp name stayed busy\n')
  remote.put(cleanupPart, cleanupBytes)
  remote.removeBlocked.add(cleanupPart)
  try {
    await manager.remote.moveIntoPlace(server.host, cleanupPart, cleanupTarget, { noClobber: true })
  } finally {
    remote.removeBlocked.delete(cleanupPart)
  }
  assertBytes(remote.read(cleanupTarget), cleanupBytes, 'C landed the target')
  assertBytes(remote.read(cleanupPart), cleanupBytes, 'C left the temp name for later cleanup')
  assertEqual(remote.remove(cleanupPart), true, 'the leftover temp name is removable later')
  assertBytes(remote.read(cleanupTarget), cleanupBytes, 'removing the temp name kept the target')

  // A path containing an apostrophe and shell-looking text is one literal
  // filename after POSIX quoting, never a second command.
  const oddStem = "odd'name; printf PWNED"
  const oddPart = `${remoteDir}/${oddStem}.part`
  const oddTarget = `${remoteDir}/${oddStem}.bin`
  const oddBytes = Buffer.from('quoted literal\n')
  remote.put(oddPart, oddBytes)
  await manager.remote.moveIntoPlace(server.host, oddPart, oddTarget, { noClobber: true })
  assertBytes(remote.read(oddTarget), oddBytes, 'apostrophe and semicolon stay inside one filename')
  assertEqual(remote.read(oddPart), null, 'quoted literal source removed')

  // `mv -f` is still the overwrite path.
  await manager.remote.moveIntoPlace(server.host, blockedPart, existingPath, { noClobber: false })
  assertBytes(remote.read(existingPath), blockedBytes, 'mv -f still replaces the target')
  assertEqual(remote.read(blockedPart), null, 'mv -f removed its source')

  const trailing = await manager.targets.exec(
    server.host,
    `mv -f '${remoteDir}/free.bin' '${remoteDir}/injected.bin'; printf PWNED`
  )
  assertEqual(trailing?.code, 127, 'a trailing shell command is rejected')
  assertEqual(String(trailing?.stdout || ''), '', 'rejected command prints no success output')
  assertEqual(remote.read(`${remoteDir}/injected.bin`), null, 'rejected command changed no file')

  const unknown = await manager.targets.exec(server.host, "printf 'ok\\n'")
  assertEqual(unknown?.code, 127, 'unknown shell commands fail instead of faking success')
  assertEqual(String(unknown?.stdout || ''), '', 'unknown shell commands print no ok')
  return 'strict no-clobber, Y/C/N and shell quoting verified'
}

// ── main ───────────────────────────────────────────────────────────────────

const cases = [
  ['server-basics', caseServerBasics],
  ['terminal-echo', caseTerminalEcho],
  ['file-preview-save', caseFilePreviewSave],
  ['forward-local', caseForwardLocal],
  ['forward-remote', caseForwardRemote],
  ['bridge-feed-order', caseBridgeFeedOrder],
  ['bridge-gap-reconnect', caseBridgeGapReconnect],
  ['bridge-force-kill', caseBridgeForceKill],
  ['bridge-transport-blip', caseBridgeTransportBlip],
  ['transfer-upload-fresh', caseTransferUploadFresh],
  ['transfer-upload-resume-appends', caseTransferUploadResumeAppends],
  ['transfer-download-resume', caseTransferDownloadResume],
  ['transfer-cancel-and-retry', caseTransferCancelAndRetry],
  ['transfer-append-semantics', caseTransferAppendSemantics],
  ['transfer-conflict-skip', caseTransferConflictSkip]
]

async function main() {
  const args = parseCli(process.argv.slice(2))
  if (args.has('list')) {
    for (const [name] of cases) console.log(name)
    for (const skipped of SKIPPED) console.log(`SKIP ${skipped.id}: ${skipped.reason}`)
    return 0
  }
  const selected = args.has('scenarios') ? listArg(args.get('scenarios')) : cases.map(([name]) => name)
  const known = new Map(cases)
  for (const name of selected) {
    if (!known.has(name)) throw new Error(`unknown scenario: ${name}`)
  }
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-').replace('T', '_').slice(0, 19)
  const outRoot = resolve(String(args.get('out') || join(repo, '..', 'analysis', 'e2e', `fake-ssh-${stamp}`)))
  const workRoot = await mkdtemp(join(tmpdir(), 'dsh-e2e-fake-'))
  const remote = createRemoteFs()
  const server = await startFakeServer({ remote })
  server.root = workRoot
  const results = []
  let failed = 0
  try {
    for (const name of selected) {
      const startedAt = Date.now()
      try {
        const detail = await known.get(name)(server)
        results.push({ name, ok: true, detail, elapsedMs: Date.now() - startedAt })
        console.log(`ok   ${name} (${Date.now() - startedAt}ms) ${detail}`)
      } catch (error) {
        failed += 1
        results.push({ name, ok: false, error: error?.stack || String(error), elapsedMs: Date.now() - startedAt })
        console.error(`FAIL ${name}: ${error?.stack || error}`)
      }
    }
  } finally {
    try { await server.close() } catch { /* ignore */ }
    if (!args.has('keep')) await rm(workRoot, { recursive: true, force: true }).catch(() => {})
  }
  const report = {
    stamp,
    kind: 'e2e-fake-ssh',
    hostKind: 'ssh2.Server on 127.0.0.1',
    results,
    skipped: SKIPPED,
    failed
  }
  await mkdir(join(repo, '..', 'analysis', 'e2e'), { recursive: true }).catch(() => {})
  await writeFile(join(repo, '..', 'analysis', 'e2e', 'fake-last.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8').catch(() => {})
  console.log(`\n${results.length - failed}/${results.length} scenarios passed; ${SKIPPED.length} documented skips`)
  for (const skipped of SKIPPED) console.log(`SKIP ${skipped.id}: ${skipped.reason}`)
  return failed === 0 ? 0 : 1
}

const exitCode = await main().catch((error) => {
  console.error(error?.stack || error)
  return 1
})
if (exitCode !== 0) process.exitCode = exitCode
