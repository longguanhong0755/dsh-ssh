// Regressions for booting a remote SDK runtime while the first prompt arrives.
//
// A new anchor session attaches in the background and immediately receives its
// first prompt. Both paths used to enter bootSdk before `sdk.booting` was set,
// so two generation rolls/launches/initialize handshakes ran and the turn timed
// out before a headless fallback wrote into an already-failed local turn.

import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionBridge } from '../lib/bridge.js'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function createTestBridge(overrides = {}) {
  const pool = {
    async exec() { return { stdout: '', stderr: '', code: 0 } },
    async run() { return { stdout: '', stderr: '', code: 0 } },
    async writeFile() { return true }
  }
  const bridge = new SessionBridge({
    pool,
    store: { root: join(tmpdir(), 'dsh-ssh-sdk-boot-race'), settings: {} },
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

test('bootSdk single-flights overlapping boots and keeps the generation-1 path', async () => {
  const gate = deferred()
  let metaReads = 0
  const bridge = createTestBridge({
    async readSdkMeta() {
      metaReads += 1
      await gate.promise
      return null
    },
    async ensureSdkProfile(state) { state.calls.push('profile') },
    async launchSdk(state) { state.calls.push('launch') },
    rememberActive(state) { state.calls.push('remember') },
    async startTail(state) { state.calls.push('tail') },
    async sdkHandshake(state) { state.calls.push('handshake') }
  })
  const state = createSdkState()
  const first = bridge.bootSdk(state)
  const second = bridge.bootSdk(state)
  let firstDone = false
  let secondDone = false
  first.then(() => { firstDone = true }, () => {})
  second.then(() => { secondDone = true }, () => {})
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(metaReads, 1, 'the second caller must share the in-flight generation roll')
  assert.deepEqual(state.calls, [], 'no profile/launch/handshake may start while the roll is pending')
  assert.equal(firstDone, false)
  assert.equal(secondDone, false)

  gate.resolve()
  const [one, two] = await Promise.all([first, second])
  assert.equal(one, state.sdk)
  assert.equal(two, state.sdk)
  assert.deepEqual(state.calls, ['profile', 'launch', 'remember', 'tail', 'handshake'])
  assert.equal(state.sdk.generation, 1)
  assert.equal(state.sdk.ready, true)
  assert.equal(state.sdk.localReady, true)
  assert.match(state.sdk.outFile, /\/sdk\/out\.1\.jsonl$/u)
  assert.equal(state.eventsFile, state.sdk.outFile)
})

test('bootSdk single-flights a journal-ready runtime reattach', async () => {
  const gate = deferred()
  let aliveCalls = 0
  const bridge = createTestBridge({
    async processAlive() {
      aliveCalls += 1
      await gate.promise
      return true
    },
    async sdkOwnerPids() { return [4242] },
    async ensureSdkProfile(state) { state.calls.push('profile') },
    async launchSdk(state) { state.calls.push('launch') },
    async startTail(state) { state.calls.push('tail') },
    async sdkHandshake(state) { state.calls.push('handshake') }
  })
  const state = createSdkState({ sdk: { ready: true, generation: 1 } })
  const first = bridge.bootSdk(state)
  const second = bridge.bootSdk(state)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(aliveCalls, 1, 'the second caller must not probe/handshake the ready runtime again')
  assert.deepEqual(state.calls, [])

  gate.resolve()
  const [one, two] = await Promise.all([first, second])
  assert.equal(one, state.sdk)
  assert.equal(two, state.sdk)
  assert.equal(state.sdk.localReady, true)
  assert.deepEqual(state.calls, ['tail', 'handshake'])
  assert.equal(aliveCalls, 1)
})

function createAgent() {
  const events = []
  let seq = 0
  return {
    events,
    session: {
      append(type, data) {
        seq += 1
        const event = { type, seq, data }
        events.push(event)
        return event
      }
    },
    dispatch: { emit() {} },
    ctx: { emit() {} }
  }
}

function createTurnState(agent) {
  return {
    localSessionId: 'local',
    agent,
    workspace: { id: 'ws', name: 'ui', remotePath: '/remote', wsRoot: '/remote/.dsh-remote' },
    host: { id: 'host' },
    remoteSessionId: 'remote',
    running: false,
    cancelled: false,
    queue: [],
    closed: false,
    generation: 0,
    turn: 0,
    remoteTurn: 0,
    remoteStep: 0,
    turnOpen: false,
    stepOpen: false,
    sdk: null,
    stream: null
  }
}

function createTurnBridge(sdkTurn) {
  const bridge = new SessionBridge({
    pool: {},
    store: { root: join(tmpdir(), 'dsh-ssh-sdk-boot-race'), settings: {} },
    manager: {},
    log: () => {}
  })
  bridge.emitAgentStatus = () => {}
  bridge.startSdkHeartbeat = () => {}
  bridge.clearStreamWatchdog = () => {}
  bridge.armStreamWatchdog = () => {}
  bridge.syncWorkspaceRuntime = async () => false
  bridge.retireStaleRunners = async () => {}
  bridge.retireRunners = async () => {}
  bridge.applyModel = async () => {}
  bridge.mirrorResolvedModel = () => {}
  bridge.sdkUsable = () => true
  bridge.sdkTurn = sdkTurn
  bridge.calls = []
  bridge.ensureProfile = async () => { bridge.calls.push('profile') }
  bridge.launch = async () => { bridge.calls.push('launch') }
  bridge.startTail = async () => { bridge.calls.push('tail') }
  return bridge
}

test('a parallel finish during sdkTurn prevents the headless fallback', async () => {
  const bridge = createTurnBridge(async (state) => {
    // finish()/failTurn() close the turn by clearing running without bumping
    // generation; the first prompt's sdkTurn can still return false afterwards.
    state.running = false
    return false
  })
  const state = createTurnState(createAgent())
  await bridge.startTurn(state, { text: 'first message', input: null })
  assert.deepEqual(bridge.calls, [], 'ensureProfile/launch must not run for a finished turn')
  assert.equal(state.eventsFile, undefined)
})

test('a generation bump during sdkTurn prevents the headless fallback', async () => {
  const bridge = createTurnBridge(async (state) => {
    state.generation += 1
    return false
  })
  const state = createTurnState(createAgent())
  await bridge.startTurn(state, { text: 'first message', input: null })
  assert.deepEqual(bridge.calls, [], 'a superseded turn must not ensureProfile or launch headless')
  assert.equal(state.eventsFile, undefined)
})

test('sdkTurn false on a still-valid running turn falls back to the headless profile', async () => {
  const bridge = createTurnBridge(async () => false)
  const state = createTurnState(createAgent())
  await bridge.startTurn(state, { text: 'first message', input: null })
  assert.deepEqual(bridge.calls, ['profile', 'launch', 'tail'])
  assert.equal(state.running, true)
  assert.match(state.eventsFile, /\/turn-1\.jsonl$/u)
})
