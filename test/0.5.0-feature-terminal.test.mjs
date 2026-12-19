// M4a terminal hardening (spec S.6 + task-44). Failure-first coverage for the
// self-drawn remote terminal: persistent SSH channel streaming (not a new exec
// per read), TCP_NODELAY, the 256 KiB byte ring / monotonic cursor / 64 KiB
// read bound, per-device cap, idle reclaim, clean close/dispose, resize via
// setWindow, and an SSH blip that keeps the buffer and reconnects. The fake
// pool replaces only the SSH transport; the headless shadow terminal is real.
//
// The echo latency test runs the full open/input/read route stack over the fake
// transport and asserts key-echo p95 <= 150 ms (S.6).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TerminalManager, TERMINAL_LIMITS } from '../lib/terminal.js'
import { createTerminalRoutes } from '../lib/routes/terminal.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(here, '..', ...parts), 'utf8')

const PREFIX = '/ssh-remote/terminal'
const HOST = { id: 'h1', name: 'dev-1', host: 'example.test', username: 'user', port: 22, defaultPath: '/home/user' }
const OTHER_HOST = { id: 'h2', name: 'dev-2', host: 'other.test', username: 'user', port: 22, defaultPath: '/home/user' }
const PROJECT = { id: 'ws1', hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }
const START = 1700000000000
const KiB = 1024

// ── fakes ───────────────────────────────────────────────────────────────────
/**
 * A fake SSHPool: `shellPty` hands back the documented handle over an
 * EventEmitter stream and records every call. `client` is the real pool method
 * the terminal manager pokes for `setNoDelay(true)`.
 */
function fakePool(options = {}) {
  const calls = { shellPty: [], client: [], noDelay: [] }
  const streams = []
  const state = { failures: 0 }
  const pool = {
    calls,
    streams,
    echo: Boolean(options.echo),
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
      stream.windowCalls = []
      stream.closed = false
      stream.write = (chunk) => {
        const copy = Buffer.from(chunk)
        stream.written.push(copy)
        if (pool.echo) {
          setImmediate(() => {
            if (!stream.closed) stream.emit('data', Buffer.from(copy))
          })
        }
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
        setWindow(cols, rows) { stream.windowCalls.push([cols, rows]) },
        close() { stream.close() }
      }
    }
  }
  return pool
}

function fakeStore({ hosts = [HOST, OTHER_HOST], workspaces = [PROJECT] } = {}) {
  return {
    get workspaces() { return workspaces },
    host(id) { return hosts.find((row) => row.id === id) || null }
  }
}

function harness(t, options = {}) {
  const pool = options.pool || fakePool(options)
  const clock = { time: START }
  const terminal = new TerminalManager({
    pool,
    store: options.store || fakeStore(),
    log: options.log || (() => {}),
    now: () => clock.time,
    autoReap: false,
    limits: { sweepMs: 24 * 60 * 60 * 1000, reconnectDelays: [20, 20, 20], ...options.limits }
  })
  t.after(() => terminal.dispose())
  return { pool, terminal, clock }
}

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

function routeHarness(t, options = {}) {
  const { pool, terminal } = harness(t, options)
  const routes = createTerminalRoutes({ terminal })
  const byPath = new Map(routes.map((route) => [route.path, route]))
  const call = async (path, req) => {
    const response = fakeResponse()
    await byPath.get(path).handler(req, response)
    return response
  }
  return { pool, terminal, byPath, call }
}

const payload = (res) => JSON.parse(res.body)
const lastStream = (pool) => pool.streams[pool.streams.length - 1]
const b64 = (value) => Buffer.from(value, 'utf8').toString('base64')
const unb64 = (value) => Buffer.from(String(value || ''), 'base64').toString('utf8')
const dataText = (result) => (result.data || []).map(unb64).join('')

/** Wait for a predicate without a hard-coded sleep; fail with the label. */
async function waitFor(predicate, label, ms = 1500) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(2)
  }
}

async function openSession(terminal, options = {}) {
  return terminal.open('h1', options)
}

