// Bridge protocol v2 (spec section R): envelope, generation meta, seq
// watermark, single-reader follow channel, and the SDK generation roll.
//
// These are additive Stage A tests: the existing v1 tail/poll tests keep
// asserting the old wire format, because Stage A only shadow-runs v2.

import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionBridge } from '../lib/bridge.js'
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_STALE_MS,
  DshInvariantGuard,
  EnvelopeDecoder,
  HEARTBEAT_TYPE,
  PROTOCOL_VERSION,
  SeqWatermark,
  buildMeta,
  createEnvelope,
  createHeartbeat,
  decodeEnvelopeLine,
  encodeEnvelope,
  generationBaseSeq,
  generationFileName,
  generationFromFileName,
  isControlType,
  isHeartbeat,
  isTerminalType,
  nextGeneration,
  parseEnvelopeLine,
  parseMeta,
  resolveProtocolMode,
  validateEnvelope
} from '../lib/bridge/protocol.js'
import {
  FOLLOW_STATUS,
  FollowChannel,
  FollowError,
  FollowRegistry,
  followCommand,
  rangeReadCommand
} from '../lib/bridge/follow.js'

/* ------------------------------------------------------------------ utils */

function makeEnvelope(seq, extra = {}) {
  return createEnvelope({
    sessionId: 'session-1',
    generation: 1,
    seq,
    eventId: `event-${seq}`,
    ts: '2026-11-26T00:00:00.000Z',
    type: 'text',
    payload: { text: `chunk-${seq}` },
    ...extra
  })
}

function wire(envelopes) {
  return Buffer.from(envelopes.map(encodeEnvelope).join(''), 'utf8')
}

function feed(channel, ...envelopes) {
  return channel.feed(wire(envelopes))
}

function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function createTestBridge({ pool, overrides = {} } = {}) {
  const basePool = pool || {
    async exec() { return { stdout: '', stderr: '', code: 0 } },
    async run() { return { stdout: '', stderr: '', code: 0 } },
    async writeFile() { return true }
  }
  const bridge = new SessionBridge({
    pool: basePool,
    store: { root: join(tmpdir(), 'dsh-ssh-bridge-protocol-test'), settings: {} },
    manager: {},
    log: () => {}
  })
  bridge.sdkEnabled = true
  bridge.warmEnabled = false
  Object.assign(bridge, overrides)
  return bridge
}

function createSdkState(extra = {}) {
  return {
    localSessionId: 'session-local',
    remoteSessionId: 'session-remote',
    host: { id: 'host-1' },
    workspace: {
      id: 'workspace-1',
      name: 'demo',
      wsRoot: '/root/.dsh-remote/workspaces/workspace-1',
      remotePath: '/root/project',
      dshHome: '/root/.dsh-remote',
      nodeBin: '/usr/bin/node',
      dshBin: '/root/.dsh-remote/bin/dsh.js',
      dshVersion: '2.0.24'
    },
    sdk: null,
    closed: false,
    calls: [],
    ...extra
  }
}

