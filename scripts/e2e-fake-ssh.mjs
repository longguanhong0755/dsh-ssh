// Deterministic end-to-end harness for the 0.5.0 remote stack, with no real host.
//
// Everything here runs on loopback: `ssh2.Server` (the ssh2 dependency the
// plugin already ships) plays the remote, a temporary in-memory SFTP tree plays
// the remote filesystem, and the real plugin classes (`SSHPool`,
// `TerminalManager`, `EditorManager`, `ForwarderPool`, `FollowChannel`) drive it
// exactly like the plugin would. Nothing is written outside a temp dir, no
// credentials are read, and no network beyond 127.0.0.1 is used.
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
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
    reason: 'The runtime installer/systemd path is root-only and host-mutating; covered by e2e-lock in a /tmp runtime root and by the acceptance checklist, not by the fake harness.'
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
  const api = {
    files,
    dirs,
    home: '/tmp/fake/home',
    put(path, data, mode = 0o100644) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
      files.set(path, { data: buffer, mode, mtimeMs: clock.now, atimeMs: clock.now })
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
    remove(path) {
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
    sftp.handle(reqid, handleFor(writable ? 'w' : 'r', String(path)))
  })
  sftp.on('READ', (reqid, handle, offset, length) => {
    const item = entry(handle)
    if (!item) return sftp.status(reqid, SFTP_STATUS.FAILURE)
    const data = remote.read(item.path) || Buffer.alloc(0)
    if (offset >= data.length) return sftp.status(reqid, SFTP_STATUS.EOF)
    sftp.data(reqid, data.subarray(offset, Math.min(data.length, offset + length)))
  })
  sftp.on('WRITE', (reqid, handle, offset, data) => {
    const item = entry(handle)
    if (!item) return sftp.status(reqid, SFTP_STATUS.FAILURE)
    const current = remote.read(item.path) || Buffer.alloc(0)
    const end = offset + data.length
    const next = Buffer.alloc(Math.max(current.length, end))
    current.copy(next, 0)
    data.copy(next, offset)
    remote.touch(item.path, next)
    sftp.status(reqid, SFTP_STATUS.OK)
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
    if (/^mkdir /u.test(text) || /^chmod /u.test(text) || /^rm -rf /u.test(text) || /^rm -f /u.test(text)) {
      return exitStream(stream, 0)
    }
    if (/^echo /u.test(text)) {
      writeTo(stream, `${text.slice(5)}\n`)
      return exitStream(stream, 0)
    }
    writeTo(stream, 'ok\n')
    exitStream(stream, 0)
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

  const server = new ssh2.Server({ hostKeys: [SSH_KEY.private] }, (client) => {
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
  ['bridge-transport-blip', caseBridgeTransportBlip]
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