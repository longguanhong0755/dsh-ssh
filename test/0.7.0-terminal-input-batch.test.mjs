// 0.7.0 terminal input batching: one batch = one request = one synchronous write.
//
// The disclosed limit: a batch larger than 48 KiB was split by the client into
// several POSTs; if the PTY channel generation moved while the first POST was
// in flight, the remaining slices were dropped and only a prefix reached the
// old shell. An HTTP request that already reached the Host cannot be recalled,
// but it must stay pinned to the channel it was accepted for, and a later
// request must never cross into the replacement channel.
//
// Contract under test (root + split package, both sides):
//   * manager limit == route limit == client backlog limit == 128 KiB, below
//     the unchanged 1 MiB HTTP body cap;
//   * one batch is ONE POST and the Host writes the decoded buffer with ONE
//     synchronous stream.write call (accepted whole or refused whole);
//   * over-limit input is refused before any write; the client drops it at
//     schedule time under the existing lossy backlog policy;
//   * a request accepted before the switch only ever touches the old channel;
//     a request whose body is still in flight when the generation moves is
//     refused whole and never reaches the replacement channel;
//   * input during reconnect is refused and nothing is buffered or replayed;
//   * an old client that omits channelGeneration keeps working unchanged.
//
// The client halves are exercised against the real source slices
// (`lib/client/63-terminal-view.js`, `packages/terminal/client/60-view.js`)
// compiled verbatim in a VM, so this file does not depend on rebuilt bundles.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { TerminalManager as RootTerminalManager, TERMINAL_LIMITS as ROOT_TERMINAL_LIMITS } from '../lib/terminal.js'
import { createTerminalRoutes as createRootRoutes, TERMINAL_ROUTE_LIMITS as ROOT_ROUTE_LIMITS } from '../lib/routes/terminal.js'
import { TerminalManager as SplitTerminalManager, TERMINAL_LIMITS as SPLIT_TERMINAL_LIMITS } from '../packages/terminal/manager.js'
import { createTerminalRoutes as createSplitRoutes, TERMINAL_ROUTE_LIMITS as SPLIT_ROUTE_LIMITS } from '../packages/terminal/routes.js'
import { MAX_BODY_BYTES } from '../lib/http-constants.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PREFIX = '/ssh-remote/terminal'
const START = 1700000000000
const INPUT_LIMIT = 128 * 1024

const b64 = (text) => Buffer.from(String(text), 'utf8').toString('base64')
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

// ── Host harnesses (root manager over a fake pool; split manager over fake core) ──

const HOST = { id: 'h1', name: 'dev-1', host: 'example.test', username: 'user', port: 22, defaultPath: '/home/user' }
const PROJECT = { id: 'ws1', hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }

/** One fake PTY stream that records every stream.write call. */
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
    async shellPty(host, opts) {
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
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [30, 30, 30], ...options.limits }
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
        const channel = { stream, setWindow() {}, close() { stream.close() } }
        streams.push(stream)
        return { context, channel }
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
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [30, 30, 30], ...options.limits }
  })
  t.after(() => terminal.dispose())
  return { terminal, streams: fake.streams }
}

const SIDES = [
  ['root', { harness: rootHarness, createRoutes: createRootRoutes }],
  ['split', { harness: splitHarness, createRoutes: createSplitRoutes }]
]

function fakeResponse() {
  return {
    statusCode: 0,
    body: '',
    headers: {},
    destroyed: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(text) { this.body = String(text ?? ''); this.writableEnded = true }
  }
}

function postRequest(url, body) {
  const stream = Readable.from([Buffer.from(JSON.stringify(body ?? {}))])
  stream.method = 'POST'
  stream.url = url
  return stream
}

function routesFor(createRoutes, terminal) {
  const byPath = new Map(createRoutes({ terminal }).map((route) => [route.path, route]))
  const call = async (path, req) => {
    const response = fakeResponse()
    await byPath.get(path).handler(req, response)
    return response
  }
  return { byPath, call }
}

async function openSession(call) {
  const response = await call(`${PREFIX}/open`, postRequest(`${PREFIX}/open`, { hostId: 'h1', cwd: '/srv/app' }))
  assert.equal(response.statusCode, 200, `open failed: ${response.body}`)
  return JSON.parse(response.body)
}

// ── Client source harness: compile the real slice functions verbatim ─────────

/** Index of the `)`/`}`/`]` closing the bracket at `openIndex`, skipping strings/comments. */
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

