// 0.7.0 限制清零：端口转发 stop / dispose 对“取得句柄的底层调用永不落定”
// 必须有确定的完成语义。
//
// 复现窗口：startEntry 已进入 listenOn()/forwardIn() 的 await，句柄还没赋给
// entry；此时 stop 会无限 await startPromise。下面的闸门永不放开，stop 必须在
// 有界时间内返回；之后迟到的 server / remote handle 仍必须被关闭。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { ForwarderPool } from '../lib/forwards.js'

const LOOPBACK = '127.0.0.1'
const STOPPED_DURING_START = /端口转发在启动过程中被停止/u
// Tests use a small grace so the bounded-stop cases stay fast. The default is
// covered by the separate default-bound assertion below.
const SMALL_GRACE = 80
const BOUND_MS = 1500
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const rule = (id, options = {}) => ({
  id,
  direction: 'local',
  localPort: 0,
  remoteHost: LOOPBACK,
  remotePort: 4010,
  autoStart: true,
  lastActive: '2026-01-01T00:00:00.000Z',
  ...options
})

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(5)
  }
  return predicate()
}

/** Await `promise` but give up after `ms`; returns { timedOut, value?, error? }. */
function resolvesWithin(promise, ms) {
  return new Promise((resolvePromise) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolvePromise({ timedOut: true })
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolvePromise({ timedOut: false, value })
      },
      (error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolvePromise({ timedOut: false, error })
      }
    )
  })
}

async function freePort(realCreateServer) {
  const probe = realCreateServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen({ host: LOOPBACK, port: 0 }, resolve)
  })
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function makeRemoteHandle(pool, port) {
  const handle = {
    port,
    closed: 0,
    closeFinished: false,
    async close() {
      handle.closed += 1
      if (pool.closing) await pool.closing.promise
      handle.closeFinished = true
    }
  }
  pool.handles.push(handle)
  return handle
}

function remoteSetup(t, { graceMs = SMALL_GRACE } = {}) {
  const host = { id: 'fake', name: 'fake', forwards: [rule('a', { direction: 'remote' })] }
  const patches = []
  const store = {
    host: () => host,
    async patchHost(id, patch) {
      patches.push(patch)
      Object.assign(host, patch)
    }
  }
  const transport = new EventEmitter()
  const logs = []
  const changed = []
  const handles = []
  const pool = {
    forwardOut() { throw new Error('unexpected connection') },
    client() { return transport },
    currentClient() { return transport },
    forwardInCalls: 0,
    opening: null,
    closing: null,
    handles,
    forwardInImpl: null,
    async forwardIn(owner, address, port) {
      pool.forwardInCalls += 1
      return pool.forwardInImpl(owner, address, port)
    }
  }
  pool.forwardInImpl = async (owner, address, port) => {
    await pool.opening?.promise
    return makeRemoteHandle(pool, port)
  }
  const options = {
    pool,
    store,
    log: (level, message) => logs.push({ level, message }),
    onChanged: (event) => changed.push(event)
  }
  if (graceMs !== null) options.acquireGraceMs = graceMs
  const manager = new ForwarderPool(options)
  return { manager, host, pool, store, patches, logs, changed, handles, transport }
}

function localSetup(t, { graceMs = SMALL_GRACE, rules = [rule('a')] } = {}) {
  const host = { id: 'fake', name: 'fake', forwards: rules }
  const patches = []
  const store = {
    host: () => host,
    async patchHost(id, patch) {
      patches.push(patch)
      Object.assign(host, patch)
    }
  }
  const transport = new EventEmitter()
  const logs = []
  const changed = []
  const pool = {
    forwardOut() { throw new Error('unexpected connection') },
    client() { return transport },
    currentClient() { return transport },
    async forwardIn() { throw new Error('unexpected remote registration') }
  }
  const manager = new ForwarderPool({
    pool,
    store,
    log: (level, message) => logs.push({ level, message }),
    onChanged: (event) => changed.push(event),
    acquireGraceMs: graceMs
  })
  return { manager, host, pool, store, patches, logs, changed, transport }
}

/**
 * Delay the real listen() of every forwarding server (the ones created with a
 * connection callback) until `gate` resolves. Probe servers used by
 * canBindPort() stay real.
 */
