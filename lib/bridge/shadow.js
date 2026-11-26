// Shadow projector for bridge protocol v2, stage B1.
//
// The legacy tail/poll transport keeps projecting exactly as before. This module
// is a sidecar: every complete v1 JSONL line that the legacy path parses is also
// fed through the host-side adapter and a seq watermark, and the resulting
// divergence counters are what decide whether v2 can become the only reader.
//
// It deliberately never writes into the local DSH session and never opens its
// own SSH channel: `prepareShadow` is called from the existing tail start-up,
// and `shadowConsume` is called from the existing line parser.

import { DEFAULT_HEARTBEAT_MS, DEFAULT_STALE_MS, SeqWatermark, generationBaseSeq, isGeneration, resolveProtocolMode } from './protocol.js'
import { LegacyLineAdapter } from './legacy-adapter.js'

export const SHADOW_STATUS = Object.freeze({
  idle: 'idle',
  following: 'following',
  reconnecting: 'reconnecting',
  ended: 'ended',
  closed: 'closed'
})

function nonNegativeInt(value, fallback = 0) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback
}

/**
 * One sidecar reader for one generation log.
 *
 * Consume contract: one call per physical log line, in file order. Invalid JSON
 * still consumes a line number (the adapter advances), which makes the next
 * valid envelope show up as a seq gap; that is intentional, because the seq is
 * the file position, not a count of useful frames.
 */
export class ShadowProjector {
  constructor({
    sessionId = '',
    generation = 1,
    baseSeq = 0,
    lineNo = 0,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    staleMs = DEFAULT_STALE_MS,
    watermark = null,
    adapter = null,
    now = () => Date.now()
  } = {}) {
    this.sessionId = String(sessionId ?? '')
    this.generation = Number(generation)
    this.baseSeq = nonNegativeInt(baseSeq)
    this.lineNo = nonNegativeInt(lineNo)
    this.heartbeatMs = Math.max(1000, Number(heartbeatMs) || DEFAULT_HEARTBEAT_MS)
    this.staleMs = Math.max(this.heartbeatMs, Number(staleMs) || DEFAULT_STALE_MS)
    this.now = now
    this.status = SHADOW_STATUS.following
    this.watermark = watermark || new SeqWatermark()
    if (this.watermark.lastSeq < this.baseSeq + this.lineNo) {
      this.watermark.align(this.baseSeq + this.lineNo)
    }
    this.adapter = adapter || new LegacyLineAdapter({
      sessionId: this.sessionId,
      generation: this.generation,
      baseSeq: this.baseSeq,
      lineNo: this.lineNo,
      now: () => new Date(this.now()).toISOString()
    })
    this.stats = {
      v1Lines: 0,
      v2Lines: 0,
      missing: 0,
      duplicate: 0,
      invalid: 0,
      resets: 0,
      syntheticHeartbeats: 0,
      reconnects: 0,
      firstDivergence: null
    }
    this.lastDataAt = this.now()
    this.lastHeartbeatAt = this.lastDataAt
    this.terminal = null
  }

  get lastSeq() {
    return this.watermark.lastSeq
  }

  get fromLine() {
    return Math.max(1, this.watermark.expecting - this.baseSeq)
  }

  cursor() {
    return {
      sessionId: this.sessionId,
      generation: this.generation,
      baseSeq: this.baseSeq,
      lineNo: this.lineNo,
      lastSeq: this.watermark.lastSeq
    }
  }

  /** A generation rotation or a journal restore, without counting as a reset. */
  reconfigure({ sessionId = this.sessionId, generation = this.generation, baseSeq = this.baseSeq, lineNo = 0 } = {}) {
    this.sessionId = String(sessionId ?? '')
    this.generation = Number(generation)
    this.baseSeq = nonNegativeInt(baseSeq)
    this.lineNo = nonNegativeInt(lineNo)
    this.adapter.reset({ generation: this.generation, baseSeq: this.baseSeq, lineNo: this.lineNo })
    // Seq stays monotonic across generations: if the new generation's meta is
    // behind the watermark (stale meta write), keep the watermark and report a
    // divergence rather than replaying seqs.
    if (this.watermark.lastSeq < this.baseSeq + this.lineNo) {
      this.watermark.align(this.baseSeq + this.lineNo)
    } else if (this.baseSeq + this.lineNo < this.watermark.lastSeq) {
      this.noteDivergence({ lineNo: this.lineNo, seq: this.watermark.lastSeq, reason: 'baseSeq-behind-watermark' })
    }
    this.status = SHADOW_STATUS.following
    this.terminal = null
    this.touch()
    return this.snapshot()
  }

