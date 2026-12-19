// Interactive terminals (spec D.2/D.3): one remote PTY per session, a read-only
// @xterm/headless shadow for snapshots (its automatic query replies are
// discarded, never sent to the SSH channel), and a bounded byte ring pulled by
// the client with a monotonic byte cursor. A cursor behind the ring gets
// `reset: {snapshot: <base64>, cursor}`; open/snapshot expose `{snapshot: {base64}}`.
// Output is pushed by the persistent PTY channel; TCP_NODELAY is set before the
// PTY opens, and resize goes through the channel's `setWindow`.
//
// Blips: a channel that closes without a remote exit keeps the session `live`
// with `reconnecting: true`, its ring and screen, and re-opens the PTY with the
// same geometry. Input is never cached across a blip: while reconnecting,
// `input()` rejects with `terminal-offline`, and a write that throws has an
// unknown outcome, so its bytes are neither retried nor replayed on the new
// shell. After `reconnectDelays.length` failed attempts the session is `dead`
// with `lost: true`. A remote exit, user close or dispose never retries.
//
// Retention: raw output is capped at 256 KiB per session; 8 live+dead sessions
// per device; a live session idle for 30 min becomes `closed` and keeps its
// snapshot for 5 min; a dead session stays until closed or 30 min idle. Logs
// record lifecycle events only, never terminal input or output.

import headless from '@xterm/headless'
import serializeAddon from '@xterm/addon-serialize'
import { errorText, randomId } from './util.js'
import { TerminalRecordStore, TERMINAL_RECORD_TTL_MS, TERMINAL_RECORDS_PER_HOST } from './terminal-store.js'
import {
  terminalIsTmuxId,
  terminalTmuxName,
  terminalTmuxProbeCommand,
  terminalTmuxNewSessionCommand,
  terminalTmuxAttachInput,
  terminalTmuxHasSessionCommand,
  terminalTmuxKillSessionCommand
} from './terminal-tmux.js'

const { Terminal } = headless
const { SerializeAddon } = serializeAddon

const TERMINAL_TERM = 'xterm-256color'
const TERMINAL_CODES = new Set(['terminal-offline', 'terminal-limit', 'terminal-closed'])

/** Defaults; `new TerminalManager({ limits })` may override any of them. */
export const TERMINAL_LIMITS = Object.freeze({
  maxPerHost: 8,
  idleMs: 30 * 60 * 1000,
  closedTtlMs: 5 * 60 * 1000,
  bufferBytes: 256 * 1024,
  readBytes: 64 * 1024,
  // One input batch = one request = one synchronous PTY write; equals the
  // client's backlog. 128 KiB base64 JSON (~171 KiB) fits the 1 MiB HTTP cap.
  inputBytes: 128 * 1024,
  chunkBytes: 16 * 1024,
  waitMs: 15000,
  maxWaitMs: 15000,
  scrollbackLines: 1000,
  sweepMs: 30000,
  // Blip recovery for a live session; empty array disables reconnects.
  reconnectDelays: [500, 1000, 2000, 4000]
})

/** A failure with the machine code the JSON routes and the client translate. */
function terminalError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** Transport failures must surface as `terminal-offline`, with the address short. */
function offlineError(error) {
  const code = String(error?.code || '')
  if (TERMINAL_CODES.has(code)) return error
  const wrapped = terminalError('terminal-offline', `终端打开失败：${errorText(error)}`)
  wrapped.cause = error
  return wrapped
}

function closedMessage(state) {
  return state === 'dead' ? '远端进程已结束，请重新打开终端' : '会话已结束，请重新打开终端'
}

function normalizeLimits(limits = {}) {
  const merged = { ...TERMINAL_LIMITS }
  for (const key of Object.keys(TERMINAL_LIMITS)) {
    if (key === 'reconnectDelays') continue
    const value = Number(limits?.[key])
    if (Number.isFinite(value) && value >= 0) merged[key] = Math.floor(value)
  }
  if (limits?.reconnectDelays === false) merged.reconnectDelays = []
  else if (Array.isArray(limits?.reconnectDelays)) {
    merged.reconnectDelays = limits.reconnectDelays
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value >= 0)
      .slice(0, 8)
      .map((value) => Math.floor(value))
  } else merged.reconnectDelays = [...TERMINAL_LIMITS.reconnectDelays]
  if (merged.maxPerHost < 1) merged.maxPerHost = TERMINAL_LIMITS.maxPerHost
  if (merged.readBytes < 1) merged.readBytes = TERMINAL_LIMITS.readBytes
  if (merged.inputBytes < 1) merged.inputBytes = TERMINAL_LIMITS.inputBytes
  if (merged.chunkBytes < 1) merged.chunkBytes = TERMINAL_LIMITS.chunkBytes
  if (merged.bufferBytes < merged.readBytes) merged.bufferBytes = merged.readBytes
  if (merged.maxWaitMs < 1) merged.maxWaitMs = TERMINAL_LIMITS.maxWaitMs
  if (merged.waitMs > merged.maxWaitMs) merged.waitMs = merged.maxWaitMs
  if (merged.scrollbackLines < 0) merged.scrollbackLines = TERMINAL_LIMITS.scrollbackLines
  if (merged.closedTtlMs < 1) merged.closedTtlMs = TERMINAL_LIMITS.closedTtlMs
  if (merged.sweepMs < 1000) merged.sweepMs = TERMINAL_LIMITS.sweepMs
  return merged
}

/** PTY geometry is clamped here as well as in the transport (defense in depth). */
function normalizeGeometry(cols, rows) {
  return {
    cols: clampInt(cols, 1, 500, 80),
    rows: clampInt(rows, 1, 300, 24)
  }
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.round(number)))
}

function normalizeCursor(value, session) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return 0
  return Math.min(Math.floor(number), session.cursor)
}

function parseIso(value) {
  const time = Date.parse(String(value ?? ''))
  return Number.isFinite(time) ? time : 0
}

/** Last segment of a path, used for `<device> · <directory>` titles. */
function directoryName(cwd) {
  const text = String(cwd ?? '')
  if (!text) return '~'
  if (text === '/' || text === '\\') return '/'
  const parts = text.split(/[\\/]+/u).filter(Boolean)
  if (parts.length === 0) return '/'
  return parts[parts.length - 1]
}

/** Exit-code field of read results: only dead sessions carry one (possibly null). */
function exitInfo(session) {
  return session.state === 'dead' ? { exitCode: session.exitCode } : {}
}

