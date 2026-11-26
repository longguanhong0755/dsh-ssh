// 0.5.0 lifecycle acceptance: an open local turn must be settled on attach,
// transport failures must not be mistaken for a dead runner, and only explicit
// death evidence may fail a turn (spec R.6/R.7, task-39 items 1-2, 6).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionBridge } from '../lib/bridge.js'

function appendRecorder() {
  const appended = []
  return {
    appended,
    agent: {
      session: {
        append(type, data) {
          const event = { type, data, seq: appended.length + 1, at: Date.now() }
          appended.push(event)
          return event
        }
      }
    }
  }
}

function createStore(root) {
  return {
    root,
    settings: {},
    host: (id) => (String(id) === 'host' ? { id: 'host', name: 'demo-host' } : null)
  }
}

function pollState(extra = {}) {
  return {
    localSessionId: 'local-poll',
    agent: {},
    workspace: { id: 'ws', name: 'demo', remotePath: '/srv/demo' },
    host: { id: 'host', name: 'demo-host' },
    remoteSessionId: 'remote',
    running: true,
    polling: false,
    timer: null,
    turn: 3,
    remoteTurn: 3,
    remoteStep: 1,
    turnOpen: true,
    stepOpen: false,
    offset: 0,
    byteBuffer: Buffer.alloc(0),
    buffer: '',
    eventsFile: '/srv/demo/sdk/out.1.jsonl',
    stderrFile: '/srv/demo/sdk/runner.err',
    pidFile: '/srv/demo/sdk/runner.pid',
    sdk: null,
    final: false,
    cancelled: false,
    deadPolls: 0,
    queue: [],
    closed: false,
    sdkPending: new Map(),
    toolSeqs: new Map(),
    pendingTools: [],
    blocks: [],
    liveBlocks: [],
    ...extra
  }
}