  touch(now = this.now()) {
    this.lastDataAt = now
    this.lastHeartbeatAt = now
    if (this.status === SHADOW_STATUS.reconnecting) this.status = SHADOW_STATUS.following
  }

  noteDivergence(entry) {
    if (!this.stats.firstDivergence) {
      this.stats.firstDivergence = {
        lineNo: entry.lineNo ?? null,
        seq: entry.seq ?? null,
        reason: String(entry.reason || 'divergence')
      }
    }
  }

  /**
   * Feed one physical line. `frame` is the already parsed object when the v1
   * path has it; a raw string is accepted for tests and corrupt lines.
   */
  consume(rawLineOrFrame, frame = null) {
    if (this.status === SHADOW_STATUS.closed || this.status === SHADOW_STATUS.ended) {
      return { ok: false, reason: this.status, lineNo: null, seq: null, envelope: null }
    }
    this.stats.v1Lines += 1
    this.touch()
    const result = this.adapter.adaptDetailed(frame ?? rawLineOrFrame)
    // The adapter is the only cursor owner; mirror it so journal snapshots and
    // reconnect line calculations see the line that was just consumed.
    this.lineNo = result.lineNo
    if (!result.ok) {
      this.stats.invalid += 1
      // A blank/corrupt line still owns its physical seq. Align the watermark
      // over it so the next valid line is contiguous; without this one bad line
      // would leave a pending gap that swallows every event after it.
      this.noteDivergence({ lineNo: result.lineNo, seq: result.seq, reason: 'invalid' })
      if (result.seq !== null && result.seq !== undefined) {
        const expected = this.watermark.expecting
        if (result.seq > expected) {
          this.stats.missing += result.seq - expected
          this.noteDivergence({ lineNo: result.lineNo, seq: expected, reason: 'gap' })
        }
        this.watermark.align(result.seq)
      }
      return { ...result, reason: 'invalid' }
    }
    const verdict = this.watermark.accept(result.envelope)
    if (!verdict.ok) {
      if (verdict.reason === 'gap') {
        const from = Number(verdict.missingFrom)
        const to = Number(verdict.missingTo)
        this.stats.missing += Number.isSafeInteger(from) && Number.isSafeInteger(to) ? Math.max(1, to - from + 1) : 1
        this.noteDivergence({ lineNo: result.lineNo, seq: result.seq, reason: 'gap' })
        return { ...result, ok: false, reason: 'gap', gap: { from, to }, pendingGap: verdict.pendingGap }
      }
      if (verdict.reason === 'duplicate' || verdict.reason === 'duplicate-event') this.stats.duplicate += 1
      this.noteDivergence({ lineNo: result.lineNo, seq: result.seq, reason: verdict.reason })
      return { ...result, ok: false, reason: verdict.reason }
    }
    this.stats.v2Lines += 1
    return { ...result, reason: 'ok' }
  }

  /**
   * The remote log was recreated or truncated. Physical line numbers restart,
   * so the cursor jumps to `lastSeq + 1`; the next line gets a fresh seq and
   * cannot collide with anything already projected.
   */
  reset(reason = 'reset') {
    const nextBase = Math.max(this.baseSeq, this.watermark.lastSeq)
    this.baseSeq = nextBase
    this.lineNo = 0
    this.adapter.reset({ generation: this.generation, baseSeq: nextBase, lineNo: 0 })
    this.watermark.align(nextBase)
    this.stats.resets += 1
    this.status = SHADOW_STATUS.following
    this.touch()
    return { reason, baseSeq: nextBase, lineNo: 0, lastSeq: this.watermark.lastSeq }
  }

  /**
   * Host heartbeat: after `heartbeatMs` without a line, emit a local beat. It is
   * never persisted and consumes no seq; it only keeps liveness alive while the
   * transport itself is healthy.
   */
  tick(now = this.now()) {
    if (this.status !== SHADOW_STATUS.following) return null
    if (now - this.lastDataAt < this.heartbeatMs) return null
    if (now - this.lastHeartbeatAt < this.heartbeatMs) return null
    this.lastHeartbeatAt = now
    this.stats.syntheticHeartbeats += 1
    return { type: 'bridge/heartbeat', synthetic: true, at: new Date(now).toISOString() }
  }

  /**
   * Liveness is based on heartbeats (real or synthesized), never on log data:
   * a silent but healthy stream gets synthetic beats, while a dead transport
   * stops ticking and becomes `reconnecting` after `staleMs`. This only changes
   * the shadow status; it never fails the turn.
   */
  liveness(now = this.now()) {
    if (this.status === SHADOW_STATUS.ended || this.status === SHADOW_STATUS.closed) return this.status
    if (now - this.lastHeartbeatAt > this.staleMs) {
      if (this.status !== SHADOW_STATUS.reconnecting) {
        this.status = SHADOW_STATUS.reconnecting
        this.stats.reconnects += 1
      }
      return 'reconnecting'
    }
    if (this.status === SHADOW_STATUS.reconnecting) this.status = SHADOW_STATUS.following
    return 'following'
  }

