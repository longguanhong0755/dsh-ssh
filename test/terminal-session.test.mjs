// Session-level coverage for lib/terminal.js (spec D.2/D.3): shadow xterm
// snapshots, byte-cursor ring, reset, long-poll reads, latest-cursor-wins,
// lifecycle states, limits and reaping. The fake pool replaces only the SSH
// transport — the headless terminal and serialize addon are the real ones.

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { TerminalManager, TERMINAL_LIMITS } from '../lib/terminal.js'

const HOST = { id: 'h1', name: 'dev-1', host: 'example.test', username: 'user', port: 22, defaultPath: '/home/user' }
const OTHER_HOST = { id: 'h2', name: 'dev-2', host: 'other.test', username: 'user', port: 22, defaultPath: '/home/user' }
const PROJECT = { id: 'ws1', hostId: 'h1', remotePath: '/srv/app', name: 'Web App' }
const START = 1700000000000
const CLOSED_TTL = 5 * 60 * 1000

/** Fake SSHPool: shellPty returns the documented handle around an EventEmitter. */
function fakePool() {
  const calls = []
  const streams = []
  const pool = {
    calls,
    streams,
    async shellPty(host, options) {
      calls.push({ host, options })
      const stream = new EventEmitter()
      stream.written = []
      stream.windowCalls = []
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
      const handle = {
        stream,
        where: `${host.username}@${host.host}:${host.port || 22}`,
        setWindow(cols, rows) {
          stream.windowCalls.push([cols, rows])
        },
        close() {
          stream.close()
        }
      }
      streams.push(stream)
      return handle
    }
  }
  return pool
}

/** Fake RemoteStore: host lookup + workspaces projection used for titles. */
function fakeStore({ hosts = [HOST, OTHER_HOST], workspaces = [PROJECT] } = {}) {
  return {
    get workspaces() {
      return workspaces
    },
    host(id) {
      return hosts.find((row) => row.id === id) || null
    },
    dropHost(id) {
      hosts = hosts.filter((row) => row.id !== id)
    }
  }
}

function createHarness(t, options = {}) {
  const pool = options.pool || fakePool()
  const store = options.store || fakeStore()
  const clock = { time: START }
  const logs = []
  const terminal = new TerminalManager({
    pool,
    store,
    log: (level, message) => logs.push({ level, message }),
    now: () => clock.time,
    limits: { sweepMs: 24 * 60 * 60 * 1000, ...options.limits },
    autoReap: false
  })
  t.after(() => terminal.dispose())
  return { pool, store, clock, logs, terminal }
}

const lastStream = (pool) => pool.streams[pool.streams.length - 1]

function decode(result) {
  return result.data.map((chunk) => Buffer.from(chunk, 'base64').toString('utf8')).join('')
}

function decodeBase64(text) {
  return Buffer.from(String(text || ''), 'base64').toString('utf8')
}