function scriptedPool(meta = null) {
  const commands = []
  const writes = []
  return {
    commands,
    writes,
    async exec(host, command, options) {
      commands.push({ command, options })
      if (String(command).includes('meta.json')) {
        return { stdout: meta ? `${JSON.stringify(meta)}\n` : '', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    },
    async run(host, command, options) {
      commands.push({ command, options })
      return { stdout: '', stderr: '', code: 0 }
    },
    async writeFile(host, path, content) {
      writes.push({ host, path, content })
      return true
    }
  }
}

/* --------------------------------------------------------------- envelope */

test('protocol: createEnvelope fills defaults, validates and round-trips', () => {
  const envelope = createEnvelope({
    sessionId: 'session-1',
    generation: 2,
    seq: 7,
    type: 'assistant/message',
    turnId: 'turn-1',
    stepId: 'step-1',
    payload: { text: 'hello' }
  })
  assert.equal(envelope.v, PROTOCOL_VERSION)
  assert.match(envelope.eventId, /^[0-9a-f-]{36}$/u)
  assert.ok(envelope.ts.includes('T'))
  assert.deepEqual(validateEnvelope(envelope), [])

  const line = encodeEnvelope(envelope)
  assert.ok(line.endsWith('\n'))
  assert.ok(line.includes('"seq":7'))
  assert.ok(line.indexOf('"v":2') < line.indexOf('"sessionId"'))
  assert.deepEqual(parseEnvelopeLine(line), envelope)
})

test('protocol: validateEnvelope reports every broken field', () => {
  assert.notDeepEqual(validateEnvelope(null), [])
  assert.match(validateEnvelope(null)[0], /not an object/u)

  const valid = makeEnvelope(1)
  const broken = [
    [{ ...valid, v: 1 }, /v must be 2/u],
    [{ ...valid, sessionId: '' }, /sessionId/u],
    [{ ...valid, generation: 0 }, /generation/u],
    [{ ...valid, seq: 0 }, /seq/u],
    [{ ...valid, eventId: '' }, /eventId/u],
    [{ ...valid, ts: '' }, /ts/u],
    [{ ...valid, type: '' }, /type/u],
    [{ ...valid, payload: null }, /payload/u],
    [{ ...valid, turnId: '' }, /turnId/u]
  ]
  for (const [value, pattern] of broken) {
    assert.match(validateEnvelope(value).join('; '), pattern)
  }
  assert.throws(
    () => createEnvelope({ sessionId: 'session-1', generation: 0, seq: 1, eventId: 'event-1', ts: 'now', type: 'x' }),
    /generation/u
  )
})

test('protocol: parseEnvelopeLine tolerates blank, CRLF and v1 lines', () => {
  assert.equal(parseEnvelopeLine(''), null)
  assert.equal(parseEnvelopeLine('   '), null)
  assert.equal(parseEnvelopeLine('not json'), null)
  assert.equal(parseEnvelopeLine('{"v":1}'), null)

  const line = encodeEnvelope(makeEnvelope(1)).replace(/"v":2/u, '"v":1')
  assert.equal(parseEnvelopeLine(line), null)

  const crlf = `${encodeEnvelope(makeEnvelope(2)).trimEnd()}\r\n`
  assert.equal(parseEnvelopeLine(crlf).seq, 2)
  assert.equal(decodeEnvelopeLine('not json').ok, false)
})

test('protocol: EnvelopeDecoder survives random byte chunks and multi-byte text', () => {
  const texts = ['chunk-1', '中文-2', 'emoji-3', 'demo']
  const envelopes = texts.map((text, index) => makeEnvelope(index + 1, {
    payload: { text },
    eventId: `event-${index + 1}`
  }))
  const bytes = wire(envelopes)
  const random = seededRandom(20261126)
  const decoder = new EnvelopeDecoder()
  const decoded = []
  let offset = 0
  while (offset < bytes.length) {
    const size = 1 + Math.floor(random() * 37)
    const chunk = bytes.subarray(offset, offset + size)
    offset += size
    decoded.push(...decoder.feed(chunk))
  }
  assert.deepEqual(decoded.map((envelope) => envelope.payload.text), texts)
  assert.equal(decoder.buffer.length, 0)
  assert.equal(decoder.stats.invalid, 0)
  assert.ok(decoder.stats.chunks > envelopes.length)
})

test('protocol: EnvelopeDecoder keeps an incomplete line until its newline', () => {
  const decoder = new EnvelopeDecoder()
  assert.deepEqual(decoder.feed('{"v":2,"sessionId":"s"'), [])
  assert.deepEqual(decoder.feed(',"generation":1}\n'), [])
  assert.ok(decoder.stats.invalid > 0)

  const envelope = makeEnvelope(1)
  const line = encodeEnvelope(envelope)
  assert.deepEqual(decoder.feed(line.slice(0, line.length - 1)), [])
  const decoded = decoder.feed('\n')
  assert.deepEqual(decoded, [envelope])
})

test('protocol: EnvelopeDecoder drops an oversized line and resynchronizes', () => {
  const decoder = new EnvelopeDecoder({ maxBufferBytes: 16 })
  assert.deepEqual(decoder.feed('x'.repeat(40)), [])
  assert.equal(decoder.stats.invalid, 1)
  assert.equal(decoder.dropping, true)

  const envelope = makeEnvelope(1)
  const decoded = decoder.feed(Buffer.concat([Buffer.from('tail-of-bad-line\n'), wire([envelope])]))
  assert.deepEqual(decoded, [envelope])
  assert.equal(decoder.dropping, false)
  assert.ok(decoder.stats.droppedBytes > 0)
})

/* --------------------------------------------------------------- watermark */

test('protocol: SeqWatermark accepts only the next seq', () => {
  const watermark = new SeqWatermark()
  assert.equal(watermark.lastSeq, 0)
  assert.equal(watermark.expecting, 1)

  const accepted = watermark.accept(makeEnvelope(1))
  assert.equal(accepted.ok, true)
  assert.equal(watermark.lastSeq, 1)

  const duplicate = watermark.accept(makeEnvelope(1))
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.reason, 'duplicate')

  const next = watermark.accept(makeEnvelope(2))
  assert.equal(next.ok, true)
  assert.equal(watermark.expecting, 3)
})

test('protocol: SeqWatermark rejects a replayed eventId even at a higher seq', () => {
  const watermark = new SeqWatermark()
  watermark.accept(makeEnvelope(1, { eventId: 'shared-event' }))
  const verdict = watermark.accept(makeEnvelope(2, { eventId: 'shared-event' }))
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'duplicate-event')
  assert.equal(watermark.lastSeq, 1)
})

