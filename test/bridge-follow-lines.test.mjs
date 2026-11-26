// Line-cursor follow channel for v1-compatible generation logs (Stage B1).
//
// v1 JSONL lines have no seq field, so the host adapter derives seq from the
// physical line. These tests pin the shell shapes and the reconnect contract:
// `tail -n +line`, `sed -n 'a,bp'`, and `line = lastSeq - baseSeq + 1` — never a
// byte offset and never the seq-awk filter used by the Stage A spike.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  FOLLOW_STATUS,
  FollowChannel,
  FollowError,
  followCommand,
  followLineCommand,
  rangeLineCommand
} from '../lib/bridge/follow.js'

function v1Line(value = 'event') {
  return `${JSON.stringify({ type: 'event', payload: { value } })}\n`
}

function lines(count) {
  return Array.from({ length: count }, (_, index) => v1Line(index + 1)).join('')
}

function lineChannel(options = {}) {
  let now = 1000
  const channel = new FollowChannel({
    sessionId: 'session-1',
    lineMode: true,
    now: () => now,
    ...options
  })
  return {
    channel,
    setNow(value) {
      now = value
    },
    now() {
      return now
    }
  }
}

test('line follow command starts at the requested physical line', () => {
  assert.match(followLineCommand({ file: '/tmp/out.2.jsonl', fromLine: 37 }), /tail -n \+37 -f '\/tmp\/out\.2\.jsonl'$/)
  assert.match(followLineCommand({ file: '/tmp/out.2.jsonl' }), /tail -n \+1 -f /)
  assert.throws(() => followLineCommand({ file: '/x', fromLine: 0 }), FollowError)
  assert.throws(() => followLineCommand({}), FollowError)
})

test('line range read uses sed with inclusive bounds', () => {
  assert.equal(rangeLineCommand({ file: '/tmp/out.1.jsonl', fromLine: 5, toLine: 9 }), "sed -n '5,9p' '/tmp/out.1.jsonl'")
  assert.throws(() => rangeLineCommand({ file: '/x', fromLine: 2 }), FollowError)
  assert.throws(() => rangeLineCommand({ file: '/x', fromLine: 9, toLine: 2 }), FollowError)
})

test('line channel maps seq to physical line and advances after each frame', () => {
  const { channel } = lineChannel()
  channel.open({ generation: 1, baseSeq: 40 })
  assert.equal(channel.fromLine, 1)
  const result = channel.feed(lines(2))
  assert.deepEqual(result.events.map((item) => item.seq), [41, 42])
  assert.deepEqual(result.events.map((item) => item.eventId), ['1:41', '1:42'])
  assert.deepEqual(result.events[0].payload, { type: 'event', payload: { value: 1 } })
  assert.equal(channel.lastSeq, 42)
  assert.equal(channel.fromLine, 3)
})

test('line reconnect carries the next physical line, never a byte offset', () => {
  const { channel } = lineChannel()
  channel.open({ generation: 1, baseSeq: 40 })
  channel.feed(lines(3))
  const dropped = channel.onDisconnect(2000)
  assert.equal(dropped.reconnect, true)
  assert.equal(dropped.fromSeq, 44)
  assert.equal(channel.fromLine, 4)
  assert.match(channel.commandFor('/tmp/out.1.jsonl'), /^tail -n \+4 -f '\/tmp\/out\.1\.jsonl'$/)
  assert.doesNotMatch(channel.commandFor('/tmp/out.1.jsonl'), /tail -c|awk|"seq"/)
})

test('line channel range read is sed and refuses to run while following', () => {
  const { channel } = lineChannel()
  channel.open({ generation: 1, baseSeq: 40 })
  channel.feed(lines(1))
  assert.throws(() => channel.beginRangeRead({ file: '/f', fromSeq: 42, toSeq: 45 }), FollowError)
  channel.close()
  const range = channel.beginRangeRead({ file: '/tmp/out.1.jsonl', fromSeq: 41, toSeq: 45 })
  assert.equal(range.fromLine, 1)
  assert.equal(range.toLine, 5)
  assert.equal(range.command, "sed -n '1,5p' '/tmp/out.1.jsonl'")
})