function gateForwardingServers(t, gate) {
  const realCreateServer = net.createServer.bind(net)
  const listenRequested = Promise.withResolvers()
  const state = { realCreateServer, listenStarted: listenRequested.promise, servers: [], closeCalls: 0 }
  t.mock.method(net, 'createServer', (...args) => {
    const server = realCreateServer(...args)
    if (args.length > 0) {
      state.servers.push(server)
      const realListen = server.listen.bind(server)
      const realClose = server.close.bind(server)
      server.listen = (...listenArgs) => {
        gate.promise.then(() => realListen(...listenArgs))
        listenRequested.resolve()
        return server
      }
      server.close = (...closeArgs) => {
        state.closeCalls += 1
        return realClose(...closeArgs)
      }
    }
    return server
  })
  return state
}

async function rebindable(realCreateServer, port) {
  const probe = realCreateServer()
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject)
      probe.listen({ host: LOOPBACK, port }, resolve)
    })
    return true
  } catch {
    return false
  } finally {
    await new Promise((resolve) => probe.close(resolve))
  }
}

test('stop 有界返回：本地 listenOn 永不落定；迟到 server 被关闭', async (t) => {
  const gate = Promise.withResolvers()
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const h = localSetup(t, { rules: [rule('a', { localPort: port })] })
  const gated = gateForwardingServers(t, gate)
  t.after(async () => {
    gate.resolve()
    await h.manager.dispose()
  })

  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  await gated.listenStarted

  const outcome = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(outcome.timedOut, false, 'listen() 永不落定时 stop 仍须在有界时间内完成')
  assert.equal(outcome.error, undefined)
  // 0.7.0 stop-truth: the listen() has not settled, so the stop is not confirmed.
  // The entry must stay (as stopping) instead of claiming stopped with no runtime row.
  assert.equal(outcome.value.state, 'stopping')
  assert.equal(outcome.value.stopConfirmed, false)
  assert.equal(outcome.value.boundPort, null)
  assert.equal(h.manager.runtime.size, 1, '未确认停止必须保留运行记录')

  gate.resolve()
  assert.equal(await until(() => gated.closeCalls === 1), true, '迟到 server 必须被关闭')
  assert.equal(await until(() => gated.servers[0].listening === false), true, '迟到 server 不得保持监听')
  await assert.rejects(starting, STOPPED_DURING_START)
  assert.equal(await until(() => h.manager.runtime.size === 0), true, '迟到 server 关闭完成后才移除 entry')
  assert.equal(h.manager.list(h.host)[0].state, 'stopped', '迟到结果不得被报告为 listening')

  assert.equal(await until(() => rebindable(realCreateServer, port)), true, 'stop 后端口应可重新绑定')
})

test('stop 有界返回：远端 forwardIn 永不落定；迟到 handle 被 close', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  h.pool.opening = Promise.withResolvers()

  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true, 'forwardIn 应已发起')

  const outcome = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(outcome.timedOut, false, 'forwardIn() 永不落定时 stop 仍须在有界时间内完成')
  // 0.7.0 stop-truth: forwardIn() is still in flight -> stopping/unconfirmed.
  assert.equal(outcome.value.state, 'stopping')
  assert.equal(outcome.value.stopConfirmed, false)
  assert.equal(outcome.value.boundPort, null)
  assert.equal(h.manager.runtime.size, 1)

  h.pool.opening.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1), true, '迟到 resolve 应返回 handle')
  assert.equal(await until(() => h.pool.handles[0].closed === 1), true, '迟到 handle 必须被 close')
  assert.equal(h.pool.handles[0].closeFinished, true)
  await assert.rejects(starting, STOPPED_DURING_START)
  assert.equal(await until(() => h.manager.runtime.size === 0), true, '迟到 handle 关闭完成后才移除 entry')
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
})

test('stopAll 对永不落定的远端注册同样有界，迟到 handle 仍被 close', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  h.pool.opening = Promise.withResolvers()

  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const outcome = await resolvesWithin(h.manager.stopAll(h.host), BOUND_MS)
  assert.equal(outcome.timedOut, false, 'stopAll 不得无限等待 forwardIn()')
  assert.equal(outcome.value, 1)

  h.pool.opening.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1), true)
  assert.equal(await until(() => h.pool.handles[0].closed === 1), true)
  await assert.rejects(starting, STOPPED_DURING_START)
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
})

