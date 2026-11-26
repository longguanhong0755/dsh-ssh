// Feed-ordering regression: the bridge must settle a step's live assistant
// attempt before it appends that step's tool/call rows.
//
// The renderer stages a durable `assistant/message` while the matching live
// attempt is open (`ClientAssistantStream.acceptDurable`) and only applies it
// when that attempt's `end` frame arrives. Any durable event of the same step
// appended in the gap gets a higher seq and becomes the stats-step context's
// newest match, so the staged message is rejected with
// "conversation Context 10:stats-stepT:S received non-appended Match M" and the
// renderer's event feed subscriber dies for the rest of the session.
//
// This test drives the real bridge methods with a fake session/frame stream and
// replays their order through a model of the DSH client feed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionBridge } from '../lib/bridge.js'

const UPDATE_TYPES = new Set([
  'step/end', 'assistant/live-chunk', 'assistant/attempt', 'assistant/message', 'llm/retry', 'tool/call', 'tool/result'
])

/** Model of the DSH client feed: staging assistant stream + stats-step matching. */
class ClientFeed {
  constructor() {
    this.contexts = new Map()
    this.durableCursor = 0
    this.transientInGap = 0
    this.activeAttempt = undefined
    this.retainedAttempt = undefined
    this.pending = new Map()
    this.publishedSeqs = new Set()
    this.errors = []
  }

  // MutableSessionEventSource.append + ConversationNodeAssembler.acceptMatch.
  apply(event) {
    let role
    if (event.type === 'step/start') role = 'start'
    else if (UPDATE_TYPES.has(event.type)) role = 'update'
    else return
    const turn = event.data?.turn
    const step = event.data?.step
    const key = `10:stats-step${turn}:${step}`
    let context = this.contexts.get(key)
    if (!context) {
      context = { start: undefined, matches: [] }
      this.contexts.set(key, context)
    }
    const starting = role === 'start' && context.start === undefined
    const previous = context.matches.at(-1)
    if (previous !== undefined && previous.seq >= event.seq) {
      this.errors.push(`conversation Context ${key} received non-appended Match ${event.seq}`)
      return
    }
    if (starting && context.matches.length > 0) {
      this.errors.push(`conversation Context ${key} received an update before its start Match`)
      return
    }
    context.matches.push({ seq: event.seq, type: event.type })
    if (starting) context.start = { seq: event.seq, type: event.type }
  }

  // ClientAssistantStream.acceptDurable: stage a settlement while its attempt is open.
  acceptDurable(event) {
    this.durableCursor = Math.max(this.durableCursor, event.seq)
    this.transientInGap = 0
    const attempt = this.activeAttempt
    if (event.type === 'assistant/message' && event.surfaceOp === 'append' && attempt !== undefined
      && attempt.turn === event.data.turn && attempt.step === event.data.step
      && event.seq > attempt.startedAfterSeq) {
      this.pending.set(event.seq, event)
      return
    }
    this.publish(event)
  }

  // ClientAssistantStream.acceptFrame: dense transient rows, release on `end`.
  acceptFrame(frame) {
    if (frame.type === 'start') {
      this.activeAttempt = {
        attemptId: frame.attemptId,
        turn: frame.turn,
        step: frame.step,
        nextIndex: 0,
        startedAfterSeq: Number(frame.startedAfterSeq ?? 0)
      }
      return
    }
    if (frame.type === 'chunk') {
      const attempt = this.activeAttempt
      if (attempt === undefined || attempt.attemptId !== frame.attemptId) return
      attempt.nextIndex += 1
      this.transientInGap += 1
      this.apply({
        type: 'assistant/live-chunk',
        seq: this.durableCursor + 1 - 1 / (this.transientInGap + 1),
        data: { turn: attempt.turn, step: attempt.step, attemptId: attempt.attemptId }
      })
      return
    }
    if (frame.type === 'end') {
      const attempt = this.activeAttempt
      if (attempt === undefined || attempt.attemptId !== frame.attemptId) return
      this.activeAttempt = undefined
      if (frame.outcome.kind !== 'committed') return
      if (frame.outcome.seq !== undefined && this.publishedSeqs.has(frame.outcome.seq)) return
      const entry = this.pending.get(frame.outcome.seq)
      if (entry === undefined) return
      this.pending.delete(frame.outcome.seq)
      this.retainedAttempt = { attemptId: attempt.attemptId, turn: attempt.turn, step: attempt.step }
      this.publish(entry)
    }
  }

  publish(event) {
    this.publishedSeqs.add(event.seq)
    if (this.retainedAttempt !== undefined && event.type === 'step/end'
      && event.data.turn === this.retainedAttempt.turn && event.data.step === this.retainedAttempt.step) {
      this.retainedAttempt = undefined
    }
    this.apply(event)
  }
}

function createBridge() {
  return new SessionBridge({
    pool: { async exec() { return { stdout: '', stderr: '', code: 0 } } },
    store: { root: 'C:\\tmp\\dsh-ssh-test', settings: {} },
    manager: {},
    log: () => {}
  })
}