test('protocol: SeqWatermark reports a gap and backfills it in order', () => {
  const watermark = new SeqWatermark()
  watermark.accept(makeEnvelope(1))
  const gap = watermark.accept(makeEnvelope(4))
  assert.equal(gap.ok, false)
  assert.equal(gap.reason, 'gap')
  assert.deepEqual(gap.missingFrom, 2)
  assert.deepEqual(gap.missingTo, 3)
  assert.deepEqual(watermark.waitingFor(), { from: 2, to: 3 })
  assert.equal(watermark.lastSeq, 1)

  assert.equal(watermark.accept(makeEnvelope(2)).ok, true)
  assert.deepEqual(watermark.waitingFor(), { from: 3, to: 3 })
  assert.equal(watermark.accept(makeEnvelope(3)).ok, true)
  assert.equal(watermark.waitingFor(), null)

  const replay = watermark.accept(makeEnvelope(4))
  assert.equal(replay.ok, true)
  assert.equal(watermark.lastSeq, 4)
})

test('protocol: SeqWatermark resync and serialize/restore', () => {
  const watermark = new SeqWatermark()
  watermark.accept(makeEnvelope(1))
  watermark.accept(makeEnvelope(2))
  const restored = SeqWatermark.restore(watermark.serialize())
  const duplicate = restored.accept(makeEnvelope(3, { eventId: 'event-2' }))
  assert.equal(duplicate.reason, 'duplicate-event')

  const resync = restored.resyncFrom(10)
  assert.deepEqual(resync, { from: 10 })
  assert.equal(restored.lastSeq, 9)
  assert.equal(restored.accept(makeEnvelope(10)).ok, true)
})

/* -------------------------------------------------------------------- meta */

test('protocol: meta.json shape, rotation semantics and validation', () => {
  const meta = buildMeta({
    generation: 3,
    baseSeq: 40,
    lastSeq: 41,
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    dshVersion: '2.0.24',
    createdAt: '2026-11-26T00:00:00.000Z'
  })
  assert.deepEqual(meta, {
    protocolVersion: 2,
    generation: 3,
    baseSeq: 40,
    lastSeq: 41,
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    dshVersion: '2.0.24',
    createdAt: '2026-11-26T00:00:00.000Z'
  })
  assert.deepEqual(parseMeta(JSON.stringify(meta)), meta)
  assert.equal(nextGeneration(meta), 4)
  assert.equal(generationBaseSeq(meta), 41)
  assert.equal(nextGeneration(null), 1)
  assert.equal(generationBaseSeq(null), 0)
  assert.equal(parseMeta(''), null)
  assert.equal(parseMeta('{broken'), null)
  assert.equal(parseMeta({ protocolVersion: 1, generation: 1 }), null)
  assert.equal(parseMeta({ protocolVersion: 2, generation: 0 }), null)
  assert.throws(() => buildMeta({ generation: 0 }), RangeError)
  assert.throws(() => buildMeta({ protocolVersion: 1 }), RangeError)
})

test('protocol: generation file names', () => {
  assert.equal(generationFileName(3), 'out.3.jsonl')
  assert.throws(() => generationFileName(0), RangeError)
  assert.equal(generationFromFileName('/root/bridge/session-local/sdk/out.12.jsonl'), 12)
  assert.equal(generationFromFileName('/root/bridge/session-local/sdk/out.jsonl'), 0)
  assert.equal(generationFromFileName('meta.json'), 0)
})