test('迟到 reject 不产生未处理 rejection（远端 forwardIn 永不落定后 reject）', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  h.pool.opening = Promise.withResolvers()
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const starting = h.manager.start(h.host, h.host.forwards[0])
  const startSettled = starting.then(() => null, (error) => error)
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const outcome = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(outcome.timedOut, false)

  h.pool.opening.reject(new Error('late forwardIn failure'))
  const error = await startSettled
  assert.ok(error instanceof Error, '启动调用应以 reject 结束')
  await delay(80)
  assert.deepEqual(unhandled, [], '迟到 reject 不得成为未处理 rejection')
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
  assert.equal(h.manager.runtime.size, 0)
})

test('迟到 handle 的关闭错误被吞掉并只记录一次警告', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  const opening = Promise.withResolvers()
  h.pool.opening = opening
  h.pool.forwardInImpl = async (owner, address, port) => {
    await opening.promise
    const handle = {
      port,
      closed: 0,
      async close() {
        handle.closed += 1
        throw new Error('late close failed')
      }
    }
    h.pool.handles.push(handle)
    return handle
  }

  const starting = h.manager.start(h.host, h.host.forwards[0])
  const startSettled = starting.then(() => null, (error) => error)
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)
  const outcome = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(outcome.timedOut, false)

  opening.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1), true)
  assert.equal(await until(() => h.pool.handles[0].closed === 1), true)
  assert.ok((await startSettled) instanceof Error)
  await delay(50)
  const warnings = h.logs.filter((entry) => entry.level === 'warn')
  assert.equal(warnings.length, 1, '迟到 handle 的关闭错误只记录一次警告')
  assert.match(warnings[0].message, /关闭失败/u)
  assert.equal(h.manager.runtime.size, 0)
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
})

test('迟到本机 server 的关闭错误被吞掉并只记录一次警告', async (t) => {
  const gate = Promise.withResolvers()
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const h = localSetup(t, { rules: [rule('a', { localPort: port })] })
  const gated = gateForwardingServers(t, gate)
  t.after(async () => {
    gate.resolve()
    await h.manager.dispose()
  })

  const starting = h.manager.start(h.host, h.host.forwards[0])
  const startSettled = starting.then(() => null, (error) => error)
  await gated.listenStarted
  // Let the server really close, but report an error to the closer.
  const server = gated.servers[0]
  const gatedClose = server.close.bind(server)
  server.close = (callback) => gatedClose((error) => callback(error || new Error('close boom')))

  const outcome = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(outcome.timedOut, false)
  gate.resolve()
  assert.equal(await until(() => server.listening === false), true)
  assert.ok((await startSettled) instanceof Error)
  await delay(50)
  const warnings = h.logs.filter((entry) => entry.level === 'warn')
  assert.equal(warnings.length, 1, '迟到 server 的关闭错误只记录一次警告')
  assert.match(warnings[0].message, /关闭失败/u)
  assert.equal(h.manager.runtime.size, 0)
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
})

test('stop 后本地 listen 迟到 reject 不产生未处理 rejection', async (t) => {
  const gate = Promise.withResolvers()
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const h = localSetup(t, { rules: [rule('a', { localPort: port })] })
  const gated = gateForwardingServers(t, gate)
  t.after(async () => {
    gate.resolve()
    await h.manager.dispose()
  })
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const starting = h.manager.start(h.host, h.host.forwards[0])
  const startSettled = starting.then(() => null, (error) => error)
  await gated.listenStarted
  const outcome = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(outcome.timedOut, false)

  // Occupy the requested port so the delayed listen fails with EADDRINUSE.
  const occupier = realCreateServer()
  await new Promise((resolve, reject) => {
    occupier.once('error', reject)
    occupier.listen({ host: LOOPBACK, port }, resolve)
  })
  t.after(() => new Promise((resolve) => occupier.close(resolve)))

  gate.resolve()
  const error = await startSettled
  assert.ok(error instanceof Error, '启动调用应以 reject 结束')
  await delay(80)
  assert.deepEqual(unhandled, [], '迟到 reject 不得成为未处理 rejection')
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
})

