// Bridge protocol v2 (spec section R).
//
// This module is the single definition of the wire format the remote session
// bridge is converging on: the envelope every remote event is wrapped in, the
// generation metadata (`out.<generation>.jsonl` + `meta.json`), a line decoder
// that survives arbitrary SSH chunk boundaries, and the local sequence
// watermark that makes the projection into a DSH session idempotent.
//
// It has no filesystem, network or bridge imports, so the host plugin and the
// tests use exactly the same rules. Stage A ships these helpers as a shadow:
// the live `streaming.js` tail still consumes the v1 JSONL frames, while the
// generation files and meta.json below are already written by the SDK boot.

import { randomUUID } from 'node:crypto'

export const PROTOCOL_VERSION = 2
export const META_FILE = 'meta.json'
export const OUT_FILE_PREFIX = 'out.'
export const OUT_FILE_SUFFIX = '.jsonl'

// Heartbeats are the only liveness signal of the single follow channel; the
// spec fixes both numbers (5s beat, 15s stale) so a reconnect can be told apart
// from a dead turn.
export const DEFAULT_HEARTBEAT_MS = 5000
export const DEFAULT_STALE_MS = 15000
export const MAX_EVENT_IDS = 512

const CONTROL_PREFIX = 'bridge/'
export const HEARTBEAT_TYPE = 'bridge/heartbeat'
const TERMINAL_TYPE_SET = new Set(['bridge/end', 'bridge/runner-exit', 'bridge/closed'])
export const TERMINAL_TYPES = Object.freeze([...TERMINAL_TYPE_SET])

const ENVELOPE_ORDER = ['v', 'sessionId', 'generation', 'seq', 'eventId', 'ts', 'type', 'turnId', 'stepId', 'payload']

/** True when a DSH session must never see this type (bridge control frame). */
export function isControlType(type) {
  return typeof type === 'string' && type.startsWith(CONTROL_PREFIX)
}

/** True for the control frames that close the channel for good. */
export function isTerminalType(type) {
  return TERMINAL_TYPE_SET.has(type)
}

/** A positive integer generation number (1 is the first runtime boot). */
export function isGeneration(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 1
}

/** Validate a generation, throwing the same error everywhere. */
export function requireGeneration(value) {
  if (!isGeneration(value)) throw new RangeError(`invalid bridge generation: ${value}`)
  return Number(value)
}

/** Coerce an optional seq floor (0 or a positive integer) to a safe number. */
export function floorSeq(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : 0
}

/** `out.3.jsonl` for generation 3. Throws on an invalid generation. */
export function generationFileName(generation) {
  return `${OUT_FILE_PREFIX}${requireGeneration(generation)}${OUT_FILE_SUFFIX}`
}

/** Pull `3` out of `out.3.jsonl`, or 0 when the name is not generation-based. */
export function generationFromFileName(file) {
  const match = String(file ?? '').match(/out\.(\d+)\.jsonl$/u)
  if (!match) return 0
  const generation = Number(match[1])
  return isGeneration(generation) ? generation : 0
}

/* ------------------------------------------------------------------------- *
 * meta.json
 * ------------------------------------------------------------------------- */

/**
 * The metadata written next to each generation log.
 *
 * `baseSeq` is the last sequence number allocated by an earlier generation, so
 * the first envelope of this generation has `seq === baseSeq + 1`. `lastSeq` is
 * this generation's own high-water mark; Stage A keeps it equal to `baseSeq`
 * until the v2 writer exists, and the writer (Stage B) advances it whenever it
 * flushes. `lastSeq` is a forward-compatible addition to the shape in R.3
 * (documented in `analysis/0.5.0-bridge/protocol.md`).
 */
export function buildMeta({
  generation = 1,
  baseSeq = 0,
  lastSeq,
  sessionId = '',
  workspaceId = '',
  dshVersion = '',
  protocolVersion = PROTOCOL_VERSION,
  createdAt
} = {}) {
  if (Number(protocolVersion) !== PROTOCOL_VERSION) {
    throw new RangeError(`invalid bridge protocol version: ${protocolVersion}`)
  }
  const gen = requireGeneration(generation)
  const base = floorSeq(baseSeq)
  const last = lastSeq === undefined ? base : Math.max(base, floorSeq(lastSeq))
  return {
    protocolVersion: PROTOCOL_VERSION,
    generation: gen,
    baseSeq: base,
    lastSeq: last,
    sessionId: String(sessionId ?? ''),
    workspaceId: String(workspaceId ?? ''),
    dshVersion: String(dshVersion ?? ''),
    createdAt: String(createdAt ?? new Date().toISOString())
  }
}

