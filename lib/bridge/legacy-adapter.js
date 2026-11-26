// Host-side legacy line adapter (bridge protocol v2, stage B1).
//
// The remote DSH SDK runtime keeps writing its v1 JSONL frames; the v2 wire
// format is produced here instead of on the host. That keeps old runtimes
// compatible: no remote deployment is needed, and the generation log stays
// append-only.
//
// The mapping is purely positional, so it can be recomputed after a restart:
//
//   seq     = meta.baseSeq + lineNo
//   eventId = `${generation}:${seq}`
//
// No JSON-RPC or event semantics are interpreted here: the adapter wraps the
// original frame as the payload and copies `frame.type` (JSON-RPC frames become
// type `jsonrpc`). Projection into the local DSH session happens later, in the
// follow channel, not in this module.

import { createEnvelope, floorSeq, isGeneration } from './protocol.js'

export const LEGACY_JSONRPC_TYPE = 'jsonrpc'
export const LEGACY_UNKNOWN_TYPE = 'unknown'

/**
 * The envelope type for one legacy frame.
 *
 * A frame with its own `type` keeps it verbatim (including the `event` wrapper
 * the SDK runtime uses); a JSON-RPC request/notification/response gets the
 * synthetic `jsonrpc` type so consumers can classify it without inspecting it.
 */
export function legacyFrameType(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return ''
  if (typeof frame.type === 'string' && frame.type.trim().length > 0) return frame.type
  const hasId = Object.hasOwn(frame, 'id')
  if (
    frame.jsonrpc !== undefined ||
    typeof frame.method === 'string' ||
    (hasId && (Object.hasOwn(frame, 'result') || Object.hasOwn(frame, 'error')))
  ) {
    return LEGACY_JSONRPC_TYPE
  }
  return LEGACY_UNKNOWN_TYPE
}

function requireGenerationNumber(value) {
  if (!isGeneration(value)) throw new RangeError(`invalid bridge generation: ${value}`)
  return Number(value)
}

/**
 * Stateful line counter: every call consumes exactly one physical log line.
 *
 * `lineNo` starts at 1 for the first line of a generation log. Invalid and
 * blank lines still advance it, because the seq has to stay tied to the file
 * position: if a corrupt line were skipped without advancing, every later
 * envelope would shift and a restart could never recompute the same seq.
 */
export class LegacyLineAdapter {
  constructor({
    sessionId = '',
    generation = 1,
    baseSeq = 0,
    lineNo = 0,
    now = () => new Date().toISOString()
  } = {}) {
    this.sessionId = String(sessionId || 'unknown')
    this.generation = requireGenerationNumber(generation)
    this.baseSeq = floorSeq(baseSeq)
    this.lineNo = floorSeq(lineNo)
    this.now = now
    this.stats = { lines: 0, valid: 0, invalid: 0 }
  }

  /** Seq of the last consumed line (baseSeq + lineNo). */
  get currentSeq() {
    return this.baseSeq + this.lineNo
  }

  /** One-based number the next line will get. */
  get nextLine() {
    return this.lineNo + 1
  }

  /** Deterministic id for a given generation/seq. */
  eventIdFor(seq) {
    return `${this.generation}:${seq}`
  }

  /** Adopt a new generation/base cursor (after a runtime reboot). */
  reset({ generation = this.generation, baseSeq = this.baseSeq, lineNo = 0 } = {}) {
    this.generation = requireGenerationNumber(generation)
    this.baseSeq = floorSeq(baseSeq)
    this.lineNo = floorSeq(lineNo)
    return this.cursor()
  }

  cursor() {
    return {
      sessionId: this.sessionId,
      generation: this.generation,
      baseSeq: this.baseSeq,
      lineNo: this.lineNo
    }
  }

  restore(cursor) {
    if (!cursor) return this.cursor()
    return this.reset({
      generation: cursor.generation ?? this.generation,
      baseSeq: cursor.baseSeq ?? this.baseSeq,
      lineNo: cursor.lineNo ?? 0
    })
  }

  /**
   * Parse a raw line or accept an already parsed frame and produce the
   * envelope. Returns null when the line cannot be wrapped; `adaptDetailed`
   * keeps the reason and the consumed line number for shadow diagnostics.
   */
  adapt(input) {
    return this.adaptDetailed(input).envelope
  }

  adaptDetailed(input) {
    this.stats.lines += 1
    const lineNo = this.lineNo + 1
    this.lineNo = lineNo
    // The physical line owns this seq even when it cannot be wrapped. Returning
    // it lets the watermark skip a blank/corrupt line instead of leaving a
    // permanent gap that would stall every later event.
    const seq = this.baseSeq + lineNo

    let frame = input
    if (typeof input === 'string') {
      const text = input.trim()
      if (text.length === 0) {
        this.stats.invalid += 1
        return { ok: false, lineNo, seq, envelope: null, error: 'empty line' }
      }
      try {
        frame = JSON.parse(text)
      } catch (error) {
        this.stats.invalid += 1
        return { ok: false, lineNo, seq, envelope: null, error: `invalid json: ${error.message}` }
      }
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      this.stats.invalid += 1
      return { ok: false, lineNo, seq, envelope: null, error: 'frame is not an object' }
    }

    let envelope
    try {
      envelope = createEnvelope({
        sessionId: this.sessionId,
        generation: this.generation,
        seq,
        eventId: this.eventIdFor(seq),
        ts: this.now(),
        type: legacyFrameType(frame),
        payload: frame
      })
    } catch (error) {
      this.stats.invalid += 1
      return { ok: false, lineNo, seq, envelope: null, error: error.message }
    }
    this.stats.valid += 1
    return { ok: true, lineNo, seq, envelope, error: null }
  }
}