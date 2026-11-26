// Interactive terminals (spec D.2): one remote PTY per session, a headless
// xterm shadow for snapshots, and a bounded byte ring the client pulls with a
// byte cursor.
//
// The shadow terminal is a read-only mirror. @xterm/headless answers DA1/DA2/
// DSR queries through `onData`; those answers belong to the browser xterm (the
// real screen), so they are discarded here. Writing them back to the SSH
// channel would inject duplicate bytes into the remote shell on every redraw.
//
// Transport: one persistent PTY channel per session (SSHPool.shellPty). Output
// is pushed by the channel's `data` event into the ring; a read never builds a
// new SSH command. TCP_NODELAY is set on the pooled client before the PTY is
// requested (and again after a reconnect) so keystrokes are not held back by
// Nagle. Resize goes through the channel's `setWindow`.
//
// Protocol (implemented by lib/routes/terminal.js):
// - `cursor` is the number of bytes ever produced (byte offset, monotonic)
// - read(id, {cursor, waitMs}) returns base64 chunks for [cursor, cursor+64KB)
// - a cursor behind the retained ring gets `reset: {snapshot: <base64>, cursor}`:
//   the client clears, writes the decoded snapshot, then keeps appending data
// - open/snapshot expose snapshots as `{ snapshot: { base64 } }` (spec D.3)
//
// Blips: when the channel closes without a remote exit and the user did not
// close the tab, the session stays `live` with `reconnecting: true`, keeps its
// ring and screen, and the manager re-opens the PTY for the same session with
// the recorded geometry. Input typed meanwhile is queued (bounded) and flushed
// after the reconnect; after `reconnectDelays.length` failed attempts the
// session becomes `dead`. A remote exit, a user close or dispose never retries.
//
// Retention: raw output is capped at 256 KiB per session; 8 live+dead sessions
// per device; a live session idle for 30 min (no read/input/resize) becomes
// `closed` and keeps its snapshot for 5 min; a dead session stays until the
// user closes it or waits 30 min. Logs record lifecycle events only —
// never terminal input or output.

import headless from '@xterm/headless'
import serializeAddon from '@xterm/addon-serialize'
import { errorText, randomId } from './util.js'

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
  inputBytes: 64 * 1024,
  chunkBytes: 16 * 1024,
  waitMs: 15000,
  maxWaitMs: 15000,
  scrollbackLines: 1000,
  sweepMs: 30000,
  // Blip recovery for a live session whose channel dropped without an exit.
  // Empty array disables reconnects (the session dies with its channel).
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

/**
 * A read/snapshot carries `reconnecting: true` while a dropped channel is being
 * re-opened. The field is absent otherwise; the client uses it as evidence for
 * the `重连中` status (spec T: status only reports evidence).
 */
function reconnectInfo(session) {
  return session.reconnecting ? { reconnecting: true } : {}
}

