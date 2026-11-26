// Single-reader follow channel for bridge protocol v2 (spec §R.1/R.4/R.6).
//
// The remote generation log is the only source of truth. Exactly one reader may
// follow a session at a time; a reconnect continues from `lastSeq + 1`, and a
// range read is only allowed while no follow reader is attached (§R.4). This
// module is the state machine plus the two shell shapes; Stage A does not wire
// it to the SSH pool yet, it shadow-runs next to the legacy tail/poll path.

import { q } from '../util.js'
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_STALE_MS,
  EnvelopeDecoder,
  generationBaseSeq,
  HEARTBEAT_TYPE,
  isControlType,
  isGeneration,
  isTerminalType,
  parseMeta,
  SeqWatermark
} from './protocol.js'
import { LegacyLineAdapter } from './legacy-adapter.js'

export const FOLLOW_STATUS = Object.freeze({
  idle: 'idle',
  following: 'following',
  reconnecting: 'reconnecting',
  ended: 'ended',
  closed: 'closed'
})

export class FollowError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FollowError'
    this.code = code
  }
}

function positiveInt(value, label) {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1) throw new FollowError('bridge/protocol', `${label} must be a positive integer`)
  return number
}

/**
 * Build the awk range filter shared by follow and range reads.
 * Envelopes are encoded with a compact `"seq":N`, so awk can recover the seq
 * without a JSON parser on the remote host.
 */
function seqFilter(fromSeq, toSeq) {
  const from = positiveInt(fromSeq, 'fromSeq')
  const guard = toSeq === undefined || toSeq === null
    ? `v >= ${from}`
    : `v >= ${from} && v <= ${positiveInt(toSeq, 'toSeq')}`
  return [
    "awk 'index($0,\"\\\"seq\\\":\") > 0 {",
    '  line = $0',
    '  sub(/.*"seq":/, "", line)',
    '  sub(/[^0-9].*/, "", line)',
    '  v = line + 0',
    `  if (${guard}) print`,
    "}'"
  ].join(' ')
}

/**
 * Follow command for the single long-lived exec channel.
 *
 * The v1 tail used a byte offset (`tail -c`); seq is the only cursor here: a
 * range/line replay is filtered down to `seq >= fromSeq` and the local
 * watermark drops anything already projected. `tail -n +1 -f` also keeps the
 * channel open across appends without depending on file size or inode tricks.
 */
export function followCommand({ file, fromSeq = 1 } = {}) {
  if (!file) throw new FollowError('bridge/transport', 'follow needs a generation log file')
  return `tail -n +1 -f ${q(file)} | ${seqFilter(fromSeq)}`
}

/** One-shot range read: `fromSeq..toSeq` (both inclusive), never a follow. */
export function rangeReadCommand({ file, fromSeq, toSeq } = {}) {
  if (!file) throw new FollowError('bridge/transport', 'range read needs a generation log file')
  if (toSeq === undefined || toSeq === null) {
    throw new FollowError('bridge/protocol', 'range read needs an upper seq bound')
  }
  return `${seqFilter(fromSeq, toSeq)} ${q(file)}`
}

/**
 * Line-based follow for the v1-compatible generations (Stage B1).
 *
 * The remote log is still plain v1 JSONL, one frame per line, so the only
 * durable cursor is the physical line number:
 *
 *   seq = meta.baseSeq + lineNo    =>    line = lastSeq - baseSeq + 1
 *
 * `tail -n +N -f` starts exactly at that line; no byte offsets (`tail -c`) and
 * no seq-in-the-text awk filter are involved.
 */
export function followLineCommand({ file, fromLine = 1 } = {}) {
  if (!file) throw new FollowError('bridge/transport', 'follow needs a generation log file')
  const line = positiveInt(fromLine, 'fromLine')
  return `tail -n +${line} -f ${q(file)}`
}

/** One-shot line range `[fromLine, toLine]`, equivalent to the seq range. */
export function rangeLineCommand({ file, fromLine = 1, toLine } = {}) {
  if (!file) throw new FollowError('bridge/transport', 'range read needs a generation log file')
  if (toLine === undefined || toLine === null) {
    throw new FollowError('bridge/protocol', 'range read needs an upper line bound')
  }
  const from = positiveInt(fromLine, 'fromLine')
  const to = positiveInt(toLine, 'toLine')
  if (to < from) throw new FollowError('bridge/protocol', `invalid line range: ${from}..${to}`)
  // sed's line addressing is inclusive and never interprets the file content,
  // so a JSONL line starting with a shell metacharacter is irrelevant.
  return `sed -n '${from},${to}p' ${q(file)}`
}

