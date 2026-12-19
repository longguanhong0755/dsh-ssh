// 0.7.0 bridge resume guarantees:
//  - after an interrupted process the orphan turn/step close must name the turn
//    and step the local anchor actually has open, never a higher number left in
//    a stale journal entry;
//  - a reconnect replays from the watermark without repeating or reordering
//    records, and a late chunk from the previous follow handle is ignored.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionBridge } from '../lib/bridge.js'
import { streamMethods } from '../lib/bridge/streaming.js'
import { sessionMethods } from '../lib/bridge/sessions.js'

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await delay(10)
  return predicate()
}

const OUT = '/srv/ws/sdk/out.2.jsonl'

function frame(type, body) {
  return JSON.stringify({ type: 'event', event: { type, body } })
}

function line(seq, type = 'turn/step', body = seq) {
  // generation 2, baseSeq 40 => line 1 is seq 41
  return `${frame(type, body)}\n`
}

function createPool() {
  const streams = []
  const execs = []
  return {
    streams,
    execs,
    async execStream(host, command, options = {}) {
      const handle = {
        host,
        command,
        options,
        closed: false,
        resolve() {},
        reject() {}
      }
      handle.done = new Promise((resolve, reject) => {
        handle.resolve = resolve
        handle.reject = reject
      })
      handle.close = () => {
        handle.closed = true
      }
      streams.push(handle)
      return handle
    },
    async exec(host, command, options = {}) {
      execs.push({ host, command, options })
      return { code: 0, stdout: '', stderr: '' }
    }
  }
}

function createBridge(overrides = {}) {
  const bridge = {
    ...streamMethods,
    ...sessionMethods,
    disposed: false,
    store: { settings: {} },
    journal: {},
    saves: 0,
    activeCalls: 0,
    logs: [],
    failCalls: 0,
    log(level, message) {
      this.logs.push([level, message])
    },
    saveSoon() {
      this.saves += 1
    },
    rememberActive() {
      this.activeCalls += 1
    },
    consumeFrame(state, value) {
      state.frames.push(value)
    },
    failTurn() {
      this.failCalls += 1
    },
    async readSdkMeta() {
      return null
    },
    sdkPaths(state, generation) {
      const gen = Number(generation) || 2
      return {
        outFile: `/srv/ws/sdk/out.${gen}.jsonl`,
        errFile: `/srv/ws/sdk/err.${gen}.log`,
        pidFile: `/srv/ws/sdk/pid.${gen}`,
        metaFile: '/srv/ws/sdk/meta.json'
      }
    },
    ...overrides
  }
  bridge.pool = overrides.pool || createPool()
  return bridge
}

function createState(overrides = {}) {
  return {
    localSessionId: 'local-1',
    remoteSessionId: 'remote-1',
    host: { id: 'host-1' },
    workspace: { id: 'ws-1', name: 'ws' },
    closed: false,
    generation: 0,
    running: true,
    turnOpen: true,
    frames: [],
    stream: null,
    streamDone: null,
    streamClosed: false,
    eventsFile: OUT,
    stderrFile: '/srv/ws/sdk/err.2.log',
    pidFile: '/srv/ws/sdk/pid.2',
    offset: 0,
    byteBuffer: Buffer.alloc(0),
    buffer: '',
    turn: 1,
    remoteStep: 0,
    stepBase: 0,
    modelKey: '',
    shadowCursor: null,
    followCursor: null,
    followHandle: null,
    followDone: null,
    followChannel: null,
    followTimer: null,
    followRetryTimer: null,
    followGapTask: null,
    followRotationTask: null,
    followFallback: false,
    followWarned: '',
    followStderr: '',
    followHeartbeats: 0,
    followRangeReads: 0,
    followEvents: 0,
    followStartFailures: 0,
    sdk: { generation: 2, baseSeq: 40, outFile: OUT, dshVersion: '2.0.24', watchdogFile: '/srv/ws/sdk/watchdog' },
    ...overrides
  }
}

function bodies(state) {
  return state.frames.map((value) => value.event.body)
}

