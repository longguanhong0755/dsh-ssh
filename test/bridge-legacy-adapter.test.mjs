// Host-side legacy line adapter + shadow projector (protocol v2 Stage B1).
//
// These tests pin the compatibility contract that makes the remote v1 SDK
// runtime usable with v2 semantics without touching the remote profile:
// seq is the physical line number offset by meta.baseSeq, eventId is
// `${generation}:${seq}`, and JSON-RPC frames are wrapped, never reinterpreted.

import test from 'node:test'
import assert from 'node:assert/strict'

import { LegacyLineAdapter, legacyFrameType } from '../lib/bridge/legacy-adapter.js'
import { ShadowProjector, prepareShadow } from '../lib/bridge/shadow.js'
import { streamMethods } from '../lib/bridge/streaming.js'

const fixedNow = () => '2026-11-26T00:00:00.000Z'

function eventFrame(text = 'hello') {
  return { type: 'event', event: { type: 'assistant/message', text } }
}

function jsonRpcNotification(method = 'session/update', params = { delta: 'hi' }) {
  return { jsonrpc: '2.0', method, params }
}

function jsonRpcResponse(id = 1, result = { ok: true }) {
  return { jsonrpc: '2.0', id, result }
}

function adapter(overrides = {}) {
  return new LegacyLineAdapter({ sessionId: 'session-1', generation: 2, baseSeq: 10, now: fixedNow, ...overrides })
}

test('adapter: seq and eventId are deterministic for the same line position', () => {
  const first = adapter()
  const second = adapter()
  for (const frame of [eventFrame('a'), jsonRpcNotification(), eventFrame('b')]) {
    const a = first.adaptDetailed(frame)
    const b = second.adaptDetailed(frame)
    assert.equal(a.ok, true)
    assert.equal(a.seq, b.seq)
    assert.equal(a.envelope.eventId, b.envelope.eventId)
    assert.equal(a.envelope.seq, b.envelope.seq)
  }
  assert.deepEqual(
    first.adaptDetailed(eventFrame('next')).envelope.eventId,
    '2:14'
  )
})

test('adapter: generation:seq id is stable and baseSeq shifts the first line', () => {
  const zero = adapter({ baseSeq: 0 })
  assert.equal(zero.adapt(eventFrame()).seq, 1)
  assert.equal(zero.adapt(eventFrame()).eventId, '2:2')
  const shifted = adapter({ baseSeq: 99 })
  const first = shifted.adaptDetailed(eventFrame())
  assert.equal(first.seq, 100)
  assert.equal(first.envelope.eventId, '2:100')
})

test('adapter: every physical line advances the cursor, including invalid ones', () => {
  const lines = adapter()
  assert.equal(lines.adaptDetailed(eventFrame()).seq, 11)
  const broken = lines.adaptDetailed('{not json')
  assert.equal(broken.ok, false)
  assert.equal(broken.lineNo, 2)
  assert.equal(broken.seq, 12)
  const blank = lines.adaptDetailed('   ')
  assert.equal(blank.ok, false)
  assert.equal(blank.lineNo, 3)
  assert.equal(blank.seq, 13)
  assert.equal(blank.error, 'empty line')
  const after = lines.adaptDetailed(jsonRpcNotification())
  assert.equal(after.lineNo, 4)
  assert.equal(after.seq, 14) // baseSeq 10 + physical line 4
  assert.equal(lines.stats.lines, 4)
  assert.equal(lines.stats.valid, 2)
  assert.equal(lines.stats.invalid, 2)
})

test('adapter: keeps the original frame type and payload verbatim', () => {
  const frame = eventFrame('payload text')
  const envelope = adapter().adapt(frame)
  assert.equal(envelope.type, 'event')
  assert.deepEqual(envelope.payload, frame)
  assert.equal(envelope.payload.event.text, 'payload text')
})

