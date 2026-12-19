// 0.7.0 terminal channel generations.
//
// A PTY can be replaced under the same session id after an SSH blip. Bytes the
// user typed for the old shell must never be written into the replacement one,
// so every read/snapshot/open answer carries `channelGeneration`, input may pin
// itself to a generation, and the client only sends input stamped with the
// generation it is currently showing. The client half is exercised against the
// real built bundles (root `lib/client.js` and `packages/terminal/client.js`)
// in a VM, the Host halves against the real managers and route tables.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { TerminalManager as RootTerminalManager } from '../lib/terminal.js'
import { createTerminalRoutes as createRootRoutes } from '../lib/routes/terminal.js'
import { TerminalManager as SplitTerminalManager } from '../packages/terminal/manager.js'
import { createTerminalRoutes as createSplitRoutes } from '../packages/terminal/routes.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PREFIX = '/ssh-remote/terminal'
const START = 1700000000000

const b64 = (text) => Buffer.from(String(text), 'utf8').toString('base64')
const flush = () => new Promise((resolve) => setImmediate(resolve))

/** Poll a predicate without a hard-coded sleep; fail with the label. */
async function waitFor(predicate, label, ms = 2000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(2)
  }
}

// ── Host: the legacy manager over a fake SSH pool ───────────────────────────

const HOST = { id: 'h1', name: 'dev-1', host: 'example.test', username: 'user', port: 22, defaultPath: '/home/user' }
const PROJECT = { id: 'ws1', hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }

function fakePool(options = {}) {
  const calls = { shellPty: [], client: [], noDelay: [] }
  const streams = []
  const state = { failures: 0 }
  const pool = {
    calls,
    streams,
    setFailures(count) { state.failures = Math.max(0, Number(count) || 0) },
    async client(host) {
      calls.client.push({ host })
      return { setNoDelay: (value) => { calls.noDelay.push(value) } }
    },
    async shellPty(host, opts) {
      calls.shellPty.push({ host, options: opts })
      if (state.failures > 0) {
        state.failures -= 1
        const error = new Error('connect ECONNRESET')
        error.code = 'ECONNRESET'
        throw error
      }
      const stream = new EventEmitter()
      stream.written = []
      stream.closed = false
      stream.write = (chunk) => {
        stream.written.push(Buffer.from(chunk))
        return true
      }
      stream.close = () => {
        if (stream.closed) return
        stream.closed = true
        stream.emit('close')
      }
      streams.push(stream)
      return {
        stream,
        where: `${host.username}@${host.host}:${host.port || 22}`,
        setWindow() {},
        close() { stream.close() }
      }
    }
  }
  return pool
}

function rootHarness(t, options = {}) {
  const pool = fakePool(options)
  const clock = { time: START }
  const terminal = new RootTerminalManager({
    pool,
    store: {
      get workspaces() { return [PROJECT] },
      host(id) { return id === HOST.id ? HOST : null }
    },
    log: () => {},
    now: () => clock.time,
    autoReap: false,
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [30, 30, 30], ...options.limits }
  })
  t.after(() => terminal.dispose())
  return { pool, terminal }
}

const lastStream = (pool) => pool.streams[pool.streams.length - 1]

test('root manager: a replaced PTY bumps channelGeneration and refuses input pinned to the old channel', async (t) => {
  const { pool, terminal } = rootHarness(t, { limits: { reconnectDelays: [40, 40, 40] } })
  const opened = await terminal.open('h1', { cwd: '/srv/app', cols: 80, rows: 24 })
  const id = opened.id
  assert.equal(opened.channelGeneration, 1, 'the first PTY channel is generation 1')
  const session = terminal.sessions.get(id)
  const first = lastStream(pool)
  assert.equal(session.channelGeneration, 1)

  assert.deepEqual(terminal.input(id, b64('a'), { channelGeneration: 1 }), { id, bytes: 1 })
  assert.equal(Buffer.concat(first.written).toString('utf8'), 'a')

  first.emit('close')
  await waitFor(() => session.reconnecting === true, 'the dropped channel to start reconnecting')
  assert.equal(session.channelGeneration, 1, 'the generation only moves when a replacement is actually attached')
  const during = await terminal.read(id, { cursor: 0, waitMs: 0 })
  assert.equal(during.state, 'live')
  assert.equal(during.reconnecting, true)
  assert.equal(during.channelGeneration, 1)
  const snapshotDuring = await terminal.snapshot(id)
  assert.equal(snapshotDuring.reconnecting, true)
  assert.equal(snapshotDuring.channelGeneration, 1)
  assert.throws(
    () => terminal.input(id, b64('b'), { channelGeneration: 1 }),
    (error) => error.code === 'terminal-offline' && error.message.includes('重新连接'),
    'input while the PTY is being replaced is refused'
  )
  assert.equal(Buffer.concat(first.written).toString('utf8'), 'a')

  await waitFor(() => pool.calls.shellPty.length === 2 && session.reconnecting === false, 'the replacement PTY to attach')
  assert.equal(session.channelGeneration, 2)
  const replacement = lastStream(pool)
  assert.notEqual(replacement, first)
  assert.throws(
    () => terminal.input(id, b64('stale'), { channelGeneration: 1 }),
    (error) => error.code === 'terminal-offline' && error.message.includes('已重连'),
    'bytes typed for the old shell are refused after the replacement attached'
  )
  assert.equal(replacement.written.length, 0, 'stale bytes never reach the replacement shell')

  assert.deepEqual(terminal.input(id, b64('ok'), { channelGeneration: 2 }), { id, bytes: 2 })
  assert.equal(terminal.input(id, b64('!'), { channelGeneration: 2 }).bytes, 1)
  assert.equal(Buffer.concat(replacement.written).toString('utf8'), 'ok!')
  assert.equal(terminal.input(id, b64('legacy')).bytes, 6, 'a caller that omits the pin keeps working')
  assert.equal(Buffer.concat(replacement.written).toString('utf8'), 'ok!legacy')

  const after = await terminal.read(id, { cursor: 0, waitMs: 0 })
  assert.equal(after.state, 'live')
  assert.equal(after.channelGeneration, 2)
  assert.equal(after.reconnecting, undefined)
  assert.equal((await terminal.snapshot(id)).channelGeneration, 2)
})

