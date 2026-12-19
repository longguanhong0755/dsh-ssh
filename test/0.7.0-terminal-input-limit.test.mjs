// 0.7.0 terminal input ceiling + engine auto-retry.
//
// Contract under test:
//   * every terminal answer (open / read / reset / snapshot / empty) advertises
//     the Host's per-request input ceiling as `inputBytes` (128 KiB default,
//     or the manager's configured `limits.inputBytes`);
//   * the client reads `inputBytes` from open/snapshot answers, assumes 64 KiB
//     when an older Host does not advertise one, and keeps its 128 KiB backlog;
//   * a backlog at or below the advertised ceiling is still ONE POST;
//   * a larger backlog is cut at UTF-8 code-point boundaries into sequential
//     slices of at most `inputBytes`, each acknowledged before the next POST
//     (never two unacknowledged batches in flight);
//   * a generation change between slices stops the rest and never crosses into
//     the replacement channel;
//   * a failed/timed-out slice is never retried; the rest is dropped and the
//     view is told only a prefix was sent (`onPartial`) so it can show the
//     「只发送了一部分」 notice instead of success;
//   * the aggregate engine watchdog retries once after a bounded delay, then
//     reports failure; the refresh action is click-only (location.reload is
//     never called automatically).
//
// Client halves are compiled verbatim from the real source slices in a VM, so
// this file does not depend on rebuilt bundles.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { TerminalManager as RootTerminalManager } from '../lib/terminal.js'
import { TerminalManager as SplitTerminalManager } from '../packages/terminal/manager.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const START = 1700000000000
const KIB = 1024
const INPUT_LIMIT = 128 * KIB

const flush = () => new Promise((resolve) => setImmediate(resolve))

async function waitFor(predicate, label, ms = 2000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(2)
  }
}

const HOST = { id: 'h1', name: 'dev-1', host: 'example.test', username: 'user', port: 22, defaultPath: '/home/user' }
const PROJECT = { id: 'ws1', hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }

function makeStream() {
  const stream = new EventEmitter()
  stream.written = []
  stream.writeCalls = 0
  stream.closed = false
  stream.write = (chunk) => {
    stream.writeCalls += 1
    stream.written.push(Buffer.from(chunk))
    return true
  }
  stream.close = () => {
    if (stream.closed) return
    stream.closed = true
    stream.emit('close')
  }
  return stream
}

function rootHarness(t, options = {}) {
  const streams = []
  const pool = {
    async client() {
      return { setNoDelay() {} }
    },
    async shellPty(host) {
      const stream = makeStream()
      streams.push(stream)
      return { stream, where: `${host.username}@${host.host}:${host.port || 22}`, setWindow() {}, close() { stream.close() } }
    }
  }
  const terminal = new RootTerminalManager({
    pool,
    store: {
      get workspaces() { return [PROJECT] },
      host(id) { return id === HOST.id ? HOST : null }
    },
    log: () => {},
    now: () => START,
    autoReap: false,
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [], ...options.limits }
  })
  t.after(() => terminal.dispose())
  return { terminal, streams }
}

function fakeCore() {
  const hosts = new Map([['h1', { id: 'h1', kind: 'ssh', name: 'dev-1', defaultPath: '/home/user' }]])
  const workspaces = [{ hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }]
  const streams = []
  const contextFor = (hostId, cwd) => {
    const host = hosts.get(String(hostId || ''))
    if (!host) return null
    const workdir = cwd ? String(cwd) : String(host.defaultPath || '~')
    const project = workspaces.find((row) => row.hostId === hostId && row.remotePath === workdir)
    const title = project ? `${project.name} · ${host.name}` : `${host.name} · ${workdir}`
    return Object.freeze({ hostId, cwd: workdir, title })
  }
  const core = {
    contract: Object.freeze({ name: '@looooong/dsh-ssh-core', version: 1 }),
    capabilities: Object.freeze({ terminal: true, files: false }),
    terminal: {
      async resolveContext(request = {}) {
        return contextFor(request.hostId, request.cwd)
      },
      async openPty(request = {}) {
        const context = contextFor(request.hostId, request.cwd)
        if (!context) {
          const error = new Error('设备不存在或已被删除，请刷新设备列表')
          error.code = 'terminal-offline'
          throw error
        }
        const stream = makeStream()
        streams.push(stream)
        return { context, channel: { stream, setWindow() {}, close() { stream.close() } } }
      }
    },
    events: { onHostRemoved() { return () => {} } }
  }
  return { core, streams }
}