/** Verbatim source of one top-level function declaration in a part. */
function functionSource(source, name) {
  let start = source.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `function ${name} not found in the part`)
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6
  const bodyStart = source.indexOf('{', start)
  return source.slice(start, findClose(source, bodyStart) + 1)
}

/** A timer queue that only fires when the test drains it. */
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
    drain() {
      const due = [...queue.entries()].sort((left, right) => left[1].delay - right[1].delay || left[0] - right[0])
      for (const [id, entry] of due) {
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

/**
 * Compiles the real input functions and constants of one view slice in a VM.
 * `terminalFetchJson` is the only stubbed dependency: it records each POST and
 * stays pending until the test settles it. The old chunk constant/helper are
 * included when present so this harness can also reproduce the pre-fix bug.
 */
function loadInputSource(relativePath) {
  const source = readFileSync(join(ROOT, relativePath), 'utf8')
  const clock = createClock()
  const fetches = []
  const pieces = []
  for (const name of ['TERMINAL_INPUT_BATCH_MS', 'TERMINAL_INPUT_BACKLOG_LIMIT', 'TERMINAL_INPUT_CHUNK_BYTES']) {
    const match = new RegExp(`^[ \\t]*const ${name} = (.+)$`, 'mu').exec(source)
    if (match) pieces.push(`const ${name} = ${new Function(`return (${match[1]})`)()}`)
  }
  for (const name of ['terminalTextBytes', 'terminalBytesToBase64', 'terminalChannelGeneration', 'terminalInputPrefix', 'terminalSendInput', 'terminalCreateInputPump']) {
    if (source.includes(`function ${name}(`)) pieces.push(functionSource(source, name))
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

/** A pump wired to test-owned state, mimicking what the view passes in. */
function pumpFixture(sandbox) {
  const state = { sessionState: 'live', channelGeneration: 1 }
  const sent = []
  const requests = []
  const warnings = []
  const pump = sandbox.terminalCreateInputPump({
    sessionId: () => 's1',
    channelGeneration: () => state.channelGeneration,
    isLive: () => state.sessionState === 'live',
    send: (id, text, generation) => {
      sent.push({ id, text, generation })
      return new Promise((resolve, reject) => requests.push({ resolve, reject }))
    },
    isClosedError: (error) => String(error?.code || '') === 'terminal-closed',
    warn: (error) => warnings.push(String(error?.message || error))
  })
  return { state, sent, requests, warnings, pump }
}

// ── Limits: one ceiling everywhere, still under the unchanged HTTP body cap ──

test('root and split manager/route limits all agree on the 128 KiB single-batch ceiling', () => {
  assert.equal(ROOT_TERMINAL_LIMITS.inputBytes, INPUT_LIMIT)
  assert.equal(SPLIT_TERMINAL_LIMITS.inputBytes, INPUT_LIMIT)
  assert.equal(ROOT_ROUTE_LIMITS.inputBytes, INPUT_LIMIT)
  assert.equal(SPLIT_ROUTE_LIMITS.inputBytes, INPUT_LIMIT)
  assert.equal(MAX_BODY_BYTES, 1024 * 1024, 'the HTTP body cap is not raised')
  const body = JSON.stringify({ id: 't1', data: Buffer.alloc(INPUT_LIMIT, 0x61).toString('base64'), channelGeneration: 1 })
  assert.ok(Buffer.byteLength(body) < MAX_BODY_BYTES, 'the largest legal input batch fits the unchanged HTTP body cap')
})

// ── Host: whole-batch accept / whole-batch refuse ────────────────────────────

for (const [name, side] of SIDES) {
  test(`${name}: a 128 KiB input is one POST and one synchronous stream.write of the whole buffer`, async (t) => {
    const { terminal, streams } = side.harness(t)
    const { call } = routesFor(side.createRoutes, terminal)
    const opened = await openSession(call)
    const stream = streams.at(-1)
    const payload = Buffer.alloc(INPUT_LIMIT, 0x61)
    const response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, {
      id: opened.id,
      data: payload.toString('base64'),
      channelGeneration: opened.channelGeneration
    }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(JSON.parse(response.body).ok, true)
    assert.equal(stream.writeCalls, 1, 'the whole batch is exactly one stream.write call')
    assert.equal(stream.written.length, 1)
    assert.equal(stream.written[0].length, INPUT_LIMIT)
    assert.deepEqual(stream.written[0], payload)
  })

  test(`${name}: an over-limit input is refused whole and writes nothing`, async (t) => {
    const { terminal, streams } = side.harness(t)
    const { call } = routesFor(side.createRoutes, terminal)
    const opened = await openSession(call)
    const stream = streams.at(-1)
    const tooBig = Buffer.alloc(INPUT_LIMIT + 1, 0x61)
    const response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, {
      id: opened.id,
      data: tooBig.toString('base64'),
      channelGeneration: opened.channelGeneration
    }))
    assert.equal(response.statusCode, 400)
    assert.equal(JSON.parse(response.body).ok, false)
    assert.equal(stream.writeCalls, 0, 'a refused batch never starts writing')
    assert.equal(stream.written.length, 0, 'no prefix of an over-limit batch reaches the PTY')
    // Defense in depth: the manager's own ceiling refuses the same buffer for a
    // direct caller (or a manager configured with a smaller limit).
    assert.throws(
      () => terminal.input(opened.id, tooBig.toString('base64'), { channelGeneration: opened.channelGeneration }),
      /终端输入过大/u
    )
    assert.equal(stream.writeCalls, 0)
  })

  test(`${name}: input accepted before a channel switch stays on the old channel; the new generation keeps its own full batch`, async (t) => {
    const { terminal, streams } = side.harness(t)
    const { call } = routesFor(side.createRoutes, terminal)
    const opened = await openSession(call)
    const id = opened.id
    const session = terminal.sessions.get(id)
    const oldStream = streams.at(-1)
    const oldPayload = Buffer.alloc(INPUT_LIMIT, 0x61)

    let response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, {
      id, data: oldPayload.toString('base64'), channelGeneration: 1
    }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(oldStream.writeCalls, 1)
    assert.deepEqual(oldStream.written[0], oldPayload)

    // The old channel drops and the replacement attaches as generation 2.
    oldStream.emit('close')
    await waitFor(() => session.channelGeneration === 2 && session.reconnecting === false, 'the replacement channel to attach')
    const newStream = streams.at(-1)
    assert.notEqual(newStream, oldStream)
    assert.equal(oldStream.writeCalls, 1, 'the accepted old batch is not replayed')
    assert.equal(newStream.writeCalls, 0, 'nothing from the old channel is copied into the replacement')

    // A request still pinned to generation 1 after the switch is refused whole.
    response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, {
      id, data: oldPayload.toString('base64'), channelGeneration: 1
    }))
    assert.equal(response.statusCode, 400)
    assert.equal(JSON.parse(response.body).code, 'terminal-offline')
    assert.equal(newStream.writeCalls, 0, 'stale bytes never reach the replacement shell')
    assert.equal(oldStream.writeCalls, 1, 'and they are not replayed into the old shell either')

    // New-generation input is delivered whole, on the new channel only.
    const newPayload = Buffer.alloc(INPUT_LIMIT, 0x62)
    response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, {
      id, data: newPayload.toString('base64'), channelGeneration: 2
    }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(newStream.writeCalls, 1)
    assert.deepEqual(newStream.written[0], newPayload)
    assert.equal(oldStream.writeCalls, 1)
  })

  test(`${name}: an input request whose body is still in flight when the PTY is replaced is refused whole`, async (t) => {
    const { terminal, streams } = side.harness(t)
    const { byPath } = routesFor(side.createRoutes, terminal)
    const opened = await openSession((path, req) => {
      const response = fakeResponse()
      return byPath.get(path).handler(req, response).then(() => response)
    })
    const id = opened.id
    const session = terminal.sessions.get(id)
    const oldStream = streams.at(-1)
    const oldPayload = Buffer.alloc(INPUT_LIMIT, 0x61)
    const body = Buffer.from(JSON.stringify({ id, data: oldPayload.toString('base64'), channelGeneration: 1 }))

    // The request starts arriving; readBody is still waiting for the rest.
    const req = new PassThrough()
    req.method = 'POST'
    req.url = `${PREFIX}/input`
    const response = fakeResponse()
    const pending = byPath.get(`${PREFIX}/input`).handler(req, response)
    req.write(body.subarray(0, 1024))
    await flush()

    // The generation moves while the body is still being received.
    oldStream.emit('close')
    await waitFor(() => session.channelGeneration === 2 && session.reconnecting === false, 'the replacement channel to attach')
    const newStream = streams.at(-1)
    assert.notEqual(newStream, oldStream)

    req.end(body.subarray(1024))
    await pending
    assert.equal(response.statusCode, 400, response.body)
    assert.equal(JSON.parse(response.body).code, 'terminal-offline')
    assert.equal(oldStream.writeCalls, 0, 'the late batch was never written to the old channel')
    assert.equal(newStream.writeCalls, 0, 'the in-flight batch must not cross into the replacement channel')

    // New-generation input still lands whole on the new channel.
    const newPayload = Buffer.alloc(INPUT_LIMIT, 0x62)
    const res2 = fakeResponse()
    await byPath.get(`${PREFIX}/input`).handler(postRequest(`${PREFIX}/input`, {
      id, data: newPayload.toString('base64'), channelGeneration: 2
    }), res2)
    assert.equal(res2.statusCode, 200, res2.body)
    assert.equal(newStream.writeCalls, 1)
    assert.deepEqual(newStream.written[0], newPayload)
  })

  test(`${name}: input during reconnect is refused and nothing is buffered or replayed`, async (t) => {
    const { terminal, streams } = side.harness(t, { limits: { reconnectDelays: [150, 150, 150] } })
    const { call } = routesFor(side.createRoutes, terminal)
    const opened = await openSession(call)
    const id = opened.id
    const session = terminal.sessions.get(id)
    const oldStream = streams.at(-1)
    oldStream.emit('close')
    await waitFor(() => session.reconnecting === true, 'the session to enter reconnecting')

    const data = Buffer.alloc(1024, 0x61).toString('base64')
    let response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id, data, channelGeneration: 1 }))
    assert.equal(response.statusCode, 400)
    assert.equal(JSON.parse(response.body).code, 'terminal-offline')
    response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id, data }))
    assert.equal(response.statusCode, 400, 'an unpinned old client is refused during reconnect too')
    assert.equal(oldStream.writeCalls, 0)

    await waitFor(() => session.channelGeneration === 2 && session.reconnecting === false, 'the replacement channel to attach')
    const newStream = streams.at(-1)
    assert.equal(newStream.writeCalls, 0, 'refused input is not buffered and replayed after reconnect')
  })

  test(`${name}: an old client that omits channelGeneration still works, including at 128 KiB`, async (t) => {
    const { terminal, streams } = side.harness(t)
    const { call } = routesFor(side.createRoutes, terminal)
    const opened = await openSession(call)
    const id = opened.id
    const session = terminal.sessions.get(id)
    const stream = streams.at(-1)
    const payload = Buffer.alloc(INPUT_LIMIT, 0x61)
    let response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id, data: payload.toString('base64') }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(stream.writeCalls, 1)
    assert.deepEqual(stream.written[0], payload)

    // The legacy path is not generation-gated: after a reconnect it writes to
    // whatever channel is current, exactly as before 0.7.0.
    stream.emit('close')
    await waitFor(() => session.channelGeneration === 2 && session.reconnecting === false, 'the replacement channel to attach')
    const replacement = streams.at(-1)
    response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id, data: b64('legacy') }))
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(replacement.writeCalls, 1)
    assert.equal(Buffer.concat(replacement.written).toString('utf8'), 'legacy')
  })
}