test('root manager: a failed reconnect attempt does not bump the generation', async (t) => {
  const { pool, terminal } = rootHarness(t, { limits: { reconnectDelays: [25, 25, 25] } })
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  const session = terminal.sessions.get(opened.id)
  pool.setFailures(1)
  lastStream(pool).emit('close')
  await waitFor(() => pool.calls.shellPty.length === 2 && session.reconnecting === true, 'the first reconnect attempt to fail')
  assert.equal(session.channelGeneration, 1, 'a failed openPty leaves the generation where it was')
  assert.throws(() => terminal.input(opened.id, b64('x'), { channelGeneration: 1 }), (error) => error.code === 'terminal-offline')
  await waitFor(() => session.reconnecting === false, 'the second attempt to attach')
  assert.equal(pool.calls.shellPty.length, 3)
  assert.equal(session.channelGeneration, 2)
  assert.equal(terminal.input(opened.id, b64('x'), { channelGeneration: 2 }).bytes, 1)
})

test('root manager: invalid channelGeneration values are terminal-offline and write nothing', async (t) => {
  const { pool, terminal } = rootHarness(t)
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  const stream = lastStream(pool)
  for (const bad of ['1', null, true, false, 0, -1, 1.5, NaN, Infinity, -Infinity, {}, []]) {
    assert.throws(
      () => terminal.input(opened.id, b64('x'), { channelGeneration: bad }),
      (error) => error.code === 'terminal-offline' && error.message === '终端通道代次无效，请重试',
      `channelGeneration=${String(bad)} must be refused`
    )
  }
  assert.equal(stream.written.length, 0)
  assert.equal(terminal.input(opened.id, b64('x'), { channelGeneration: undefined }).bytes, 1, 'undefined means "older client"')
  assert.equal(terminal.input(opened.id, b64('y')).bytes, 1)
  assert.equal(terminal.input(opened.id, b64('z'), null).bytes, 1, 'a null options object means "no pin"')
  assert.equal(Buffer.concat(stream.written).toString('utf8'), 'xyz')
})

test('root manager: a lost reconnect keeps the last generation; dead and closed input stays terminal-closed', async (t) => {
  const { pool, terminal } = rootHarness(t, { limits: { reconnectDelays: [10, 10, 10] } })
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  const session = terminal.sessions.get(opened.id)
  const first = lastStream(pool)
  pool.setFailures(3)
  first.emit('close')
  await waitFor(() => session.state === 'dead', 'the reconnect attempts to be exhausted')
  assert.equal(session.channelGeneration, 1, 'no replacement attached, so the generation never moved')
  assert.equal(session.lost, true)
  const dead = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(dead.state, 'dead')
  assert.equal(dead.lost, true)
  assert.equal(dead.exitCode, null)
  assert.equal(dead.channelGeneration, 1)
  const snapshot = await terminal.snapshot(opened.id)
  assert.equal(snapshot.state, 'dead')
  assert.equal(snapshot.channelGeneration, 1)
  assert.throws(() => terminal.input(opened.id, b64('x'), { channelGeneration: 1 }), (error) => error.code === 'terminal-closed')
  assert.throws(() => terminal.input(opened.id, b64('x'), { channelGeneration: 2 }), (error) => error.code === 'terminal-closed')
  assert.equal(Buffer.concat(first.written).toString('utf8'), '')

  const second = await terminal.open('h1', { cwd: '/srv/app' })
  assert.equal(second.channelGeneration, 1, 'a fresh session starts at generation 1 again')
  terminal.close(second.id)
  assert.throws(() => terminal.input(second.id, b64('x'), { channelGeneration: 1 }), (error) => error.code === 'terminal-closed')
})