// ── transport ───────────────────────────────────────────────────────────────
test('the read path streams one persistent SSH channel: no exec per read', async (t) => {
  const { pool, terminal } = harness(t)
  const opened = await openSession(terminal, { cwd: '/srv/app' })
  assert.equal(pool.calls.shellPty.length, 1, 'one PTY channel for the session')
  assert.deepEqual(
    { cwd: pool.calls.shellPty[0].options.cwd, term: pool.calls.shellPty[0].options.term },
    { cwd: '/srv/app', term: 'xterm-256color' }
  )
  const stream = lastStream(pool)
  stream.emit('data', Buffer.from('first'))
  const first = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(dataText(first), 'first')
  const second = await terminal.read(opened.id, { cursor: first.cursor, waitMs: 0 })
  assert.deepEqual(second.data, [])
  const third = await terminal.read(opened.id, { cursor: first.cursor, waitMs: 0 })
  assert.deepEqual(third.data, [])
  assert.equal(pool.calls.shellPty.length, 1, 'reads must not open new channels')
  assert.equal(stream.listenerCount('data') >= 1, true, 'the channel data listener stays attached')
  terminal.input(opened.id, b64('ls\r'))
  assert.equal(Buffer.concat(stream.written).toString('utf8'), 'ls\r', 'input goes to the same channel')
})

test('setNoDelay(true) is applied to the pooled SSH client, and again after a reconnect', async (t) => {
  const { pool, terminal } = harness(t)
  const opened = await openSession(terminal)
  assert.deepEqual(pool.calls.noDelay, [true], 'TCP_NODELAY before the PTY opens')
  assert.equal(pool.calls.client.length, 1)
  lastStream(pool).emit('close')
  await waitFor(() => pool.calls.shellPty.length === 2, 'the reconnect channel')
  assert.deepEqual(pool.calls.noDelay, [true, true], 'the reconnected channel is no-delay too')
  assert.ok(terminal.sessions.get(opened.id))
})

test('key echo through the route stack stays at p95 <= 150 ms', async (t) => {
  const { call } = routeHarness(t, { pool: fakePool({ echo: true }) })
  const opened = payload(await call(`${PREFIX}/open`, postRequest(`${PREFIX}/open`, {
    hostId: 'h1', cwd: '/srv/app', cols: 100, rows: 30
  })))
  assert.equal(opened.ok, true)
  assert.equal(opened.cursor, 0)
  let cursor = 0
  const samples = []
  for (let index = 0; index < 40; index += 1) {
    const key = `k${index % 10}`
    const started = performance.now()
    await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id: opened.id, data: b64(key) }))
    const read = payload(await call(
      `${PREFIX}/read`,
      getRequest(`${PREFIX}/read?id=${encodeURIComponent(opened.id)}&cursor=${cursor}&waitMs=5000`)
    ))
    samples.push(performance.now() - started)
    assert.equal(read.ok, true)
    assert.equal(dataText(read), key, `echo #${index} matches the key`)
    assert.equal(read.cursor, cursor + Buffer.byteLength(key), 'cursor advances byte-for-byte')
    cursor = read.cursor
  }
  const sorted = [...samples].sort((left, right) => left - right)
  const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  const max = sorted[sorted.length - 1]
  t.diagnostic(`echo p95 ${p95.toFixed(1)} ms, mean ${mean.toFixed(1)} ms, max ${max.toFixed(1)} ms (40 keys, fake transport)`)
  assert.ok(p95 <= 150, `echo p95 ${p95.toFixed(1)}ms (mean ${mean.toFixed(1)}ms) must stay <= 150ms`)
  assert.ok(max <= 500, `worst echo ${max.toFixed(1)}ms must stay well under the long-poll wait`)
})