test('adapter: JSON-RPC request/notification/response all become type jsonrpc', () => {
  const lines = new LegacyLineAdapter({ sessionId: 's', generation: 1, now: fixedNow })
  const notification = jsonRpcNotification()
  const response = jsonRpcResponse(0, { value: 1 })
  assert.equal(legacyFrameType(notification), 'jsonrpc')
  assert.equal(legacyFrameType(response), 'jsonrpc')
  assert.equal(legacyFrameType({ id: 2, error: { message: 'x' } }), 'jsonrpc')

  const first = lines.adapt(notification)
  const second = lines.adapt(response)
  assert.equal(first.type, 'jsonrpc')
  assert.equal(second.type, 'jsonrpc')
  assert.deepEqual(first.payload, notification)
  assert.deepEqual(second.payload, response)
})

test('adapter: a raw JSON string and an already parsed frame are equivalent', () => {
  const frame = jsonRpcNotification('tools/call', { name: 'read' })
  const fromObject = adapter().adapt(frame)
  const fromLine = adapter().adapt(`${JSON.stringify(frame)}\n`)
  assert.deepEqual(fromLine, fromObject)
})

test('adapter: unknown frames stay wrapped instead of being reinterpreted', () => {
  const lines = new LegacyLineAdapter({ sessionId: 's', generation: 1, now: fixedNow })
  assert.equal(legacyFrameType({ hello: 'world' }), 'unknown')
  assert.equal(legacyFrameType({ type: '  ' }), 'unknown')
  const envelope = lines.adapt({ hello: 'world' })
  assert.equal(envelope.type, 'unknown')
  assert.deepEqual(envelope.payload, { hello: 'world' })
})

test('adapter: reset adopts a new generation and restarts line numbering', () => {
  const lines = adapter({ generation: 1, baseSeq: 0 })
  lines.adapt(eventFrame())
  lines.adapt(eventFrame())
  assert.equal(lines.currentSeq, 2)
  lines.reset({ generation: 2, baseSeq: 12, lineNo: 0 })
  const next = lines.adaptDetailed(eventFrame())
  assert.equal(next.lineNo, 1)
  assert.equal(next.seq, 13)
  assert.equal(next.envelope.generation, 2)
  assert.equal(next.envelope.eventId, '2:13')
})

test('adapter: cursor round-trips through the journal shape', () => {
  const first = adapter({ baseSeq: 4, lineNo: 2 })
  first.adapt(eventFrame())
  const cursor = JSON.parse(JSON.stringify(first.cursor()))
  assert.deepEqual(cursor, { sessionId: 'session-1', generation: 2, baseSeq: 4, lineNo: 3 })
  const second = new LegacyLineAdapter({ sessionId: 'session-1', generation: 2, now: fixedNow })
  second.restore(cursor)
  assert.equal(second.adapt(eventFrame()).seq, 8)
})

test('shadow: clean mixed lines report v1Lines === v2Lines and no divergence', () => {
  const shadow = new ShadowProjector({ sessionId: 's', generation: 1, baseSeq: 0, now: fixedNow })
  shadow.consume(eventFrame('one'))
  shadow.consume(jsonRpcNotification())
  shadow.consume(jsonRpcResponse())
  assert.equal(shadow.stats.v1Lines, 3)
  assert.equal(shadow.stats.v2Lines, 3)
  assert.equal(shadow.stats.missing, 0)
  assert.equal(shadow.stats.duplicate, 0)
  assert.equal(shadow.stats.invalid, 0)
  assert.equal(shadow.stats.firstDivergence, null)
  assert.equal(shadow.lastSeq, 3)
})