/* ----------------------------------------------------------- control frames */

test('protocol: heartbeat and terminal frame classification', () => {
  assert.equal(isControlType(HEARTBEAT_TYPE), true)
  assert.equal(isControlType('assistant/message'), false)
  assert.equal(isTerminalType('bridge/end'), true)
  assert.equal(isTerminalType('text'), false)

  const heartbeat = createHeartbeat({
    sessionId: 'session-1',
    generation: 1,
    seq: 5,
    eventId: 'heartbeat-5',
    ts: '2026-11-26T00:00:00.000Z'
  })
  assert.equal(heartbeat.type, HEARTBEAT_TYPE)
  assert.equal(heartbeat.payload.at, heartbeat.ts)
  assert.equal(isHeartbeat(heartbeat), true)
  assert.deepEqual(validateEnvelope(heartbeat), [])
})

test('protocol: stability.bridgeProtocol defaults to v2 and validates values', () => {
  assert.equal(resolveProtocolMode({}), 'v2')
  assert.equal(resolveProtocolMode(undefined), 'v2')
  assert.equal(resolveProtocolMode({ stability: { bridgeProtocol: 'v2' } }), 'v2')
  assert.equal(resolveProtocolMode({ stability: { bridgeProtocol: ' V1 ' } }), 'v1')
  assert.equal(resolveProtocolMode({ stability: { bridgeProtocol: 'shadow' } }), 'shadow')
  assert.equal(resolveProtocolMode({ stability: { bridgeProtocol: 'yes' } }), 'v2')
})

/* ----------------------------------------------------------- DSH invariants */

test('protocol: DshInvariantGuard accepts a complete turn and rejects bad order', () => {
  const guard = new DshInvariantGuard()
  assert.equal(guard.observe('turn/start', { turn: 1 }).ok, true)
  assert.equal(guard.observe('step/start', { step: 1 }).ok, true)
  assert.equal(guard.observe('tool/call', { callId: 'call-1' }).ok, true)
  assert.equal(guard.observe('step/end', {}).ok, false)
  assert.equal(guard.observe('tool/result', { callId: 'call-1' }).ok, true)
  assert.equal(guard.observe('step/end', {}).ok, true)
  assert.equal(guard.observe('turn/end', {}).ok, true)
  assert.deepEqual(guard.snapshot(), { turn: 1, step: 1, turnOpen: false, stepOpen: false, calls: [] })

  const fresh = new DshInvariantGuard()
  assert.match(fresh.observe('tool/result', { callId: 'call-1' }).reason, /before step\/start/u)
  assert.match(fresh.observe('step/start', {}).reason, /before turn\/start/u)
  assert.equal(fresh.observe('assistant/message', {}).ok, true)
})

/* ------------------------------------------------------------------ follow */

test('follow: registry enforces a single reader per session', () => {
  const registry = new FollowRegistry()
  const channel = registry.open('session-1', { now: () => 0 })
  channel.open({ generation: 1 })

  assert.throws(
    () => registry.open('session-1'),
    (error) => error instanceof FollowError && error.code === 'bridge/follow-busy'
  )
  assert.throws(
    () => channel.open({ generation: 1 }),
    (error) => error instanceof FollowError && error.code === 'bridge/follow-busy'
  )

  assert.equal(registry.close('session-1'), true)
  assert.equal(registry.close('session-1'), false)
  assert.equal(registry.size, 0)
  assert.equal(registry.open('session-1').status, FOLLOW_STATUS.idle)
})

test('follow: classifies durable events vs heartbeat control frames', () => {
  const channel = new FollowChannel({ sessionId: 'session-1', now: () => 1000 })
  channel.open({ generation: 1 })

  const heartbeat = createHeartbeat({
    sessionId: 'session-1',
    generation: 1,
    seq: 2,
    eventId: 'heartbeat-2',
    ts: '2026-11-26T00:00:02.000Z'
  })
  const result = feed(channel, makeEnvelope(1), heartbeat)
  assert.deepEqual(result.events.map((envelope) => envelope.seq), [1])
  assert.deepEqual(result.control.map((envelope) => envelope.seq), [2])
  assert.equal(result.gap, null)
  assert.equal(channel.lastSeq, 2)

  const next = feed(channel, makeEnvelope(3))
  assert.deepEqual(next.events.map((envelope) => envelope.seq), [3])
  assert.equal(channel.fromSeq, 4)
})