// ── byte ring / cursor ──────────────────────────────────────────────────────
test('the ring keeps 256 KiB and answers a stale cursor with reset + snapshot', async (t) => {
  const { pool, terminal } = harness(t)
  const opened = await openSession(terminal)
  const stream = lastStream(pool)
  const parts = [0, 1, 2, 3].map((index) => Buffer.alloc(100 * KiB, 0x61 + index))
  for (const part of parts) stream.emit('data', part)
  const all = Buffer.concat(parts)
  const session = terminal.sessions.get(opened.id)
  assert.equal(session.cursor, all.length)
  assert.equal(session.bufferBytes <= TERMINAL_LIMITS.bufferBytes, true)

  const stale = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(stale.reset.cursor, all.length, 'reset jumps straight to the end')
  const snapshot = unb64(stale.reset.snapshot)
  assert.equal(snapshot.includes('d'.repeat(16)), true, 'snapshot carries the newest screen text')
  assert.equal(stale.cursor, all.length)

  const oldest = session.oldestCursor
  const retainedBytes = session.bufferBytes
  assert.ok(oldest > 0, 'the ring dropped old bytes')
  assert.ok(retainedBytes <= TERMINAL_LIMITS.bufferBytes, 'retained bytes never exceed 256 KiB')
  assert.ok(retainedBytes > TERMINAL_LIMITS.bufferBytes - 2 * TERMINAL_LIMITS.chunkBytes, 'the ring stays near the cap')
  assert.equal(oldest, all.length - retainedBytes, 'oldestCursor is exactly the cursor minus retained bytes')
  const retained = await terminal.read(opened.id, { cursor: oldest, waitMs: 0 })
  assert.equal(retained.data.length >= 1, true)
  const chunkBytes = retained.data.reduce((sum, chunk) => sum + Buffer.from(chunk, 'base64').length, 0)
  assert.ok(chunkBytes <= TERMINAL_LIMITS.readBytes, 'one read never exceeds 64 KiB')
  assert.equal(Buffer.from(retained.data[0], 'base64')[0], all[oldest], 'retained bytes start exactly at oldestCursor')
  assert.equal(retained.reset, undefined)

  // Drain from oldestCursor: every retained byte, ending at the live cursor.
  let cursor = oldest
  let bytes = 0
  for (;;) {
    const next = await terminal.read(opened.id, { cursor, waitMs: 0 })
    if (next.reset || next.data.length === 0) break
    const size = next.data.reduce((sum, chunk) => sum + Buffer.from(chunk, 'base64').length, 0)
    bytes += size
    assert.ok(size <= TERMINAL_LIMITS.readBytes)
    cursor = next.cursor
  }
  assert.equal(bytes, retainedBytes, 'the drain returns exactly the retained bytes')
  assert.equal(cursor, all.length)
  const drained = await terminal.read(opened.id, { cursor: cursor - 1, waitMs: 0 })
  assert.equal(Buffer.from(drained.data[0], 'base64')[0], all[all.length - 1])
})

test('cursor and read bounds: monotonic, clamped, 64 KiB cap, fractional input floored', async (t) => {
  const { pool, terminal } = harness(t)
  const opened = await openSession(terminal)
  const stream = lastStream(pool)
  stream.emit('data', Buffer.alloc(200 * KiB, 0x62))
  const total = 200 * KiB

  const big = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(big.data.length, 4, '64 KiB arrives as four 16 KiB ring chunks')
  assert.equal(big.cursor, TERMINAL_LIMITS.readBytes, 'one read stops at the 64 KiB cap')
  assert.equal(big.data.reduce((sum, chunk) => sum + Buffer.from(chunk, 'base64').length, 0), TERMINAL_LIMITS.readBytes)

  const ahead = await terminal.read(opened.id, { cursor: 10 * 1024 * 1024, waitMs: 0 })
  assert.equal(ahead.cursor, total, 'a cursor past the end clamps to the produced cursor')
  assert.deepEqual(ahead.data, [])

  const negative = await terminal.read(opened.id, { cursor: -5, waitMs: 0 })
  assert.equal(negative.cursor, TERMINAL_LIMITS.readBytes)
  const fractional = await terminal.read(opened.id, { cursor: 0.9, waitMs: 0 })
  assert.equal(fractional.cursor, TERMINAL_LIMITS.readBytes, 'fractional cursor floors before slicing')
  const string = await terminal.read(opened.id, { cursor: '65536', waitMs: 0 })
  assert.equal(string.cursor, 2 * TERMINAL_LIMITS.readBytes)
  const junk = await terminal.read(opened.id, { cursor: 'nope', waitMs: 0 })
  assert.equal(junk.cursor, TERMINAL_LIMITS.readBytes)

  const aborted = new AbortController()
  const parked = terminal.read(opened.id, { cursor: total, waitMs: 5000, signal: aborted.signal })
  await delay(10)
  aborted.abort()
  const result = await parked
  assert.equal(result.aborted, true)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 0, 'abort clears the parked waiter')
})