test('shadow: a corrupt line consumes its seq without stalling later events', () => {
  const shadow = new ShadowProjector({ sessionId: 's', generation: 1, baseSeq: 0, now: fixedNow })
  shadow.consume(eventFrame('one'))
  const broken = shadow.consume('{broken')
  assert.equal(broken.ok, false)
  assert.equal(broken.reason, 'invalid')
  assert.equal(broken.seq, 2)
  const third = shadow.consume(eventFrame('three'))
  assert.equal(third.ok, true)
  assert.equal(third.seq, 3)
  assert.equal(shadow.stats.invalid, 1)
  assert.equal(shadow.stats.missing, 0)
  assert.equal(shadow.stats.v2Lines, 2)
  assert.equal(shadow.lastSeq, 3)
  assert.equal(shadow.stats.firstDivergence.reason, 'invalid')
})

test('shadow: a blank physical line is invalid but keeps the next seq contiguous', () => {
  const shadow = new ShadowProjector({ sessionId: 's', generation: 1, baseSeq: 0, now: fixedNow })
  assert.equal(shadow.consume(eventFrame('one')).seq, 1)
  const blank = shadow.consume('')
  assert.equal(blank.ok, false)
  assert.equal(blank.reason, 'invalid')
  assert.equal(blank.seq, 2)
  const third = shadow.consume(eventFrame('three'))
  assert.equal(third.ok, true)
  assert.equal(third.seq, 3)
  assert.equal(shadow.stats.invalid, 1)
  assert.equal(shadow.stats.missing, 0)
  assert.equal(shadow.stats.v2Lines, 2)
  assert.equal(shadow.cursor().lineNo, 3)
})

test('shadow: a replayed line is counted as duplicate, not projected twice', () => {
  const shadow = new ShadowProjector({ sessionId: 's', generation: 1, baseSeq: 0, now: fixedNow })
  const frame = eventFrame()
  assert.equal(shadow.consume(frame).ok, true)
  // Simulate a transport replay of the same physical line.
  shadow.adapter.reset({ generation: 1, baseSeq: 0, lineNo: 0 })
  const replay = shadow.consume(frame)
  assert.equal(replay.ok, false)
  assert.equal(replay.reason, 'duplicate')
  assert.equal(shadow.stats.duplicate, 1)
  assert.equal(shadow.stats.v2Lines, 1)
  assert.equal(shadow.stats.firstDivergence.reason, 'duplicate')
})

test('shadow: file reset jumps the cursor and keeps seq monotonic', () => {
  const shadow = new ShadowProjector({ sessionId: 's', generation: 1, baseSeq: 0, now: fixedNow })
  shadow.consume(eventFrame('a'))
  shadow.consume(eventFrame('b'))
  shadow.consume(eventFrame('c'))
  assert.equal(shadow.lastSeq, 3)
  const reset = shadow.reset('file-truncated')
  assert.equal(reset.baseSeq, 3)
  assert.equal(shadow.stats.resets, 1)
  const firstAfter = shadow.consume(eventFrame('new'))
  assert.equal(firstAfter.ok, true)
  assert.equal(firstAfter.seq, 4)
  assert.equal(shadow.lastSeq, 4)
  assert.equal(shadow.cursor().lineNo, 1)
})

test('shadow: host synthesizes a heartbeat after 5s and only reconnects after 15s', () => {
  let now = 0
  const shadow = new ShadowProjector({ sessionId: 's', generation: 1, baseSeq: 0, now: () => now })
  assert.equal(shadow.tick(4999), null)
  now = 5000
  const beat = shadow.tick(now)
  assert.equal(beat.type, 'bridge/heartbeat')
  assert.equal(beat.synthetic, true)
  assert.equal(shadow.stats.syntheticHeartbeats, 1)
  assert.equal(shadow.liveness(now + 14999), 'following')
  assert.equal(shadow.liveness(now + 15001), 'reconnecting')
  assert.equal(shadow.stats.reconnects, 1)
  assert.equal(shadow.snapshot().terminal, null)
})