test('root manager: the reset branch of a stale-cursor read also carries channelGeneration', async (t) => {
  const { pool, terminal } = rootHarness(t, { limits: { reconnectDelays: [20, 20, 20] } })
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  const id = opened.id
  const session = terminal.sessions.get(id)
  // More than the 256 KiB ring: cursor 0 falls off the oldest retained byte.
  lastStream(pool).emit('data', Buffer.alloc(300 * 1024, 0x61))
  await waitFor(() => session.cursor > 0 && session.oldestCursor > 0, 'the ring to drop its oldest chunks')
  const reset = await terminal.read(id, { cursor: 0, waitMs: 0 })
  assert.ok(reset.reset && typeof reset.reset.snapshot === 'string', 'the answer is the reset + snapshot branch')
  assert.equal(reset.data.length, 0)
  assert.equal(reset.channelGeneration, 1)

  lastStream(pool).emit('close')
  await waitFor(() => session.reconnecting === false && pool.calls.shellPty.length === 2, 'the replacement PTY')
  const replacement = lastStream(pool)
  replacement.emit('data', Buffer.alloc(300 * 1024, 0x62))
  await waitFor(() => session.cursor > 300 * 1024, 'the replacement output to be buffered')
  const resetAfter = await terminal.read(id, { cursor: 0, waitMs: 0 })
  assert.ok(resetAfter.reset, 'still the reset branch')
  assert.equal(resetAfter.channelGeneration, 2)
  const live = await terminal.read(id, { cursor: session.cursor, waitMs: 0 })
  assert.equal(live.state, 'live')
  assert.equal(live.channelGeneration, 2)
})

// ── Host: the split terminal package over the fake core service ─────────────

function fakeCore(options = {}) {
  const hosts = new Map([
    ['h1', { id: 'h1', kind: 'ssh', name: 'dev-1', defaultPath: '/home/user' }],
    ['h2', { id: 'h2', kind: 'ssh', name: 'dev-2', defaultPath: '/home/other' }]
  ])
  const workspaces = [{ hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }]
  const calls = { openPty: [], closed: [] }
  const streams = []
  const state = { failures: 0 }
  const contextFor = (hostId, cwd) => {
    const host = hosts.get(String(hostId || ''))
    if (!host || host.kind !== 'ssh') return null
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
        if (options.failResolve) {
          const error = new Error('resolve failed')
          error.code = 'terminal-offline'
          throw error
        }
        return contextFor(request.hostId, request.cwd)
      },
      async openPty(request = {}) {
        calls.openPty.push({ ...request })
        if (state.failures > 0) {
          state.failures -= 1
          const error = new Error('connect ECONNRESET')
          error.code = 'ECONNRESET'
          throw error
        }
        const context = contextFor(request.hostId, request.cwd)
        if (!context) {
          const error = new Error('设备不存在或已被删除，请刷新设备列表')
          error.code = 'terminal-offline'
          throw error
        }
        const stream = new EventEmitter()
        stream.written = []
        stream.closed = false
        stream.write = (chunk) => {
          stream.written.push(Buffer.from(chunk))
          return true
        }
        stream.close = () => {
          if (stream.closed) return
          stream.closed = true
          stream.emit('close')
        }
        const channel = {
          stream,
          setWindow() {},
          close() {
            calls.closed.push(channel)
            stream.close()
          }
        }
        streams.push(stream)
        return { context, channel }
      }
    },
    events: {
      onHostRemoved() { return () => {} }
    }
  }
  return {
    core,
    calls,
    streams,
    state,
    setFailures(count) { state.failures = Math.max(0, Number(count) || 0) }
  }
}

function splitHarness(t, options = {}) {
  const fake = fakeCore(options)
  const clock = { time: START }
  const terminal = new SplitTerminalManager({
    core: fake.core,
    log: () => {},
    now: () => clock.time,
    autoReap: false,
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [15, 15, 15], ...options.limits }
  })
  t.after(() => terminal.dispose())
  return { fake, terminal }
}