test('read latest-cursor-wins keeps the session waiter set bounded', async (t) => {
  const { terminal } = harness(t)
  const opened = await openSession(terminal)
  const older = terminal.read(opened.id, { cursor: 0, waitMs: 5000 })
  await delay(5)
  const newer = terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  const olderResult = await older
  assert.deepEqual(olderResult.data, [], 'the older poll answers empty at once')
  assert.deepEqual((await newer).data, [])
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 0)
})

// ── lifecycle ───────────────────────────────────────────────────────────────
test('idle live sessions close after 30 min; the closed tombstone lives 5 min', async (t) => {
  const { terminal, clock } = harness(t)
  const opened = await openSession(terminal)
  clock.time += 29 * 60 * 1000
  terminal.reapIdle()
  assert.equal(terminal.list('h1')[0].state, 'live')
  clock.time += 60 * 1000
  terminal.reapIdle()
  assert.equal(terminal.list('h1')[0].state, 'closed', 'idle for 30 min closes the channel')
  const tombstone = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(tombstone.state, 'closed')
  assert.equal(terminal.size, 1, 'closed sessions stay for refresh recovery')
  clock.time += 5 * 60 * 1000 - 1
  terminal.reapIdle()
  assert.equal(terminal.size, 1)
  clock.time += 1
  terminal.reapIdle()
  assert.equal(terminal.size, 0, 'closedTtlMs expires the tombstone')
})

test('dead sessions count toward the per-device limit until reclaimed or closed', async (t) => {
  const { pool, terminal, clock } = harness(t)
  const first = await openSession(terminal)
  lastStream(pool).emit('exit', 0, '')
  lastStream(pool).emit('close')
  assert.equal((await terminal.read(first.id, { cursor: 0, waitMs: 0 })).state, 'dead')
  clock.time += 30 * 60 * 1000
  terminal.reapIdle()
  assert.equal(terminal.size, 0)
})

test('per-device cap is 8 live+dead sessions; closing one frees the slot', async (t) => {
  const { terminal } = harness(t)
  const opened = []
  for (let index = 0; index < 8; index += 1) opened.push(await openSession(terminal))
  await assert.rejects(terminal.open('h1'), (error) => error.code === 'terminal-limit')
  const other = await terminal.open('h2')
  assert.equal(other.state, 'live', 'another device has its own budget')
  terminal.close(opened[0].id)
  const ninth = await openSession(terminal)
  assert.equal(ninth.state, 'live')
  assert.equal(terminal.countFor('h1'), 8)
})

test('close/dispose release the channel, settle readers and stay idempotent', async (t) => {
  const { pool, terminal } = harness(t)
  const opened = await openSession(terminal)
  const stream = lastStream(pool)
  const parked = terminal.read(opened.id, { cursor: 0, waitMs: 5000 })
  terminal.close(opened.id)
  assert.equal(stream.closed, true)
  const settled = await parked
  assert.equal(settled.state, 'closed')
  assert.deepEqual(settled.data, [])
  assert.deepEqual(terminal.close(opened.id), { id: opened.id, state: 'closed' }, 'close is idempotent')
  assert.deepEqual(terminal.close('term-unknown'), { id: 'term-unknown', state: 'closed' })
  assert.throws(() => terminal.input(opened.id, b64('x')), (error) => error.code === 'terminal-closed')

  const second = await openSession(terminal)
  const secondStream = lastStream(pool)
  terminal.dispose()
  assert.equal(secondStream.closed, true)
  assert.equal(terminal.size, 0)
  assert.equal(secondStream.listenerCount('data'), 0, 'dispose detaches every channel listener')
  await assert.rejects(terminal.open('h1'), (error) => error.code === 'terminal-closed')
})