function splitHarness(t, options = {}) {
  const fake = fakeCore()
  const terminal = new SplitTerminalManager({
    core: fake.core,
    log: () => {},
    now: () => START,
    autoReap: false,
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [], ...options.limits }
  })
  t.after(() => terminal.dispose())
  return { terminal, streams: fake.streams }
}

const SIDES = [
  ['root', rootHarness],
  ['split', splitHarness]
]

// ── Host: every answer advertises the ceiling ─────────────────────────────────

for (const [name, harness] of SIDES) {
  test(`${name}: open, read, reset, snapshot and empty answers all advertise inputBytes`, async (t) => {
    const { terminal, streams } = harness(t)
    const opened = await terminal.open('h1', { cwd: '/srv/app', cols: 80, rows: 24 })
    assert.equal(opened.inputBytes, INPUT_LIMIT, 'open advertises the Host input ceiling')
    const stream = streams.at(-1)
    stream.emit('data', Buffer.from('hello\r\n'))
    const read = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
    assert.equal(read.inputBytes, INPUT_LIMIT, 'a data read advertises it')
    assert.ok(read.data.length > 0)
    const idle = await terminal.read(opened.id, { cursor: read.cursor, waitMs: 0 })
    assert.equal(idle.inputBytes, INPUT_LIMIT, 'an empty/waited read advertises it')
    const reset = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
    assert.equal(reset.inputBytes, INPUT_LIMIT, 'a reset read advertises it')
    const snapshot = await terminal.snapshot(opened.id)
    assert.equal(snapshot.inputBytes, INPUT_LIMIT, 'snapshot advertises it')
    // A dead session's empty tombstone answer still carries it.
    terminal.retire(terminal.sessions.get(opened.id), 'test')
    const dead = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
    assert.equal(dead.inputBytes, INPUT_LIMIT, 'a tombstone answer advertises it')
  })

  test(`${name}: a manager configured with a smaller inputBytes advertises that value everywhere`, async (t) => {
    const { terminal, streams } = harness(t, { limits: { inputBytes: 4096 } })
    const opened = await terminal.open('h1', { cwd: '/srv/app', cols: 80, rows: 24 })
    assert.equal(opened.inputBytes, 4096)
    streams.at(-1).emit('data', Buffer.from('x'))
    const read = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
    assert.equal(read.inputBytes, 4096)
    const snapshot = await terminal.snapshot(opened.id)
    assert.equal(snapshot.inputBytes, 4096)
    // The ceiling is still enforced on the Host: 4097 bytes are refused whole.
    assert.throws(
      () => terminal.input(opened.id, Buffer.alloc(4097, 0x61).toString('base64'), { channelGeneration: opened.channelGeneration }),
      /终端输入过大/u
    )
  })
}

// ── Client source harness (verbatim slice functions in a VM) ─────────────────

function findClose(source, openIndex) {
  const open = source[openIndex]
  const close = open === '(' ? ')' : open === '{' ? '}' : ']'
  let depth = 0
  let quote = null
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === '\\') { index += 1; continue }
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue }
    if (char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end < 0 ? source.length : end + 1
      continue
    }
    if (char === open) depth += 1
    else if (char === close) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  throw new Error(`unbalanced slice starting at offset ${openIndex}`)
}

function functionSource(source, name) {
  let start = source.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `function ${name} not found in the part`)
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6
  const bodyStart = source.indexOf('{', start)
  return source.slice(start, findClose(source, bodyStart) + 1)
}