function createState(feed) {
  let seq = 0
  const emissions = []
  const state = {
    localSessionId: 'session-local',
    remoteSessionId: 'session-remote',
    host: { id: 'host' },
    workspace: { id: 'ws', name: 'ws', wsRoot: '/root/.dsh-remote/workspaces/ws' },
    sdk: null,
    turn: 1,
    remoteTurn: 1,
    remoteStep: 0,
    stepBase: 0,
    turnOpen: false,
    stepOpen: false,
    running: true,
    live: true,
    closed: false,
    streamRevision: 0,
    pendingTools: [],
    toolSeqs: new Map(),
    emissions,
    agent: {
      session: {
        append(type, data, options) {
          const event = {
            type,
            seq: seq++,
            time: Date.now(),
            data,
            surfaceOp: options?.surfaceOp,
            sourceEventSeqs: options?.sourceEventSeqs
          }
          emissions.push({ kind: 'append', type, seq: event.seq })
          feed.acceptDurable(event)
          return event
        }
      },
      dispatch: {
        emit(name, payload) {
          if (name !== 'agent/assistant-stream') return
          emissions.push({ kind: 'frame', frameType: payload.frame.type, seq: payload.frame.outcome?.seq })
          feed.acceptFrame(payload.frame)
        }
      }
    }
  }
  return state
}

function notification(sessionId, event) {
  return { jsonrpc: '2.0', method: 'session.event', params: { sessionId, event } }
}

function streamFrame(frame) {
  return { type: 'stream', frame }
}

function indexOf(emissions, predicate) {
  return emissions.findIndex(predicate)
}

test('SDK assistant message settles its live attempt before the step tool calls', () => {
  const bridge = createBridge()
  const feed = new ClientFeed()
  const state = createState(feed)
  const session = state.remoteSessionId

  bridge.consumeFrame(state, notification(session, { type: 'step/start', seq: 0, data: { turn: 1, step: 1 } }))
  bridge.consumeFrame(state, streamFrame({ type: 'start', attemptId: 'attempt-1', turn: 1, step: 1 }))
  bridge.consumeFrame(state, streamFrame({
    type: 'chunk', attemptId: 'attempt-1', index: 0, time: 1, chunk: { type: 'text-delta', text: 'working' }
  }))
  bridge.consumeFrame(state, notification(session, {
    type: 'assistant/message',
    seq: 1,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'message-1',
        content: [
          { type: 'text', text: 'working' },
          { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }
        ]
      }
    }
  }))
  bridge.consumeFrame(state, notification(session, {
    type: 'tool/result',
    seq: 2,
    data: {
      turn: 1,
      step: 1,
      toolCallId: 'call-1',
      message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }] }
    }
  }))
  bridge.consumeFrame(state, notification(session, { type: 'step/end', seq: 3, data: { turn: 1, step: 1 } }))

  assert.deepEqual(feed.errors, [])
  const message = indexOf(state.emissions, entry => entry.kind === 'append' && entry.type === 'assistant/message')
  const end = indexOf(state.emissions, entry => entry.kind === 'frame' && entry.frameType === 'end')
  const toolCall = indexOf(state.emissions, entry => entry.kind === 'append' && entry.type === 'tool/call')
  assert.ok(message >= 0, 'the assistant message was appended')
  assert.ok(end >= 0, 'the live attempt was settled with an end frame')
  assert.ok(message < end, `message before end (got ${message} vs ${end})`)
  if (toolCall >= 0) assert.ok(end < toolCall, `end frame before the tool/call rows (got ${end} vs ${toolCall})`)
})

test('the lazy flush path settles the message before publishing its tool calls', () => {
  const bridge = createBridge()
  const feed = new ClientFeed()
  const state = createState(feed)

  bridge.consumeFrame(state, { type: 'status', phase: 'step_start', turn: 1, step: 1, local: true })
  bridge.consumeFrame(state, streamFrame({ type: 'start', attemptId: 'attempt-2', turn: 1, step: 1 }))
  bridge.consumeFrame(state, streamFrame({
    type: 'chunk', attemptId: 'attempt-2', index: 0, time: 1, chunk: { type: 'text-delta', text: 'report' }
  }))
  // The headless projection reports the call without the committed message, so
  // step end has to flush both the answer and its tool/call row.
  state.pendingTools.push({ type: 'tool_call', callId: 'call-2', tool: 'bash', input: {} })
  bridge.consumeFrame(state, { type: 'status', phase: 'step_end', turn: 1, step: 1, local: true })

  assert.deepEqual(feed.errors, [])
  const message = indexOf(state.emissions, entry => entry.kind === 'append' && entry.type === 'assistant/message')
  const end = indexOf(state.emissions, entry => entry.kind === 'frame' && entry.frameType === 'end')
  const toolCall = indexOf(state.emissions, entry => entry.kind === 'append' && entry.type === 'tool/call')
  assert.ok(message >= 0 && end >= 0 && toolCall >= 0, 'message, settlement and tool call were all produced')
  assert.ok(message < end, `message before end (got ${message} vs ${end})`)
  assert.ok(end < toolCall, `end frame before the tool/call row (got ${end} vs ${toolCall})`)
})

test('the client model reproduces the renderer failure for the old order', () => {
  // Negative control: the same harness must still catch the defect if the
  // bridge ever puts the settlement back after the step's tool calls.
  const feed = new ClientFeed()
  const step = (type, seq, data) => ({ type, seq, data, surfaceOp: 'append' })
  feed.acceptDurable(step('step/start', 0, { turn: 1, step: 1 }))
  feed.acceptFrame({ type: 'start', attemptId: 'attempt-3', turn: 1, step: 1 })
  feed.acceptFrame({ type: 'chunk', attemptId: 'attempt-3', index: 0, time: 1, chunk: { type: 'text-delta', text: 'x' } })
  feed.acceptDurable(step('assistant/message', 1, { turn: 1, step: 1, message: { role: 'assistant', content: [] } }))
  feed.acceptDurable(step('tool/call', 2, { turn: 1, step: 1, callId: 'call-1', name: 'bash' }))
  feed.acceptFrame({
    type: 'end',
    attemptId: 'attempt-3',
    index: 1,
    outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 }
  })
  assert.deepEqual(feed.errors, ['conversation Context 10:stats-step1:1 received non-appended Match 1'])
})