test('follow: duplicates and gaps are dropped and reported', () => {
  const channel = new FollowChannel({ sessionId: 'session-1' })
  channel.open({ generation: 1 })
  feed(channel, makeEnvelope(1), makeEnvelope(2))

  const duplicate = feed(channel, makeEnvelope(2))
  assert.deepEqual(duplicate.events, [])
  assert.equal(duplicate.dropped[0].reason, 'duplicate')

  const gap = feed(channel, makeEnvelope(5))
  assert.deepEqual(gap.events, [])
  assert.deepEqual(gap.gap, { from: 3, to: 4 })
  assert.equal(channel.fromSeq, 3)
  assert.deepEqual(channel.snapshot().pendingGap, { from: 3, to: 4 })
})

test('follow: reconnect keeps fromSeq at lastSeq + 1 and backs off', () => {
  let now = 1000
  const channel = new FollowChannel({
    sessionId: 'session-1',
    now: () => now,
    baseBackoffMs: 500,
    maxBackoffMs: 1500
  })
  channel.open({ generation: 1 })
  feed(channel, makeEnvelope(1), makeEnvelope(2))

  const first = channel.onDisconnect(2000)
  assert.equal(first.status, FOLLOW_STATUS.reconnecting)
  assert.equal(first.fromSeq, 3)
  assert.equal(first.delayMs, 500)
  assert.equal(channel.reconnectDue(2499), false)
  assert.equal(channel.reconnectDue(2500), true)

  const second = channel.onDisconnect(3000)
  assert.equal(second.delayMs, 1000)
  const third = channel.onDisconnect(4000)
  assert.equal(third.delayMs, 1500)
  const fourth = channel.onDisconnect(5000)
  assert.equal(fourth.delayMs, 1500, 'backoff must stay capped')

  now = 7000
  const resumed = channel.onReconnect()
  assert.equal(resumed.fromSeq, 3)
  assert.equal(channel.status, FOLLOW_STATUS.following)
  assert.equal(channel.attempt, 0)
})

test('follow: a stale heartbeat yields disconnected, never a failed turn', () => {
  let now = 1000
  const channel = new FollowChannel({
    sessionId: 'session-1',
    now: () => now,
    heartbeatMs: DEFAULT_HEARTBEAT_MS,
    staleMs: DEFAULT_STALE_MS
  })
  channel.open({ generation: 1 })
  assert.equal(channel.checkLiveness(2000), FOLLOW_STATUS.following)

  now = 1000 + DEFAULT_STALE_MS
  assert.equal(channel.checkLiveness(now), FOLLOW_STATUS.following)
  now = 1000 + DEFAULT_STALE_MS + 1
  assert.equal(channel.checkLiveness(now), 'disconnected')
  assert.equal(channel.status, FOLLOW_STATUS.reconnecting)
  assert.equal(channel.attempt, 1)
  assert.equal(channel.terminal, null)

  const resumed = channel.onReconnect(now)
  assert.equal(resumed.fromSeq, 1)
  assert.equal(channel.status, FOLLOW_STATUS.following)
})

test('follow: a terminal control frame ends the channel for good', () => {
  const channel = new FollowChannel({ sessionId: 'session-1' })
  channel.open({ generation: 1 })
  const end = createEnvelope({
    sessionId: 'session-1',
    generation: 1,
    seq: 1,
    eventId: 'end-1',
    ts: '2026-11-26T00:00:01.000Z',
    type: 'bridge/end',
    payload: { reason: 'done' }
  })
  const result = channel.feed(wire([end]))
  assert.deepEqual(result.events, [])
  assert.deepEqual(result.terminal, { type: 'bridge/end', seq: 1, payload: { reason: 'done' } })
  assert.equal(channel.status, FOLLOW_STATUS.ended)

  const afterClose = channel.onDisconnect()
  assert.equal(afterClose.reconnect, false)
  assert.equal(channel.feed(wire([makeEnvelope(2)])).dropped[0].reason, 'ended')
  assert.throws(() => channel.onReconnect(), FollowError)
})