test('split manager: the core-backed manager pins input to the PTY generation the same way', async (t) => {
  const { fake, terminal } = splitHarness(t)
  const opened = await terminal.open('h1', { cwd: '/srv/app', cols: 90, rows: 30 })
  const id = opened.id
  assert.equal(opened.channelGeneration, 1)
  const session = terminal.sessions.get(id)
  const first = fake.streams[0]
  assert.equal(terminal.input(id, b64('a'), { channelGeneration: 1 }).bytes, 1)
  assert.equal(Buffer.concat(first.written).toString('utf8'), 'a')

  first.emit('close')
  await waitFor(() => session.reconnecting === true, 'the dropped core channel to start reconnecting')
  const during = await terminal.read(id, { cursor: 0, waitMs: 0 })
  assert.equal(during.reconnecting, true)
  assert.equal(during.channelGeneration, 1)
  assert.equal((await terminal.snapshot(id)).channelGeneration, 1)
  assert.throws(() => terminal.input(id, b64('b'), { channelGeneration: 1 }), (error) => error.code === 'terminal-offline')
  assert.equal(first.written.length, 1)

  await waitFor(() => fake.calls.openPty.length === 2 && session.reconnecting === false, 'the replacement core PTY')
  assert.equal(session.channelGeneration, 2)
  const replacement = fake.streams[1]
  assert.notEqual(replacement, first)
  assert.throws(
    () => terminal.input(id, b64('stale'), { channelGeneration: 1 }),
    (error) => error.code === 'terminal-offline' && error.message.includes('已重连')
  )
  assert.equal(replacement.written.length, 0)
  assert.equal(terminal.input(id, b64('ok'), { channelGeneration: 2 }).bytes, 2)
  assert.equal(Buffer.concat(replacement.written).toString('utf8'), 'ok')
  assert.equal(terminal.input(id, b64('legacy')).bytes, 6)
  assert.equal(Buffer.concat(replacement.written).toString('utf8'), 'oklegacy')
  assert.equal((await terminal.read(id, { cursor: 0, waitMs: 0 })).channelGeneration, 2)
  assert.equal((await terminal.snapshot(id)).channelGeneration, 2)

  for (const bad of ['2', null, 0, 1.5, NaN, Infinity]) {
    assert.throws(
      () => terminal.input(id, b64('x'), { channelGeneration: bad }),
      (error) => error.code === 'terminal-offline' && error.message === '终端通道代次无效，请重试'
    )
  }
  assert.equal(Buffer.concat(replacement.written).toString('utf8'), 'oklegacy')
})

test('split manager: a lost reconnect keeps the last generation and dead input stays terminal-closed', async (t) => {
  const { fake, terminal } = splitHarness(t)
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  const session = terminal.sessions.get(opened.id)
  fake.setFailures(3)
  fake.streams[0].emit('close')
  await waitFor(() => session.state === 'dead', 'the split reconnect attempts to be exhausted')
  assert.equal(session.channelGeneration, 1)
  assert.equal(session.lost, true)
  const dead = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(dead.state, 'dead')
  assert.equal(dead.lost, true)
  assert.equal(dead.channelGeneration, 1)
  assert.equal((await terminal.snapshot(opened.id)).channelGeneration, 1)
  assert.throws(() => terminal.input(opened.id, b64('x'), { channelGeneration: 1 }), (error) => error.code === 'terminal-closed')
})

// ── Host: both route tables forward the optional pin ─────────────────────────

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

function getRequest(url) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = url
  return req
}

function postRequest(url, body) {
  const stream = Readable.from([Buffer.from(JSON.stringify(body ?? {}))])
  stream.method = 'POST'
  stream.url = url
  return stream
}

function codedError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

function routeHarness(createRoutes) {
  const inputCalls = []
  const terminal = {
    list() { return [] },
    async open() {
      return { id: 't1', title: 'Web App · dev-1', cwd: '/srv/app', cols: 80, rows: 24, state: 'live', cursor: 0, snapshot: { base64: '' }, channelGeneration: 4 }
    },
    async read() {
      return { cursor: 0, data: [], state: 'live', title: 'Web App · dev-1', channelGeneration: 4 }
    },
    input(id, data, options) {
      inputCalls.push({ id, data, options, argc: arguments.length })
      if (options && options.channelGeneration === null) throw codedError('terminal-offline', '终端通道代次无效，请重试')
      return { id, bytes: Buffer.from(data, 'base64').length }
    },
    resize(id, cols, rows) { return { cols, rows } },
    async snapshot() {
      return { snapshot: { base64: 'c2NyZWVu' }, cursor: 6, title: 'Web App · dev-1', state: 'live', channelGeneration: 4 }
    },
    close(id) { return { id, state: 'closed' } }
  }
  const routes = createRoutes({ terminal })
  const byPath = new Map(routes.map((route) => [route.path, route]))
  const call = async (path, req) => {
    const response = fakeResponse()
    await byPath.get(path).handler(req, response)
    return response
  }
  return { terminal, inputCalls, call }
}

for (const [name, createRoutes] of [['root', createRootRoutes], ['split', createSplitRoutes]]) {
  test(`${name} routes: input forwards channelGeneration only when the body carries it`, async () => {
    const { inputCalls, call } = routeHarness(createRoutes)
    let res = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id: 't1', data: 'eA==', channelGeneration: 2 }))
    assert.equal(res.statusCode, 200)
    assert.deepEqual(inputCalls[0], { id: 't1', data: 'eA==', options: { channelGeneration: 2 }, argc: 3 })

    res = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id: 't1', data: 'eA==' }))
    assert.equal(res.statusCode, 200)
    assert.deepEqual(inputCalls[1], { id: 't1', data: 'eA==', options: undefined, argc: 2 }, 'an older client keeps the two-argument call')

    res = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id: 't1', data: 'eA==', channelGeneration: null }))
    assert.equal(res.statusCode, 400)
    assert.equal(JSON.parse(res.body).code, 'terminal-offline')
    assert.deepEqual(inputCalls[2], { id: 't1', data: 'eA==', options: { channelGeneration: null }, argc: 3 }, 'explicit null reaches the manager and is rejected there')

    res = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id: 't1', data: 'eA==', channelGeneration: 0 }))
    assert.equal(res.statusCode, 200)
    assert.deepEqual(inputCalls[3], { id: 't1', data: 'eA==', options: { channelGeneration: 0 }, argc: 3 })
  })

  test(`${name} routes: open, read and snapshot pass channelGeneration through unchanged`, async () => {
    const { call } = routeHarness(createRoutes)
    let res = await call(`${PREFIX}/open`, postRequest(`${PREFIX}/open`, { hostId: 'h1', cwd: '/srv/app' }))
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).channelGeneration, 4)
    res = await call(`${PREFIX}/read`, getRequest(`${PREFIX}/read?id=t1&cursor=0&waitMs=0`))
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).channelGeneration, 4)
    res = await call(`${PREFIX}/snapshot`, getRequest(`${PREFIX}/snapshot?id=t1`))
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).channelGeneration, 4)
  })
}