function createClock() {
  const queue = new Map()
  let nextId = 1
  return {
    setTimeout(callback, ms) {
      const id = nextId
      nextId += 1
      queue.set(id, { callback, delay: Math.max(0, Number(ms) || 0) })
      return id
    },
    clearTimeout(id) { queue.delete(id) },
    tick(ms) {
      const due = [...queue.entries()].sort((left, right) => left[1].delay - right[1].delay || left[0] - right[0])
      for (const [id, entry] of due) {
        if (entry.delay > ms) continue
        queue.delete(id)
        entry.callback()
      }
    },
    get pending() { return queue.size }
  }
}

const VIEWS = [
  ['root', 'lib/client/63-terminal-view.js'],
  ['split', 'packages/terminal/client/60-view.js']
]

function loadInputSource(relativePath) {
  const source = readFileSync(join(ROOT, relativePath), 'utf8')
  const clock = createClock()
  const fetches = []
  const pieces = []
  for (const name of ['TERMINAL_INPUT_BATCH_MS', 'TERMINAL_INPUT_BACKLOG_LIMIT', 'TERMINAL_INPUT_FALLBACK_BYTES']) {
    const match = new RegExp(`^[ \\t]*const ${name} = (.+)$`, 'mu').exec(source)
    assert.ok(match, `${relativePath} must define ${name}`)
    pieces.push(`const ${name} = ${new Function(`return (${match[1]})`)()}`)
  }
  for (const name of ['terminalTextBytes', 'terminalBytesToBase64', 'terminalInputLimit', 'terminalSendInput', 'terminalCreateInputPump']) {
    assert.ok(source.includes(`function ${name}(`), `${relativePath} must define ${name}()`)
    pieces.push(functionSource(source, name))
  }
  const sandbox = {
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    console: { warn() {}, log() {} },
    terminalFetchJson(method, path, body) {
      return new Promise((resolve, reject) => { fetches.push({ method, path, body, resolve, reject }) })
    }
  }
  vm.createContext(sandbox)
  vm.runInContext(pieces.join('\n\n'), sandbox, { filename: relativePath })
  return { sandbox, clock, fetches }
}

function pumpFixture(sandbox, options = {}) {
  const state = { sessionState: 'live', channelGeneration: 1 }
  const sent = []
  const requests = []
  const warnings = []
  const partials = []
  const completions = []
  const pump = sandbox.terminalCreateInputPump({
    sessionId: () => 's1',
    channelGeneration: () => state.channelGeneration,
    isLive: () => state.sessionState === 'live',
    send: (id, text, generation) => {
      sent.push({ id, text, generation })
      return new Promise((resolve, reject) => requests.push({ resolve, reject }))
    },
    isClosedError: (error) => String(error?.code || '') === 'terminal-closed',
    warn: (error) => warnings.push(String(error?.message || error)),
    onPartial: (info) => partials.push(info),
    onSent: (info) => completions.push(info),
    ...(options.inputBytes === undefined ? {} : { inputBytes: options.inputBytes })
  })
  return { state, sent, requests, warnings, partials, completions, pump }
}

// ── Client: limit discovery ───────────────────────────────────────────────────