test('shadow: prepareShadow is idempotent, journal-seeded and disabled for headless', async () => {
  const meta = { protocolVersion: 2, generation: 2, baseSeq: 10, lastSeq: 10, sessionId: 's' }
  const bridge = {
    store: { settings: { stability: { bridgeProtocol: 'shadow' } } },
    log: () => {},
    readSdkMeta: async () => meta
  }
  const state = {
    localSessionId: 'local-1',
    remoteSessionId: 'session-1',
    sdk: { generation: 2 },
    shadowCursor: { generation: 2, baseSeq: 10, lineNo: 2 }
  }
  const created = await prepareShadow(state, bridge)
  assert.equal(created.generation, 2)
  assert.equal(created.baseSeq, 10)
  assert.equal(created.lineNo, 2)
  assert.equal(await prepareShadow(state, bridge), created)

  const headless = { localSessionId: 'local-2', sdk: null }
  assert.equal(await prepareShadow(headless, bridge), null)

  const v1 = { ...state, shadow: null, sdk: { generation: 2 } }
  bridge.store.settings.stability.bridgeProtocol = 'v1'
  assert.equal(await prepareShadow(v1, bridge), null)
  assert.equal(v1.shadow, null)
})

test('shadow: a generation roll continues after the journal lastSeq when meta is stale', async () => {
  const bridge = {
    store: { settings: { stability: { bridgeProtocol: 'shadow' } } },
    log: () => {},
    readSdkMeta: async () => ({ protocolVersion: 2, generation: 3, baseSeq: 0, lastSeq: 0 })
  }
  const state = {
    localSessionId: 'local-1',
    remoteSessionId: 'session-1',
    sdk: { generation: 3 },
    shadowCursor: { generation: 2, baseSeq: 0, lineNo: 40, lastSeq: 40 }
  }
  const created = await prepareShadow(state, bridge)
  assert.equal(created.generation, 3)
  assert.equal(created.baseSeq, 40)
  assert.equal(created.lineNo, 0)
  const first = created.consume(eventFrame('new generation'))
  assert.equal(first.seq, 41)
  assert.equal(first.envelope.eventId, '3:41')
})

test('shadow: journal cursor resumes after the last consumed line', () => {
  const first = new ShadowProjector({ sessionId: 's', generation: 3, baseSeq: 7, lineNo: 0, now: fixedNow })
  first.consume(eventFrame())
  first.consume(eventFrame())
  const cursor = JSON.parse(JSON.stringify(first.cursor()))
  assert.deepEqual(cursor, { sessionId: 's', generation: 3, baseSeq: 7, lineNo: 2, lastSeq: 9 })

  const resumed = new ShadowProjector({
    sessionId: cursor.sessionId,
    generation: cursor.generation,
    baseSeq: cursor.baseSeq,
    lineNo: cursor.lineNo,
    now: fixedNow
  })
  const next = resumed.consume(eventFrame())
  assert.equal(next.ok, true)
  assert.equal(next.seq, 10)
  assert.equal(next.envelope.eventId, '3:10')
})

test('shadow: consumeBytes feeds every physical line but v1 still sees only frames', () => {
  const shadow = new ShadowProjector({ sessionId: 's', generation: 1, baseSeq: 0, now: fixedNow })
  const calls = []
  const state = {
    offset: 0,
    byteBuffer: Buffer.alloc(0),
    shadow,
    running: false,
    turnOpen: false,
    localSessionId: 'local-1'
  }
  const fake = {
    log: () => {},
    rememberActive: () => {},
    saveSoon: () => {},
    consumeFrame: (_state, frame) => calls.push(frame),
    failTurn: () => assert.fail('must not fail the turn')
  }
  streamMethods.consumeBytes.call(fake, state, Buffer.from('{"type":"event"}\n\n{"type":"event"}\n'))
  assert.equal(calls.length, 2)
  assert.equal(shadow.stats.v1Lines, 3)
  assert.equal(shadow.stats.invalid, 1)
  assert.equal(shadow.cursor().lineNo, 3)
  assert.equal(shadow.stats.missing, 0)
})