/** `reconnecting: true` while a dropped channel is being re-opened; absent otherwise. */
function reconnectInfo(session) {
  return session.reconnecting ? { reconnecting: true } : {}
}

/** Dead after a lost channel with no remote exit: `lost: true`, snapshot and ring stay readable. */
function lostInfo(session) {
  return session.state === 'dead' && session.lost === true ? { lost: true } : {}
}

function emptyResult(session, cursor) {
  return {
    cursor: normalizeCursor(cursor, session),
    data: [],
    state: session.state,
    title: session.title,
    channelGeneration: session.channelGeneration,
    inputBytes: session.inputBytes,
    ...exitInfo(session),
    ...reconnectInfo(session),
    ...lostInfo(session)
  }
}

function abortedResult(session, cursor) {
  return { ...emptyResult(session, cursor), aborted: true }
}

/** The manager may be handed the SSH pool itself or a wrapper that holds one. */
function shellPtyOf(pool) {
  for (const candidate of [pool, pool?.ssh, pool?.sshPool, pool?.pool]) {
    if (candidate && typeof candidate.shellPty === 'function') return candidate
  }
  return null
}

/** The pool's client factory, used for `setNoDelay(true)` (ssh.js owns it). */
function clientOf(pool) {
  for (const candidate of [pool, pool?.ssh, pool?.sshPool, pool?.pool]) {
    if (candidate && typeof candidate.client === 'function') return candidate
  }
  return null
}

/** The pool's one-shot remote exec, used to drive tmux (0.7.0 persistence). */
function execOf(pool) {
  for (const candidate of [pool, pool?.ssh, pool?.sshPool, pool?.pool]) {
    if (candidate && typeof candidate.exec === 'function') return candidate
  }
  return null
}

function removeListener(stream, event, handler) {
  if (!stream || !handler) return
  if (typeof stream.off === 'function') stream.off(event, handler)
  else if (typeof stream.removeListener === 'function') stream.removeListener(event, handler)
}

export class TerminalManager {
  /** @param {object} options  `pool` (SSHPool/wrapper), `store`, `log`, `now`, `limits`, `autoReap`. */
  constructor({ pool = null, store = null, log = () => {}, now = Date.now, limits = {}, autoReap = true, persistence = true } = {}) {
    this.pool = pool
    this.store = store
    this.transport = clientOf(pool)
    this.log = typeof log === 'function' ? log : () => {}
    this.now = typeof now === 'function' ? now : Date.now
    this.limits = normalizeLimits(limits)
    this.sessions = new Map()
    this.opening = new Map()
    this.disposed = false
    this.sweepTimer = null
    // 0.7.0 tmux persistence (aggregate Host only). Enabled only when the
    // store exposes its state root AND the pool can run remote commands; old
    // fake pools/tests therefore keep the plain in-memory behaviour.
    this.tmuxExec = execOf(pool)
    this.tmuxCache = new Map()
    // Last known host object per id. The device-delete wrapper removes the
    // host from the store first and closes the listed ids afterwards; without
    // this cache `close()` could no longer reach the host to kill its tmux
    // session. Never persisted (holds no credentials on disk).
    this.hostCache = new Map()
    const recordsRoot = typeof store?.root === 'string' ? store.root : ''
    this.records = recordsRoot && persistence !== false
      ? new TerminalRecordStore({
          root: recordsRoot,
          log: this.log,
          now: this.now,
          maxPerHost: TERMINAL_RECORDS_PER_HOST,
          ttlMs: TERMINAL_RECORD_TTL_MS
        })
      : null
    this.recordsReady = this.records
      ? this.records.load().then(() => {
          if (!this.disposed) this.pruneRecords()
          return this.records
        }).catch(() => this.records)
      : Promise.resolve(null)
    if (autoReap) this.startSweeper()
  }

  /** Number of retained sessions, including closed/dead tombstones. */
  get size() {
    return this.sessions.size
  }