test('reconnect resumes at the next physical line without duplicating or reordering records', async () => {
  const bridge = createBridge()
  const state = createState({ followBaseBackoffMs: 1 })
  try {
    await bridge.startTail(state)
    const first = bridge.pool.streams[0]
    assert.match(first.command, /^tail -n \+1 -f '/u)
    // Deliver line 1 and half of line 2, then the SSH channel drops.
    const all = Buffer.from(line(41, 'turn/step', 1) + line(42, 'turn/step', 2) + line(43, 'turn/step', 3))
    const cut = all.indexOf('"body":2') + 3
    first.options.onStdout(all.subarray(0, cut))
    assert.deepEqual(bodies(state), [1])
    first.resolve({ code: 255 })
    assert.ok(await waitFor(() => bridge.pool.streams.length === 2), 'follow reconnected')
    const second = bridge.pool.streams[1]
    assert.match(second.command, /^tail -n \+2 -f '/u, 'resumes at the partial line, not the next one')
    // The new tail replays line 2 from its first byte and continues with line 3.
    second.options.onStdout(Buffer.from(line(42, 'turn/step', 2) + line(43, 'turn/step', 3)))
    assert.deepEqual(bodies(state), [1, 2, 3])
    assert.equal(state.followChannel.lastSeq, 43)
  } finally {
    bridge.stopTail(state)
  }
})

test('a late stdout chunk from the previous follow handle is ignored after reconnect', async () => {
  const bridge = createBridge()
  const state = createState({ followBaseBackoffMs: 1 })
  try {
    await bridge.startTail(state)
    const first = bridge.pool.streams[0]
    first.options.onStdout(Buffer.from(line(41, 'turn/step', 1) + line(42, 'turn/step', 2)))
    assert.deepEqual(bodies(state), [1, 2])
    first.resolve({ code: 255 })
    assert.ok(await waitFor(() => bridge.pool.streams.length === 2), 'follow reconnected')
    const second = bridge.pool.streams[1]
    assert.match(second.command, /^tail -n \+3 -f '/u)
    // Bytes that were already buffered on the dead channel surface after the
    // reconnect. The new adapter is anchored one line further; feeding them
    // would mislabel line 2 as seq 43 and swallow the real line 3 as a
    // duplicate.
    first.options.onStdout(Buffer.from(line(42, 'turn/step', 2)))
    second.options.onStdout(Buffer.from(line(43, 'turn/step', 3)))
    assert.deepEqual(bodies(state), [1, 2, 3])
    assert.equal(state.followChannel.lastSeq, 43)
  } finally {
    bridge.stopTail(state)
  }
})

test('orphan recovery closes the turn and step the local anchor has open, not the stale journal numbers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-resume-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // A previous process mirrored turn 5 up to step 7 into its journal before it
  // died; the anchor only ever received turn 4 / step 1 (the append was lost).
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'bridge.json'), JSON.stringify({
    version: 2,
    sessions: {
      'local-recover': {
        workspaceId: 'ws',
        remoteSessionId: 'remote',
        updatedAt: new Date().toISOString(),
        active: {
          mode: 'headless',
          eventsFile: '/srv/demo/events.jsonl',
          stderrFile: '/srv/demo/runner.err',
          pidFile: '/srv/demo/runner.pid',
          inTurn: true,
          offset: 0,
          turn: 5,
          step: 7,
          stepBase: 0
        }
      }
    }
  }), 'utf8')
  const appended = []
  const agent = {
    session: {
      id: 'local-recover',
      append(type, data) {
        const event = { type, data, seq: appended.length + 1, at: Date.now() }
        appended.push(event)
        return event
      },
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 4 }, seq: 0 },
        { type: 'step/start', data: { turn: 4, step: 1 }, seq: 1 },
        { type: 'tool/call', data: { turn: 4, step: 1, callId: 'call-a' }, seq: 2 }
      ]
    }
  }
  const store = {
    root,
    settings: {},
    host: (id) => (String(id) === 'host' ? { id: 'host', name: 'demo-host' } : null)
  }
  const bridge = new SessionBridge({ pool: {}, store, manager: {}, log: () => {} })
  t.after(() => bridge.dispose())
  bridge.sdkEnabled = false
  bridge.warmEnabled = false
  bridge.resolveModelIfPossible = async () => {}
  bridge.syncWorkspaceRuntime = async () => false
  bridge.retireStaleRunners = async () => false
  bridge.ensureProfile = async () => {}
  bridge.schedulePrewarm = () => {}
  bridge.startTail = async () => null
  const workspace = { id: 'ws', hostId: 'host', name: 'demo', remotePath: '/srv/demo' }
  await bridge.attach(agent, workspace)
  const state = bridge.sessions.get('local-recover')
  assert.ok(state, 'attach registered the session')
  assert.ok(await waitFor(() => appended.some((event) => event.type === 'turn/end'), 2500), `expected orphan turn/end, got ${appended.map((event) => event.type).join(',')}`)
  const stepEnd = appended.find((event) => event.type === 'step/end')
  const turnEnd = appended.find((event) => event.type === 'turn/end')
  assert.ok(stepEnd, 'open step is closed')
  assert.equal(stepEnd.data.turn, 4, 'step/end names the anchor turn')
  assert.equal(stepEnd.data.step, 1, 'step/end names the anchor step')
  assert.equal(turnEnd.data.turn, 4, 'turn/end names the anchor turn')
  assert.equal(turnEnd.data.reason.kind, 'interrupted')
  assert.equal(appended.some((event) => Number(event.data?.turn) === 5), false, 'no record may reference the stale journal turn')
  assert.equal(state.turn, 4)
  assert.equal(state.remoteTurn, 4)
  assert.equal(state.turnOpen, false)
  assert.equal(state.stepOpen, false)
})