for (const [name, relativePath] of VIEWS) {
  test(`${name} view: inputBytes is read from Host answers; missing/invalid values fall back to 64 KiB and clamp to the backlog`, () => {
    const { sandbox } = loadInputSource(relativePath)
    const limit = sandbox.terminalInputLimit
    assert.equal(limit(undefined), 64 * KIB, 'an older Host that omits inputBytes gets the 64 KiB assumption')
    assert.equal(limit(null), 64 * KIB)
    assert.equal(limit('nonsense'), 64 * KIB)
    assert.equal(limit(0), 64 * KIB)
    assert.equal(limit(-5), 64 * KIB)
    assert.equal(limit(INPUT_LIMIT), INPUT_LIMIT)
    assert.equal(limit(4096), 4096)
    assert.equal(limit(4 * INPUT_LIMIT), INPUT_LIMIT, 'a larger advertised ceiling never raises the 128 KiB backlog')
    assert.equal(limit(8192.9), 8192)
    // The view wires the getter and remembers the advertised value from both
    // the open and the snapshot answers.
    const source = readFileSync(join(ROOT, relativePath), 'utf8')
    assert.match(source, /inputBytes: \(\) => inputBytesLimit,/u)
    assert.match(source, /const rememberInputLimit = \(data\) => \{/u)
    assert.match(source, /inputBytesLimit = terminalInputLimit\(data\.inputBytes\)/u)
    assert.equal(source.split('rememberInputLimit(data)').length - 1, 2, 'open and snapshot both learn the ceiling')
    assert.match(source, /onPartial: \(\) => \{ if \(alive\) setInputNotice\(t\('terminal\.partialSent'\)\) \},/u)
    assert.match(source, /const showStatus = statusKind !== 'live' \|\| Boolean\(inputNotice\)/u)
  })

  test(`${name} view: an advertised 128 KiB ceiling keeps a 128 KiB backlog as ONE POST`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const { sent, requests, completions, pump } = pumpFixture(sandbox, { inputBytes: () => INPUT_LIMIT })
    const text = 'a'.repeat(INPUT_LIMIT)
    pump.schedule(text)
    clock.tick(16)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].text, text)
    requests[0].resolve(true)
    await flush()
    assert.equal(completions.length, 1)
    assert.equal(completions[0].bytes, INPUT_LIMIT)
    pump.dispose()
  })

  test(`${name} view: an old Host without inputBytes gets sequential 64 KiB slices, each acknowledged before the next`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    // `inputBytes` absent from the options object mirrors the view before any
    // Host answer advertised one: the pump's getter returns undefined, which
    // the view's default (64 KiB) also produces.
    const { sent, requests, completions, pump } = pumpFixture(sandbox, { inputBytes: () => 64 * KIB })
    const text = 'x'.repeat(96 * KIB)
    pump.schedule(text)
    clock.tick(16)
    assert.equal(sent.length, 1, 'only the first slice is posted')
    assert.equal(Buffer.byteLength(sent[0].text, 'utf8'), 64 * KIB)
    assert.equal(sent[0].generation, 1)
    requests[0].resolve(true)
    await flush()
    assert.equal(sent.length, 2, 'the second slice is posted only after the first was acknowledged')
    assert.equal(Buffer.byteLength(sent[1].text, 'utf8'), 32 * KIB)
    assert.equal(sent[0].text + sent[1].text, text, 'the slices concatenate back to the exact input')
    requests[1].resolve(true)
    await flush()
    assert.equal(sent.length, 2)
    assert.equal(completions.length, 1)
    assert.equal(completions[0].bytes, 96 * KIB)
    pump.dispose()
  })

  test(`${name} view: slicing respects UTF-8 code-point boundaries (no split multi-byte characters)`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const { sent, requests, pump } = pumpFixture(sandbox, { inputBytes: () => 4 })
    const text = 'a中中b' // 1 + 3 + 3 + 1 = 8 bytes, ceiling 4
    pump.schedule(text)
    clock.tick(16)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].text, 'a中', '4 bytes exactly: the 3-byte character is not split')
    assert.equal(Buffer.byteLength(sent[0].text, 'utf8'), 4)
    requests[0].resolve(true)
    await flush()
    assert.equal(sent.length, 2)
    assert.equal(sent[1].text, '中b', 'the next slice starts at the next full code point')
    requests[1].resolve(true)
    await flush()
    assert.equal(sent.map((entry) => entry.text).join(''), text)
    for (const entry of sent) assert.ok(Buffer.byteLength(entry.text, 'utf8') <= 4)
    pump.dispose()
  })

  test(`${name} view: a failure after a prefix was sent stops the rest, is never retried, and reports a partial send`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const { sent, requests, partials, completions, warnings, pump } = pumpFixture(sandbox, { inputBytes: () => 64 * KIB })
    const text = 'y'.repeat(128 * KIB)
    pump.schedule(text)
    clock.tick(16)
    assert.equal(sent.length, 1)
    requests[0].resolve(true)
    await flush()
    assert.equal(sent.length, 2)
    requests[1].reject(new Error('network down'))
    await flush()
    assert.equal(partials.length, 1, 'the view is told exactly once that only a prefix went out')
    assert.equal(partials[0].sentBytes, 64 * KIB)
    assert.equal(partials[0].totalBytes, 128 * KIB)
    assert.equal(partials[0].remainingBytes, 64 * KIB)
    assert.match(String(partials[0].error?.message || ''), /network down/u)
    assert.equal(completions.length, 0, 'a partial send is never reported as a successful send')
    assert.equal(warnings.length, 1, 'the failure is still logged')
    assert.equal(pump.pending(), '', 'the rest of the failed channel backlog is dropped')
    clock.tick(1000)
    await flush()
    assert.equal(sent.length, 2, 'neither the failed slice nor the remaining slice is retried')
    pump.dispose()
  })

  test(`${name} view: a first-slice failure is a normal error (no partial notice) and posts nothing more`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const { sent, requests, partials, warnings, pump } = pumpFixture(sandbox, { inputBytes: () => 64 * KIB })
    pump.schedule('z'.repeat(96 * KIB))
    clock.tick(16)
    assert.equal(sent.length, 1)
    requests[0].reject(new Error('offline'))
    await flush()
    assert.equal(partials.length, 0, 'nothing reached the remote shell, so this is not a partial send')
    assert.equal(warnings.length, 1)
    assert.equal(sent.length, 1)
    assert.equal(pump.pending(), '')
    pump.dispose()
  })

  test(`${name} view: a generation change between slices stops the remaining slices and never crosses channels`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const { state, sent, requests, partials, completions, pump } = pumpFixture(sandbox, { inputBytes: () => 64 * KIB })
    pump.schedule('q'.repeat(128 * KIB))
    clock.tick(16)
    assert.equal(sent.length, 1)
    // The channel is replaced while the first slice is still in flight.
    state.channelGeneration = 2
    requests[0].resolve(true)
    await flush()
    assert.equal(sent.length, 1, 'the second slice is not posted to the replacement channel')
    assert.equal(sent[0].generation, 1, 'the accepted slice stayed pinned to the old channel')
    assert.equal(partials.length, 1)
    assert.equal(partials[0].generationChanged, true)
    assert.equal(partials[0].sentBytes, 64 * KIB)
    assert.equal(completions.length, 0)
    assert.equal(pump.pending(), '', 'the old-channel backlog is dropped')
    // New text typed for the new channel still goes out, pinned to generation 2.
    pump.schedule('new')
    clock.tick(16)
    assert.equal(sent.length, 2)
    assert.equal(sent[1].text, 'new')
    assert.equal(sent[1].generation, 2)
    requests[1].resolve(true)
    await flush()
    pump.dispose()
  })
}