  end(terminal = null) {
    this.status = SHADOW_STATUS.ended
    this.terminal = terminal
    return this.snapshot()
  }

  close(reason = 'closed') {
    this.status = SHADOW_STATUS.closed
    this.terminal = this.terminal || { type: 'closed', payload: { reason } }
    return false
  }

  snapshot() {
    return {
      sessionId: this.sessionId,
      status: this.status,
      generation: this.generation,
      baseSeq: this.baseSeq,
      lineNo: this.lineNo,
      lastSeq: this.watermark.lastSeq,
      fromLine: this.fromLine,
      heartbeatAgeMs: this.lastHeartbeatAt ? this.now() - this.lastHeartbeatAt : null,
      terminal: this.terminal,
      stats: { ...this.stats, firstDivergence: this.stats.firstDivergence ? { ...this.stats.firstDivergence } : null }
    }
  }
}

/**
 * Create/reuse the shadow sidecar for a session. Called right before the one
 * legacy tail is started, so the sidecar shares that tail's byte stream.
 *
 * Only SDK generations participate: the headless transport rotates
 * `turn-<n>.jsonl` files, which has no generation/line ordinal that the adapter
 * could map to a monotonic seq.
 */
export async function prepareShadow(state, bridge) {
  if (!state || state.closed) return null
  let mode = 'shadow'
  try {
    mode = resolveProtocolMode(bridge?.store?.settings)
  } catch {
    // keep shadow default
  }
  if (mode !== 'shadow') {
    state.shadow = null
    return null
  }
  const generation = Number(state.sdk?.generation)
  if (!isGeneration(generation)) {
    state.shadow = null
    return null
  }
  if (state.shadow && state.shadow.generation === generation && state.shadow.status !== SHADOW_STATUS.closed) {
    return state.shadow
  }
  // boot/adopt already put baseSeq on the sdk object; only fall back to a
  // one-shot meta read when that is missing (no second log reader either way).
  let metaBase = Number.isSafeInteger(Number(state.sdk?.baseSeq)) && Number(state.sdk.baseSeq) >= 0
    ? Number(state.sdk.baseSeq)
    : null
  if (metaBase === null) {
    let meta = null
    try {
      meta = await bridge.readSdkMeta(state)
    } catch {
      meta = null
    }
    metaBase = meta && Number(meta.generation) === generation ? generationBaseSeq(meta) : null
  }
  const cursor = state.shadowCursor && Number(state.shadowCursor.generation) === generation ? state.shadowCursor : null
  // A generation roll must continue after the last seq already projected, even
  // when the previous meta was never advanced (B1 has no remote writer). The
  // journal cursor is the durable high-water mark; B2 must also persist it into
  // meta.baseSeq before v2 becomes the only reader.
  const priorLast = Math.max(
    nonNegativeInt(state.shadowCursor?.lastSeq),
    state.shadow && Number(state.shadow.generation) !== generation ? state.shadow.lastSeq : 0
  )
  const baseSeq = cursor
    ? Math.max(metaBase ?? 0, nonNegativeInt(cursor.baseSeq))
    : Math.max(metaBase ?? 0, priorLast)
  const lineNo = nonNegativeInt(cursor?.lineNo)
  state.shadow = new ShadowProjector({
    sessionId: state.remoteSessionId || state.localSessionId || '',
    generation,
    baseSeq,
    lineNo,
    now: () => Date.now()
  })
  if (typeof bridge?.log === 'function') {
    bridge.log('info', `bridge: shadow reader attached for ${state.localSessionId} (generation ${generation}, baseSeq ${baseSeq}, line ${lineNo + 1})`)
  }
  return state.shadow
}

/** Sidecar feed that can never break the v1 projection. */
export function shadowConsume(state, rawLine, frame, onError = null) {
  const shadow = state?.shadow
  if (!shadow) return null
  try {
    return shadow.consume(rawLine, frame)
  } catch (error) {
    try {
      onError?.(error)
    } catch {
      // ignore logging failures
    }
    return null
  }
}

/** Sidecar reset on a recreated/truncated log; same never-throw contract. */
export function shadowReset(state, reason = 'reset', onError = null) {
  const shadow = state?.shadow
  if (!shadow) return null
  try {
    return shadow.reset(reason)
  } catch (error) {
    try {
      onError?.(error)
    } catch {
      // ignore logging failures
    }
    return null
  }
}