/** Parse a meta.json blob. Anything malformed or v1 returns null (no throw). */
export function parseMeta(raw) {
  let value = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    try {
      value = JSON.parse(text)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (Number(value.protocolVersion) !== PROTOCOL_VERSION) return null
  if (!isGeneration(value.generation)) return null
  const baseSeq = floorSeq(value.baseSeq)
  const lastSeq = Math.max(baseSeq, floorSeq(value.lastSeq ?? baseSeq))
  return {
    protocolVersion: PROTOCOL_VERSION,
    generation: Number(value.generation),
    baseSeq,
    lastSeq,
    sessionId: String(value.sessionId ?? ''),
    workspaceId: String(value.workspaceId ?? ''),
    dshVersion: String(value.dshVersion ?? ''),
    createdAt: String(value.createdAt ?? '')
  }
}

/** Generation for the next runtime boot. Missing/broken meta starts at 1. */
export function nextGeneration(meta) {
  return isGeneration(meta?.generation) ? Number(meta.generation) + 1 : 1
}

/** Seq the next generation starts after (prior `lastSeq`, else `baseSeq`). */
export function generationBaseSeq(meta) {
  return Math.max(floorSeq(meta?.baseSeq), floorSeq(meta?.lastSeq))
}

/* ------------------------------------------------------------------------- *
 * Envelope
 * ------------------------------------------------------------------------- */

/**
 * Validate an envelope object. Returns a list of human-readable problems;
 * an empty list means the envelope is safe to project.
 */
export function validateEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['envelope is not an object']
  const errors = []
  if (value.v !== PROTOCOL_VERSION) errors.push(`v must be ${PROTOCOL_VERSION}`)
  if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) {
    errors.push('sessionId must be a non-empty string')
  }
  if (!isGeneration(value.generation)) errors.push('generation must be a positive integer')
  if (!Number.isSafeInteger(value.seq) || value.seq < 1) errors.push('seq must be a positive integer')
  if (typeof value.eventId !== 'string' || value.eventId.length === 0) {
    errors.push('eventId must be a non-empty string')
  }
  if (typeof value.ts !== 'string' || value.ts.length === 0) errors.push('ts must be a non-empty string')
  if (typeof value.type !== 'string' || value.type.length === 0) errors.push('type must be a non-empty string')
  if (value.payload === null || typeof value.payload !== 'object' || Array.isArray(value.payload)) {
    errors.push('payload must be an object')
  }
  for (const key of ['turnId', 'stepId']) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length === 0)) {
      errors.push(`${key} must be a non-empty string when present`)
    }
  }
  return errors
}

/** Build a validated envelope; fills `eventId`/`ts` when the caller omits them. */
export function createEnvelope(input = {}) {
  const envelope = {
    v: PROTOCOL_VERSION,
    sessionId: String(input.sessionId ?? ''),
    generation: requireGeneration(input.generation),
    seq: Number(input.seq),
    eventId: input.eventId ? String(input.eventId) : randomUUID(),
    ts: input.ts ? String(input.ts) : new Date().toISOString(),
    type: String(input.type ?? ''),
    payload: input.payload === undefined ? {} : input.payload
  }
  if (input.turnId !== undefined && input.turnId !== '') envelope.turnId = String(input.turnId)
  if (input.stepId !== undefined && input.stepId !== '') envelope.stepId = String(input.stepId)
  const errors = validateEnvelope(envelope)
  if (errors.length > 0) throw new TypeError(`invalid bridge envelope: ${errors.join('; ')}`)
  return envelope
}

/** One JSONL line with a fixed key order (`seq` stays easy to awk). */
export function encodeEnvelope(envelope) {
  const errors = validateEnvelope(envelope)
  if (errors.length > 0) throw new TypeError(`invalid bridge envelope: ${errors.join('; ')}`)
  const ordered = {}
  for (const key of ENVELOPE_ORDER) {
    if (envelope[key] !== undefined) ordered[key] = envelope[key]
  }
  ordered.payload = envelope.payload
  return `${JSON.stringify(ordered)}\n`
}