test('stop 后立刻重启：未确认期间 start 只返回 stopping；迟到 handle 关闭确认后才允许重启', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  const firstGate = Promise.withResolvers()
  let call = 0
  h.pool.forwardInImpl = async (owner, address, port) => {
    call += 1
    if (call === 1) {
      await firstGate.promise
      return makeRemoteHandle(h.pool, 5001)
    }
    return makeRemoteHandle(h.pool, 5002)
  }

  const first = h.manager.start(h.host, h.host.forwards[0])
  first.catch(() => {})
  assert.equal(await until(() => call === 1), true)
  const stopped = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(stopped.timedOut, false)
  assert.equal(stopped.value.state, 'stopping')

  // 0.7.0 stop-truth: while the first acquire is unresolved, a second start
  // must not create a new entry or issue another forwardIn.
  const refused = await h.manager.start(h.host, h.host.forwards[0])
  assert.equal(refused.state, 'stopping')
  assert.equal(refused.stopConfirmed, false)
  assert.equal(call, 1, '未确认期间不得再次启动')
  assert.equal(h.pool.handles.length, 0)

  firstGate.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1), true)
  const oldHandle = h.pool.handles.find((handle) => handle.port === 5001)
  assert.ok(oldHandle, '旧启动的迟到 handle 应已返回')
  assert.equal(await until(() => oldHandle.closed === 1), true, '旧 handle 必须被关闭')
  await assert.rejects(first, STOPPED_DURING_START)
  assert.equal(await until(() => h.manager.runtime.size === 0), true, '旧 handle 关闭完成后才移除 entry')
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')

  // 确认停止之后才允许重启；旧启动的迟到结果不得影响新条目。
  const secondRow = await h.manager.start(h.host, h.host.forwards[0])
  assert.equal(secondRow.state, 'listening')
  assert.equal(secondRow.boundPort, 5002)
  assert.equal(call, 2, '确认停止后重启应发起新的 forwardIn')
  const newHandle = h.pool.handles.find((handle) => handle.port === 5002)
  assert.ok(newHandle, '重启应拿到自己的新 handle')

  const row = h.manager.list(h.host)[0]
  assert.equal(row.state, 'listening', '旧启动的迟到结果不得覆盖新条目')
  assert.equal(row.boundPort, 5002)
  assert.equal(newHandle.closed, 0, '旧启动不得关闭新条目的 handle')
  const entry = [...h.manager.runtime.values()][0]
  assert.equal(entry.remote, newHandle)
  assert.equal(entry.boundPort, 5002)
})

test('stop 后立刻重启本地规则：未确认期间不再建监听；迟到 listen 收尾后才允许重启', async (t) => {
  const gate = Promise.withResolvers()
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const h = localSetup(t, { rules: [rule('a', { localPort: port })] })
  const listenStarted = Promise.withResolvers()
  let forwardingServers = 0
  t.mock.method(net, 'createServer', (...args) => {
    const server = realCreateServer(...args)
    if (args.length > 0) {
      forwardingServers += 1
      if (forwardingServers === 1) {
        const realListen = server.listen.bind(server)
        server.listen = (...listenArgs) => {
          gate.promise.then(() => realListen(...listenArgs))
          listenStarted.resolve()
          return server
        }
      }
    }
    return server
  })
  t.after(async () => {
    gate.resolve()
    await h.manager.dispose()
  })

  const first = h.manager.start(h.host, h.host.forwards[0])
  first.catch(() => {})
  await listenStarted.promise
  const stopped = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), BOUND_MS)
  assert.equal(stopped.timedOut, false)
  assert.equal(stopped.value.state, 'stopping')

  // 0.7.0 stop-truth: no second listener while the first listen() is unresolved.
  const refused = await h.manager.start(h.host, h.host.forwards[0])
  assert.equal(refused.state, 'stopping')
  assert.equal(refused.stopConfirmed, false)
  assert.equal(forwardingServers, 1, '未确认期间不得创建第二个监听')

  gate.resolve()
  const firstError = await first.then(() => null, (error) => error)
  assert.ok(firstError instanceof Error, '旧启动应以失败结束')
  assert.equal(await until(() => h.manager.runtime.size === 0), true, '迟到 listen 关闭完成后才移除 entry')
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')

  // 确认停止之后才允许重启；旧 listen 的迟到结果不得破坏新监听。
  const secondRow = await h.manager.start(h.host, h.host.forwards[0])
  assert.equal(secondRow.state, 'listening')
  assert.equal(secondRow.boundPort, port)
  await delay(80)
  const row = h.manager.list(h.host)[0]
  assert.equal(row.state, 'listening', '旧启动的迟到失败不得覆盖新条目')
  assert.equal(row.boundPort, port)
  assert.equal(h.manager.isRunning(h.host.id, 'a'), true)
  assert.equal(await rebindable(realCreateServer, port), false, '新监听仍应占着端口')
})