  /** Sessions that count against the per-device limit: live + dead (spec D.2). */
  countFor(hostId) {
    const wanted = String(hostId ?? '')
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.hostId === wanted && (session.state === 'live' || session.state === 'dead')) count += 1
    }
    // Persisted tmux terminals that are not in memory (e.g. after a DSH
    // restart) still occupy a slot on the device.
    if (this.records) {
      for (const record of this.records.list()) {
        if (record.hostId !== wanted) continue
        const session = this.sessions.get(record.id)
        if (!session || (session.state !== 'live' && session.state !== 'dead')) count += 1
      }
    }
    return count
  }

  startSweeper() {
    const interval = Math.max(1000, Math.min(this.limits.sweepMs, Math.floor(this.limits.idleMs / 2)))
    this.sweepTimer = setInterval(() => this.reapIdle(), interval)
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref()
  }

  /** Lightweight list for one device; no snapshot is taken (spec D.2). */
  list(hostId = '') {
    const id = this.requireHostId(hostId)
    this.resolveHost(id)
    const rows = []
    for (const session of this.sessions.values()) {
      if (session.hostId !== id) continue
      rows.push({
        id: session.id,
        title: session.title,
        cwd: session.cwd,
        state: session.state,
        createdAt: session.createdAt
      })
    }
    // tmux-backed terminals from a previous DSH process are listed as
    // `detached` so the device-delete path (which closes every listed id)
    // also kills them.
    if (this.records) {
      for (const record of this.records.list()) {
        if (record.hostId !== id || this.sessions.has(record.id)) continue
        rows.push({
          id: record.id,
          title: record.title,
          cwd: record.cwd,
          state: 'detached',
          createdAt: record.createdAt,
          persistent: true,
          resumable: true
        })
      }
    }
    return rows
  }

  /** Open one session. `hostIdOrHost` is a host id (or a host object for tests/integrators). */
  async open(hostIdOrHost, { cwd = '', cols = 80, rows = 24 } = {}) {
    if (this.disposed) throw terminalError('terminal-closed', '终端服务已经停止')
    const host = this.resolveHost(hostIdOrHost)
    const hostId = String(host?.id || '')
    if (!hostId) throw terminalError('terminal-offline', '设备缺少 id，无法打开终端')
    const shellPty = shellPtyOf(this.pool)
    if (!shellPty) throw terminalError('terminal-offline', '终端需要 SSH 传输，但当前环境没有可用的连接池')
    const pending = this.opening.get(hostId) || 0
    if (this.countFor(hostId) + pending >= this.limits.maxPerHost) {
      this.log('warn', `[ssh-remote] terminal limit host=${hostId} limit=${this.limits.maxPerHost}`)
      throw terminalError('terminal-limit', `同一设备最多同时打开 ${this.limits.maxPerHost} 个终端，请先关闭旧终端`)
    }
    const geometry = normalizeGeometry(cols, rows)
    const workdir = typeof cwd === 'string' && cwd ? cwd : String(host.defaultPath || '~')
    // 0.7.0: when tmux is available on the remote, run the shell inside a
    // detached tmux session so it survives a page reload or a DSH restart.
    // The tmux name is derived from the validated terminal id only.
    const id = randomId('term')
    let persistent = false
    let tmuxName = ''
    if (this.tmuxExec && this.records && await this.tmuxAvailable(host)) {
      tmuxName = terminalTmuxName(id)
      try {
        const created = await this.tmuxExec.exec(host, terminalTmuxNewSessionCommand(tmuxName, workdir), { timeoutMs: 8000 })
        persistent = Number(created?.code ?? 1) === 0
      } catch (error) {
        this.log('warn', `[ssh-remote] tmux new-session failed host=${hostId}: ${errorText(error)}`)
      }
      if (!persistent) {
        this.log('warn', `[ssh-remote] tmux unavailable on host=${hostId}; opening a plain terminal`)
        tmuxName = ''
      }
    }
    let channel
    this.opening.set(hostId, pending + 1)
    try {
      await this.applyNoDelay(this.transport, host)
      channel = await shellPty.shellPty(host, {
        cwd: workdir,
        cols: geometry.cols,
        rows: geometry.rows,
        term: TERMINAL_TERM
      })
    } catch (error) {
      if (persistent) void this.killTmuxName(host, tmuxName, 'open-failed').catch(() => {})
      this.log('warn', `[ssh-remote] terminal open failed host=${hostId}: ${errorText(error)}`)
      throw offlineError(error)
    } finally {
      const left = (this.opening.get(hostId) || 1) - 1
      if (left > 0) this.opening.set(hostId, left)
      else this.opening.delete(hostId)
    }
    const stream = channel?.stream
    if (!stream || typeof stream.on !== 'function') {
      if (persistent) void this.killTmuxName(host, tmuxName, 'open-failed').catch(() => {})
      try {
        channel?.close?.()
      } catch {
        // ignore
      }
      throw terminalError('terminal-offline', '远端没有返回可用的终端通道')
    }
    if (this.disposed) {
      if (persistent) void this.killTmuxName(host, tmuxName, 'open-failed').catch(() => {})
      try {
        channel?.close?.()
      } catch {
        // ignore
      }
      throw terminalError('terminal-closed', '终端服务已经停止')
    }
    return this.registerSession({ id, host, hostId, workdir, geometry, channel, persistent, tmuxName, resumed: false })
  }

  /**
   * Build the in-memory session around an already-open PTY channel, attach the
   * listeners, send the tmux attach command (when persistent), take the first
   * snapshot, persist the record and return the open/resume payload.
   */
  async registerSession({ id, host, hostId, workdir, geometry, channel, persistent, tmuxName, resumed }) {
    const shadow = new Terminal({
      cols: geometry.cols,
      rows: geometry.rows,
      scrollback: this.limits.scrollbackLines,
      // The serialize addon reads `terminal.buffer`, a proposed API.
      allowProposedApi: true
    })
    const addon = new SerializeAddon()
    shadow.loadAddon(addon)
    // Read-only mirror: never forward xterm's automatic query answers upstream.
    shadow.onData(() => {})
    const session = {
      id,
      hostId,
      title: this.titleFor(host, workdir),
      cwd: workdir,
      cols: geometry.cols,
      rows: geometry.rows,
      term: TERMINAL_TERM,
      // Advertised per-request input ceiling: the client slices larger text
      // into batches of at most this many UTF-8 bytes (0.7.0).
      inputBytes: this.limits.inputBytes,
      state: 'live',
      exitSeen: false,
      exitCode: null,
      errorText: '',
      createdAt: new Date(this.now()).toISOString(),
      lastActiveAt: new Date(this.now()).toISOString(),
      cursor: 0,
      oldestCursor: 0,
      buffer: [],
      bufferBytes: 0,
      headless: shadow,
      serialize: addon,
      channel,
      waiters: new Set(),
      snapshotCache: null,
      closedAt: 0,
      writeTail: Promise.resolve(),
      listeners: null,
      // Blip recovery state (spec S.6); `state` stays `live` while reconnecting.
      reconnecting: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      reconnectGeneration: 0,
      // PTY channel generation: bumped only when a replacement channel attaches.
      // `reconnectGeneration` above is a retry-validity token, never for input.
      channelGeneration: 1,
      // True when the channel was lost and recovery failed (no remote exit).
      lost: false,
      closing: false,
      // 0.7.0 tmux persistence: the tmux session behind this channel (if any).
      persistent: Boolean(persistent),
      tmuxName: persistent ? tmuxName : ''
    }
    this.sessions.set(session.id, session)
    this.attach(session)
    if (persistent) {
      try {
        // The PTY is a fresh login shell; hand it over to the detached tmux
        // session. The command is built only from the validated id.
        channel.stream.write(Buffer.from(terminalTmuxAttachInput(tmuxName)))
      } catch (error) {
        this.evict(session)
        try {
          channel?.close?.()
        } catch {
          // ignore
        }
        void this.killTmuxName(host, tmuxName, 'attach-failed').catch(() => {})
        throw offlineError(error)
      }
    }
    const snapshot = await this.takeSnapshot(session)
    this.touch(session)
    if (persistent && this.records) {
      await this.recordsReady
      this.records.upsert({
        id: session.id,
        hostId,
        cwd: workdir,
        title: session.title,
        remoteName: tmuxName,
        createdAt: session.createdAt,
        lastUsedAt: session.lastActiveAt,
        status: 'active'
      })
    }
    this.log('info', `[ssh-remote] terminal ${resumed ? 'resume' : 'open'} id=${session.id} host=${hostId} cwd=${workdir} size=${geometry.cols}x${geometry.rows}${persistent ? ' persistent=true' : ''}`)
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      state: session.state,
      cursor: snapshot.cursor,
      channelGeneration: session.channelGeneration,
      inputBytes: session.inputBytes,
      snapshot: { base64: snapshot.base64 },
      // Only a store-backed Host (the real app) advertises persistence, so old
      // in-memory-only tests and embeddings keep their exact payload shape.
      ...(this.records ? { persistent: Boolean(persistent) } : {}),
      ...(persistent ? { remoteName: tmuxName } : {}),
      ...(resumed ? { resumed: true } : {})
    }
  }

  /** Long-poll output: resolves on data, session end, wait expiry or abort; a newer read answers parked older pollers empty. */
  async read(id, options = {}) {
    const session = this.session(id)
    const cursor = options && typeof options === 'object' ? options.cursor : undefined
    const signal = (options && typeof options === 'object' && options.signal) || null
    const waitMs = options && typeof options === 'object' ? options.waitMs : undefined
    this.touch(session)
    for (const waiter of [...session.waiters]) {
      this.settleWaiter(session, waiter, emptyResult(session, waiter.cursor))
    }
    const from = normalizeCursor(cursor, session)
    const wait = this.resolveWaitMs(waitMs)
    const immediate = await this.collect(session, from)
    if (immediate) return immediate
    // The state can flip while this poll is in flight; re-collect once for the last bytes.
    if (session.state !== 'live') return (await this.collect(session, from)) || emptyResult(session, from)
    if (signal?.aborted) return abortedResult(session, from)
    if (wait <= 0 || this.disposed) return emptyResult(session, from)
    return new Promise((resolve) => {
      const waiter = { cursor: from, resolve, done: false, timer: null, signal, onAbort: null }
      if (signal) {
        waiter.onAbort = () => this.settleWaiter(session, waiter, abortedResult(session, waiter.cursor))
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      waiter.timer = setTimeout(() => {
        if (waiter.done) return
        // Data can land exactly on the deadline; look once more before answering empty.
        void this.collect(session, waiter.cursor)
          .catch(() => null)
          .then((result) => this.settleWaiter(session, waiter, result || emptyResult(session, waiter.cursor)))
      }, wait)
      session.waiters.add(waiter)
    })
  }

  /** Write base64 input into the remote PTY. Never echoed into the shadow screen. */
  input(id, data, options = {}) {
    const session = this.session(id)
    if (session.state !== 'live') throw terminalError('terminal-closed', closedMessage(session.state))
    // Reconnecting keeps state live, but input is never buffered or replayed: reject until attached.
    if (session.reconnecting) {
      throw terminalError('terminal-offline', '终端连接已断开，正在重新连接，请稍后再输入')
    }
    // A pinned generation is refused with `terminal-offline` once the PTY was replaced; absent = older client.
    const generation = options && typeof options === 'object' ? options.channelGeneration : undefined
    if (generation !== undefined) {
      if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1) {
        throw terminalError('terminal-offline', '终端通道代次无效，请重试')
      }
      if (generation !== session.channelGeneration) {
        throw terminalError('terminal-offline', '终端已重连，请重试本次输入')
      }
    }
    if (typeof data !== 'string') throw new Error('data 必须是 base64 字符串')
    const buffer = Buffer.from(data, 'base64')
    if (buffer.length > this.limits.inputBytes) {
      throw new Error(`终端输入过大（单次最多 ${Math.floor(this.limits.inputBytes / 1024)} KB）`)
    }
    if (buffer.length === 0) return { id: session.id, bytes: 0 }
    this.touch(session)
    try {
      session.channel.stream.write(buffer)
    } catch (error) {
      // Write outcome unknown: never retry or replay; recover and fail with `terminal-offline`.
      session.errorText = errorText(error)
      if (!this.beginReconnect(session)) this.failReconnect(session)
      throw offlineError(error)
    }
    return { id: session.id, bytes: buffer.length }
  }

  /** Resize the remote PTY and the shadow screen together. */
  resize(id, cols, rows) {
    const session = this.session(id)
    if (session.state !== 'live') throw terminalError('terminal-closed', closedMessage(session.state))
    const geometry = normalizeGeometry(cols, rows)
    try {
      session.channel?.setWindow?.(geometry.cols, geometry.rows)
    } catch {
      // A resize on a channel that just closed is not worth failing the UI over.
    }
    try {
      session.headless.resize(geometry.cols, geometry.rows)
    } catch {
      // ignore
    }
    session.cols = geometry.cols
    session.rows = geometry.rows
    // Reflow changes the serialized screen even though no new bytes arrived.
    session.snapshotCache = null
    this.touch(session)
    return { cols: session.cols, rows: session.rows }
  }

  // -- reconnect (S.6 blip recovery) -----------------------------------------

  /** Whether a dropped channel may be replaced (remote exit and close never retry). */
  canReconnect(session) {
    return Boolean(
      session
      && session.state === 'live'
      && !session.closing
      && !session.exitSeen
      && !this.disposed
      && this.limits.reconnectDelays.length > 0
    )
  }

  /** Keep the live session (ring, shadow, pollers) and schedule the first PTY re-open; false = end it. */
  beginReconnect(session) {
    if (!this.canReconnect(session)) return false
    if (session.reconnecting) return true
    session.reconnecting = true
    session.reconnectAttempts = 0
    session.reconnectGeneration += 1
    this.detach(session)
    this.log('warn', `[ssh-remote] terminal disconnected id=${session.id} size=${session.cols}x${session.rows}`)
    this.scheduleReconnect(session)
    this.wake(session)
    return true
  }

  scheduleReconnect(session) {
    if (!this.canReconnect(session)) {
      this.failReconnect(session)
      return
    }
    const delays = this.limits.reconnectDelays
    const index = Math.min(session.reconnectAttempts, delays.length - 1)
    const waitMs = Math.max(0, Number(delays[index]) || 0)
    const generation = session.reconnectGeneration
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer)
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null
      void this.tryReconnect(session, generation)
    }, waitMs)
    if (typeof session.reconnectTimer.unref === 'function') session.reconnectTimer.unref()
  }

  /** One PTY re-open for the same session id; output continues at the same cursor. */
  async tryReconnect(session, generation) {
    if (!this.isCurrentReconnect(session, generation)) return false
    const attempt = session.reconnectAttempts + 1
    session.reconnectAttempts = attempt
    let channel = null
    try {
      const host = this.resolveHost(session.hostId)
      await this.applyNoDelay(this.transport, host)
      const shellPty = shellPtyOf(this.pool)
      if (!shellPty) throw terminalError('terminal-offline', '终端需要 SSH 传输，但当前环境没有可用的连接池')
      channel = await shellPty.shellPty(host, {
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        term: session.term
      })
      if (!channel?.stream || typeof channel.stream.on !== 'function') {
        throw terminalError('terminal-offline', '远端没有返回可用的终端通道')
      }
      if (!this.isCurrentReconnect(session, generation) || session.state !== 'live') {
        try {
          channel?.close?.()
        } catch {
          // ignore: the session ended while the channel was opening
        }
        return false
      }
      session.channel = channel
      // The replacement PTY is a different shell: pinned old generations are now stale.
      session.channelGeneration += 1
      session.reconnecting = false
      session.reconnectAttempts = 0
      session.reconnectTimer = null
      session.exitSeen = false
      session.exitCode = null
      session.lost = false
      // Snapshots only depend on the screen bytes, which survived the blip.
      session.snapshotCache = null
      if (session.persistent && session.tmuxName) {
        // The replacement PTY is another login shell: attach it to the same
        // tmux session so the shell inside tmux (and its screen) is unchanged.
        try {
          channel.stream.write(Buffer.from(terminalTmuxAttachInput(session.tmuxName)))
        } catch (error) {
          session.errorText = errorText(error)
        }
      }
      this.attach(session)
      this.log('info', `[ssh-remote] terminal reconnected id=${session.id} attempt=${attempt}`)
      this.wake(session)
      return true
    } catch (error) {
      try {
        channel?.close?.()
      } catch {
        // ignore
      }
      if (!this.isCurrentReconnect(session, generation)) return false
      session.errorText = errorText(error)
      if (session.reconnectAttempts < this.limits.reconnectDelays.length) {
        this.log('warn', `[ssh-remote] terminal reconnect retry id=${session.id} attempt=${attempt} error=${session.errorText}`)
        this.scheduleReconnect(session)
        return false
      }
      this.failReconnect(session)
      return false
    }
  }

  isCurrentReconnect(session, generation) {
    return Boolean(
      !this.disposed
      && session.state === 'live'
      && !session.closing
      && session.reconnecting
      && session.reconnectGeneration === generation
    )
  }

  /** Give up: the bytes stay readable, but the session is now dead. */
  failReconnect(session) {
    this.cancelReconnect(session)
    if (session.state !== 'live') return
    session.state = 'dead'
    session.exitCode = null
    // No remote exit was seen: a lost transport tombstone, not a finished shell.
    session.lost = !session.exitSeen
    this.touch(session)
    this.log('warn', `[ssh-remote] terminal reconnect failed id=${session.id}`)
    this.wake(session)
  }

  /** Stop the retry timer and invalidate any in-flight attempt (close/dispose). */
  cancelReconnect(session) {
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer)
      session.reconnectTimer = null
    }
    session.reconnectGeneration += 1
    session.reconnecting = false
    session.reconnectAttempts = 0
  }

  /** ssh2's setNoDelay on the pooled client; failures never block opening the PTY. */
  async applyNoDelay(transport, host) {
    if (!transport || typeof transport.client !== 'function') return
    try {
      const client = await transport.client(host)
      if (client && typeof client.setNoDelay === 'function') client.setNoDelay(true)
    } catch {
      // ignore: no-delay is a latency optimisation, not a prerequisite
    }
  }

  /** Current screen as base64 ANSI text plus the byte cursor it represents. */
  async snapshot(id) {
    const session = this.session(id)
    const snapshot = await this.takeSnapshot(session)
    return {
      snapshot: { base64: snapshot.base64 },
      cursor: snapshot.cursor,
      title: session.title,
      state: session.state,
      channelGeneration: session.channelGeneration,
      inputBytes: session.inputBytes,
      ...reconnectInfo(session),
      ...lostInfo(session)
    }
  }

  /**
   * Re-attach a tmux-backed terminal that is not in memory (page reload after
   * a DSH restart, or a tab restored from its saved address). Returns the same
   * payload as open() plus `resumed: true`. A tmux session that is gone is
   * `terminal-closed` and its record is dropped; a live one is re-attached.
   */
  async resume(id, { cols = 80, rows = 24 } = {}) {
    if (this.disposed) throw terminalError('terminal-closed', '终端服务已经停止')
    const key = String(id ?? '').trim()
    if (!terminalIsTmuxId(key)) throw terminalError('terminal-closed', '会话不存在或已被回收，请重新打开终端')
    await this.recordsReady
    if (!this.records) throw terminalError('terminal-closed', '会话不存在或已被回收，请重新打开终端')
    const record = this.records.get(key)
    if (!record) throw terminalError('terminal-closed', '会话不存在或已被回收，请重新打开终端')
    const host = this.resolveHost(record.hostId)
    const hostId = String(host?.id || '')
    if (!hostId) throw terminalError('terminal-offline', '设备缺少 id，无法恢复终端')
    const existing = this.sessions.get(key)
    if (existing && existing.state === 'live' && !existing.reconnecting) {
      // Already attached in this process: idempotent resume answers the
      // current screen, never a second channel for the same session.
      const snapshot = await this.takeSnapshot(existing)
      return {
        id: existing.id,
        title: existing.title,
        cwd: existing.cwd,
        cols: existing.cols,
        rows: existing.rows,
        state: existing.state,
        cursor: snapshot.cursor,
        channelGeneration: existing.channelGeneration,
        inputBytes: existing.inputBytes,
        snapshot: { base64: snapshot.base64 },
        persistent: true,
        remoteName: existing.tmuxName || terminalTmuxName(existing.id),
        resumed: true
      }
    }
    const shellPty = shellPtyOf(this.pool)
    if (!shellPty) throw terminalError('terminal-offline', '终端需要 SSH 传输，但当前环境没有可用的连接池')
    if (!(await this.tmuxAvailable(host))) {
      throw terminalError('terminal-offline', '当前无法连接远端 tmux，请稍后再试')
    }
    if (!(await this.tmuxHasSession(host, key))) {
      this.records.remove(key)
      throw terminalError('terminal-closed', '远端终端会话已结束，请重新打开终端')
    }
    const pending = this.opening.get(hostId) || 0
    if (this.countFor(hostId) + pending >= this.limits.maxPerHost) {
      this.log('warn', `[ssh-remote] terminal limit host=${hostId} limit=${this.limits.maxPerHost}`)
      throw terminalError('terminal-limit', `同一设备最多同时打开 ${this.limits.maxPerHost} 个终端，请先关闭旧终端`)
    }
    const geometry = normalizeGeometry(cols, rows)
    const workdir = record.cwd || String(host.defaultPath || '~')
    let channel
    this.opening.set(hostId, pending + 1)
    try {
      await this.applyNoDelay(this.transport, host)
      channel = await shellPty.shellPty(host, {
        cwd: workdir,
        cols: geometry.cols,
        rows: geometry.rows,
        term: TERMINAL_TERM
      })
    } catch (error) {
      this.log('warn', `[ssh-remote] terminal resume failed host=${hostId}: ${errorText(error)}`)
      throw offlineError(error)
    } finally {
      const left = (this.opening.get(hostId) || 1) - 1
      if (left > 0) this.opening.set(hostId, left)
      else this.opening.delete(hostId)
    }
    const stream = channel?.stream
    if (!stream || typeof stream.on !== 'function') {
      try {
        channel?.close?.()
      } catch {
        // ignore
      }
      throw terminalError('terminal-offline', '远端没有返回可用的终端通道')
    }
    if (this.disposed) {
      try {
        channel?.close?.()
      } catch {
        // ignore
      }
      throw terminalError('terminal-closed', '终端服务已经停止')
    }
    // A stale in-memory tombstone for the same id must not block the re-attach.
    const stale = this.sessions.get(key)
    if (stale) this.evict(stale)
    const payload = await this.registerSession({
      id: key,
      host,
      hostId,
      workdir,
      geometry,
      channel,
      persistent: true,
      tmuxName: terminalTmuxName(key),
      resumed: true
    })
    const stored = this.records.get(key)
    if (stored) this.records.upsert({ ...stored, status: 'active', lastUsedAt: new Date(this.now()).toISOString() })
    return payload
  }

  /** Close: live -> `closed` tombstone (snapshot 5 min); ended -> evicted; unknown id is a no-op success. */
  close(id) {
    const key = String(id ?? '').trim()
    if (!key || this.disposed) return { id: key, state: 'closed' }
    const session = this.sessions.get(key)
    if (session) {
      if (session.state === 'live') this.retire(session, 'user')
      else this.evict(session)
    }
    // Explicit close is the only path (besides expiry/device deletion) that
    // ends the tmux session. A persisted-only id (not in memory after a DSH
    // restart) is handled the same way: drop the record, kill only our own
    // `dsh-ssh-<id>` session.
    const record = this.records?.get(key)
    if (record) {
      this.records.remove(key)
      void this.killTmuxRecord(record, 'close').catch(() => {})
    }
    return { id: key, state: 'closed' }
  }

  /** Reclaim idle live sessions and expired tombstones (also runs on the timer). */
  reapIdle() {
    if (this.disposed) return
    const nowMs = this.now()
    for (const session of [...this.sessions.values()]) {
      const lastActive = parseIso(session.lastActiveAt) || nowMs
      if (session.state === 'live') {
        if (nowMs - lastActive >= this.limits.idleMs) {
          this.log('info', `[ssh-remote] terminal idle-reclaim id=${session.id} idleMs=${nowMs - lastActive}`)
          this.retire(session, 'idle')
        }
        continue
      }
      if (session.state === 'closed') {
        const closedAt = Number(session.closedAt || 0) || lastActive
        if (nowMs - closedAt >= this.limits.closedTtlMs) this.evict(session)
        continue
      }
      // Dead sessions stay until closed by the user; reclaim after an idle window.
      if (nowMs - lastActive >= this.limits.idleMs) this.evict(session)
    }
    this.pruneRecords()
  }

  /** Close every channel and settle parked readers (plugin unload / app exit). */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    this.opening.clear()
    for (const session of [...this.sessions.values()]) {
      if (session.state === 'live') {
        session.state = 'closed'
        session.closedAt = this.now()
        this.endStream(session)
      }
      // DSH is going away (plugin unload / app exit): the tmux session must
      // survive, so only the record's status changes. Never kill tmux here.
      this.markDetached(session)
      this.evict(session)
    }
    this.sessions.clear()
    if (this.records) void this.records.flush().catch(() => {})
  }

  // -- tmux persistence (0.7.0, aggregate Host only) --------------------------

  /** Probe tmux once per host per manager lifetime; failures mean "not available". */
  async tmuxAvailable(host) {
    if (!this.tmuxExec || !this.records) return false
    const key = String(host?.id || '')
    if (this.tmuxCache.has(key)) return this.tmuxCache.get(key)
    const pending = (async () => {
      try {
        const result = await this.tmuxExec.exec(host, terminalTmuxProbeCommand(), { timeoutMs: 8000 })
        return Number(result?.code ?? 1) === 0 && /^tmux\s+\d/u.test(String(result?.stdout ?? '').trim())
      } catch (error) {
        this.log('warn', `[ssh-remote] tmux probe failed host=${key}: ${errorText(error)}`)
        return false
      }
    })()
    this.tmuxCache.set(key, pending)
    return pending
  }

  /** True only when the exact, owned tmux session exists on the host. */
  async tmuxHasSession(host, id) {
    if (!this.tmuxExec || !terminalIsTmuxId(id)) return false
    try {
      const result = await this.tmuxExec.exec(host, terminalTmuxHasSessionCommand(terminalTmuxName(id)), { timeoutMs: 8000 })
      return Number(result?.code ?? 1) === 0
    } catch {
      return false
    }
  }

  hostForRecord(record) {
    try {
      if (this.store && typeof this.store.host === 'function') {
        const host = this.store.host(record.hostId)
        if (host) {
          this.hostCache.set(record.hostId, host)
          return host
        }
      }
    } catch {
      // ignore: a deleted host has no record target
    }
    // Device deletion removes the host from the store before closing the
    // terminals listed for it; fall back to the object seen while it existed.
    return this.hostCache.get(record.hostId) || null
  }

  /** Kill one exact owned tmux session; never `kill-server`, never a foreign name. */
  async killTmuxName(host, name, reason) {
    if (!this.tmuxExec || !host || !name) return
    try {
      await this.tmuxExec.exec(host, terminalTmuxKillSessionCommand(name), { timeoutMs: 8000 })
      this.log('info', `[ssh-remote] tmux kill name=${name} reason=${reason}`)
    } catch (error) {
      this.log('warn', `[ssh-remote] tmux kill failed name=${name}: ${errorText(error)}`)
    }
  }

  async killTmuxRecord(record, reason) {
    if (!record || !terminalIsTmuxId(record.id)) return
    const host = this.hostForRecord(record)
    if (!host) return
    await this.killTmuxName(host, terminalTmuxName(record.id), reason)
  }

  /** Drop expired / hostless / over-cap records and kill their tmux sessions. */
  pruneRecords() {
    if (!this.records || !this.records.loaded) return
    const removed = this.records.prune(this.now(), (hostId) => {
      if (!this.store || typeof this.store.host !== 'function') return true
      return Boolean(this.store.host(hostId))
    })
    for (const record of removed) void this.killTmuxRecord(record, 'expired').catch(() => {})
  }

  /** Mark a persistent session's record as detached (no channel attached). */
  markDetached(session) {
    if (!this.records || !session?.persistent) return
    const record = this.records.get(session.id)
    if (!record) return
    this.records.upsert({ ...record, status: 'detached', lastUsedAt: new Date(this.now()).toISOString() })
  }

  /**
   * The tmux attach process ended. If the user detached (Ctrl-b d) or only
   * the transport died, the tmux session may still be alive: keep the record
   * for a later resume. If tmux says it is gone, drop the record.
   */
  finishPersistent(session) {
    if (!this.records || !session?.persistent || !terminalIsTmuxId(session.id)) return
    const record = this.records.get(session.id)
    if (!record) return
    const host = this.hostForRecord(record)
    if (!host || !this.tmuxExec) {
      this.records.remove(session.id)
      return
    }
    void this.tmuxHasSession(host, session.id).then((alive) => {
      const current = this.records?.get(session.id)
      if (!current) return
      if (alive) this.records.upsert({ ...current, status: 'detached', lastUsedAt: new Date(this.now()).toISOString() })
      else this.records.remove(session.id)
    }).catch(() => {})
  }

  // -- internals -------------------------------------------------------------

  requireHostId(hostId) {
    const id = String(hostId ?? '').trim()
    if (!id) throw terminalError('terminal-offline', '缺少设备参数 hostId')
    return id
  }

  /** Resolve a host id through the store; throws `terminal-offline` when unknown. */
  resolveHost(hostIdOrHost) {
    if (hostIdOrHost && typeof hostIdOrHost === 'object') return hostIdOrHost
    const id = this.requireHostId(hostIdOrHost)
    if (!this.store || typeof this.store.host !== 'function') return { id }
    const host = this.store.host(id)
    if (!host) throw terminalError('terminal-offline', '设备不存在或已被删除，请刷新设备列表')
    this.hostCache.set(id, host)
    return host
  }

  /** `<project name> · <device name>` when cwd matches a workspace, else `<device> · <dir>`. */
  titleFor(host, cwd) {
    const device = String(host?.name || host?.host || host?.id || '设备')
    const workspaces = Array.isArray(this.store?.workspaces) ? this.store.workspaces : []
    const project = workspaces.find((row) => row && row.hostId === host?.id && row.remotePath === cwd)
    if (project && project.name) return `${project.name} · ${device}`
    return `${device} · ${directoryName(cwd)}`
  }

  session(id) {
    if (this.disposed) throw terminalError('terminal-closed', '终端服务已经停止')
    const key = String(id ?? '').trim()
    const session = key ? this.sessions.get(key) : null
    if (!session) throw terminalError('terminal-closed', '会话不存在或已被回收，请重新打开终端')
    if (this.store && typeof this.store.host === 'function' && !this.store.host(session.hostId)) {
      this.evict(session)
      throw terminalError('terminal-closed', '设备已被删除，会话已结束')
    }
    return session
  }

  touch(session) {
    session.lastActiveAt = new Date(this.now()).toISOString()
  }

  resolveWaitMs(value) {
    const limits = this.limits
    let number
    if (value === undefined || value === null || value === '') number = limits.waitMs
    else {
      number = Number(value)
      if (!Number.isFinite(number)) number = limits.waitMs
    }
    return Math.max(0, Math.min(limits.maxWaitMs, Math.floor(number)))
  }

  attach(session) {
    const stream = session.channel.stream
    const live = () => session.channel?.stream === stream && this.sessions.get(session.id) === session
    const listeners = {
      onData: (chunk) => {
        if (!live()) return
        this.ingest(session, chunk)
      },
      onExit: (code) => {
        if (!live()) return
        session.exitSeen = true
        session.exitCode = typeof code === 'number' && Number.isFinite(code) ? code : null
      },
      onError: (error) => {
        // Remember why the channel dropped (spec D.2: `errorText`); never log the payload.
        session.errorText = errorText(error)
      },
      onClose: () => {
        if (session.channel?.stream !== stream) return
        if (this.sessions.get(session.id) !== session) return
        // Remote exit or user close is final: never reconnect.
        if (session.state !== 'live' || session.closing || session.exitSeen) {
          const ending = session.state === 'live'
          this.detach(session)
          if (ending) {
            session.closing = true
            session.state = 'dead'
            session.exitCode = typeof session.exitCode === 'number' ? session.exitCode : null
            this.touch(session)
            this.log('info', `[ssh-remote] terminal end id=${session.id} exit=${session.exitCode ?? 'unknown'}`)
            this.finishPersistent(session)
          }
          this.wake(session)
          return
        }
        // Channel dropped without a remote exit: keep ring/screen and re-open the PTY (S.6).
        if (!this.beginReconnect(session)) this.failReconnect(session)
      }
    }
    session.listeners = listeners
    stream.on('data', listeners.onData)
    stream.on?.('exit', listeners.onExit)
    stream.on?.('close', listeners.onClose)
    stream.on?.('error', listeners.onError)
  }

  detach(session) {
    const listeners = session.listeners
    if (!listeners) return
    const stream = session.channel?.stream
    removeListener(stream, 'data', listeners.onData)
    removeListener(stream, 'exit', listeners.onExit)
    removeListener(stream, 'close', listeners.onClose)
    removeListener(stream, 'error', listeners.onError)
    // Keep a no-op error listener so a late error on the detached stream cannot throw.
    if (stream && typeof stream.on === 'function' && stream.listenerCount?.('error') === 0) {
      stream.on('error', () => {})
    }
    session.listeners = null
  }

  endStream(session) {
    try {
      if (typeof session.channel?.close === 'function') session.channel.close()
      else session.channel?.stream?.close?.()
    } catch {
      // ignore: the channel may already be gone
    }
  }

  ingest(session, chunk) {
    if (!chunk || this.sessions.get(session.id) !== session) return
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (buffer.length === 0) return
    // Serialize shadow writes; snapshots wait on `writeTail` so a reset never misses recent output.
    session.writeTail = session.writeTail.then(
      () => new Promise((resolve) => {
        try {
          session.headless.write(buffer, () => resolve())
        } catch {
          resolve()
        }
      }),
      () => Promise.resolve()
    )
    const pieceBytes = this.limits.chunkBytes
    for (let offset = 0; offset < buffer.length; offset += pieceBytes) {
      const piece = Buffer.from(buffer.subarray(offset, Math.min(buffer.length, offset + pieceBytes)))
      session.buffer.push({ start: session.cursor, end: session.cursor + piece.length, data: piece })
      session.cursor += piece.length
      session.bufferBytes += piece.length
    }
    // Drop the oldest whole chunks; keep at least the newest one.
    while (session.bufferBytes > this.limits.bufferBytes && session.buffer.length > 1) {
      const head = session.buffer.shift()
      session.bufferBytes -= head.data.length
    }
    session.oldestCursor = session.buffer.length ? session.buffer[0].start : session.cursor
    session.snapshotCache = null
    this.touch(session)
    this.wake(session)
  }

  needsReset(session, cursor) {
    return cursor < session.oldestCursor
  }

  /** Raw bytes for [cursor, cursor+64KB); may slice the first retained chunk. */
  collectChunks(session, cursor) {
    if (cursor >= session.cursor) return null
    const data = []
    let next = cursor
    let bytes = 0
    for (const chunk of session.buffer) {
      if (chunk.end <= next) continue
      const offset = Math.max(chunk.start, next) - chunk.start
      const available = chunk.data.length - offset
      const room = this.limits.readBytes - bytes
      if (room <= 0) break
      const take = Math.min(available, room)
      data.push(chunk.data.subarray(offset, offset + take).toString('base64'))
      bytes += take
      next += take
      if (bytes >= this.limits.readBytes) break
    }
    if (next === cursor) return null
    return { cursor: next, data }
  }

  /** The result a read can answer with right now, or null when it must wait. */
  async collect(session, cursor) {
    const from = normalizeCursor(cursor, session)
    if (this.needsReset(session, from)) {
      const snapshot = await this.takeSnapshot(session)
      return {
        cursor: snapshot.cursor,
        data: [],
        state: session.state,
        title: session.title,
        channelGeneration: session.channelGeneration,
        inputBytes: session.inputBytes,
        ...exitInfo(session),
        ...reconnectInfo(session),
        ...lostInfo(session),
        reset: { snapshot: snapshot.base64, cursor: snapshot.cursor }
      }
    }
    const chunks = this.collectChunks(session, from)
    if (chunks) {
      return {
        cursor: chunks.cursor,
        data: chunks.data,
        state: session.state,
        title: session.title,
        channelGeneration: session.channelGeneration,
        inputBytes: session.inputBytes,
        ...exitInfo(session),
        ...reconnectInfo(session),
        ...lostInfo(session)
      }
    }
    if (session.state !== 'live') return emptyResult(session, from)
    return null
  }

  flushWrites(session) {
    const tail = session.writeTail || Promise.resolve()
    return Promise.resolve(tail).then(() => undefined, () => undefined)
  }

  /** Serialize the shadow screen to base64 ANSI text, cached per byte cursor. */
  async takeSnapshot(session) {
    await this.flushWrites(session)
    if (session.snapshotCache && session.snapshotCache.cursor === session.cursor) {
      return { cursor: session.cursor, base64: session.snapshotCache.base64 }
    }
    const cursor = session.cursor
    let base64 = ''
    try {
      const text = session.serialize.serialize({ scrollback: this.limits.scrollbackLines })
      base64 = Buffer.from(String(text ?? ''), 'utf8').toString('base64')
    } catch (error) {
      this.log('warn', `[ssh-remote] terminal snapshot failed id=${session.id}: ${errorText(error)}`)
      base64 = ''
    }
    session.snapshotCache = { at: new Date(this.now()).toISOString(), cursor, base64 }
    return { cursor, base64 }
  }

  wake(session) {
    if (this.disposed && session.waiters.size === 0) return
    if (session.waiters.size === 0) return
    // Serve the newest parked poller; each computes its answer from its cursor.
    let chain = Promise.resolve()
    for (const waiter of [...session.waiters]) {
      chain = chain.then(async () => {
        if (waiter.done) return
        let result = null
        try {
          result = await this.collect(session, waiter.cursor)
        } catch {
          result = null
        }
        this.settleWaiter(session, waiter, result || emptyResult(session, waiter.cursor))
      })
    }
    void chain.catch(() => {})
  }

  settleWaiter(session, waiter, result) {
    if (!waiter || waiter.done) return
    waiter.done = true
    if (waiter.timer) {
      clearTimeout(waiter.timer)
      waiter.timer = null
    }
    session.waiters.delete(waiter)
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
    waiter.resolve(result)
  }

  settleWaiters(session, result) {
    for (const waiter of [...session.waiters]) {
      this.settleWaiter(session, waiter, result || emptyResult(session, waiter.cursor))
    }
  }

  /** Mark a live session closed, tear down the channel and answer parked readers. */
  retire(session, reason) {
    if (session.state !== 'live') return
    // A user/idle close outranks a pending blip: stop retrying, drop the queue.
    session.closing = true
    this.cancelReconnect(session)
    session.state = 'closed'
    session.closedAt = this.now()
    this.endStream(session)
    this.touch(session)
    this.log('info', `[ssh-remote] terminal close id=${session.id} reason=${reason}`)
    this.wake(session)
  }

  evict(session) {
    if (!session) return
    this.cancelReconnect(session)
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id)
    this.detach(session)
    this.settleWaiters(session)
    // Let queued xterm writes settle before dispose so a late parse cannot throw.
    const shadow = session.headless
    const tail = session.writeTail || Promise.resolve()
    void Promise.resolve(tail)
      .catch(() => undefined)
      .then(() => {
        try {
          shadow.dispose?.()
        } catch {
          // ignore
        }
      })
  }
}

/** Factory form used by lib/index.js (keeps the integrator one-line change). */
export function createTerminalManager(options = {}) {
  return new TerminalManager(options)
}