// ── Client: the real built bundles in a VM ───────────────────────────────────

const REACT = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  Fragment: 'fragment'
}

function createClock() {
  const queue = new Map()
  let nextId = 1
  return {
    setTimeout(callback, delay) {
      const id = nextId
      nextId += 1
      queue.set(id, { callback, delay: Math.max(0, Number(delay) || 0) })
      return id
    },
    clearTimeout(id) {
      queue.delete(id)
    },
    /** Runs queued callbacks in delay order, skipping timers longer than maxDelay. */
    drain(limit = 400, maxDelay = Infinity) {
      let steps = 0
      for (;;) {
        const due = [...queue.entries()]
          .filter(([, entry]) => entry.delay <= maxDelay)
          .sort((left, right) => left[1].delay - right[1].delay || left[0] - right[0])
        if (due.length === 0) break
        steps += 1
        if (steps > limit) throw new Error(`timer queue did not settle after ${limit} steps`)
        const [id, entry] = due[0]
        queue.delete(id)
        entry.callback()
      }
      return steps
    },
    pendingDelays() {
      return [...queue.values()].map((entry) => entry.delay)
    }
  }
}

const CLIENT_BUNDLES = [
  ['root', join(ROOT, 'lib', 'client.js')],
  ['split', join(ROOT, 'packages', 'terminal', 'client.js')]
]

/**
 * Loads one built client bundle the way the DSH module loader does and returns
 * the module plus the `__sshTerminalTest` seam the view hangs at its end. `fetch`
 * calls stay pending until the test answers them, so the poller's timing is fixed.
 */