function emptyResult(session, cursor) {
  return {
    cursor: normalizeCursor(cursor, session),
    data: [],
    state: session.state,
    title: session.title,
    ...exitInfo(session),
    ...reconnectInfo(session)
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

function removeListener(stream, event, handler) {
  if (!stream || !handler) return
  if (typeof stream.off === 'function') stream.off(event, handler)
  else if (typeof stream.removeListener === 'function') stream.removeListener(event, handler)
}

export class TerminalManager {
  /**
   * @param {object} options
   * @param {object} options.pool  SSHPool (or a wrapper that exposes `shellPty`)
   * @param {object} [options.store]  RemoteStore; resolves hosts, projects and titles
   * @param {Function} [options.log]
   * @param {Function} [options.now]  clock injection for tests/limits
   * @param {object} [options.limits]
   * @param {boolean} [options.autoReap]  background idle sweep (tests disable it)
   */
  constructor({ pool = null, store = null, log = () => {}, now = Date.now, limits = {}, autoReap = true } = {}) {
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
    return rows
  }

  /**
   * Open one session on a device. `hostIdOrHost` is normally a host id (the
   * store resolves it); host objects are accepted for tests/integrators that
   * already hold the record.
   */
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
      this.log('warn', `[ssh-remote] terminal open failed host=${hostId}: ${errorText(error)}`)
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
      id: randomId('term'),
      hostId,
      title: this.titleFor(host, workdir),
      cwd: workdir,
      cols: geometry.cols,
      rows: geometry.rows,
      term: TERMINAL_TERM,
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
      // Input typed while the channel is being replaced; flushed on success.
      pendingInput: [],
      pendingInputBytes: 0,
      closing: false
    }
    this.sessions.set(session.id, session)
    this.attach(session)
    const snapshot = await this.takeSnapshot(session)
    this.touch(session)
    this.log('info', `[ssh-remote] terminal open id=${session.id} host=${hostId} cwd=${workdir} size=${geometry.cols}x${geometry.rows}`)
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      state: session.state,
      cursor: snapshot.cursor,
      snapshot: { base64: snapshot.base64 }
    }
  }

  /**
   * Long-poll the output of one session. Resolves when there is data, the
   * session ends, the wait expires, or the request is aborted. A *newer* read
   * on the same session immediately answers any parked older poller with an
   * empty payload (spec D.3: the latest cursor wins).
   */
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
    // `collect` is synchronous except for the snapshot path, but the state can
    // still flip in the gap (e.g. the user closed the tab while this poll was
    // in flight). Re-collect once for the last bytes instead of parking a
    // poller that would hold the request until the long-poll deadline.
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
  input(id, data) {
    const session = this.session(id)
    if (session.state !== 'live') throw terminalError('terminal-closed', closedMessage(session.state))
    if (typeof data !== 'string') throw new Error('data 必须是 base64 字符串')
    const buffer = Buffer.from(data, 'base64')
    if (buffer.length > this.limits.inputBytes) {
      throw new Error(`终端输入过大（单次最多 ${Math.floor(this.limits.inputBytes / 1024)} KB）`)
    }
    if (buffer.length === 0) return { id: session.id, bytes: 0 }
    this.touch(session)
    // A blip keeps the session live: queue the keystrokes instead of dropping
    // them, then flush in order once the replacement channel is up (S.6: no
    // lost input). The backlog is bounded by the single-input limit.
    if (session.reconnecting) {
      this.queueInput(session, buffer)
      return { id: session.id, bytes: buffer.length }
    }
    try {
      session.channel.stream.write(buffer)
    } catch (error) {
      // The channel can die between the state check and the write; keep the
      // bytes and start a reconnect instead of failing the keystroke.
      session.errorText = errorText(error)
      if (!this.beginReconnect(session)) throw offlineError(error)
      this.queueInput(session, buffer)
    }
    return { id: session.id, bytes: buffer.length }
  }

  queueInput(session, buffer) {
    if (session.pendingInputBytes + buffer.length > this.limits.inputBytes) {
      throw new Error(`终端重连中，最多缓存 ${Math.floor(this.limits.inputBytes / 1024)} KB 输入`)
    }
    session.pendingInput.push(buffer)
    session.pendingInputBytes += buffer.length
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

  /**
   * Keep the live session (ring + shadow screen + reader pollers) and schedule
   * the first PTY re-open. Returns false when reconnects are not available, in
   * which case the caller must end the session.
   */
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
      session.reconnecting = false
      session.reconnectAttempts = 0
      session.reconnectTimer = null
      session.exitSeen = false
      session.exitCode = null
      // Snapshots only depend on the screen bytes, which survived the blip.
      session.snapshotCache = null
      this.attach(session)
      this.log('info', `[ssh-remote] terminal reconnected id=${session.id} attempt=${attempt}`)
      this.flushPendingInput(session)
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
    session.pendingInput = []
    session.pendingInputBytes = 0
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
    session.pendingInput = []
    session.pendingInputBytes = 0
  }

  /** Deliver queued keystrokes in order after a successful reconnect. */
  flushPendingInput(session) {
    const pending = session.pendingInput
    const bytes = session.pendingInputBytes
    session.pendingInput = []
    session.pendingInputBytes = 0
    if (pending.length === 0 || session.state !== 'live' || !session.channel) return
    try {
      session.channel.stream.write(Buffer.concat(pending))
    } catch (error) {
      session.errorText = errorText(error)
      if (this.beginReconnect(session)) {
        session.pendingInput = pending
        session.pendingInputBytes = bytes
      }
    }
  }

  /**
   * ssh2 exposes `Client.prototype.setNoDelay`; the pool owns sockets, so the
   * manager only pokes the client it already handed us. A failure here must
   * never block opening the PTY.
   */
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
      ...reconnectInfo(session)
    }
  }

  /**
   * Close a session. Closing the tab ends the remote process; a live session
   * becomes a `closed` tombstone (snapshot kept for 5 min), an already ended
   * session is released immediately. Closing an unknown id is a no-op success
   * (spec D.3: idempotent).
   */
  close(id) {
    const key = String(id ?? '').trim()
    if (!key || this.disposed) return { id: key, state: 'closed' }
    const session = this.sessions.get(key)
    if (!session) return { id: key, state: 'closed' }
    if (session.state === 'live') this.retire(session, 'user')
    else this.evict(session)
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
      this.evict(session)
    }
    this.sessions.clear()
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
        // The remote process ended (exit seen) or the user closed the tab:
        // that is final — never reconnect into a session the user ended.
        if (session.state !== 'live' || session.closing || session.exitSeen) {
          const ending = session.state === 'live'
          this.detach(session)
          if (ending) {
            session.closing = true
            session.state = 'dead'
            session.exitCode = typeof session.exitCode === 'number' ? session.exitCode : null
            this.touch(session)
            this.log('info', `[ssh-remote] terminal end id=${session.id} exit=${session.exitCode ?? 'unknown'}`)
          }
          this.wake(session)
          return
        }
        // Channel dropped without a remote exit: keep the ring/screen and
        // re-open the PTY for the same session (S.6 blip recovery).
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
    // A late 'error' on a detached EventEmitter would throw in the host
    // process; keep a no-op listener for the channel's remaining lifetime.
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
    // Feed the shadow terminal in order; `writeTail` also serializes snapshot
    // creation behind the pending parse so a reset never misses recent output.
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
        ...exitInfo(session),
        ...reconnectInfo(session),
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
        ...exitInfo(session),
        ...reconnectInfo(session)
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
    // Serve the newest parked poller (older ones were already answered empty
    // when the newer read arrived); each computes its answer from its cursor.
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
    // xterm's writer parses on timers; let queued writes settle before dispose
    // so a late parse cannot throw after the terminal is gone.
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