/** Parse one line. Blank lines yield null; broken/invalid lines yield null. */
export function parseEnvelopeLine(line) {
  return decodeEnvelopeLine(line).envelope
}

/** Parse one line and keep the reason a line was ignored (diagnostics). */
export function decodeEnvelopeLine(line) {
  const raw = String(line ?? '').replace(/\r+$/u, '')
  if (raw.trim().length === 0) return { ok: false, error: 'empty line', envelope: null, raw }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, error: `invalid json: ${error.message}`, envelope: null, raw }
  }
  const errors = validateEnvelope(parsed)
  if (errors.length > 0) return { ok: false, error: errors.join('; '), envelope: null, raw }
  return { ok: true, error: null, envelope: parsed, raw }
}

/** A heartbeat control frame (never written into a DSH session). */
export function createHeartbeat({ sessionId, generation, seq, eventId, ts } = {}) {
  const at = ts ?? new Date().toISOString()
  return createEnvelope({
    sessionId,
    generation,
    seq,
    eventId,
    ts: at,
    type: HEARTBEAT_TYPE,
    payload: { at }
  })
}

export function isHeartbeat(envelope) {
  return envelope?.type === HEARTBEAT_TYPE
}

/* ------------------------------------------------------------------------- *
 * Streaming line decoder
 * ------------------------------------------------------------------------- */

/**
 * Turns SSH stdout chunks into complete envelopes.
 *
 * SSH splits at arbitrary byte boundaries, including in the middle of a UTF-8
 * rune, so framing is done on raw bytes: a partial line stays in a Buffer until
 * its newline arrives and only complete lines are decoded as UTF-8. A line
 * longer than `maxBufferBytes` is dropped instead of growing without bound; the
 * next newline resynchronizes the stream.
 */
export class EnvelopeDecoder {
  constructor({ maxBufferBytes = 4 * 1024 * 1024, onInvalid = null } = {}) {
    this.maxBufferBytes = maxBufferBytes
    this.onInvalid = onInvalid
    this.buffer = Buffer.alloc(0)
    this.dropping = false
    this.stats = { chunks: 0, bytes: 0, lines: 0, invalid: 0, droppedBytes: 0 }
  }

  reset() {
    this.buffer = Buffer.alloc(0)
    this.dropping = false
  }

  feed(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8')
    if (bytes.length === 0) return []
    this.stats.chunks += 1
    this.stats.bytes += bytes.length
    let data = Buffer.concat([this.buffer, bytes])
    this.buffer = Buffer.alloc(0)
    if (this.dropping) {
      const newline = data.indexOf(0x0a)
      if (newline < 0) {
        this.stats.droppedBytes += data.length
        return []
      }
      this.stats.droppedBytes += newline + 1
      data = data.subarray(newline + 1)
      this.dropping = false
    }
    const lastNewline = data.lastIndexOf(0x0a)
    const complete = lastNewline < 0 ? Buffer.alloc(0) : data.subarray(0, lastNewline + 1)
    if (lastNewline >= 0) this.buffer = Buffer.from(data.subarray(lastNewline + 1))
    else this.buffer = Buffer.from(data)
    if (this.buffer.length > this.maxBufferBytes) {
      this.buffer = Buffer.alloc(0)
      this.dropping = true
      this.stats.invalid += 1
      this.onInvalid?.({ line: '', error: `line exceeds ${this.maxBufferBytes} bytes; resynchronizing` })
    }
    return this.decodeLines(complete)
  }

  decodeLines(buffer) {
    if (buffer.length === 0) return []
    const envelopes = []
    for (const line of buffer.toString('utf8').split('\n')) {
      if (line.trim().length === 0) continue
      this.stats.lines += 1
      const decoded = decodeEnvelopeLine(line)
      if (!decoded.ok) {
        this.stats.invalid += 1
        this.onInvalid?.({ line: decoded.raw, error: decoded.error })
        continue
      }
      envelopes.push(decoded.envelope)
    }
    return envelopes
  }
}