test('resize drives channel.setWindow and the shadow screen together', async (t) => {
  const { pool, terminal } = harness(t)
  const opened = await openSession(terminal, { cols: 80, rows: 24 })
  const stream = lastStream(pool)
  const resized = terminal.resize(opened.id, 132, 40)
  assert.deepEqual(resized, { cols: 132, rows: 40 })
  assert.deepEqual(stream.windowCalls, [[132, 40]])
  assert.equal(terminal.sessions.get(opened.id).headless.cols, 132)
  assert.equal(terminal.sessions.get(opened.id).headless.rows, 40)
  const clamped = terminal.resize(opened.id, 0, 999)
  assert.deepEqual(clamped, { cols: 1, rows: 300 })

  const route = routeHarness(t)
  const routed = payload(await route.call(`${PREFIX}/open`, postRequest(`${PREFIX}/open`, {
    hostId: 'h1', cols: 9999, rows: 0
  })))
  assert.deepEqual({ cols: routed.cols, rows: routed.rows }, { cols: 500, rows: 2 }, 'route clamps into 2..500')
})

// ── SSH blip / reconnect ────────────────────────────────────────────────────
test('an SSH blip keeps the screen and cursor, flags reconnecting, then resumes', async (t) => {
  const { pool, terminal } = harness(t, { limits: { reconnectDelays: [40, 40, 40] } })
  const opened = await openSession(terminal)
  const stream = lastStream(pool)
  stream.emit('data', Buffer.from('before\r\n'))
  const seen = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(dataText(seen), 'before\r\n')
  assert.equal(seen.cursor, Buffer.byteLength('before\r\n'))

  stream.emit('error', new Error('ssh channel closed'))
  stream.emit('close')
  const flagged = await terminal.read(opened.id, { cursor: seen.cursor, waitMs: 0 })
  assert.equal(flagged.state, 'live', 'a blip is not a dead session')
  assert.equal(flagged.reconnecting, true)
  assert.deepEqual(flagged.data, [])
  assert.equal(flagged.cursor, seen.cursor)
  const snapshot = await terminal.snapshot(opened.id)
  assert.equal(snapshot.reconnecting, true)
  assert.equal(unb64(snapshot.snapshot.base64).includes('before'), true)

  await waitFor(() => pool.calls.shellPty.length === 2, 'the replacement channel')
  const fresh = lastStream(pool)
  assert.notEqual(fresh, stream)
  await waitFor(() => terminal.sessions.get(opened.id).reconnecting === false, 'the flag clears')
  const after = await terminal.read(opened.id, { cursor: seen.cursor, waitMs: 0 })
  assert.equal(after.state, 'live')
  assert.equal(after.reconnecting, undefined, 'the read payload no longer claims reconnecting')
  assert.deepEqual(after.data, [])

  fresh.emit('data', Buffer.from('after\r\n'))
  const resumed = await terminal.read(opened.id, { cursor: seen.cursor, waitMs: 0 })
  assert.equal(resumed.state, 'live')
  assert.equal(dataText(resumed), 'after\r\n', 'output resumes exactly after the old cursor')
  assert.equal(resumed.cursor, seen.cursor + Buffer.byteLength('after\r\n'))
  const restored = await terminal.snapshot(opened.id)
  const screen = unb64(restored.snapshot.base64)
  assert.equal(screen.includes('before'), true, 'the pre-blip screen is still there')
  assert.equal(screen.includes('after'), true, 'post-blip output is appended to the same screen')
  terminal.input(opened.id, b64('echo ok\r'))
  assert.equal(Buffer.concat(fresh.written).toString('utf8'), 'echo ok\r')

  fresh.emit('exit', 3, '')
  fresh.emit('close')
  const ended = await terminal.read(opened.id, { cursor: resumed.cursor, waitMs: 0 })
  assert.equal(ended.state, 'dead')
  assert.equal(ended.exitCode, 3)
})

test('input typed during a blip never reaches a replacement shell', async (t) => {
  const { pool, terminal } = harness(t, { limits: { reconnectDelays: [60, 60] } })
  const opened = await openSession(terminal)
  const stream = lastStream(pool)
  stream.emit('close')
  const typed = Buffer.concat([Buffer.from('ls -la\r'), Buffer.alloc(2000, 0x63)])
  assert.throws(() => terminal.input(opened.id, typed.toString('base64')), { code: 'terminal-offline' })
  assert.equal(stream.written.length, 0, 'nothing is written into the dead channel')
  await waitFor(() => pool.calls.shellPty.length === 2, 'the replacement channel')
  const fresh = lastStream(pool)
  await waitFor(() => !terminal.sessions.get(opened.id).reconnecting, 'the new shell is ready')
  assert.deepEqual(fresh.written, [])
  terminal.input(opened.id, b64('pwd\r'))
  assert.equal(Buffer.concat(fresh.written).toString('utf8'), 'pwd\r')
})