/**
 * State of one session's single follow reader.
 *
 * Status: idle → following → reconnecting (backoff) → following, or → ended
 * via a terminal control frame / remote exit. A stale heartbeat only yields
 * `reconnecting`; it must never fail the turn (spec §R.6), so this class has no
 * failure callback at all.
 */
export class FollowChannel {
  constructor({
    sessionId = '',
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    staleMs = DEFAULT_STALE_MS,
    baseBackoffMs = 500,
    maxBackoffMs = 30000,
    watermark = null,
    decoder = null,
    onInvalid = null,
    lineMode = false,
    lineAdapter = null,
    now = () => Date.now()
  } = {}) {
    this.sessionId = String(sessionId ?? '')
    this.heartbeatMs = Math.max(1000, Number(heartbeatMs) || DEFAULT_HEARTBEAT_MS)
    this.staleMs = Math.max(this.heartbeatMs, Number(staleMs) || DEFAULT_STALE_MS)
    // v1-compatible logs have no seq field; the adapter derives seq from the
    // physical line, so this channel must exec a line cursor and a sed range.
    this.lineMode = Boolean(lineMode)
    this.lineAdapter = lineAdapter || null
    this.lineBuffer = Buffer.alloc(0)
    this.baseBackoffMs = Math.max(1, Number(baseBackoffMs) || 500)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Number(maxBackoffMs) || 30000)
    this.watermark = watermark || new SeqWatermark()
    this.decoder = decoder || new EnvelopeDecoder({ onInvalid })
    this.now = now
    this.status = FOLLOW_STATUS.idle
    this.generation = 0
    this.baseSeq = 0
    this.attempt = 0
    this.nextRetryAt = 0
    this.lastHeartbeatAt = 0
    this.terminal = null
  }

  get lastSeq() {
    return this.watermark.lastSeq
  }

  /** Next seq the remote should send: missing gap start, else lastSeq + 1. */
  get fromSeq() {
    return this.watermark.expecting
  }

  /**
   * Next physical line for a line-mode reader. Because seq = baseSeq + lineNo,
   * the watermark alone is enough to resume after a process restart:
   * `line = lastSeq - baseSeq + 1` (a pending gap starts at its own line).
   */
  get fromLine() {
    return Math.max(1, this.fromSeq - this.baseSeq)
  }

  /** The long-lived exec command for the current cursor. */
  commandFor(file) {
    return this.lineMode
      ? followLineCommand({ file, fromLine: this.fromLine })
      : followCommand({ file, fromSeq: this.fromSeq })
  }

  get active() {
    return this.status === FOLLOW_STATUS.following || this.status === FOLLOW_STATUS.reconnecting
  }

  /** The backoff for the current reconnect attempt (500, 1000, 2000, …). */
  backoffMs() {
    const exponent = Math.max(0, this.attempt - 1)
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** Math.min(exponent, 16))
  }

  /**
   * Attach the one allowed reader. A second attach throws `bridge/follow-busy`;
   * an ended/closed channel refuses to reopen (a new generation gets a new
   * channel through `rotate`).
   */
  open({ generation, baseSeq = 0, fromSeq } = {}) {
    if (this.active) {
      throw new FollowError('bridge/follow-busy', `session ${this.sessionId} already has a ${this.status} reader`)
    }
    if (this.status === FOLLOW_STATUS.ended || this.status === FOLLOW_STATUS.closed) {
      throw new FollowError('bridge/follow-ended', `session ${this.sessionId} follow channel is ${this.status}`)
    }
    const gen = isGeneration(generation) ? Number(generation) : this.generation || 1
    this.generation = requireGenerationNumber(gen)
    this.baseSeq = Math.max(0, Number(baseSeq) || 0)
    if (this.baseSeq > this.watermark.lastSeq) this.watermark.align(this.baseSeq)
    if (fromSeq !== undefined) this.watermark.resyncFrom(positiveInt(fromSeq, 'fromSeq'))
    if (this.lineMode) {
      this.lineAdapter = this.lineAdapter || new LegacyLineAdapter({
        sessionId: this.sessionId,
        generation: this.generation,
        baseSeq: this.baseSeq
      })
      this.lineAdapter.reset({
        generation: this.generation,
        baseSeq: this.baseSeq,
        lineNo: Math.max(0, this.fromSeq - this.baseSeq - 1)
      })
      this.lineBuffer = Buffer.alloc(0)
    }
    this.status = FOLLOW_STATUS.following
    this.attempt = 0
    this.nextRetryAt = 0
    this.terminal = null
    this.lastHeartbeatAt = this.now()
    return this.snapshot()
  }

  /** Alias used by callers that think in terms of "attach the channel". */
  attach(options = {}) {
    return this.open(options)
  }

  /**
   * Feed raw SSH stdout. Returns only what the projection may write: heartbeats
   * and other control frames are classified out (never written into a DSH
   * session), duplicates/gaps are reported instead of emitted.
   */
  feed(chunk) {
    const result = {
      events: [],
      control: [],
      dropped: [],
      gap: null,
      rotation: null,
      terminal: null
    }
    if (this.status === FOLLOW_STATUS.closed || this.status === FOLLOW_STATUS.ended) {
      result.dropped.push({ seq: null, reason: this.status })
      return result
    }
    // Any bytes from the transport are liveness, even if the frame is later
    // classified as control/duplicate. Heartbeat synthesis only fills silence.
    this.lastHeartbeatAt = this.now()
    const envelopes = this.lineMode ? this.decodeLines(chunk, result) : this.decoder.feed(chunk)
    for (const envelope of envelopes) {
      if (this.sessionId && envelope.sessionId && envelope.sessionId !== this.sessionId) {
        result.dropped.push({ seq: envelope.seq, reason: 'foreign-session' })
        continue
      }
      if (envelope.generation < this.generation) {
        result.dropped.push({ seq: envelope.seq, reason: 'stale-generation' })
        continue
      }
      if (envelope.generation > this.generation) {
        result.dropped.push({ seq: envelope.seq, reason: 'future-generation' })
        result.rotation = { fromGeneration: this.generation, toGeneration: envelope.generation }
        continue
      }
      const verdict = this.watermark.accept(envelope)
      if (!verdict.ok) {
        result.dropped.push({ seq: envelope.seq, reason: verdict.reason })
        if (verdict.reason === 'gap') result.gap = { from: verdict.missingFrom, to: verdict.missingTo }
        continue
      }
      if (isControlType(envelope.type)) {
        if (envelope.type === HEARTBEAT_TYPE) this.lastHeartbeatAt = this.now()
        result.control.push(envelope)
        if (isTerminalType(envelope.type)) {
          this.status = FOLLOW_STATUS.ended
          this.terminal = { type: envelope.type, seq: envelope.seq, payload: envelope.payload ?? {} }
          result.terminal = { ...this.terminal }
        }
        continue
      }
      result.events.push(envelope)
    }
    return result
  }

  /**
   * Split v1 JSONL bytes into complete physical lines and adapt each one.
   * Partial lines stay buffered across chunks and across reconnects (the next
   * exec starts at the line that still needs its first byte).
   */
  decodeLines(chunk, result) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    this.lineBuffer = this.lineBuffer.length === 0 ? bytes : Buffer.concat([this.lineBuffer, bytes])
    const envelopes = []
    let index = this.lineBuffer.indexOf(10)
    while (index >= 0) {
      const raw = this.lineBuffer.subarray(0, index).toString('utf8')
      this.lineBuffer = this.lineBuffer.subarray(index + 1)
      const adapted = this.lineAdapter.adaptDetailed(raw.replace(/\r+$/u, ''))
      if (adapted.ok) {
        envelopes.push(adapted.envelope)
      } else {
        // The physical line owns its seq even when it cannot be parsed. Advance
        // the watermark over it; otherwise one blank line leaves a permanent
        // gap and every later seq is dropped as non-contiguous.
        if (adapted.seq !== null && adapted.seq !== undefined) {
          const expected = this.watermark.expecting
          if (adapted.seq > expected) result.gap = { from: expected, to: adapted.seq - 1 }
          this.watermark.align(adapted.seq)
        }
        result.dropped.push({ seq: adapted.seq ?? null, reason: 'invalid', lineNo: adapted.lineNo, error: adapted.error })
      }
      index = this.lineBuffer.indexOf(10)
    }
    return envelopes
  }

  /**
   * The channel dropped. Report the cursor for the reconnect exec, the bounded
   * exponential backoff, and keep the turn alive (no failTurn — §R.6).
   */
  onDisconnect(now = this.now()) {
    if (this.status === FOLLOW_STATUS.ended || this.status === FOLLOW_STATUS.closed) {
      return { status: this.status, terminal: this.terminal, fromSeq: this.fromSeq, reconnect: false }
    }
    if (this.lineMode) {
      // `tail -n +N` will replay the whole incomplete line; drop the partial
      // copy so it is not prefixed onto the replayed bytes. The adapter may be
      // ahead of the watermark after a rejected gap frame, so re-anchor it to
      // the line the reconnect will actually start from.
      this.lineBuffer = Buffer.alloc(0)
      this.lineAdapter?.reset({
        generation: this.generation,
        baseSeq: this.baseSeq,
        lineNo: Math.max(0, this.fromSeq - this.baseSeq - 1)
      })
    }
    this.attempt += 1
    this.status = FOLLOW_STATUS.reconnecting
    this.nextRetryAt = now + this.backoffMs()
    return {
      status: this.status,
      attempt: this.attempt,
      delayMs: this.nextRetryAt - now,
      nextRetryAt: this.nextRetryAt,
      fromSeq: this.fromSeq,
      generation: this.generation,
      reconnect: true
    }
  }

  reconnectDue(now = this.now()) {
    return this.status === FOLLOW_STATUS.reconnecting && now >= this.nextRetryAt
  }

  /** Re-attach after the backoff: the next exec starts at `fromSeq`. */
  onReconnect(now = this.now()) {
    if (this.status === FOLLOW_STATUS.ended || this.status === FOLLOW_STATUS.closed) {
      throw new FollowError('bridge/follow-ended', `session ${this.sessionId} follow channel is ${this.status}`)
    }
    if (this.status !== FOLLOW_STATUS.reconnecting && this.status !== FOLLOW_STATUS.following) {
      throw new FollowError('bridge/follow-idle', `session ${this.sessionId} has no channel to reconnect`)
    }
    this.status = FOLLOW_STATUS.following
    this.attempt = 0
    this.nextRetryAt = 0
    this.lastHeartbeatAt = now
    return { fromSeq: this.fromSeq, generation: this.generation }
  }

  /**
   * Host-synthesized heartbeat (Stage B1). The remote v1 runtime does not emit
   * `bridge/heartbeat`, so the host fills a 5s data gap with a local heartbeat.
   * It is a liveness signal only: no seq is consumed, nothing is written to the
   * generation log, and it never reaches the projection.
   */
  synthesizeHeartbeat(now = this.now()) {
    if (this.status !== FOLLOW_STATUS.following) return null
    if (now - this.lastHeartbeatAt < this.heartbeatMs) return null
    this.lastHeartbeatAt = now
    return { type: HEARTBEAT_TYPE, synthetic: true, at: new Date(now).toISOString() }
  }

  /**
   * Liveness check. A beat older than `staleMs` moves the channel to
   * reconnecting and returns 'disconnected'; the caller reconnects with
   * `fromSeq`. It never ends the turn.
   */
  checkLiveness(now = this.now()) {
    if (this.status !== FOLLOW_STATUS.following) return this.status
    if (this.lastHeartbeatAt > 0 && now - this.lastHeartbeatAt > this.staleMs) {
      this.status = FOLLOW_STATUS.reconnecting
      this.attempt += 1
      this.nextRetryAt = now + this.backoffMs()
      return 'disconnected'
    }
    return this.status
  }

  /**
   * The remote runtime booted a new generation: adopt its meta. Seq stays
   * monotonic across generations, so the watermark jumps to the new baseSeq.
   */
  rotate(meta) {
    const parsed = parseMeta(meta) || (meta && typeof meta === 'object' ? meta : {})
    const generation = requireGenerationNumber(parsed.generation)
    if (this.generation && generation < this.generation) {
      throw new FollowError('bridge/generation', `generation cannot move backwards (${this.generation} → ${generation})`)
    }
    const baseSeq = generationBaseSeq(parsed) || this.watermark.lastSeq
    this.generation = generation
    this.baseSeq = baseSeq
    this.watermark.align(baseSeq)
    this.status = FOLLOW_STATUS.following
    this.attempt = 0
    this.nextRetryAt = 0
    this.terminal = null
    this.lastHeartbeatAt = this.now()
    if (this.lineMode) {
      // A new generation starts its own file at line 1. The adapter seq base is
      // the new meta baseSeq; if the meta is stale the watermark will report a
      // duplicate instead of silently replaying (B2 must advance meta.lastSeq).
      this.lineBuffer = Buffer.alloc(0)
      this.lineAdapter?.reset({ generation, baseSeq, lineNo: 0 })
    }
    return { generation, baseSeq, fromSeq: this.fromSeq }
  }

  /** Skip an unrecoverable gap: resume at `seq` and let the remote replay it. */
  resyncFrom(seq) {
    const result = this.watermark.resyncFrom(seq)
    this.decoder.reset()
    if (this.lineMode) {
      this.lineBuffer = Buffer.alloc(0)
      this.lineAdapter?.reset({
        generation: this.generation,
        baseSeq: this.baseSeq,
        lineNo: Math.max(0, result.from - this.baseSeq - 1)
      })
    }
    return result
  }

  /**
   * Range read for a hole. It is mutually exclusive with follow: while any
   * follow reader is attached this throws `bridge/poll-concurrent`.
   */
  beginRangeRead({ file, fromSeq = this.fromSeq, toSeq } = {}) {
    if (this.active) {
      throw new FollowError('bridge/poll-concurrent', 'range read cannot run while follow is active')
    }
    const from = positiveInt(fromSeq, 'fromSeq')
    const to = positiveInt(toSeq, 'toSeq')
    if (this.lineMode) {
      // seq = baseSeq + lineNo, so the range translates one-to-one.
      const fromLine = Math.max(1, from - this.baseSeq)
      const toLine = Math.max(fromLine, to - this.baseSeq)
      return {
        command: rangeLineCommand({ file, fromLine, toLine }),
        fromSeq: from,
        toSeq: to,
        fromLine,
        toLine
      }
    }
    return {
      command: rangeReadCommand({ file, fromSeq: from, toSeq: to }),
      fromSeq: from,
      toSeq: to
    }
  }

  close(reason = 'closed') {
    if (this.status === FOLLOW_STATUS.closed) return false
    this.status = FOLLOW_STATUS.closed
    this.terminal = this.terminal || { type: 'closed', seq: this.lastSeq, payload: { reason } }
    return true
  }

  snapshot() {
    return {
      sessionId: this.sessionId,
      status: this.status,
      generation: this.generation,
      baseSeq: this.baseSeq,
      lastSeq: this.lastSeq,
      fromSeq: this.fromSeq,
      fromLine: this.fromLine,
      lineMode: this.lineMode,
      attempt: this.attempt,
      nextRetryAt: this.nextRetryAt,
      heartbeatAgeMs: this.lastHeartbeatAt ? this.now() - this.lastHeartbeatAt : null,
      terminal: this.terminal ? { ...this.terminal } : null,
      pendingGap: this.watermark.waitingFor()
    }
  }
}

/**
 * One follow channel per session. `open` is the only way in, so a second
 * reader for the same session fails loudly instead of silently splitting events.
 */
export class FollowRegistry {
  constructor() {
    this.channels = new Map()
  }

  get size() {
    return this.channels.size
  }

  open(sessionId, options = {}) {
    const id = String(sessionId ?? '')
    if (!id) throw new FollowError('bridge/protocol', 'follow needs a session id')
    if (this.channels.has(id)) {
      throw new FollowError('bridge/follow-busy', `session ${id} already has a follow reader`)
    }
    const channel = new FollowChannel({ sessionId: id, ...options })
    this.channels.set(id, channel)
    return channel
  }

  get(sessionId) {
    return this.channels.get(String(sessionId ?? '')) || null
  }

  close(sessionId, reason = 'closed') {
    const id = String(sessionId ?? '')
    const channel = this.channels.get(id)
    if (!channel) return false
    channel.close(reason)
    this.channels.delete(id)
    return true
  }

  closeAll(reason = 'disposed') {
    for (const [id] of this.channels) this.close(id, reason)
  }
}

function requireGenerationNumber(value) {
  if (!isGeneration(value)) throw new FollowError('bridge/generation', `invalid generation: ${value}`)
  return Number(value)
}