/* ------------------------------------------------------------------------- *
 * Local sequence watermark
 * ------------------------------------------------------------------------- */

/**
 * The local projection's high-water mark.
 *
 * Rules from R.2/R.5: an envelope is projected only when its seq is exactly
 * `lastSeq + 1` and its eventId has not been seen before. A larger seq is a
 * gap: the envelope is held back and the missing range is reported so the
 * transport can range-read it; only an explicit resync may skip the hole.
 */
export class SeqWatermark {
  constructor({ seq = 0, eventIds = [], maxEventIds = MAX_EVENT_IDS } = {}) {
    this.maxEventIds = Math.max(1, Number(maxEventIds) || MAX_EVENT_IDS)
    this.seq = floorSeq(seq)
    this.eventIds = new Set()
    this.order = []
    for (const eventId of eventIds) this.remember(String(eventId))
    this.pendingGap = null
  }

  get lastSeq() {
    return this.seq
  }

  /** Next seq the projection can accept (missing start when a gap is pending). */
  get expecting() {
    return this.pendingGap ? this.pendingGap.from : this.seq + 1
  }

  /** The gap the projection is waiting to backfill, or null. */
  waitingFor() {
    return this.pendingGap ? { ...this.pendingGap } : null
  }

  /** Verdict for one envelope, without mutating state. */
  inspect(envelope) {
    if (!envelope || typeof envelope !== 'object') return { ok: false, reason: 'invalid' }
    const seq = Number(envelope.seq)
    if (!Number.isSafeInteger(seq) || seq < 1) return { ok: false, reason: 'invalid' }
    if (seq <= this.seq) return { ok: false, reason: 'duplicate', seq }
    if (envelope.eventId && this.eventIds.has(String(envelope.eventId))) {
      return { ok: false, reason: 'duplicate-event', seq }
    }
    if (seq > this.seq + 1) {
      return { ok: false, reason: 'gap', seq, missingFrom: this.seq + 1, missingTo: seq - 1 }
    }
    return { ok: true, reason: 'ok', seq }
  }

  /**
   * Advance the watermark when the envelope is acceptable. A gap is recorded so
   * the caller can request a range read; the rejected envelope is not consumed.
   */
  accept(envelope) {
    const verdict = this.inspect(envelope)
    if (!verdict.ok) {
      if (verdict.reason === 'gap') {
        if (!this.pendingGap) this.pendingGap = { from: verdict.missingFrom, to: verdict.missingTo }
        else if (verdict.missingTo < this.pendingGap.to) this.pendingGap.to = verdict.missingTo
      }
      return { ...verdict, pendingGap: this.waitingFor() }
    }
    this.seq = verdict.seq
    if (envelope.eventId) this.remember(String(envelope.eventId))
    if (this.pendingGap) {
      if (this.seq >= this.pendingGap.to) this.pendingGap = null
      else this.pendingGap.from = this.seq + 1
    }
    return { ...verdict, pendingGap: this.waitingFor() }
  }

  /** Raise the watermark to an externally known seq (generation meta baseSeq). */
  align(seq) {
    const target = floorSeq(seq)
    if (target > this.seq) this.seq = target
    if (this.pendingGap && this.seq >= this.pendingGap.from) this.pendingGap = null
    return this.seq
  }

  /** Jump the watermark (resync): the next accepted envelope is `seq`. */
  resyncFrom(seq) {
    const target = Number(seq)
    if (!Number.isSafeInteger(target) || target < 1) throw new RangeError(`invalid resync seq: ${seq}`)
    this.seq = target - 1
    this.eventIds.clear()
    this.order = []
    this.pendingGap = null
    return { from: target }
  }

  serialize() {
    return { seq: this.seq, eventIds: [...this.order] }
  }

  static restore(value) {
    return new SeqWatermark({
      seq: value?.seq,
      eventIds: Array.isArray(value?.eventIds) ? value.eventIds : []
    })
  }

  remember(eventId) {
    if (!eventId || this.eventIds.has(eventId)) return
    this.eventIds.add(eventId)
    this.order.push(eventId)
    while (this.order.length > this.maxEventIds) {
      const oldest = this.order.shift()
      this.eventIds.delete(oldest)
    }
  }
}