test('R.7: an attach with an open turn and no journal closes it within 1s', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-lifecycle-'))
  try {
    const { appended, agent } = appendRecorder()
    agent.session.id = 'local-recover'
    agent.session.snapshotEvents = () => [
      { type: 'turn/start', data: { turn: 4 }, seq: 0 },
      { type: 'step/start', data: { turn: 4, step: 1 }, seq: 1 },
      { type: 'tool/call', data: { turn: 4, step: 1, callId: 'call-a' }, seq: 2 }
    ]
    const bridge = new SessionBridge({ pool: {}, store: createStore(root), manager: {}, log: () => {} })
    // Keep the fixture local-only: this test is about the anchor recovery, not
    // about provisioning a runtime.
    bridge.sdkEnabled = false
    bridge.warmEnabled = false
    bridge.resolveModelIfPossible = async () => {}
    bridge.syncWorkspaceRuntime = async () => false
    bridge.retireStaleRunners = async () => false
    bridge.ensureProfile = async () => {}
    bridge.schedulePrewarm = () => {}
    const workspace = { id: 'ws', hostId: 'host', name: 'demo', remotePath: '/srv/demo' }
    const startedAt = Date.now()
    await bridge.attach(agent, workspace)
    const state = bridge.sessions.get('local-recover')
    assert.ok(state, 'attach registered the session')
    assert.equal(state.turnOpen, true)
    // The old code left the turn open until the next user message; the anchor
    // stayed "分析中" forever after the app restarted.
    while (!appended.some((event) => event.type === 'turn/end') && Date.now() - startedAt < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const types = appended.map((event) => event.type)
    assert.ok(types.includes('step/end'), `expected step/end, got ${types.join(',')}`)
    assert.ok(types.includes('turn/end'), `expected turn/end, got ${types.join(',')}`)
    const end = appended.find((event) => event.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'interrupted')
    const elapsed = end.at - startedAt
    assert.ok(elapsed <= 1500, `turn/end took ${elapsed}ms after attach`)
    assert.equal(state.turnOpen, false)
    assert.equal(state.stepOpen, false)
    bridge.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('R.7: an open turn with matching journal evidence is adopted, not closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-lifecycle-'))
  try {
    const { appended, agent } = appendRecorder()
    const bridge = new SessionBridge({ pool: {}, store: createStore(root), manager: {}, log: () => {} })
    const state = {
      localSessionId: 'local-adopt',
      agent,
      workspace: { id: 'ws', name: 'demo' },
      host: { id: 'host' },
      turn: 7,
      remoteTurn: 7,
      remoteStep: 2,
      turnOpen: true,
      stepOpen: true,
      running: true,
      journalTurnOpen: true,
      journalTurn: 7,
      stream: { id: 'tail' },
      closed: false
    }
    bridge.scheduleOrphanRecovery(state, { turn: 7, open: true, step: 2, stepOpen: true })
    await new Promise((resolve) => setTimeout(resolve, 1100))
    assert.deepEqual(appended, [], 'adopted turn must not be closed')
    assert.equal(state.turnOpen, true)
    assert.equal(state.orphanTimer, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('R.6: cancel while !running still closes an explicitly open turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-lifecycle-'))
  try {
    const { appended, agent } = appendRecorder()
    const bridge = new SessionBridge({ pool: {}, store: createStore(root), manager: {}, log: () => {} })
    let delegated = 0
    const state = {
      localSessionId: 'local-cancel',
      agent,
      workspace: { id: 'ws', name: 'demo' },
      host: { id: 'host' },
      running: false,
      turn: 5,
      remoteTurn: 5,
      remoteStep: 1,
      turnOpen: true,
      stepOpen: true,
      closed: false,
      sdk: null,
      original: { cancel: () => { delegated += 1 } }
    }
    await bridge.cancel(state, { kind: 'user' }, {})
    assert.equal(delegated, 0, 'a bridge-owned open turn must not be delegated to the local loop')
    assert.deepEqual(appended.map((event) => event.type), ['step/end', 'turn/end'])
    assert.equal(appended[1].data.reason.kind, 'aborted')
    assert.equal(appended[1].data.reason.reason.kind, 'user')
    assert.equal(state.turnOpen, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S.1: repeated poll transport failures mark disconnected and never failTurn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-lifecycle-'))
  try {
    const bridge = new SessionBridge({ pool: {}, store: createStore(root), manager: {}, log: () => {} })
    let failed = 0
    bridge.failTurn = () => { failed += 1 }
    bridge.pool = { exec: async () => { throw new Error('ssh channel closed') } }
    const state = pollState()
    for (let index = 0; index < 8; index += 1) await bridge.poll(state)
    if (state.timer) clearTimeout(state.timer)
    assert.equal(failed, 0, 'transport loss must not declare the runner dead')
    assert.equal(state.running, true)
    assert.equal(state.turnOpen, true)
    assert.equal(state.transportStage, 'disconnected')
    assert.ok(state.deadPolls >= 6, `expected failure evidence, got ${state.deadPolls}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S.1: a transport blip recovers without losing the open turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-lifecycle-'))
  try {
    const bridge = new SessionBridge({ pool: {}, store: createStore(root), manager: {}, log: () => {} })
    let failed = 0
    bridge.failTurn = () => { failed += 1 }
    let calls = 0
    bridge.pool = {
      async exec() {
        calls += 1
        if (calls <= 6) throw new Error('TCP connection reset')
        return { code: 0, stdout: '@@SIZE 0\n@@ALIVE alive\n', stderr: '' }
      }
    }
    const state = pollState()
    for (let index = 0; index < 6; index += 1) await bridge.poll(state)
    assert.equal(state.transportStage, 'disconnected')
    await bridge.poll(state)
    if (state.timer) clearTimeout(state.timer)
    assert.equal(failed, 0)
    assert.equal(state.running, true)
    assert.equal(state.turnOpen, true)
    assert.equal(state.transportStage, 'connected')
    assert.equal(state.deadPolls, 0, 'a successful probe resets the failure counter')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S.1: @@ALIVE dead is explicit death evidence and does failTurn once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-lifecycle-'))
  try {
    const bridge = new SessionBridge({ pool: {}, store: createStore(root), manager: {}, log: () => {} })
    let failures = []
    bridge.failTurn = (state, message) => { failures.push(message) }
    bridge.pool = {
      async exec(command) {
        if (/stderr|tail -20/u.test(String(command))) return { code: 0, stdout: '', stderr: '' }
        return { code: 0, stdout: '@@SIZE 0\n@@ALIVE dead\n', stderr: '' }
      }
    }
    const state = pollState()
    await bridge.poll(state)
    await bridge.poll(state)
    if (state.timer) clearTimeout(state.timer)
    assert.equal(failures.length, 1, 'two dead polls are the accepted death window')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})