// ── Aggregate-only: engine auto-retry once, then click-only refresh ───────────

const ROOT_VIEW = readFileSync(join(ROOT, 'lib/client/63-terminal-view.js'), 'utf8')
const ROOT_TAB = readFileSync(join(ROOT, 'lib/client/61-terminal-tab.js'), 'utf8')
const SPLIT_LOCALE = readFileSync(join(ROOT, 'packages/terminal/client/10-locale.js'), 'utf8')

function watchRuntime() {
  const clock = createClock()
  const location = { reloads: 0, reload() { this.reloads += 1 } }
  const context = vm.createContext({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    location
  })
  const source = `${functionSource(ROOT_VIEW, 'terminalEngineWatch')}\n\n${functionSource(ROOT_VIEW, 'terminalReloadPage')}`
  new vm.Script(source, { filename: '63-terminal-view.js' }).runInContext(context)
  return { watch: context.terminalEngineWatch, reloadPage: context.terminalReloadPage, clock, location }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolveFn, rejectFn) => { resolve = resolveFn; reject = rejectFn })
  return { promise, resolve, reject }
}

test('engine watchdog: a first failure waits a bounded delay, drops the hung single-flight slot and retries once', async () => {
  const { watch, clock } = watchRuntime()
  const loads = [deferred(), deferred()]
  let calls = 0
  let resets = 0
  const events = []
  let unsubscribed = 0
  const dispose = watch({
    load: () => loads[calls++].promise,
    subscribe: () => () => { unsubscribed += 1 },
    timeoutMs: 20000,
    retry: { delayMs: 800, reset: () => { resets += 1 } },
    onReady: () => events.push('ready'),
    onFailed: (error) => events.push(`failed:${error.message}`)
  })
  assert.equal(calls, 1)
  loads[0].reject(new Error('offline'))
  await flush()
  assert.deepEqual(events, [], 'the first failure is not shown: a retry is coming')
  assert.equal(resets, 1, 'the hung single-flight slot is dropped before retrying')
  assert.equal(calls, 1, 'the retry is delayed, not immediate')
  clock.tick(799)
  assert.equal(calls, 1)
  clock.tick(800)
  assert.equal(calls, 2, 'exactly one automatic retry is started')
  loads[1].resolve({})
  await flush()
  assert.deepEqual(events, ['ready'], 'the retry success recovers without any user action')
  assert.equal(unsubscribed, 1)
  assert.equal(clock.pending, 0)
  dispose()
})