test('a write with an unknown outcome is never retried on the next channel', async (t) => {
  const { pool, terminal } = harness(t, { limits: { reconnectDelays: [10] } })
  const opened = await openSession(terminal)
  const stream = lastStream(pool)
  stream.write = (bytes) => { stream.written.push(bytes); throw new Error('connection interrupted') }
  assert.throws(() => terminal.input(opened.id, b64('x')), { code: 'terminal-offline' })
  assert.equal(stream.written.length, 1)
  await waitFor(() => pool.calls.shellPty.length === 2 && !terminal.sessions.get(opened.id).reconnecting, 'replacement shell')
  assert.deepEqual(lastStream(pool).written, [])
})

test('reconnect gives up after the configured attempts and marks the session dead', async (t) => {
  const { pool, terminal } = harness(t, { limits: { reconnectDelays: [10, 10, 10] } })
  const opened = await openSession(terminal)
  const stream = lastStream(pool)
  stream.emit('data', Buffer.from('kept'))
  pool.setFailures(3)
  stream.emit('close')
  await waitFor(() => terminal.sessions.get(opened.id).state === 'dead', 'the give-up state')
  assert.equal(pool.calls.shellPty.length, 4, 'one open + three reconnect attempts')
  const final = await terminal.read(opened.id, { cursor: 0, waitMs: 0 })
  assert.equal(final.state, 'dead')
  assert.equal(final.reconnecting, undefined)
  assert.equal(final.lost, true)
  assert.equal((await terminal.snapshot(opened.id)).lost, true)
  assert.equal(dataText(final), 'kept', 'bytes captured before the drop are still readable')
  assert.throws(() => terminal.input(opened.id, b64('x')), (error) => error.code === 'terminal-closed')
  await delay(40)
  assert.equal(pool.calls.shellPty.length, 4, 'no retry after giving up')
})

test('closing a session mid-reconnect cancels the retry timer and keeps the tombstone', async (t) => {
  const { pool, terminal } = harness(t, { limits: { reconnectDelays: [80, 80] } })
  const opened = await openSession(terminal)
  lastStream(pool).emit('close')
  terminal.close(opened.id)
  await delay(120)
  assert.equal(pool.calls.shellPty.length, 1, 'the pending reconnect never fires')
  assert.equal(terminal.list('h1')[0].state, 'closed')
  assert.equal(terminal.size, 1)
})

test('dispose during a reconnect attempt clears the timer and closes everything', async (t) => {
  const { pool, terminal } = harness(t, { limits: { reconnectDelays: [80, 80] } })
  await openSession(terminal)
  lastStream(pool).emit('close')
  terminal.dispose()
  await delay(120)
  assert.equal(pool.calls.shellPty.length, 1)
  assert.equal(terminal.size, 0)
})