test('line channel consumes a corrupt line seq without a permanent gap', () => {
  const { channel } = lineChannel()
  channel.open({ generation: 1, baseSeq: 40 })
  assert.equal(channel.feed(lines(1)).events.length, 1)

  // The corrupt line still occupies physical line 2 and seq 42. Aligning over it
  // keeps line 3 contiguous at seq 43; without the align every later event would
  // be dropped as a gap forever.
  const broken = channel.feed(`not-json\n${v1Line(3)}`)
  assert.deepEqual(broken.events.map((item) => item.seq), [43])
  assert.equal(broken.gap, null)
  assert.equal(broken.dropped[0].reason, 'invalid')
  assert.equal(broken.dropped[0].lineNo, 2)
  assert.equal(broken.dropped[0].seq, 42)
  assert.equal(channel.lastSeq, 43)
  assert.equal(channel.fromLine, 4)

  // A physical replay is still a duplicate, not a second event.
  channel.lineAdapter.reset({ generation: 1, baseSeq: 40, lineNo: 2 })
  const duplicate = channel.feed(v1Line(4))
  assert.deepEqual(duplicate.events, [])
  assert.equal(duplicate.dropped[0].reason, 'duplicate')
  assert.equal(channel.status, FOLLOW_STATUS.following)
})

test('line channel aligns a blank physical line and keeps the next seq contiguous', () => {
  const { channel } = lineChannel()
  channel.open({ generation: 1, baseSeq: 0 })
  assert.deepEqual(channel.feed(v1Line(1)).events.map((item) => item.seq), [1])
  const blank = channel.feed('\n')
  assert.deepEqual(blank.events, [])
  assert.equal(blank.gap, null)
  assert.equal(blank.dropped[0].reason, 'invalid')
  assert.equal(blank.dropped[0].seq, 2)
  const third = channel.feed(v1Line(3))
  assert.deepEqual(third.events.map((item) => item.seq), [3])
  assert.equal(third.gap, null)
  assert.equal(channel.lastSeq, 3)
})

test('line channel rotation adopts the new generation baseSeq and line 1', () => {
  const { channel } = lineChannel()
  channel.open({ generation: 2, baseSeq: 40 })
  channel.feed(lines(2))
  assert.equal(channel.fromLine, 3)
  const rotated = channel.rotate({
    protocolVersion: 2,
    generation: 3,
    baseSeq: 43,
    lastSeq: 43,
    sessionId: 'session-1'
  })
  assert.equal(rotated.generation, 3)
  assert.equal(rotated.baseSeq, 43)
  assert.equal(rotated.fromSeq, 44)
  assert.equal(channel.fromLine, 1)
  const next = channel.feed(v1Line(3))
  assert.deepEqual(next.events.map((item) => item.seq), [44])
  assert.equal(next.events[0].eventId, '3:44')
  assert.equal(channel.fromLine, 2)
})

test('line channel synthesizes a 5s heartbeat; 15s stale only reconnects', () => {
  const { channel, setNow } = lineChannel()
  channel.open({ generation: 1, baseSeq: 0 })
  assert.equal(channel.synthesizeHeartbeat(5999), null)
  setNow(6000)
  const beat = channel.synthesizeHeartbeat(6000)
  assert.equal(beat.type, 'bridge/heartbeat')
  assert.equal(beat.synthetic, true)

  setNow(6000 + 15001)
  assert.equal(channel.checkLiveness(6000 + 15001), 'disconnected')
  assert.equal(channel.status, FOLLOW_STATUS.reconnecting)
  assert.equal(channel.terminal, null)
  const resumed = channel.onReconnect(6000 + 15001)
  assert.equal(resumed.fromSeq, 1)
})

test('line channel reassembles v1 lines split across arbitrary chunks', () => {
  const { channel } = lineChannel({ baseSeq: 0 })
  channel.open({ generation: 1, baseSeq: 0 })
  const buffer = Buffer.from(lines(3))
  const cuts = [0, 1, 7, 40, 41, 42, 43, 130, buffer.length]
  for (let index = 0; index < cuts.length - 1; index += 1) {
    channel.feed(buffer.subarray(cuts[index], cuts[index + 1]))
  }
  assert.equal(channel.lastSeq, 3)
  assert.equal(channel.fromLine, 4)
  assert.equal(channel.status, FOLLOW_STATUS.following)
})

test('legacy seq follow stays untouched for v1 compatibility', () => {
  const command = followCommand({ file: '/tmp/out.1.jsonl', fromSeq: 5 })
  assert.match(command, /tail -n \+1 -f/)
  assert.match(command, /"seq":/)
  const { channel } = lineChannel({ lineMode: false })
  channel.open({ generation: 1, baseSeq: 4 })
  assert.match(channel.commandFor('/tmp/out.1.jsonl'), /tail -n \+1 -f/)
  assert.match(channel.commandFor('/tmp/out.1.jsonl'), /v >= 5/)
})