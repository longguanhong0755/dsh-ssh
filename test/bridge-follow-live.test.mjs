import assert from 'node:assert/strict'
import { test, mock } from 'node:test'
import { streamMethods } from '../lib/bridge/streaming.js'
import { sessionMethods } from '../lib/bridge/sessions.js'
import { lifecycleMethods } from '../lib/bridge/lifecycle.js'

const OUT = '/srv/ws/sdk/out.2.jsonl'

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await delay(5)
  return predicate()
}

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
  const streamFailures = []
  const ranges = []
  return {
    streams,
    execs,
    streamFailures,
    ranges,
    autoExitCode: null,
    failNextStream(error) {
      streamFailures.push(error)
    },
    queueRange(stdout) {
      ranges.push(stdout)
    },
    async execStream(host, command, options = {}) {
      if (streamFailures.length > 0) throw streamFailures.shift()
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
      if (this.autoExitCode !== null) handle.resolve({ code: this.autoExitCode })
      streams.push(handle)
      return handle
    },
    async exec(host, command, options = {}) {
      execs.push({ host, command, options })
      if (ranges.length > 0) {
        const next = ranges.shift()
        if (next instanceof Error) throw next
        return { code: 0, stdout: next, stderr: '' }
      }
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

function createState({
  generation = 2,
  baseSeq = 40,
  outFile = OUT,
  sdk = undefined,
  followCursor = null,
  running = true,
  turnOpen = true,
  ...overrides
} = {}) {
  return {
    localSessionId: 'local-1',
    remoteSessionId: 'remote-1',
    host: { id: 'host-1' },
    workspace: { id: 'ws-1', name: 'ws' },
    closed: false,
    generation: 0,
    running,
    turnOpen,
    frames: [],
    stream: null,
    streamDone: null,
    streamClosed: false,
    eventsFile: outFile,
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
    followCursor,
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
    sdk: sdk === undefined ? { generation, baseSeq, outFile, dshVersion: '2.0.24', watchdogFile: '/srv/ws/sdk/watchdog' } : sdk,
    ...overrides
  }
}

test('v2 is the default and the SDK reader uses a line tail, not tail -c', async () => {
  const bridge = createBridge()
  const state = createState()
  const handle = await bridge.startTail(state)
  assert.ok(handle)
  assert.equal(state.followHandle, handle)
  assert.equal(state.stream, null)
  assert.equal(state.followChannel.generation, 2)
  assert.equal(state.followChannel.baseSeq, 40)
  assert.match(handle.command, /^tail -n \+1 -f '/u)
  assert.match(handle.command, /out\.2\.jsonl/u)
  assert.doesNotMatch(handle.command, /tail -c/u)
  assert.equal(state.legacyCalls, undefined)
  bridge.stopTail(state)
})

test('a chunk split across frames projects every v1 payload once and in order', async () => {
  const bridge = createBridge()
  const state = createState()
  const handle = await bridge.startTail(state)
  const bytes = Buffer.from(`${line(41, 'turn/step', 1)}${line(42, 'turn/step', 2)}`)
  handle.options.onStdout(bytes.subarray(0, 17))
  handle.options.onStdout(bytes.subarray(17))
  assert.deepEqual(state.frames.map((value) => value.event.body), [1, 2])
  assert.equal(state.followChannel.lastSeq, 42)
  assert.equal(state.followCursor.lastSeq, 42)
  assert.equal(state.followRangeReads, 0)
  bridge.stopTail(state)
})

test('control frames are classified out and never reach consumeFrame', async () => {
  const bridge = createBridge()
  const state = createState()
  const handle = await bridge.startTail(state)
  handle.options.onStdout(Buffer.from(`${JSON.stringify({ type: 'bridge/heartbeat' })}\n`))
  assert.equal(state.frames.length, 0)
  assert.equal(state.followChannel.lastSeq, 41)
  assert.equal(state.followChannel.status, 'following')
  bridge.stopTail(state)
})

test('a skipped seq triggers one sed range read and reopens from the gap line', async () => {
  const pool = createPool()
  pool.queueRange(`${line(41, 'turn/step', 1)}${line(42, 'turn/step', 2)}`)
  const bridge = createBridge({ pool })
  const state = createState({ followBaseBackoffMs: 1 })
  const first = await bridge.startTail(state)
  // Simulate a reader whose physical line cursor is already ahead of the
  // watermark (as after a lost journal cursor): line 3 arrives while seq 41 is
  // still missing.
  state.followChannel.lineAdapter.reset({ generation: 2, baseSeq: 40, lineNo: 2 })
  first.options.onStdout(Buffer.from(line(43, 'turn/step', 3)))
  assert.ok(state.followGapTask)
  await state.followGapTask
  assert.equal(pool.execs.length, 1)
  assert.match(pool.execs[0].command, /^sed -n '1,2p' /u)
  assert.equal(pool.streams.length, 2)
  assert.equal(first.closed, true)
  assert.match(pool.streams[1].command, /^tail -n \+3 -f /u)
  // The original line 3 was rejected as the gap; the reopened follow replays it.
  assert.deepEqual(state.frames.map((value) => value.event.body), [1, 2])
  pool.streams[1].options.onStdout(Buffer.from(`${line(43, 'turn/step', 3)}${line(44, 'turn/step', 4)}`))
  assert.deepEqual(state.frames.map((value) => value.event.body), [1, 2, 3, 4])
  assert.equal(state.followRangeReads, 1)
  assert.equal(state.followCursor.lastSeq, 44)
  bridge.stopTail(state)
})

test('a transport exit reconnects from lastSeq + 1 and never fails the turn', async () => {
  const pool = createPool()
  const bridge = createBridge({ pool })
  const state = createState({ followBaseBackoffMs: 1 })
  const first = await bridge.startTail(state)
  first.options.onStdout(Buffer.from(line(41, 'turn/step', 1)))
  first.resolve({ code: 7 })
  assert.equal(await waitFor(() => pool.streams.length === 2), true)
  assert.equal(pool.streams.length, 2)
  assert.match(pool.streams[1].command, /^tail -n \+2 -f /u)
  assert.equal(state.followChannel.status, 'following')
  assert.equal(state.followChannel.fromSeq, 42)
  assert.equal(bridge.failCalls, 0)
  assert.equal(state.running, true)
  pool.streams[1].options.onStdout(Buffer.from(line(42, 'turn/step', 2)))
  assert.deepEqual(state.frames.map((value) => value.event.body), [1, 2])
  bridge.stopTail(state)
})

test('a failed reopen advances the exponential backoff instead of spinning', async () => {
  const pool = createPool()
  const bridge = createBridge({ pool })
  const state = createState({ followBaseBackoffMs: 20 })
  const first = await bridge.startTail(state)
  pool.failNextStream(new Error('host still unreachable'))
  first.resolve({ code: 1 })
  assert.equal(await waitFor(() => state.followChannel.attempt === 2), true)
  assert.equal(state.followChannel.attempt, 2)
  assert.equal(state.followHandle, null)
  assert.ok(state.followRetryTimer)
  assert.ok(state.followChannel.nextRetryAt > 0)
  assert.ok(state.followChannel.backoffMs() >= 20)
  bridge.stopTail(state)
})

test('a journaled follow cursor resumes at the saved line instead of replaying', async () => {
  const pool = createPool()
  const bridge = createBridge({ pool })
  const state = createState({
    followCursor: { generation: 2, baseSeq: 40, lastSeq: 42 }
  })
  await bridge.startTail(state)
  assert.equal(pool.streams.length, 1)
  assert.match(pool.streams[0].command, /^tail -n \+3 -f /u)
  assert.equal(state.followChannel.fromSeq, 43)
  assert.equal(state.followCursor.lastSeq, 42)
  bridge.stopTail(state)
})

test('the journal stores active.follow next to the v1 offset', () => {
  const bridge = createBridge()
  bridge.rememberActive = sessionMethods.rememberActive
  const state = createState({
    followCursor: { generation: 2, baseSeq: 40, lastSeq: 42 },
    offset: 123,
    byteBuffer: Buffer.from('partial')
  })
  bridge.rememberActive(state)
  const active = bridge.journal['local-1'].active
  assert.equal(active.mode, 'sdk')
  assert.equal(active.offset, 116)
  assert.deepEqual(active.follow, { generation: 2, baseSeq: 40, lastSeq: 42 })
})

test('the heartbeat timer synthesizes beats and stopTail clears it', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const bridge = createBridge()
    const state = createState()
    const handle = await bridge.startTail(state)
    assert.ok(state.followTimer)
    state.followChannel.lastHeartbeatAt = Date.now() - 6000
    mock.timers.tick(5000)
    assert.equal(state.followHeartbeats, 1)
    assert.equal(state.followChannel.status, 'following')
    bridge.stopTail(state)
    assert.equal(state.followTimer, null)
    assert.equal(state.followChannel, null)
    assert.equal(state.followHandle, null)
    assert.equal(handle.closed, true)
    mock.timers.tick(5000)
    assert.equal(state.followHeartbeats, 1)
  } finally {
    mock.timers.reset()
  }
})

test('a stale heartbeat marks reconnecting, not a failed turn, and stopTail cancels the retry', async () => {
  const bridge = createBridge()
  const state = createState()
  const handle = await bridge.startTail(state)
  state.followChannel.lastHeartbeatAt = Date.now() - 20000
  bridge.followTick(state)
  assert.equal(state.followChannel.status, 'reconnecting')
  assert.equal(state.followChannel.attempt, 1)
  assert.equal(handle.closed, true)
  assert.ok(state.followRetryTimer)
  assert.equal(bridge.failCalls, 0)
  bridge.stopTail(state)
  assert.equal(state.followRetryTimer, null)
})

test('an idle runtime exit closes follow instead of reconnecting', async () => {
  const pool = createPool()
  const bridge = createBridge({ pool, async processAlive() { return false } })
  const state = createState({ running: false, turnOpen: false })
  const handle = await bridge.startTail(state)
  handle.resolve({ code: 0 })
  assert.equal(await waitFor(() => state.followChannel === null), true)
  assert.equal(state.followChannel, null)
  assert.equal(state.sdk, null)
  assert.equal(pool.streams.length, 1)
  assert.equal(state.followRetryTimer, null)
  assert.equal(bridge.failCalls, 0)
})

test('dispose stops the follow timer, exec and channel through detach', async () => {
  const bridge = createBridge({
    ...lifecycleMethods,
    sessions: new Map(),
    runtimeSyncs: new Map(),
    saveTimer: null,
    emitAgentStatus() {},
    clearStreamWatchdog() {},
    stopSdkHeartbeat() {},
    dropWarmOrder() {},
    async killWarm() {},
    persistSync() {
      this.persisted = true
    }
  })
  const state = createState({
    warmSerial: 0,
    sdkPending: new Map(),
    warm: null,
    warmTimer: null,
    warmRefresh: null,
    queue: [],
    idleResolve: null,
    agent: {},
    original: {}
  })
  const handle = await bridge.startTail(state)
  assert.ok(state.followTimer)
  bridge.sessions.set(state.localSessionId, state)
  bridge.dispose()
  assert.equal(bridge.persisted, true)
  assert.equal(bridge.sessions.size, 0)
  assert.equal(state.followTimer, null)
  assert.equal(state.followChannel, null)
  assert.equal(state.followHandle, null)
  assert.equal(handle.closed, true)
})

test('a reading v1 stream is not swapped to v2 mid-generation (no offset replay)', async () => {
  const bridge = createBridge()
  const legacy = { closed: false, close() { this.closed = true } }
  const state = createState({ stream: legacy, offset: 12 })
  const handle = await bridge.startTail(state)
  assert.equal(handle, legacy)
  assert.equal(legacy.closed, false)
  assert.equal(state.followChannel, null)
  assert.equal(bridge.pool.streams.length, 0)
})

test('headless sessions stay v1-only even with v2 as the default', async () => {
  const bridge = createBridge({
    async startLegacyTail(state) {
      state.legacyCalls = (state.legacyCalls || 0) + 1
    }
  })
  const state = createState({ sdk: null })
  await bridge.startTail(state)
  assert.equal(state.legacyCalls, 1)
  assert.equal(state.followHandle, null)
  assert.equal(state.followChannel, null)
  assert.ok(bridge.logs.some(([, message]) => message.includes('no sdk generation/out file')))
})

test('explicit v1 mode never creates a follow channel', async () => {
  const bridge = createBridge({
    store: { settings: { stability: { bridgeProtocol: 'v1' } } },
    async startLegacyTail(state) {
      state.legacyCalls = (state.legacyCalls || 0) + 1
    }
  })
  const state = createState()
  await bridge.startTail(state)
  assert.equal(state.legacyCalls, 1)
  assert.equal(state.followHandle, null)
  assert.equal(state.followChannel, null)
})

test('a v2 startup failure falls back to v1 without failing the turn', async () => {
  const pool = createPool()
  pool.failNextStream(new Error('remote tail is unsupported'))
  const bridge = createBridge({
    pool,
    async startLegacyTail(state) {
      state.legacyCalls = (state.legacyCalls || 0) + 1
    }
  })
  const state = createState()
  const handle = await bridge.startTail(state)
  assert.equal(handle, undefined)
  assert.equal(state.legacyCalls, 1)
  assert.equal(state.followFallback, true)
  assert.equal(state.followChannel, null)
  assert.equal(state.followHandle, null)
  assert.equal(state.running, true)
  assert.equal(bridge.failCalls, 0)
  assert.ok(bridge.logs.some(([, message]) => message.includes('falling back to v1')))
})

test('a follow command that exits before any frame falls back to v1 after bounded retries', async () => {
  const pool = createPool()
  pool.autoExitCode = 1
  const bridge = createBridge({
    pool,
    async startLegacyTail(state) {
      state.legacyCalls = (state.legacyCalls || 0) + 1
    }
  })
  const state = createState({ followBaseBackoffMs: 1 })
  await bridge.startTail(state)
  assert.equal(await waitFor(() => state.followFallback), true)
  assert.equal(state.legacyCalls, 1)
  assert.equal(state.followChannel, null)
  assert.equal(state.followHandle, null)
  assert.equal(bridge.failCalls, 0)
  assert.ok(pool.streams.length >= 3)
  assert.ok(bridge.logs.some(([, message]) => message.includes('never started')))
})

test('missing generation or out file falls back to v1 with one warning', async () => {
  const bridge = createBridge({
    async startLegacyTail(state) {
      state.legacyCalls = (state.legacyCalls || 0) + 1
    }
  })
  const state = createState({ sdk: { generation: 0, baseSeq: 0, outFile: '' } })
  await bridge.startTail(state)
  await bridge.startTail(state)
  assert.equal(state.legacyCalls, 2)
  assert.equal(state.followChannel, null)
  assert.equal(state.followFallback, false)
  assert.equal(bridge.logs.filter(([, message]) => message.includes('no sdk generation/out file')).length, 1)
})

test('rotation adopts the new meta and reopens the new generation log', async () => {
  const pool = createPool()
  const bridge = createBridge({
    pool,
    async readSdkMeta() {
      return {
        protocolVersion: 2,
        generation: 3,
        baseSeq: 44,
        lastSeq: 44,
        sessionId: 'remote-1',
        workspaceId: 'ws-1'
      }
    }
  })
  const state = createState()
  const first = await bridge.startTail(state)
  const task = bridge.queueFollowRotation(state, { fromGeneration: 2, toGeneration: 3 })
  await task
  assert.equal(first.closed, true)
  assert.equal(state.followChannel.generation, 3)
  assert.equal(state.followChannel.baseSeq, 44)
  assert.equal(pool.streams.length, 2)
  assert.match(pool.streams[1].command, /^tail -n \+1 -f /u)
  assert.match(pool.streams[1].command, /out\.3\.jsonl/u)
  assert.equal(state.sdk.generation, 3)
  assert.equal(state.sdk.outFile, '/srv/ws/sdk/out.3.jsonl')
  bridge.stopTail(state)
})