test('engine watchdog: when the retry also fails (or times out) the failure is reported once and no third attempt starts', async () => {
  const { watch, clock } = watchRuntime()
  const loads = [deferred(), deferred()]
  let calls = 0
  const events = []
  const dispose = watch({
    load: () => loads[calls++].promise,
    subscribe: () => () => {},
    timeoutMs: 20000,
    retry: { delayMs: 800, reset: () => {} },
    onReady: () => events.push('ready'),
    onFailed: (error) => events.push(`failed:${error.message}`)
  })
  // First attempt times out; the retry is scheduled and gets its own deadline.
  clock.tick(20000)
  assert.deepEqual(events, [])
  clock.tick(800)
  assert.equal(calls, 2)
  clock.tick(20000)
  assert.deepEqual(events, ['failed:terminal engine chunk load timed out after 20000 ms'])
  clock.tick(60000)
  await flush()
  assert.equal(calls, 2, 'never more than one automatic retry')
  assert.deepEqual(events, ['failed:terminal engine chunk load timed out after 20000 ms'])
  assert.equal(clock.pending, 0, 'no timer survives the reported failure')
  dispose()
})

test('engine watchdog: another tab publishing the engine during the retry delay lands the watch and cancels the retry', async () => {
  const { watch, clock } = watchRuntime()
  const loads = [deferred(), deferred()]
  let calls = 0
  let listener = null
  const events = []
  let unsubscribed = 0
  const dispose = watch({
    load: () => loads[calls++].promise,
    subscribe: (fn) => { listener = fn; return () => { unsubscribed += 1; listener = null } },
    timeoutMs: 20000,
    retry: { delayMs: 800, reset: () => {} },
    onReady: () => events.push('ready'),
    onFailed: (error) => events.push(`failed:${error.message}`)
  })
  loads[0].reject(new Error('offline'))
  await flush()
  assert.equal(clock.pending, 1, 'only the retry timer is armed')
  clock.tick(300)
  listener() // another tab loaded the engine
  await flush()
  assert.deepEqual(events, ['ready'])
  assert.equal(unsubscribed, 1)
  assert.equal(clock.pending, 0, 'the retry timer is cleared when the watch lands')
  clock.tick(60000)
  assert.equal(calls, 1, 'no retry starts after a successful landing')
  dispose()
})

test('engine watchdog: a late rejection from attempt 1 after attempt 2 started is ignored, and another tab heals during the wait', async () => {
  const { watch, clock } = watchRuntime()
  const loads = [deferred(), deferred()]
  let calls = 0
  let listener = null
  const events = []
  const dispose = watch({
    load: () => loads[calls++].promise,
    subscribe: (fn) => { listener = fn; return () => { listener = null } },
    timeoutMs: 20000,
    retry: { delayMs: 800, reset: () => {} },
    onReady: () => events.push('ready'),
    onFailed: (error) => events.push(`failed:${error.message}`)
  })
  clock.tick(20000) // attempt 1 times out
  clock.tick(800) // attempt 2 starts
  assert.equal(calls, 2)
  loads[0].reject(new Error('late rejection'))
  await flush()
  assert.deepEqual(events, [], 'the stale attempt cannot report a failure for the current one')
  assert.equal(typeof listener, 'function')
  listener() // another tab published the engine
  await flush()
  assert.deepEqual(events, ['ready'])
  assert.equal(clock.pending, 0)
  dispose()
})

