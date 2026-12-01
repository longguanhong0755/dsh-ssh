// The anchor's v4 validator accepts only 1,2,3,… within a turn. A replayed
// remote step (runtime restart, tail reset, re-adoption) can map back to a
// number already closed, and the old allocator adopted it verbatim -- the
// anchor log then became unreadable ("step/start does not match the open turn
// and next step"). Every allocation must go through the local watermark.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionBridge } from '../lib/bridge.js'

function createState(bridge) {
  let seq = 0
  const events = []
  const agent = {
    session: {
      id: 'local-session',
      append(type, data, options = {}) {
        seq += 1
        const event = { type, seq, data, options }
        events.push(event)
        return event
      }
    },
    dispatch: {
      emit() {}
    }
  }
  const state = {
    localSessionId: 'local-session',
    agent,
    workspace: { id: 'workspace', remotePath: '/remote' },
    host: { id: 'host' },
    turn: 1,
    remoteTurn: 1,
    remoteStep: 0,
    stepBase: 0,
    reasoning: '',
    text: '',
    pendingTools: [],
    toolSeqs: new Map(),
    assistantForStep: false,
    assistantEvent: null,
    stepOpen: false,
    stepOptimistic: false,
    rawOpenStep: 0,
    turnOpen: false,
    final: false,
    running: true,
    liveAttempt: null,
    streamRevision: 0,
    streamStats: { frames: 0, chunks: 0, firstAt: 0, lastAt: 0 }
  }
  return { state, events, bridge }
}

function stepStarts(events) {
  return events.filter((event) => event.type === 'step/start').map((event) => event.data.step)
}

test('a replayed remote step never rewinds the local step number', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-bridge-'))
  const bridge = new SessionBridge({ pool: {}, store: { root }, manager: {}, log: () => {} })
  const { state, events } = createState(bridge)
  try {
    bridge.sdkSessionEvent(state, { type: 'step/start', data: { turn: 1, step: 1 } })
    bridge.sdkSessionEvent(state, { type: 'step/end', data: { turn: 1, step: 1 } })
    bridge.sdkSessionEvent(state, { type: 'step/start', data: { turn: 1, step: 2 } })
    bridge.sdkSessionEvent(state, { type: 'step/end', data: { turn: 1, step: 2 } })
    // The remote runtime restarts and replays its tail from the beginning of
    // the turn: the local base is gone and the remote step maps back to 1.
    state.stepBase = 0
    bridge.sdkSessionEvent(state, { type: 'step/start', data: { turn: 1, step: 1 } })
    bridge.sdkSessionEvent(state, { type: 'step/end', data: { turn: 1, step: 1 } })

    const starts = stepStarts(events)
    assert.deepEqual(starts, [1, 2, 3])
    for (let i = 1; i < starts.length; i += 1) {
      assert.ok(starts[i] > starts[i - 1], `step ${starts[i]} must follow ${starts[i - 1]}`)
    }
    assert.equal(new Set(starts).size, starts.length)
    assert.equal(state.remoteStep, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a remote step that jumps ahead is pulled back to the next local number', async () => {
  // The validator matches step against its own nextStep with strict equality,
  // so a gap is as fatal as a rewind: watermark 3 → it expects 4, and the remote
  // handing back 7 (a lost event) must be written as 4, not adopted verbatim.
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-bridge-'))
  const bridge = new SessionBridge({ pool: {}, store: { root }, manager: {}, log: () => {} })
  const { state, events } = createState(bridge)
  try {
    state.remoteStep = 3
    state.turnOpen = true
    state.stepOpen = false
    bridge.consumeStatus(state, { phase: 'step_start', turn: 1, step: 7, local: true })

    const starts = stepStarts(events)
    assert.deepEqual(starts, [4])
    assert.equal(state.remoteStep, 4)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