// ── Client: the whole batch is one POST; no 48 KiB prefix can be peeled off ──

for (const [name, relativePath] of VIEWS) {
  test(`${name} view: a 128 KiB batch is ONE send; a generation switch while it is in flight cannot cut it to a prefix`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const { state, sent, requests, pump } = pumpFixture(sandbox)
    const text = 'a'.repeat(INPUT_LIMIT)
    pump.schedule(text)
    clock.drain()
    assert.equal(sent.length, 1, 'the whole batch goes out as one send')
    assert.equal(sent[0].id, 's1')
    assert.equal(sent[0].generation, 1)
    assert.equal(sent[0].text.length, text.length, 'no 48 KiB prefix is peeled off and no remainder stays buffered')
    assert.equal(sent[0].text, text)
    assert.equal(pump.pending(), '')

    // The generation moves while the single POST is still in flight.
    state.channelGeneration = 2
    pump.clear()
    requests[0].resolve()
    await flush()
    assert.equal(sent.length, 1, 'nothing is replayed into the replacement channel')
    assert.equal(pump.pending(), '')
    const delivered = Buffer.concat(sent.map((entry) => Buffer.from(entry.text, 'utf8')))
    assert.equal(delivered.length, INPUT_LIMIT, 'the old channel received the whole batch, not a prefix')
    pump.dispose()
  })

  test(`${name} view: text typed for the new generation while an old 128 KiB POST is in flight is kept whole and pumped after it settles`, async () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const { state, sent, requests, pump } = pumpFixture(sandbox)
    const oldText = 'a'.repeat(INPUT_LIMIT)
    const newText = 'b'.repeat(INPUT_LIMIT)
    pump.schedule(oldText)
    clock.drain()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].text.length, oldText.length, 'the old batch is not sliced')
    assert.equal(sent[0].text, oldText)

    state.channelGeneration = 2
    pump.clear()
    pump.schedule(newText)
    clock.drain()
    assert.equal(sent.length, 1, 'the batch timer must not start a second POST while one is in flight')
    assert.equal(pump.pending(), newText)

    requests[0].resolve()
    await flush()
    assert.equal(sent.length, 2)
    assert.equal(sent[1].generation, 2)
    assert.equal(sent[1].text.length, newText.length, 'the new-generation backlog is pumped as one whole batch')
    assert.equal(sent[1].text, newText)
    assert.equal(pump.pending(), '')
    requests[1].resolve()
    await flush()
    pump.dispose()
  })

  test(`${name} view: the backlog budget is counted in UTF-8 bytes and over-limit text is dropped, never truncated`, () => {
    const { sandbox, clock } = loadInputSource(relativePath)
    const first = pumpFixture(sandbox)
    // 43,690 three-byte characters = 131,070 bytes <= 128 KiB.
    const fits = '中'.repeat(43690)
    first.pump.schedule(fits)
    clock.drain()
    assert.equal(first.sent.length, 1)
    assert.equal(first.sent[0].text.length, fits.length, 'a multi-byte batch inside the byte budget is sent whole')
    assert.equal(first.sent[0].text, fits)
    assert.equal(Buffer.byteLength(first.sent[0].text, 'utf8'), 131070)
    first.requests[0].resolve()
    first.pump.dispose()

    const second = pumpFixture(sandbox)
    // 43,691 three-byte characters = 131,073 bytes > 128 KiB: the whole call is dropped.
    second.pump.schedule('ab')
    second.pump.schedule('中'.repeat(43691))
    assert.equal(second.pump.pending(), 'ab', 'the overflowing call is dropped whole; earlier text is neither truncated nor extended')
    clock.drain()
    assert.equal(second.sent.length, 1)
    assert.equal(second.sent[0].text, 'ab')
    second.requests[0].resolve()
    second.pump.dispose()

    const third = pumpFixture(sandbox)
    third.pump.schedule('中'.repeat(43691))
    assert.equal(third.pump.pending(), '', 'over-limit text is not buffered')
    clock.drain()
    assert.equal(third.sent.length, 0, 'over-limit text never becomes a POST')
    third.pump.dispose()
  })

  test(`${name} view: sendInput posts the whole batch once, pinned; an already-moved generation posts nothing; unpinned omits the field`, async () => {
    const { sandbox, fetches } = loadInputSource(relativePath)
    const text = 'a'.repeat(INPUT_LIMIT)
    let current = 1
    const firstSend = sandbox.terminalSendInput('s1', text, 1, () => current)
    assert.equal(fetches.length, 1, 'one batch is one POST')
    assert.equal(fetches[0].method, 'POST')
    assert.equal(fetches[0].path, '/ssh-remote/terminal/input')
    assert.equal(fetches[0].body.id, 's1')
    assert.equal(fetches[0].body.channelGeneration, 1)
    assert.equal(Buffer.from(fetches[0].body.data, 'base64').length, INPUT_LIMIT, 'the whole buffer is in this one request')
    assert.equal(Buffer.from(fetches[0].body.data, 'base64').toString('utf8'), text)
    fetches[0].resolve({ ok: true })
    await firstSend
    assert.equal(fetches.length, 1, 'no second slice is posted after the first')

    // The generation already moved before dispatch: nothing is posted at all.
    fetches.length = 0
    current = 2
    await sandbox.terminalSendInput('s1', text, 1, () => current)
    assert.equal(fetches.length, 0, 'a stale batch is not even dispatched')

    // An unpinned send (old client path) omits the field entirely.
    const legacy = sandbox.terminalSendInput('s1', 'hi', null)
    assert.equal(fetches.length, 1)
    assert.equal(Object.hasOwn(fetches[0].body, 'channelGeneration'), false)
    assert.equal(fetches[0].body.data, b64('hi'))
    fetches[0].resolve({ ok: true })
    await legacy
  })
}