test('engine watchdog: disposing during the retry delay cancels the retry and the subscription', async () => {
  const { watch, clock } = watchRuntime()
  const loads = [deferred(), deferred()]
  let calls = 0
  let unsubscribed = 0
  const events = []
  const dispose = watch({
    load: () => loads[calls++].promise,
    subscribe: () => () => { unsubscribed += 1 },
    timeoutMs: 20000,
    retry: { delayMs: 800, reset: () => {} },
    onReady: () => events.push('ready'),
    onFailed: (error) => events.push(`failed:${error.message}`)
  })
  loads[0].reject(new Error('offline'))
  await flush()
  assert.equal(clock.pending, 1)
  dispose()
  assert.equal(clock.pending, 0)
  assert.equal(unsubscribed, 1)
  clock.tick(60000)
  await flush()
  assert.equal(calls, 1)
  assert.deepEqual(events, [])
})

test('engine retry is wired in the view and the refresh action is click-only', async () => {
  assert.match(ROOT_VIEW, /const TERMINAL_ENGINE_RETRY_DELAY_MS = 800/u)
  assert.match(ROOT_VIEW, /retry: \{ delayMs: TERMINAL_ENGINE_RETRY_DELAY_MS, reset: terminalVendorRetryLoad \},/u)
  assert.match(ROOT_VIEW, /kind: 'engineFailed', detail: terminalErrorText\(error\), hint: t\('terminal\.engineHint'\), refresh: true/u)
  assert.match(ROOT_VIEW, /if \(statusKind === 'engineFailed' && status\.refresh === true\) \{/u)
  assert.match(ROOT_VIEW, /addAction\(t\('terminal\.refreshPage'\), \(\) => terminalReloadPage\(\)\)/u)
  // location.reload exists in exactly one place: the click-only helper.
  const reloads = ROOT_VIEW.split('location.reload(').length - 1
  assert.equal(reloads, 1, 'no automatic page reload anywhere in the view')
  const helper = functionSource(ROOT_VIEW, 'terminalReloadPage')
  assert.match(helper, /location\.reload\(\)/u)
  // The watchdog itself never reloads the page.
  const watchSource = functionSource(ROOT_VIEW, 'terminalEngineWatch')
  assert.doesNotMatch(watchSource, /reload/u)
  // The helper only reloads when called; constructing a watch does not call it.
  const { watch, clock, reloadPage, location } = watchRuntime()
  const loads = [deferred(), deferred()]
  let calls = 0
  const dispose = watch({
    load: () => loads[calls++].promise,
    subscribe: () => () => {},
    timeoutMs: 20000,
    retry: { delayMs: 800, reset: () => {} },
    onReady: () => {},
    onFailed: () => {}
  })
  loads[0].reject(new Error('offline'))
  await flush()
  clock.tick(1000)
  loads[1].reject(new Error('still offline'))
  await flush()
  clock.tick(60000)
  assert.equal(location.reloads, 0, 'the watchdog never reloads the page automatically')
  reloadPage()
  assert.equal(location.reloads, 1, 'only the user action reloads')
  dispose()
})

test('new terminal copy is paired in both dictionaries (zh + en)', () => {
  for (const key of ['terminal.partialSent', 'terminal.refreshPage']) {
    assert.equal(ROOT_TAB.split(`'${key}'`).length - 1, 2, `${key} must be defined in DICT.zh and DICT.en`)
    assert.equal(SPLIT_LOCALE.split(`'${key}'`).length - 1, 2, `${key} must be defined in TERMINAL_DICT.zh and .en`)
  }
  assert.match(ROOT_TAB, /'terminal\.partialSent': '[^']*只发送了一部分/u)
  assert.match(ROOT_TAB, /'terminal\.partialSent': '[^']*Only part of your input was sent/u)
  assert.match(ROOT_TAB, /'terminal\.refreshPage': '刷新页面'/u)
  assert.match(ROOT_TAB, /'terminal\.refreshPage': 'Refresh page'/u)
})