/* ------------------------------------------------------------------------- *
 * Write-side DSH invariants (interface only in Stage A)
 * ------------------------------------------------------------------------- */

/**
 * The DSH reducer only accepts a well-formed lifecycle:
 * `turn/start -> step/start -> tool/call -> tool/result -> step/end -> turn/end`.
 * `observe` returns a rejection instead of throwing; Stage B calls it before
 * every write and turns a rejection into a resync instead of a half turn.
 */
export class DshInvariantGuard {
  constructor() {
    this.reset()
  }

  reset() {
    this.turn = 0
    this.step = 0
    this.turnOpen = false
    this.stepOpen = false
    this.calls = new Set()
  }

  inspect(type, payload = {}) {
    const fail = (reason) => ({ ok: false, code: 'bridge/invariant', reason })
    switch (type) {
      case 'turn/start':
        if (this.turnOpen) return fail('turn/start while a turn is open')
        if (!Number.isInteger(Number(payload.turn)) || Number(payload.turn) < 1) {
          return fail('turn/start without a positive turn number')
        }
        return { ok: true, reason: 'ok' }
      case 'step/start':
        if (!this.turnOpen) return fail('step/start before turn/start')
        if (this.stepOpen) return fail('step/start while a step is open')
        return { ok: true, reason: 'ok' }
      case 'tool/call': {
        if (!this.stepOpen) return fail('tool/call before step/start')
        const callId = String(payload.callId ?? '')
        if (!callId) return fail('tool/call without a callId')
        if (this.calls.has(callId)) return fail(`duplicate tool/call ${callId}`)
        return { ok: true, reason: 'ok' }
      }
      case 'tool/result': {
        if (!this.stepOpen) return fail('tool/result before step/start')
        const callId = String(payload.callId ?? '')
        if (!callId) return fail('tool/result without a callId')
        if (!this.calls.has(callId)) return fail(`tool/result without tool/call ${callId}`)
        return { ok: true, reason: 'ok' }
      }
      case 'step/end':
        if (!this.stepOpen) return fail('step/end while no step is open')
        if (this.calls.size > 0) return fail('step/end with unresolved tool calls')
        return { ok: true, reason: 'ok' }
      case 'turn/end':
        if (!this.turnOpen) return fail('turn/end while no turn is open')
        if (this.stepOpen) return fail('turn/end with an open step')
        return { ok: true, reason: 'ok' }
      default:
        return { ok: true, reason: 'ok', ignored: true }
    }
  }

  observe(type, payload = {}) {
    const verdict = this.inspect(type, payload)
    if (!verdict.ok) return verdict
    switch (type) {
      case 'turn/start':
        this.turnOpen = true
        this.turn = Number(payload.turn)
        this.step = 0
        this.stepOpen = false
        this.calls.clear()
        break
      case 'step/start':
        this.stepOpen = true
        this.step = Number(payload.step) || this.step + 1
        this.calls.clear()
        break
      case 'tool/call':
        this.calls.add(String(payload.callId))
        break
      case 'tool/result':
        this.calls.delete(String(payload.callId))
        break
      case 'step/end':
        this.stepOpen = false
        this.calls.clear()
        break
      case 'turn/end':
        this.turnOpen = false
        this.stepOpen = false
        this.calls.clear()
        break
      default:
        break
    }
    return verdict
  }

  snapshot() {
    return {
      turn: this.turn,
      step: this.step,
      turnOpen: this.turnOpen,
      stepOpen: this.stepOpen,
      calls: [...this.calls]
    }
  }
}

/* ------------------------------------------------------------------------- *
 * Stability flag
 * ------------------------------------------------------------------------- */

export const PROTOCOL_MODES = Object.freeze(['v1', 'v2', 'shadow'])

/**
 * `stability.bridgeProtocol`: v2 follows the single generation log through the
 * host line adapter, v1 keeps the old tail/poll path, shadow reads v1 and
 * reports the adapter differences side-band. Stage B2 makes v2 the default;
 * `v1` remains an explicit rollback.
 */
export function resolveProtocolMode(settings) {
  const raw = settings?.stability?.bridgeProtocol
  const mode = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return PROTOCOL_MODES.includes(mode) ? mode : 'v2'
}