test('follow: generation rotation keeps seq monotonic and drops stale frames', () => {
  const channel = new FollowChannel({ sessionId: 'session-1' })
  channel.open({ generation: 1 })
  feed(channel, makeEnvelope(1), makeEnvelope(2))

  const rotated = channel.rotate({
    protocolVersion: 2,
    generation: 2,
    baseSeq: 40,
    lastSeq: 40,
    sessionId: 'session-1'
  })
  assert.equal(rotated.generation, 2)
  assert.equal(rotated.baseSeq, 40)
  assert.equal(rotated.fromSeq, 41)

  const stale = feed(channel, makeEnvelope(3, { generation: 1 }))
  assert.equal(stale.dropped[0].reason, 'stale-generation')

  const future = feed(channel, makeEnvelope(42, { generation: 3 }))
  assert.deepEqual(future.rotation, { fromGeneration: 2, toGeneration: 3 })

  const gap = feed(channel, makeEnvelope(42, { generation: 2 }))
  assert.deepEqual(gap.gap, { from: 41, to: 41 })
  assert.equal(channel.fromSeq, 41)

  const backfill = feed(channel, makeEnvelope(41, { generation: 2 }), makeEnvelope(42, { generation: 2 }))
  assert.deepEqual(backfill.events.map((envelope) => envelope.seq), [41, 42])
  assert.equal(channel.fromSeq, 43)

  assert.throws(() => channel.rotate({ protocolVersion: 2, generation: 1 }), FollowError)
})

test('follow: range read is refused while follow is active', () => {
  const channel = new FollowChannel({ sessionId: 'session-1' })
  channel.open({ generation: 1 })
  assert.throws(
    () => channel.beginRangeRead({ file: '/root/sdk/out.1.jsonl', fromSeq: 2, toSeq: 5 }),
    (error) => error instanceof FollowError && error.code === 'bridge/poll-concurrent'
  )

  channel.close('test')
  const read = channel.beginRangeRead({ file: '/root/sdk/out.1.jsonl', fromSeq: 2, toSeq: 5 })
  assert.equal(read.fromSeq, 2)
  assert.equal(read.toSeq, 5)
  assert.ok(read.command.includes("'/root/sdk/out.1.jsonl'"))
  assert.match(read.command, /v >= 2 && v <= 5/u)
  assert.ok(!read.command.includes('tail -c'))
})

test('follow: shell commands use seq cursors, not byte offsets', () => {
  const command = followCommand({ file: '/root/sdk/out.2.jsonl', fromSeq: 42 })
  assert.ok(command.includes("tail -n +1 -f '/root/sdk/out.2.jsonl'"))
  assert.match(command, /v >= 42/u)
  assert.ok(!command.includes('tail -c'))
  assert.ok(!command.includes('stat -c'))

  assert.throws(
    () => rangeReadCommand({ file: '/root/sdk/out.2.jsonl', fromSeq: 1 }),
    (error) => error instanceof FollowError && error.code === 'bridge/protocol'
  )
  assert.throws(() => followCommand({}), FollowError)
})

/* --------------------------------------------------------------- sdk-core */

test('sdk-core: sdkPaths switches to per-generation log files', () => {
  const bridge = createTestBridge()
  const state = createSdkState()
  const legacy = bridge.sdkPaths(state)
  assert.match(legacy.outFile, /\/sdk\/out\.jsonl$/u)
  assert.match(legacy.metaFile, /\/sdk\/meta\.json$/u)

  const generation = bridge.sdkPaths(state, 7)
  assert.match(generation.outFile, /\/sdk\/out\.7\.jsonl$/u)
  assert.equal(state.sdk?.generation, undefined)

  state.sdk = { generation: 4 }
  assert.match(bridge.sdkPaths(state).outFile, /\/sdk\/out\.4\.jsonl$/u)
})