function base64(text) {
  return Buffer.from(text, 'utf8').toString('base64')
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

/** A test that hangs must fail quickly and name itself. */
async function within(promise, ms = 2000) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`promise did not settle within ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

test('the protocol constants match spec D.2', () => {
  assert.equal(TERMINAL_LIMITS.maxPerHost, 8)
  assert.equal(TERMINAL_LIMITS.idleMs, 30 * 60 * 1000)
  assert.equal(TERMINAL_LIMITS.closedTtlMs, 5 * 60 * 1000)
  assert.equal(TERMINAL_LIMITS.bufferBytes, 256 * 1024)
  assert.equal(TERMINAL_LIMITS.readBytes, 64 * 1024)
  assert.equal(TERMINAL_LIMITS.waitMs, 15000)
  assert.equal(TERMINAL_LIMITS.scrollbackLines, 1000)
})

test('open resolves the host through the store and returns the D.3 payload', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1', { cwd: '/srv/app', cols: 100, rows: 30 })

  // 0.7.0: every terminal answer advertises the Host's per-request input ceiling.
  assert.deepEqual(Object.keys(opened).sort(), ['channelGeneration', 'cols', 'cursor', 'cwd', 'id', 'inputBytes', 'rows', 'snapshot', 'state', 'title'])
  assert.equal(opened.inputBytes, 128 * 1024)
  assert.equal(opened.channelGeneration, 1, 'the first PTY channel is generation 1')
  assert.equal(typeof opened.id, 'string')
  assert.equal(opened.title, 'Web App · dev-1')
  assert.equal(opened.cwd, '/srv/app')
  assert.equal(opened.cols, 100)
  assert.equal(opened.rows, 30)
  assert.equal(opened.state, 'live')
  assert.equal(opened.cursor, 0)
  assert.deepEqual(opened.snapshot, { base64: '' })
  assert.equal(terminal.size, 1)
  assert.equal(terminal.countFor('h1'), 1)

  assert.equal(pool.calls.length, 1)
  assert.equal(pool.calls[0].host, HOST)
  assert.deepEqual(pool.calls[0].options, { cwd: '/srv/app', cols: 100, rows: 30, term: 'xterm-256color' })

  assert.deepEqual(terminal.list('h1'), [
    { id: opened.id, title: 'Web App · dev-1', cwd: '/srv/app', state: 'live', createdAt: new Date(START).toISOString() }
  ])
})

test('list validates the device and never leaks another host sessions', async (t) => {
  const { terminal } = createHarness(t)
  const first = await terminal.open('h1', { cwd: '/srv/app' })
  const second = await terminal.open('h2')

  assert.deepEqual(terminal.list('h1').map((row) => row.id), [first.id])
  assert.deepEqual(terminal.list('h2').map((row) => row.id), [second.id])
  assert.equal(terminal.list('h1').length, 1)

  assert.throws(() => terminal.list(), (error) => error.code === 'terminal-offline')
  assert.throws(() => terminal.list('nope'), (error) => error.code === 'terminal-offline')
})

test('titles are `<project> · <device>` when cwd matches a workspace, else `<device> · <dir>`', async (t) => {
  const { terminal } = createHarness(t)
  assert.equal((await terminal.open('h1', { cwd: '/srv/app' })).title, 'Web App · dev-1')
  assert.equal((await terminal.open('h1', { cwd: '/srv/other' })).title, 'dev-1 · other')
  assert.equal((await terminal.open('h1', { cwd: '/' })).title, 'dev-1 · /')
  assert.equal((await terminal.open('h1', { cwd: '~' })).title, 'dev-1 · ~')
  assert.equal((await terminal.open('h1')).title, 'dev-1 · user', 'missing cwd uses host.defaultPath')
  assert.equal((await terminal.open('h1')).cwd, '/home/user')
})

test('open clamps geometry to the PTY bounds and defaults to 80x24', async (t) => {
  const { pool, terminal } = createHarness(t)
  const clamped = await terminal.open('h1', { cols: 0, rows: 9999 })
  assert.equal(clamped.cols, 1)
  assert.equal(clamped.rows, 300)
  assert.equal(pool.calls[0].options.cols, 1)
  assert.equal(pool.calls[0].options.rows, 300)

  const defaults = await terminal.open('h1')
  assert.equal(defaults.cols, 80)
  assert.equal(defaults.rows, 24)
})

test('unknown/missing device is terminal-offline and does not create a session', async (t) => {
  const { terminal } = createHarness(t)
  await assert.rejects(terminal.open('nope'), (error) => error.code === 'terminal-offline')
  await assert.rejects(terminal.open(''), (error) => error.code === 'terminal-offline')
  assert.equal(terminal.size, 0)

  const opened = await terminal.open('h1')
  assert.equal(opened.hostId, undefined, 'open result does not repeat hostId (D.3 shape)')
})

test('output is byte-cursored, base64 chunks are merged and resumable', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  const stream = lastStream(pool)

  stream.emit('data', Buffer.from('hello\r\n'))
  stream.emit('data', Buffer.from('world'))
  const first = await within(terminal.read(opened.id, { cursor: opened.cursor, waitMs: 0 }))
  assert.equal(first.cursor, 12, 'cursor counts produced bytes, not chunks')
  assert.equal(first.state, 'live')
  assert.equal(first.title, 'Web App · dev-1')
  assert.equal(decode(first), 'hello\r\nworld')
  assert.equal(first.data.length, 2, 'one entry per channel data event')

  const second = await within(terminal.read(opened.id, { cursor: first.cursor, waitMs: 0 }))
  assert.equal(second.cursor, 12)
  assert.deepEqual(second.data, [])

  const fromMiddle = await within(terminal.read(opened.id, { cursor: 7, waitMs: 0 }))
  assert.equal(decode(fromMiddle), 'world')
})

test('a cursor inside a chunk returns the remaining bytes only', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)
  stream.emit('data', Buffer.from('abcdefghij'))

  const result = await within(terminal.read(opened.id, { cursor: 3, waitMs: 0 }))
  assert.equal(decode(result), 'defghij')
  assert.equal(result.cursor, 10)

  const again = await within(terminal.read(opened.id, { cursor: result.cursor, waitMs: 0 }))
  assert.deepEqual(again.data, [])
})

test('snapshot serializes the shadow screen as base64 with its byte cursor', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1', { cwd: '/srv/app', cols: 40, rows: 10 })
  const stream = lastStream(pool)
  const output = '$ echo ok\r\nok\r\n'
  stream.emit('data', Buffer.from(output))

  const snap = await within(terminal.snapshot(opened.id))
  assert.equal(snap.cursor, byteLength(output))
  assert.equal(snap.title, 'Web App · dev-1')
  assert.equal(snap.state, 'live')
  const text = decodeBase64(snap.snapshot.base64)
  assert.match(text, /echo ok/u)
  assert.match(text, /ok/u)
  assert.ok(snap.snapshot.base64.length > 0)
  // Serialization is UTF-8 → base64; the round-trip must be exact text.
  assert.equal(Buffer.from(snap.snapshot.base64, 'base64').toString('utf8'), text)
})

test('a read with no output parks until data arrives', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)

  let settled = false
  const pending = terminal.read(opened.id, { cursor: 0, waitMs: 5000 }).finally(() => {
    settled = true
  })
  await delay(20)
  assert.equal(settled, false, 'read must not settle while there is no output')
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 1)

  stream.emit('data', Buffer.from('ping'))
  const result = await within(pending)
  assert.equal(decode(result), 'ping')
  assert.equal(result.cursor, 4)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 0)
})

test('waitMs 0 answers immediately and a timeout returns empty data on the same cursor', async (t) => {
  const { terminal } = createHarness(t)
  const opened = await terminal.open('h1')

  const startedImmediate = Date.now()
  const immediate = await within(terminal.read(opened.id, { cursor: 0, waitMs: 0 }), 500)
  assert.deepEqual(immediate.data, [])
  assert.equal(immediate.cursor, 0)
  assert.ok(Date.now() - startedImmediate < 500)

  const started = Date.now()
  const timedOut = await within(terminal.read(opened.id, { cursor: 0, waitMs: 40 }))
  const elapsed = Date.now() - started
  assert.deepEqual(timedOut.data, [])
  assert.equal(timedOut.state, 'live')
  assert.ok(elapsed >= 25, `expected a ~40 ms wait, got ${elapsed} ms`)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 0, 'the timer must release its waiter')
})

test('the manager caps waitMs at maxWaitMs', async (t) => {
  const { terminal } = createHarness(t, { limits: { maxWaitMs: 40 } })
  const opened = await terminal.open('h1')
  const started = Date.now()
  const result = await within(terminal.read(opened.id, { cursor: 0, waitMs: 999999 }), 2000)
  const elapsed = Date.now() - started
  assert.deepEqual(result.data, [])
  assert.ok(elapsed >= 25 && elapsed < 1000, `maxWaitMs should cap the request, got ${elapsed} ms`)
})

test('a newer read supersedes a parked older read with an empty payload (latest cursor wins)', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)

  const older = terminal.read(opened.id, { cursor: 0, waitMs: 5000 })
  await delay(10)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 1)

  const newer = terminal.read(opened.id, { cursor: 0, waitMs: 5000 })
  const olderResult = await within(older, 500)
  assert.deepEqual(olderResult.data, [], 'the older poll must return empty immediately')
  assert.equal(olderResult.cursor, 0)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 1, 'only the newest poll stays parked')

  stream.emit('data', Buffer.from('fresh'))
  const newerResult = await within(newer, 2000)
  assert.equal(decode(newerResult), 'fresh')
  assert.equal(newerResult.cursor, 5)
})

test('aborting a read releases its waiter and timer immediately', async (t) => {
  const { terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const controller = new AbortController()

  const started = Date.now()
  const pending = terminal.read(opened.id, { cursor: 0, waitMs: 5000, signal: controller.signal })
  await delay(10)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 1)
  controller.abort()
  const result = await within(pending, 500)
  assert.equal(result.aborted, true)
  assert.ok(Date.now() - started < 500)
  assert.equal(terminal.sessions.get(opened.id).waiters.size, 0, 'aborted waiter must be removed')
})

test('the 256 KiB ring drops old bytes and answers a stale cursor with reset + snapshot', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)
  const chunk = Buffer.alloc(64 * 1024, 'a')
  for (let index = 0; index < 6; index += 1) stream.emit('data', chunk)

  // 384 KiB produced; only the newest 256 KiB is retained.
  assert.equal(terminal.list('h1')[0].id, opened.id)
  const reset = await within(terminal.read(opened.id, { cursor: 0, waitMs: 0 }))
  assert.deepEqual(reset.data, [])
  assert.equal(reset.cursor, 6 * 64 * 1024)
  assert.equal(typeof reset.reset, 'object')
  assert.equal(reset.reset.cursor, 6 * 64 * 1024)
  const text = decodeBase64(reset.reset.snapshot)
  assert.ok(typeof text === 'string' && text.length > 0, 'reset must carry a restore snapshot')

  // The retained window is readable from its start...
  const kept = await within(terminal.read(opened.id, { cursor: 2 * 64 * 1024, waitMs: 0 }))
  assert.equal(kept.data.length, 4, 'four 16 KiB pieces fill the 64 KiB read budget')
  assert.equal(Buffer.concat(kept.data.map((entry) => Buffer.from(entry, 'base64'))).length, 64 * 1024)
  assert.equal(kept.cursor, 3 * 64 * 1024)

  // ...and a cursor inside the dropped range is stale again.
  const stale = await within(terminal.read(opened.id, { cursor: 100, waitMs: 0 }))
  assert.equal(stale.cursor, 6 * 64 * 1024)
  assert.ok(stale.reset.snapshot.length > 0)
})

test('a single read returns at most 64 KiB', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)
  stream.emit('data', Buffer.alloc(100 * 1024, 'x'))

  const first = await within(terminal.read(opened.id, { cursor: 0, waitMs: 0 }))
  const firstBytes = Buffer.concat(first.data.map((entry) => Buffer.from(entry, 'base64')))
  assert.equal(firstBytes.length, 64 * 1024)
  assert.equal(first.cursor, 64 * 1024)
  assert.ok(firstBytes.every((byte) => byte === 0x78))

  const second = await within(terminal.read(opened.id, { cursor: first.cursor, waitMs: 0 }))
  const secondBytes = Buffer.concat(second.data.map((entry) => Buffer.from(entry, 'base64')))
  assert.equal(secondBytes.length, 100 * 1024 - 64 * 1024)
  assert.equal(second.cursor, 100 * 1024)
})

test('input is base64-decoded, written upstream and never echoed by the manager', async (t) => {
  const { pool, logs, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)

  terminal.input(opened.id, base64('ls -la\r'))
  assert.equal(Buffer.concat(stream.written).toString('utf8'), 'ls -la\r')

  const snap = await within(terminal.snapshot(opened.id))
  assert.equal(decodeBase64(snap.snapshot.base64), '', 'no local echo may pollute the shadow screen')

  stream.emit('data', Buffer.from('super-secret-output'))
  await within(terminal.snapshot(opened.id))
  for (const entry of logs) {
    assert.doesNotMatch(entry.message, /ls -la|super-secret-output|base64/u, 'terminal payloads must never reach the log')
  }
  assert.ok(logs.some((entry) => /terminal open/u.test(entry.message)), 'lifecycle events are logged')
})

test('oversized input is rejected before it reaches the channel', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)
  const huge = Buffer.alloc(TERMINAL_LIMITS.inputBytes + 1, 0x61).toString('base64')
  assert.throws(() => terminal.input(opened.id, huge), /输入过大/u)
  assert.equal(stream.written.length, 0)
})

test('resize forwards cols/rows to the PTY, resizes the shadow and clamps', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)

  assert.deepEqual(terminal.resize(opened.id, 120, 40), { cols: 120, rows: 40 })
  assert.deepEqual(stream.windowCalls, [[120, 40]])

  assert.deepEqual(terminal.resize(opened.id, 0, 9999), { cols: 1, rows: 300 })
  assert.deepEqual(stream.windowCalls[1], [1, 300])

  const snap = await within(terminal.snapshot(opened.id))
  assert.equal(snap.cursor, 0)
})

test('a closed terminal keeps a readable tombstone, frees the slot and rejects input', async (t) => {
  const { pool, clock, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)
  stream.emit('data', Buffer.from('bye'))

  assert.deepEqual(terminal.close(opened.id), { id: opened.id, state: 'closed' })
  assert.equal(terminal.countFor('h1'), 0, 'a closed session frees its per-device slot')
  assert.equal(stream.closed, true)
  assert.equal(terminal.list('h1')[0].state, 'closed')

  const tombstone = await within(terminal.read(opened.id, { cursor: opened.cursor, waitMs: 0 }))
  assert.equal(tombstone.state, 'closed')
  assert.equal(decode(tombstone), 'bye', 'the last output stays readable while the tombstone exists')

  assert.throws(() => terminal.input(opened.id, base64('x')), (error) => error.code === 'terminal-closed')
  assert.throws(() => terminal.resize(opened.id, 80, 24), (error) => error.code === 'terminal-closed')

  // The snapshot survives for refresh recovery until the 5 min TTL.
  const snap = await within(terminal.snapshot(opened.id))
  assert.equal(snap.state, 'closed')
  clock.time += CLOSED_TTL - 1
  terminal.reapIdle()
  assert.equal(terminal.size, 1)
  clock.time += 1
  terminal.reapIdle()
  assert.equal(terminal.size, 0)

  assert.deepEqual(terminal.close(opened.id), { id: opened.id, state: 'closed' }, 'close is idempotent')
  await assert.rejects(terminal.read(opened.id, { cursor: 0, waitMs: 0 }), (error) => error.code === 'terminal-closed')
})

test('a remote end marks the session dead with its exit code and it still counts toward the limit', async (t) => {
  const { pool, clock, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)
  stream.emit('data', Buffer.from('last line'))
  stream.emit('error', new Error('ssh channel closed'))
  stream.emit('exit', 7, '')
  stream.emit('close')

  assert.equal(terminal.countFor('h1'), 1, 'dead sessions count as live+dead per D.2')
  assert.equal(terminal.list('h1')[0].state, 'dead')
  assert.match(terminal.sessions.get(opened.id).errorText, /ssh channel closed/u)
  const result = await within(terminal.read(opened.id, { cursor: 0, waitMs: 5000 }))
  assert.equal(result.state, 'dead')
  assert.equal(result.exitCode, 7)
  assert.equal(decode(result), 'last line')
  assert.throws(() => terminal.input(opened.id, base64('x')), (error) => error.code === 'terminal-closed')

  // A dead session is kept until the user closes it (or 30 min idle).
  clock.time += TERMINAL_LIMITS.idleMs - 1
  terminal.reapIdle()
  assert.equal(terminal.size, 1)
  clock.time += 1
  terminal.reapIdle()
  assert.equal(terminal.size, 0)

  // Closing dead is immediate and idempotent.
  assert.deepEqual(terminal.close(opened.id), { id: opened.id, state: 'closed' })
})

test('the per-device limit is 8 live+dead terminals and closing one frees it', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = []
  for (let index = 0; index < 8; index += 1) opened.push(await terminal.open('h1', { cwd: `/srv/w${index}` }))
  assert.equal(terminal.countFor('h1'), 8)
  await assert.rejects(terminal.open('h1'), (error) => error.code === 'terminal-limit')
  assert.equal(terminal.size, 8)

  // Another device has its own budget.
  await terminal.open('h2')

  // A dead session still occupies the per-device slot.
  const stream = pool.streams[0]
  stream.emit('exit', 0, '')
  stream.emit('close')
  await assert.rejects(terminal.open('h1'), (error) => error.code === 'terminal-limit')

  // Closing one session (closed tombstones are excluded) frees a slot.
  terminal.close(opened[0].id)
  assert.equal(terminal.countFor('h1'), 7)
  const replacement = await terminal.open('h1', { cwd: '/srv/new' })
  assert.equal(replacement.cwd, '/srv/new')
  assert.equal(terminal.countFor('h1'), 8)
})

test('idle live sessions become closed after 30 min without read/input/resize', async (t) => {
  const { pool, clock, terminal } = createHarness(t)
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  const stream = lastStream(pool)

  clock.time += 15 * 60 * 1000
  await within(terminal.read(opened.id, { cursor: 0, waitMs: 0 })) // active read refreshes
  clock.time += 15 * 60 * 1000
  terminal.reapIdle()
  assert.equal(terminal.list('h1')[0].state, 'live', '30 min since open but 15 min since the last read')

  clock.time += 15 * 60 * 1000
  terminal.reapIdle()
  assert.equal(terminal.list('h1')[0].state, 'closed', '30 min without activity reclaims the session')
  assert.equal(terminal.countFor('h1'), 0, 'a reclaimed session frees its slot')
  assert.equal(stream.closed, true)
  await assert.rejects(terminal.read('term-nope', { cursor: 0, waitMs: 0 }), (error) => error.code === 'terminal-closed')
  const tombstone = await within(terminal.read(opened.id, { cursor: 0, waitMs: 0 }))
  assert.equal(tombstone.state, 'closed')

  clock.time += CLOSED_TTL
  terminal.reapIdle()
  assert.equal(terminal.size, 0, 'closed tombstones are deleted after 5 min')
})

test('open failures map to terminal-offline and leave no session behind', async (t) => {
  const failing = {
    calls: 0,
    async shellPty() {
      this.calls += 1
      const error = new Error('channel refused')
      error.code = 'terminal-offline'
      throw error
    }
  }
  const broken = createHarness(t, { pool: failing })
  await assert.rejects(broken.terminal.open('h1'), (error) => error.code === 'terminal-offline' && /channel refused/u.test(error.message))
  assert.equal(broken.terminal.size, 0)

  const plain = {
    async shellPty() {
      throw new Error('boom')
    }
  }
  const wrapped = createHarness(t, { pool: plain })
  const error = await wrapped.terminal.open('h1').catch((value) => value)
  assert.equal(error.code, 'terminal-offline')
  assert.match(error.message, /终端打开失败.*boom/u)

  const noPool = new TerminalManager({ store: fakeStore(), autoReap: false })
  t.after(() => noPool.dispose())
  await assert.rejects(noPool.open('h1'), (value) => value.code === 'terminal-offline')
})

test('a wrapper that exposes the SSH pool through `ssh` works as the transport', async (t) => {
  const inner = fakePool()
  const wrapper = { ssh: inner }
  const store = fakeStore()
  const terminal = new TerminalManager({ pool: wrapper, store, autoReap: false })
  t.after(() => terminal.dispose())
  const opened = await terminal.open('h1')
  assert.equal(inner.calls.length, 1)
  assert.equal(opened.state, 'live')
})

test('a deleted device ends its sessions on the next access', async (t) => {
  const store = fakeStore()
  const { terminal } = createHarness(t, { store })
  const opened = await terminal.open('h1', { cwd: '/srv/app' })
  store.dropHost('h1')
  await assert.rejects(terminal.read(opened.id, { cursor: 0, waitMs: 0 }), (error) => error.code === 'terminal-closed')
  assert.equal(terminal.size, 0, 'a removed device must not keep its session alive')
})

test('dispose tears everything down and settles pending readers', async (t) => {
  const { pool, terminal } = createHarness(t)
  const opened = await terminal.open('h1')
  const stream = lastStream(pool)
  const pending = terminal.read(opened.id, { cursor: 0, waitMs: 5000 })

  terminal.dispose()
  assert.equal(terminal.size, 0)
  assert.equal(stream.closed, true)
  const result = await within(pending, 500)
  assert.equal(result.state, 'closed')
  assert.deepEqual(result.data, [])
  await assert.rejects(terminal.open('h1'), (error) => error.code === 'terminal-closed')
  await assert.rejects(terminal.read(opened.id, { cursor: 0, waitMs: 0 }), (error) => error.code === 'terminal-closed')
})