function loadClient(bundlePath) {
  const clock = createClock()
  const fetched = []
  const abortError = () => {
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    return error
  }
  const fetch = (url, init = {}) => new Promise((resolve, reject) => {
    const entry = {
      url: String(url),
      method: init.method || 'GET',
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      resolve,
      reject
    }
    const signal = init.signal
    if (signal) {
      if (signal.aborted) {
        reject(abortError())
        return
      }
      signal.addEventListener('abort', () => reject(abortError()), { once: true })
    }
    fetched.push(entry)
  })
  const element = () => ({
    style: {}, attributes: {}, children: [], textContent: '', value: '',
    setAttribute() {}, removeAttribute() {}, appendChild() {}, removeChild() {}, remove() {}, select() {}, focus() {}
  })
  const document = {
    documentElement: { lang: 'zh', dataset: {}, style: {} },
    head: element(),
    body: element(),
    visibilityState: 'visible',
    hidden: false,
    createElement: element,
    createTextNode: () => ({ textContent: '' }),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    execCommand: () => true
  }
  const sandbox = {
    console: { log() {}, info() {}, debug() {}, warn() {}, error() {} },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: () => { throw new Error('the terminal view must not call setInterval without a disposer') },
    clearInterval() {},
    queueMicrotask,
    document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'zh-CN', languages: ['zh-CN'], userAgent: 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36', platform: 'Win32', maxTouchPoints: 0 },
    location: { protocol: 'http:', href: 'http://127.0.0.1/' },
    fetch,
    btoa,
    atob,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    requestAnimationFrame: (callback) => clock.setTimeout(callback, 0),
    cancelAnimationFrame: (id) => clock.clearTimeout(id)
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  sandbox.globalThis = sandbox
  const captured = []
  sandbox.__ModuleLoader__ = { load(definition) { captured.push(definition) } }
  vm.createContext(sandbox)
  vm.runInContext(readFileSync(bundlePath, 'utf8'), sandbox, { filename: bundlePath })
  assert.equal(captured.length, 1, `${bundlePath} must register exactly one module`)
  const module = captured[0].factory((name) => {
    if (name === 'react') return REACT
    throw new Error(`unexpected require(${name})`)
  })
  assert.ok(module.__sshTerminalTest, `${bundlePath} must expose its terminal test seam`)
  return { module, seam: module.__sshTerminalTest, clock, fetched }
}

/** Answers one pending fake fetch and lets the poller/pump microtasks run. */
async function respond(entry, data, status = 200) {
  assert.ok(entry, 'there must be a pending request to answer')
  entry.resolve({ ok: status >= 200 && status < 300, status, json: async () => data })
  await flush()
  await flush()
}

/** A pump wired to test-owned state, mimicking what the view passes in. */
function pumpFixture(seam) {
  const state = { sessionState: 'live', channelGeneration: 1 }
  const sent = []
  const requests = []
  const warnings = []
  const pump = seam.createInputPump({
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

for (const [name, bundlePath] of CLIENT_BUNDLES) {
  test(`${name} client: the input pump keeps new-generation text typed while an old POST is in flight`, () => {
    const { seam, clock } = loadClient(bundlePath)
    const { state, sent, requests, pump } = pumpFixture(seam)
    pump.schedule('old')
    clock.drain(400, 50)
    assert.deepEqual(sent, [{ id: 's1', text: 'old', generation: 1 }])
    assert.equal(pump.pending(), '')

    // The view learns about the replacement channel while the old POST is in flight.
    state.channelGeneration = 2
    pump.clear()
    pump.schedule('new')
    assert.equal(pump.pending(), 'new')
    clock.drain(400, 50)
    assert.equal(sent.length, 1, 'the batch timer must not start a second POST while one is in flight')

    requests[0].resolve()
    return flush().then(async () => {
      assert.deepEqual(sent[1], { id: 's1', text: 'new', generation: 2 }, 'the new-generation backlog is pumped after the old POST settles')
      assert.equal(pump.pending(), '')
      requests[1].resolve()
      await flush()
      assert.equal(sent.length, 2)
      pump.dispose()
    })
  })

  test(`${name} client: an old POST that settles after the switch never drains the old backlog`, () => {
    const { seam, clock } = loadClient(bundlePath)
    const { state, sent, requests, pump } = pumpFixture(seam)
    pump.schedule('old')
    clock.drain(400, 50)
    pump.schedule('more')
    assert.equal(pump.pending(), 'more')
    // The generation moved but nothing cleared the old backlog (pump-level fence).
    state.channelGeneration = 2
    clock.drain(400, 50)
    assert.equal(sent.length, 1)
    requests[0].resolve()
    return flush().then(async () => {
      assert.equal(pump.pending(), '', 'the rest of the old-generation backlog is dropped')
      assert.equal(sent.length, 1, 'the rest is never sent, not even stamped with the new generation')
      pump.dispose()
    })
  })

  test(`${name} client: a failed POST is never retried, and a new-generation backlog still goes out`, () => {
    const { seam, clock } = loadClient(bundlePath)
    const { state, sent, requests, warnings, pump } = pumpFixture(seam)
    pump.schedule('a')
    clock.drain(400, 50)
    pump.schedule('b')
    requests[0].reject(new Error('network down'))
    return flush().then(async () => {
      assert.equal(sent.length, 1, 'a failed POST must not be replayed')
      assert.equal(pump.pending(), '', 'the same-generation backlog is dropped on failure')
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /network down/u)
      pump.dispose()
    })
  })

  test(`${name} client: a failed old POST still pumps text typed for the new generation`, () => {
    const { seam, clock } = loadClient(bundlePath)
    const { state, sent, requests, warnings, pump } = pumpFixture(seam)
    pump.schedule('a')
    clock.drain(400, 50)
    state.channelGeneration = 2
    pump.clear()
    pump.schedule('b')
    clock.drain(400, 50)
    assert.equal(sent.length, 1)
    requests[0].reject(new Error('socket closed'))
    return flush().then(async () => {
      assert.equal(sent.length, 2)
      assert.deepEqual(sent[1], { id: 's1', text: 'b', generation: 2 })
      assert.equal(pump.pending(), '')
      assert.equal(warnings.length, 1)
      requests[1].resolve()
      await flush()
      pump.dispose()
    })
  })

  test(`${name} client: a reconnecting status blocks typing and clears the backlog; a live status with a new generation accepts new input`, () => {
    const { seam, clock } = loadClient(bundlePath)
    const { state, sent, requests, pump } = pumpFixture(seam)
    let view = { sessionState: 'live', channelGeneration: 1 }
    // Exactly what the view's onStatus does, driven through the exported pure step.
    const applyStatus = (next) => {
      const step = seam.viewStatusStep(view, next)
      view = { sessionState: step.sessionState, channelGeneration: step.channelGeneration }
      if (step.drop) pump.clear()
      return step
    }
    state.sessionState = view.sessionState
    state.channelGeneration = view.channelGeneration
    const mirror = () => {
      state.sessionState = view.sessionState
      state.channelGeneration = view.channelGeneration
    }

    let step = applyStatus({ kind: 'live', channelGeneration: 1 })
    mirror()
    assert.equal(step.drop, false)
    pump.schedule('ls\r')
    clock.drain(400, 50)
    assert.deepEqual(sent[0], { id: 's1', text: 'ls\r', generation: 1 }, 'live input goes out pinned to generation 1')

    // The Host reports the PTY is being replaced (same generation until it attaches).
    step = applyStatus({ kind: 'reconnecting', retry: true, channelGeneration: 1 })
    mirror()
    assert.equal(step.sessionState, 'reconnecting')
    assert.equal(step.status.kind, 'reconnecting')
    assert.equal(step.drop, true)
    assert.equal(pump.pending(), '', 'the old backlog is cleared on reconnect')
    pump.schedule('typed during reconnect\r')
    pump.schedule('more during reconnect\r')
    clock.drain(400, 50)
    assert.equal(sent.length, 1, 'no POST may start while the view is reconnecting')
    assert.equal(pump.pending(), '', 'keystrokes during reconnect are dropped, not buffered for replay')
    pump.pump()
    assert.equal(sent.length, 1)

    requests[0].resolve()
    return flush().then(async () => {
      assert.equal(sent.length, 1, 'the old in-flight POST settling does not flush anything new')

      // The replacement channel attached: live again, with generation 2.
      const back = applyStatus({ kind: 'live', channelGeneration: 2 })
      mirror()
      assert.equal(back.sessionState, 'live')
      assert.equal(back.channelGeneration, 2)
      assert.equal(back.drop, true)
      assert.equal(back.status.kind, 'live')
      pump.schedule('pwd\r')
      clock.drain(400, 50)
      assert.equal(sent.length, 2)
      assert.deepEqual(sent[1], { id: 's1', text: 'pwd\r', generation: 2 }, 'after recovery, new input is sent with the new generation')
      requests[1].resolve()
      await flush()
      assert.equal(pump.pending(), '')
      pump.dispose()
    })
  })

  test(`${name} client: the status step drops stale text and maps dead/lost/closed to non-live states`, () => {
    const { seam } = loadClient(bundlePath)
    const live = { sessionState: 'live', channelGeneration: 3 }
    // A generation change announced while still live must drop text typed for the old one.
    let step = seam.viewStatusStep(live, { kind: 'live', channelGeneration: 4 })
    assert.equal(step.sessionState, 'live')
    assert.equal(step.channelGeneration, 4)
    assert.equal(step.drop, true)
    // Same generation: nothing to drop, nothing to announce.
    step = seam.viewStatusStep(live, { kind: 'live', channelGeneration: 3 })
    assert.equal(step.drop, false)
    assert.equal(step.channelGeneration, 3)
    // Invalid/absent announcements never move the generation or clear the buffer.
    for (const bad of [undefined, null, '4', 0, 1.5, NaN]) {
      step = seam.viewStatusStep(live, { kind: 'live', channelGeneration: bad })
      assert.equal(step.channelGeneration, 3)
      assert.equal(step.drop, false)
    }
    assert.equal(seam.viewStatusStep(live, { kind: 'lost', channelGeneration: 3 }).sessionState, 'dead')
    assert.equal(seam.viewStatusStep(live, { kind: 'lost', channelGeneration: 3 }).drop, true)
    assert.equal(seam.viewStatusStep(live, { kind: 'dead', exitCode: 7, channelGeneration: 3 }).sessionState, 'dead')
    assert.equal(seam.viewStatusStep(live, { kind: 'dead', exitCode: 7, channelGeneration: 3 }).status.exitCode, 7)
    assert.equal(seam.viewStatusStep(live, { kind: 'closed', channelGeneration: 3 }).sessionState, 'closed')
    assert.equal(seam.viewStatusStep(live, { kind: 'closed', channelGeneration: 3 }).drop, true)
    // An unknown status kind keeps the view state but still surfaces the bar status.
    step = seam.viewStatusStep(live, { kind: 'queued', channelGeneration: 3 })
    assert.equal(step.sessionState, 'live')
    assert.equal(step.drop, false)
    assert.equal(step.status.kind, 'queued')
  })

  test(`${name} client: sendInput posts one whole batch once, pinned to its generation, and never slices`, async () => {
    const { seam, fetched, clock } = loadClient(bundlePath)
    const text = 'a'.repeat(128 * 1024)
    let current = 1
    const firstSend = seam.sendInput('s1', text, 1, () => current)
    assert.equal(fetched.length, 1, 'the whole batch is one request, sent immediately')
    assert.equal(fetched[0].url.includes('/ssh-remote/terminal/input'), true)
    assert.equal(fetched[0].method, 'POST')
    assert.equal(fetched[0].body.id, 's1')
    assert.equal(fetched[0].body.channelGeneration, 1)
    assert.equal(Buffer.from(fetched[0].body.data, 'base64').length, 128 * 1024, 'the request carries the whole batch, not a 48 KiB slice')
    assert.equal(Buffer.from(fetched[0].body.data, 'base64').toString('utf8'), text)

    current = 2
    await respond(fetched[0], { ok: true })
    await firstSend
    assert.equal(fetched.length, 1, 'there is no remainder slice to post after the generation moved')
    assert.equal(clock.pendingDelays().filter((value) => value < 1000).length, 0, 'the request timeout was cleared')

    // A generation that already moved before dispatch posts nothing at all:
    // the batch was typed for the shell that is gone.
    current = 2
    fetched.length = 0
    await seam.sendInput('s1', text, 1, () => current)
    assert.equal(fetched.length, 0, 'a stale batch is not dispatched')

    // A fresh batch for the current generation is again exactly one request.
    const secondSend = seam.sendInput('s1', text, 2, () => current)
    assert.equal(fetched.length, 1)
    assert.equal(fetched[0].body.channelGeneration, 2)
    assert.equal(Buffer.from(fetched[0].body.data, 'base64').length, 128 * 1024)
    await respond(fetched[0], { ok: true })
    await secondSend
    assert.equal(fetched.length, 1, 'no follow-up slice for a fresh batch')

    // An unpinned send (older path) omits the field entirely.
    fetched.length = 0
    const legacy = seam.sendInput('s1', 'hi', null)
    assert.equal(fetched.length, 1)
    assert.equal(Object.hasOwn(fetched[0].body, 'channelGeneration'), false)
    await respond(fetched[0], { ok: true })
    await legacy
  })

  test(`${name} client: the real poller publishes channelGeneration and adopts it from reads and the snapshot`, async () => {
    const { seam, clock, fetched } = loadClient(bundlePath)
    const events = []
    const delegate = {
      visible: true,
      onStatus: (status) => events.push({ ...status }),
      onTitle() {},
      onData() {},
      onReset() {},
      onExit() {}
    }
    const detach = seam.attachPoller({
      sessionId: 's-poller',
      cursor: 0,
      state: 'live',
      title: '',
      lost: false,
      channelGeneration: 1,
      delegate
    })
    assert.deepEqual(events, [{ kind: 'live', channelGeneration: 1 }])
    assert.equal(fetched.length, 1)
    assert.ok(fetched[0].url.includes('/ssh-remote/terminal/read?id=s-poller'), 'attach starts a read')

    // The Host is replacing the PTY: still generation 1, but not live.
    await respond(fetched[0], { cursor: 0, data: [], state: 'live', title: '', reconnecting: true, channelGeneration: 1 })
    assert.deepEqual(events.at(-1), { kind: 'reconnecting', retry: true, channelGeneration: 1 })
    assert.equal(fetched.length, 2, 'a live read packet kicks the next read')

    // The replacement attached: same session, generation 2.
    await respond(fetched[1], { cursor: 0, data: [], state: 'live', title: '', reconnecting: false, channelGeneration: 2 })
    assert.deepEqual(events.at(-1), { kind: 'live', channelGeneration: 2 }, 'a generation change is announced even while still live')
    assert.equal(fetched.length, 3)

    // Transport blip: the read fails, the client reconnects and reconciles from a snapshot.
    fetched[2].reject(new Error('socket hang up'))
    await flush()
    await flush()
    assert.deepEqual(events.at(-1), { kind: 'reconnecting', retry: true, channelGeneration: 2 })
    clock.drain(400, 1500)
    assert.equal(fetched.length, 4, 'the reconnect timer starts a new read')
    await respond(fetched[3], { cursor: 0, data: [], state: 'live', title: '', channelGeneration: 2 })
    assert.equal(fetched.length, 5, 'after a client reconnect the poller asks for a snapshot')
    assert.ok(fetched[4].url.includes('/ssh-remote/terminal/snapshot?id=s-poller'), 'reconcile uses the snapshot endpoint')
    await respond(fetched[4], { cursor: 12, snapshot: { base64: '' }, state: 'live', title: '', channelGeneration: 3 })
    assert.deepEqual(events.at(-1), { kind: 'live', channelGeneration: 3 }, 'the snapshot generation is adopted and published')

    detach()
    await flush()
    assert.equal(seam.pollerCount(), 0, 'detaching the last view releases the poller')
  })
}

// ── source parity: the root view and the split view carry the same seam ──────

test('root and split terminal views carry identical generation helpers', () => {
  const source = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8')
  const rootView = source('lib', 'client', '63-terminal-view.js')
  const splitView = source('packages', 'terminal', 'client', '60-view.js')
  const pick = (text, start, end) => {
    const from = text.indexOf(start)
    const to = text.indexOf(end, from + start.length)
    assert.ok(from >= 0 && to > from, `could not slice ${start}`)
    return text.slice(from, to)
  }
  const helper = (text, declaration) => pick(text, `    ${declaration}`, '\n    }\n')
  for (const declaration of ['function terminalChannelGeneration(', 'function terminalViewStatusStep(', 'function terminalCreateInputPump(', 'async function terminalSendInput(']) {
    assert.equal(helper(rootView, declaration), helper(splitView, declaration), `${declaration} must match between the two views`)
  }
  for (const view of [rootView, splitView]) {
    assert.match(view, /function terminalViewStatusStep\(current, next\)/u)
    assert.match(view, /if \(step\.drop\) clearInput\(\)/u)
    assert.match(view, /const step = terminalViewStatusStep\(\{ sessionState, channelGeneration \}, next\)/u)
  }
})