test('sdk-core: rollSdkGeneration allocates generation 1 with a v2 meta.json', async () => {
  const pool = scriptedPool(null)
  const bridge = createTestBridge({ pool })
  const state = createSdkState()
  const sdk = bridge.sdkPaths(state)

  const generation = await bridge.rollSdkGeneration(state, sdk)
  assert.equal(generation, 1)
  assert.equal(sdk.generation, 1)
  assert.equal(sdk.baseSeq, 0)
  assert.match(sdk.outFile, /\/sdk\/out\.1\.jsonl$/u)

  assert.equal(pool.writes.length, 1)
  const meta = JSON.parse(pool.writes[0].content)
  assert.equal(meta.protocolVersion, 2)
  assert.equal(meta.generation, 1)
  assert.equal(meta.baseSeq, 0)
  assert.equal(meta.lastSeq, 0)
  assert.equal(meta.sessionId, 'session-remote')
  assert.equal(meta.workspaceId, 'workspace-1')
  assert.equal(meta.dshVersion, '2.0.24')
  assert.match(pool.writes[0].path, /\/sdk\/meta\.json$/u)
})

test('sdk-core: rollSdkGeneration carries lastSeq into the next baseSeq', async () => {
  const pool = scriptedPool({
    protocolVersion: 2,
    generation: 2,
    baseSeq: 0,
    lastSeq: 40,
    sessionId: 'session-remote',
    workspaceId: 'workspace-1',
    dshVersion: '2.0.24',
    createdAt: '2026-11-26T00:00:00.000Z'
  })
  const bridge = createTestBridge({ pool })
  const state = createSdkState()
  const sdk = bridge.sdkPaths(state)

  await bridge.rollSdkGeneration(state, sdk)
  assert.equal(sdk.generation, 3)
  assert.equal(sdk.baseSeq, 40)
  assert.equal(sdk.lastSeq, 40)
  assert.match(sdk.outFile, /\/sdk\/out\.3\.jsonl$/u)
  const meta = JSON.parse(pool.writes[0].content)
  assert.equal(meta.generation, 3)
  assert.equal(meta.baseSeq, 40)
  assert.equal(meta.lastSeq, 40)
})

test('sdk-core: readSdkMeta returns null when the host is unreachable', async () => {
  const bridge = createTestBridge({
    overrides: {
      pool: {
        async exec() { throw new Error('ssh offline') },
        async writeFile() { return true }
      }
    }
  })
  assert.equal(await bridge.readSdkMeta(createSdkState()), null)
})

test('sdk-core: launchSdk never removes the current or previous generation log', async () => {
  const pool = scriptedPool(null)
  const bridge = createTestBridge({ pool })
  const state = createSdkState()
  const sdk = bridge.sdkPaths(state, 3)
  sdk.dshVersion = '2.0.24'
  sdk.dshBin = state.workspace.dshBin

  await bridge.launchSdk(state, sdk)
  const outer = pool.commands[0].command
  assert.match(outer, /: >> .*out\.3\.jsonl/u)
  assert.match(outer, /DSH_SSH_STREAM_FILE=.*out\.3\.jsonl/u)
  assert.match(outer, /--profile sdk <&3 >> .*out\.3\.jsonl/u)
  assert.match(outer, /mkfifo /u)
  assert.match(outer, /rm -f [^\n]*err\.log/u)
  assert.ok(!/rm -f[^\n]*out\.3\.jsonl/u.test(outer), 'must not rm the current generation')
  assert.ok(!outer.includes('out.2.jsonl'), 'must not touch the previous generation')
  assert.ok(!outer.includes("out.jsonl'"), 'must not append to the legacy log')
  assert.ok(!/rm -f[^\n]*\.jsonl/u.test(outer), 'no rm may target any generation log')
})

test('sdk-core: bootSdk writes meta.json and points eventsFile at the generation', async () => {
  const pool = scriptedPool(null)
  const bridge = createTestBridge({
    pool,
    overrides: {
      async ensureSdkProfile(state) { state.calls.push('profile') },
      async launchSdk(state) { state.calls.push('launch') },
      rememberActive(state) { state.calls.push('remember') },
      async startTail(state) { state.calls.push('tail') },
      async sdkHandshake(state) { state.calls.push('handshake') }
    }
  })
  const state = createSdkState()
  const sdk = await bridge.bootSdk(state)

  assert.equal(sdk.generation, 1)
  assert.equal(sdk.ready, true)
  assert.deepEqual(state.calls, ['profile', 'launch', 'remember', 'tail', 'handshake'])
  assert.match(state.eventsFile, /\/sdk\/out\.1\.jsonl$/u)
  assert.equal(pool.writes.length, 1)
  assert.equal(JSON.parse(pool.writes[0].content).generation, 1)
})