// ── route contract ──────────────────────────────────────────────────────────
test('read answers immediately with data, empty on timeout, and clamps waitMs to 15 s', async (t) => {
  const { call, pool } = routeHarness(t)
  const opened = payload(await call(`${PREFIX}/open`, postRequest(`${PREFIX}/open`, { hostId: 'h1' })))
  const stream = lastStream(pool)
  stream.emit('data', Buffer.from('ready'))
  const first = performance.now()
  const ready = payload(await call(`${PREFIX}/read`, getRequest(`${PREFIX}/read?id=${opened.id}&cursor=0&waitMs=15000`)))
  const readyMs = performance.now() - first
  assert.equal(dataText(ready), 'ready', 'data beats the long-poll wait')
  assert.ok(readyMs < 150, `data returned in ${readyMs.toFixed(1)}ms, not 15 s`)

  const second = performance.now()
  const empty = payload(await call(`${PREFIX}/read`, getRequest(`${PREFIX}/read?id=${opened.id}&cursor=${ready.cursor}&waitMs=60`)))
  const elapsed = performance.now() - second
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.data, [])
  assert.equal(empty.state, 'live')
  assert.equal(empty.cursor, ready.cursor)
  assert.ok(elapsed >= 45, `empty long poll waited about waitMs (${elapsed.toFixed(1)}ms)`)
  assert.ok(elapsed < 1000, 'a short wait is not a 15 s poll')

  // A fake manager records the normalized waitMs for the extreme values.
  const recorded = []
  const fake = {
    list: () => [],
    open: async () => ({ id: 't1', title: 't', cwd: '/', cols: 80, rows: 24, state: 'live', cursor: 0, snapshot: { base64: '' } }),
    read: async (id, options) => { recorded.push(options.waitMs); return { cursor: 0, data: [], state: 'live' } },
    input: () => ({ id: 't1', bytes: 0 }),
    resize: (id, cols, rows) => ({ cols, rows }),
    snapshot: async () => ({ snapshot: { base64: '' }, cursor: 0, state: 'live' }),
    close: () => ({ state: 'closed' })
  }
  const byPath = new Map(createTerminalRoutes({ terminal: fake }).map((route) => [route.path, route]))
  const bare = async (url) => {
    const response = fakeResponse()
    await byPath.get(`${PREFIX}/read`).handler(getRequest(url), response)
    return response
  }
  await bare(`${PREFIX}/read?id=t1`)
  await bare(`${PREFIX}/read?id=t1&waitMs=999999`)
  await bare(`${PREFIX}/read?id=t1&waitMs=-5`)
  await bare(`${PREFIX}/read?id=t1&waitMs=abc`)
  assert.deepEqual(recorded, [15000, 15000, 0, 15000])
})

test('a disconnected read request clears the parked waiter', async (t) => {
  const { call, terminal } = routeHarness(t)
  const opened = payload(await call(`${PREFIX}/open`, postRequest(`${PREFIX}/open`, { hostId: 'h1' })))
  const req = getRequest(`${PREFIX}/read?id=${opened.id}&cursor=0&waitMs=15000`)
  const pending = call(`${PREFIX}/read`, req)
  await delay(10)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 1)
  req.emit('close')
  const response = await Promise.race([
    pending,
    delay(1000).then(() => { throw new Error('the aborted long poll did not answer') })
  ])
  assert.equal(response.statusCode, 200)
  assert.equal(payload(response).aborted, true)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 0, 'the timer/waiter is gone with the request')
})

test('the input route rejects malformed base64 before the manager sees it', async (t) => {
  const { call, terminal } = routeHarness(t)
  const opened = payload(await call(`${PREFIX}/open`, postRequest(`${PREFIX}/open`, { hostId: 'h1' })))
  const session = terminal.sessions.get(opened.id)
  for (const data of ['not base64 !!', 'abc', 'a===', '====']) {
    const response = await call(`${PREFIX}/input`, postRequest(`${PREFIX}/input`, { id: opened.id, data }))
    assert.equal(response.statusCode, 400, `rejects ${JSON.stringify(data)}`)
    assert.equal(payload(response).ok, false)
  }
  assert.equal(session.channel.stream.written.length, 0, 'nothing reached the PTY')
})

// ── client / source contracts ───────────────────────────────────────────────
test('the client never retries a dropped input POST or sends the remainder on cleanup', () => {
  const view = read('lib/client/63-terminal-view.js')
  assert.doesNotMatch(view, /TERMINAL_INPUT_RETRY_MS/u)
  assert.match(view, /const TERMINAL_INPUT_BACKLOG_LIMIT = \d+ \* 1024/u)
  assert.match(view, /term\.onData\(\(data\) => scheduleInput\(data\)\)/u, 'every keystroke still enters the buffered path')
  assert.match(view, /inputBuffer \+= text/u)
  assert.doesNotMatch(view, /inputBuffer = text \+ inputBuffer/u)
  assert.doesNotMatch(view, /slice\(-TERMINAL_INPUT_BACKLOG_LIMIT\)/u, 'never send a truncated command')
  assert.doesNotMatch(view, /terminalSendInput\(sessionId, rest\)/u)
})