test('stop 的等待有默认上限（不依赖调用方传参）', async (t) => {
  const h = remoteSetup(t, { graceMs: null })
  t.after(() => h.manager.dispose())
  h.pool.opening = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const startedAt = Date.now()
  const outcome = await resolvesWithin(h.manager.stop(h.host, h.host.forwards[0]), 5000)
  assert.equal(outcome.timedOut, false, '默认配置下 stop 也必须有界')
  assert.ok(Date.now() - startedAt < 5000)
  // 0.7.0 stop-truth: the default grace bounds the *wait*, not the truth. With
  // forwardIn() still unresolved the entry stays as stopping/unconfirmed.
  assert.equal(outcome.value.state, 'stopping')
  assert.equal(outcome.value.stopConfirmed, false)
  assert.equal(h.manager.runtime.size, 1)

  h.pool.opening.resolve()
  assert.equal(await until(() => h.manager.runtime.size === 0), true)
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
})

test('dispose 正在 acquiring：不等待底层落定，迟到 server 被兜底关闭，之后不写 store/notify', async (t) => {
  const gate = Promise.withResolvers()
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const h = localSetup(t, { rules: [rule('a', { localPort: port })] })
  const gated = gateForwardingServers(t, gate)
  t.after(async () => {
    gate.resolve()
    await h.manager.dispose()
  })

  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  await gated.listenStarted
  const patchesBefore = h.patches.length
  const changedBefore = h.changed.length

  const disposed = await resolvesWithin(h.manager.dispose(), 400)
  assert.equal(disposed.timedOut, false, 'dispose 不得等待永不落定的 listen()')
  assert.equal(h.manager.runtime.size, 0)

  gate.resolve()
  assert.equal(await until(() => gated.closeCalls === 1), true, '迟到 server 必须被关闭')
  assert.equal(await until(() => gated.servers[0].listening === false), true)
  await assert.rejects(starting, STOPPED_DURING_START)
  await delay(60)
  assert.equal(h.patches.length, patchesBefore, 'dispose 之后不得再写 store')
  assert.equal(h.changed.length, changedBefore, 'dispose 之后不得再 notify')
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
})

test('dispose 正在 acquiring：迟到远端 handle 被 close，之后不写 store/notify', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  h.pool.opening = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)
  const patchesBefore = h.patches.length
  const changedBefore = h.changed.length

  const disposed = await resolvesWithin(h.manager.dispose(), 400)
  assert.equal(disposed.timedOut, false, 'dispose 不得等待永不落定的 forwardIn()')
  assert.equal(h.manager.runtime.size, 0)

  h.pool.opening.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1), true)
  assert.equal(await until(() => h.pool.handles[0].closed === 1), true, 'dispose 后迟到的 handle 仍须被 close')
  assert.equal(h.pool.handles[0].closeFinished, true)
  await assert.rejects(starting, STOPPED_DURING_START)
  await delay(60)
  assert.equal(h.patches.length, patchesBefore, 'dispose 之后不得再写 store')
  assert.equal(h.changed.length, changedBefore, 'dispose 之后不得再 notify')
})

test('dispose 立即清理已经持有的句柄', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  const row = await h.manager.start(h.host, h.host.forwards[0])
  assert.equal(row.state, 'listening')
  assert.equal(h.pool.handles.length, 1)

  await h.manager.dispose()
  assert.equal(h.pool.handles[0].closed, 1)
  assert.equal(h.pool.handles[0].closeFinished, true)
  assert.equal(h.manager.runtime.size, 0)
})

test('markDisconnected 对永不落定的远端注册同样有界，迟到 handle 仍被 close', async (t) => {
  const h = remoteSetup(t)
  t.after(() => h.manager.dispose())
  h.pool.opening = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const outcome = await resolvesWithin(h.manager.markDisconnected(h.host.id), BOUND_MS)
  assert.equal(outcome.timedOut, false, '断线处理不得无限等待 forwardIn()')
  assert.equal(outcome.value, 1)
  assert.equal(h.manager.list(h.host)[0].state, 'error')
  assert.equal(h.host.forwards[0].lastActive, '2026-01-01T00:00:00.000Z', '断线不是用户停止，不得清 lastActive')

  h.pool.opening.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1), true)
  assert.equal(await until(() => h.pool.handles[0].closed === 1), true)
  await assert.rejects(starting, STOPPED_DURING_START)
  assert.equal(h.manager.list(h.host)[0].state, 'error')
  assert.equal(h.manager.list(h.host)[0].boundPort, null)
})