test('the client shows host-side reconnect evidence and restores focus', () => {
  const view = read('lib/client/63-terminal-view.js')
  assert.match(view, /poller\.serverReconnecting/u)
  assert.match(view, /packet\.reconnecting === true/u)
  assert.match(view, /kind === 'reconnecting'/u)
  assert.match(view, /addEventListener\('focusin', onFocusIn\)/u)
  assert.match(view, /removeEventListener\('focusin', onFocusIn\)/u, 'the focus listener has a disposer')
  assert.match(view, /runtimeRef\.current\.restoreFocus/u)
  assert.doesNotMatch(view, /setInterval\(/u, 'no bare intervals in the terminal view')
  assert.match(view, /resizeObserver\.disconnect\(\)/u)
  assert.match(view, /term\.dispose\(\)/u)
})

test('the terminal tab retries are disposable and the close handler still ends the PTY', () => {
  const tab = read('lib/client/61-terminal-tab.js')
  assert.match(tab, /terminalOpenTimers/u)
  assert.match(tab, /terminalClearOpenTimers\(\)/u)
  assert.match(tab, /clearTimeout\(id\)/u)
  assert.match(tab, /registerCloseHandler\(TERMINAL_KIND, terminalTabCloseHandler\)/u)
  assert.match(tab, /'\/ssh-remote\/terminal\/close'/u)
  assert.match(tab, /terminalForgetSession\(id\)/u)
  assert.doesNotMatch(tab, /setInterval\(/u)
})

test('the server transport is streaming, bounded, no-delay and reconnecting', () => {
  const server = read('lib/terminal.js')
  assert.match(server, /stream\.on\('data', listeners\.onData\)/u, 'output is pushed off the live channel')
  assert.match(server, /setNoDelay\(true\)/u)
  assert.match(server, /reconnectDelays/u)
  assert.match(server, /bufferBytes: 256 \* 1024/u)
  assert.match(server, /readBytes: 64 \* 1024/u)
  assert.match(server, /maxPerHost: 8/u)
  assert.match(server, /idleMs: 30 \* 60 \* 1000/u)
  assert.match(server, /oldestCursor/u)
  // 0.7.0 tmux persistence legitimately drives tmux through the pool's
  // one-shot exec hook, but only for the controlled commands built in
  // terminal-tmux.js. Output reads and input stay on the live PTY channel.
  const execCalls = server.split(/\r?\n/u).filter((line) => /\.exec\s*\(/u.test(line)).map((line) => line.trim())
  assert.equal(execCalls.length, 4, 'only tmux new-session, probe, has-session and kill-session may exec')
  for (const line of execCalls) {
    assert.match(
      line,
      /^(?:const (?:created|result) = await |await )this\.tmuxExec\.exec\(host, terminalTmux(?:Probe|NewSession|HasSession|KillSession)Command\(.*\), \{ timeoutMs: 8000 \}\)$/u,
      `exec is restricted to controlled tmux commands: ${line}`
    )
  }
  assert.match(server, /function execOf\(pool\)[\s\S]*?typeof candidate\.exec === 'function'/u, 'the exec hook is only resolved from the pool')
  for (const signature of ['async read(id, options = {}) {', 'input(id, data, options = {}) {']) {
    const start = server.indexOf(signature)
    assert.ok(start >= 0, `terminal.js has ${signature}`)
    const end = server.indexOf('\n  }\n', start)
    assert.ok(end > start, `terminal.js closes ${signature}`)
    const body = server.slice(start, end)
    assert.doesNotMatch(body, /\.exec\s*\(|tmuxAvailable|tmuxHasSession|killTmuxName/u, `${signature} never builds an SSH exec`)
  }
  assert.match(server, /channel\.stream\.write\(Buffer\.from\(terminalTmuxAttachInput\(tmuxName\)\)\)/u, 'open attaches to tmux by typing into the fresh PTY')
  assert.match(server, /channel\.stream\.write\(Buffer\.from\(terminalTmuxAttachInput\(session\.tmuxName\)\)\)/u, 'reconnect re-attaches the replacement PTY to the same tmux session')
  const routes = read('lib/routes/terminal.js')
  assert.match(routes, /maxWaitMs: 15000/u)
  assert.match(routes, /waitMsValue/u)
  assert.match(routes, /removeRequestListener\(req, 'close', onClose\)/u)
})
