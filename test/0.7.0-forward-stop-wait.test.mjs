// 0.7.0 收尾：端口转发 stop 不得早于监听/远端注册真正关闭返回。
//
// 复现窗口：startEntry 已经进入 listenOn()/forwardIn() 的 await，但句柄还没
// 赋给 entry.server/entry.remote；此时 stop 走 release 看不到任何句柄，立刻
// 返回“已停止”，之后晚到的 server/remote 才由 startEntry 的 catch 关闭。
//
// 时序全部用可控闸门固定：本地用真实 loopback TCP（只把 net.Server.listen
// 推迟到闸门放开），远端用注入的 forwardIn/close 闸门。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { ForwarderPool } from '../lib/forwards.js'

const LOOPBACK = '127.0.0.1'
const STOPPED_DURING_START = /端口转发在启动过程中被停止/u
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

async function until(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(5)
  }
  return predicate()
}

/** A real free loopback port (probe then close, like the forwarding range probe). */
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

function setup(t, rules) {
  const host = { id: 'fake', forwards: rules }
  const store = { host: () => host, async patchHost(id, patch) { Object.assign(host, patch) } }
  const handles = []
  const pool = {
    transport: new EventEmitter(),
    forwardOut() { throw new Error('unexpected connection') },
    client() { return this.transport },
    currentClient() { return this.transport },
    async forwardIn(owner, address, port) {
      pool.forwardInCalls += 1
      await pool.opening?.promise
      const handle = {
        port,
        closed: 0,
        closeFinished: false,
        async close() {
          handle.closed += 1
          await pool.closing?.promise
          handle.closeFinished = true
        }
      }
      handles.push(handle)
      return handle
    }
  }
  pool.forwardInCalls = 0
  const manager = new ForwarderPool({ pool, store })
  return { manager, host, pool, handles }
}

test('stop waits for an in-flight local listen; the port is rebindable once stop resolves', async (t) => {
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const { manager, host } = setup(t, [rule('a', { localPort: port })])

  // canBindPort 的探测 server 不带参数、正常监听；真正的转发监听器带连接
  // 回调，把它的 listen() 推迟到闸门放开，模拟“listenOn 还没落定”。
  const gate = Promise.withResolvers()
  let gatedPort = 0
  let listenRequested = null
  const listenStarted = new Promise((resolve) => { listenRequested = resolve })
  t.mock.method(net, 'createServer', (...args) => {
    const server = realCreateServer(...args)
    if (args.length > 0) {
      const realListen = server.listen.bind(server)
      server.listen = (...listenArgs) => {
        gatedPort = Number(listenArgs[0]?.port) || 0
        gate.promise.then(() => realListen(...listenArgs))
        listenRequested()
        return server
      }
    }
    return server
  })
  t.after(() => {
    gate.resolve()
    return manager.dispose()
  })

  const starting = manager.start(host, host.forwards[0])
  starting.catch(() => {})
  await listenStarted

  let stopDone = false
  const stopping = manager.stop(host, host.forwards[0]).then((row) => {
    stopDone = true
    return row
  })
  await delay(40)
  assert.equal(stopDone, false, 'listen() 还没落定时 stop 不得先返回')

  gate.resolve()
  await assert.rejects(starting, STOPPED_DURING_START)
  const row = await stopping
  assert.equal(stopDone, true)
  assert.equal(row.state, 'stopped')
  assert.equal(row.boundPort, null)
  assert.equal(manager.runtime.size, 0, '停止后 runtime 不得残留条目')
  assert.ok(gatedPort > 0, '应已走到真正的转发监听器')

  // stop 完成的那一刻端口必须已经还回来：立刻重新绑定，不做任何轮询等待。
  const rebind = realCreateServer()
  try {
    await new Promise((resolve, reject) => {
      rebind.once('error', reject)
      rebind.listen({ host: LOOPBACK, port: gatedPort }, resolve)
    })
  } finally {
    await new Promise((resolve) => rebind.close(resolve))
  }
})

test('stop waits for an in-flight remote registration and for the late handle.close() to settle', async (t) => {
  const { manager, host, pool, handles } = setup(t, [rule('a', { direction: 'remote' })])
  t.after(() => manager.dispose())
  pool.opening = Promise.withResolvers()
  pool.closing = Promise.withResolvers()

  const starting = manager.start(host, host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => pool.forwardInCalls === 1), true, 'forwardIn 应已发起')

  let stopDone = false
  const stopping = manager.stop(host, host.forwards[0]).then((row) => {
    stopDone = true
    return row
  })
  await delay(40)
  assert.equal(stopDone, false, 'forwardIn 还没落定时 stop 不得先返回')

  pool.opening.resolve()
  assert.equal(await until(() => handles.length === 1), true, 'forwardIn 应已返回 handle')
  assert.equal(handles[0].closed, 1, '晚到的 handle 必须被 close')
  await delay(40)
  assert.equal(handles[0].closeFinished, false)
  assert.equal(stopDone, false, 'handle.close() 还没落定时 stop 不得先返回')

  pool.closing.resolve()
  await assert.rejects(starting, STOPPED_DURING_START)
  const row = await stopping
  assert.equal(handles[0].closeFinished, true, 'stop 返回前必须已 await 完 handle.close()')
  assert.equal(handles[0].closed, 1, '同一 handle 不得被重复关闭')
  assert.equal(row.state, 'stopped')
  assert.equal(row.boundPort, null)
  assert.equal(manager.runtime.size, 0, '停止后 runtime 不得残留条目')
})

test('stopAll waits for an in-flight local listen and releases the rule', async (t) => {
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const { manager, host } = setup(t, [rule('a', { localPort: port })])

  const gate = Promise.withResolvers()
  let gatedPort = 0
  let listenRequested = null
  const listenStarted = new Promise((resolve) => { listenRequested = resolve })
  t.mock.method(net, 'createServer', (...args) => {
    const server = realCreateServer(...args)
    if (args.length > 0) {
      const realListen = server.listen.bind(server)
      server.listen = (...listenArgs) => {
        gatedPort = Number(listenArgs[0]?.port) || 0
        gate.promise.then(() => realListen(...listenArgs))
        listenRequested()
        return server
      }
    }
    return server
  })
  t.after(() => {
    gate.resolve()
    return manager.dispose()
  })

  const starting = manager.start(host, host.forwards[0])
  starting.catch(() => {})
  await listenStarted

  let allDone = false
  const stopping = manager.stopAll(host).then((count) => {
    allDone = true
    return count
  })
  await delay(40)
  assert.equal(allDone, false, 'stopAll 不得在监听关闭前返回')

  gate.resolve()
  await assert.rejects(starting, STOPPED_DURING_START)
  assert.equal(await stopping, 1)
  assert.equal(allDone, true)
  assert.equal(manager.runtime.size, 0, 'stopAll 后 runtime 不得残留条目')
  assert.equal(manager.list(host)[0].state, 'stopped')
  assert.ok(gatedPort > 0, '应已走到真正的转发监听器')

  const rebind = realCreateServer()
  try {
    await new Promise((resolve, reject) => {
      rebind.once('error', reject)
      rebind.listen({ host: LOOPBACK, port: gatedPort }, resolve)
    })
  } finally {
    await new Promise((resolve) => rebind.close(resolve))
  }
})

test('markDisconnected waits for an in-flight remote registration before reporting the drop handled', async (t) => {
  const { manager, host, pool, handles } = setup(t, [rule('a', { direction: 'remote' })])
  t.after(() => manager.dispose())
  pool.opening = Promise.withResolvers()
  pool.closing = Promise.withResolvers()

  const starting = manager.start(host, host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => pool.forwardInCalls === 1), true, 'forwardIn 应已发起')

  let dropDone = false
  const dropping = manager.markDisconnected(host.id).then((count) => {
    dropDone = true
    return count
  })
  await delay(40)
  assert.equal(dropDone, false, 'forwardIn 还没落定时断线处理不得先返回')
  assert.equal(manager.list(host)[0].state, 'error')
  assert.equal(host.forwards[0].lastActive, '2026-01-01T00:00:00.000Z', '断线不是用户停止，不得清 lastActive')

  pool.opening.resolve()
  assert.equal(await until(() => handles.length === 1), true, 'forwardIn 应已返回 handle')
  assert.equal(handles[0].closed, 1, '晚到的 handle 必须被 close')
  await delay(40)
  assert.equal(handles[0].closeFinished, false)
  assert.equal(dropDone, false, 'handle.close() 还没落定时断线处理不得先返回')

  pool.closing.resolve()
  await assert.rejects(starting, STOPPED_DURING_START)
  assert.equal(await dropping, 1)
  assert.equal(handles[0].closeFinished, true, 'markDisconnected 返回前必须已 await 完 handle.close()')
  assert.equal(handles[0].closed, 1, '同一 handle 不得被重复关闭')
  assert.equal(manager.list(host)[0].state, 'error')
  assert.equal(manager.list(host)[0].boundPort, null)
})

test('a stop during preflight is not blocked by the slow SSH connect and opens nothing late', async (t) => {
  const realCreateServer = net.createServer.bind(net)
  const port = await freePort(realCreateServer)
  const { manager, host, pool, handles } = setup(t, [rule('a', { localPort: port })])
  t.after(() => manager.dispose())
  const gate = Promise.withResolvers()
  // preflight 卡在“慢 SSH 连接”上：此时还没有进入取得监听句柄的阶段。
  manager.clientOf = () => gate.promise

  const starting = manager.start(host, host.forwards[0])
  starting.catch(() => {})
  await delay(10)

  let stopDone = false
  const stopping = manager.stop(host, host.forwards[0]).then((row) => {
    stopDone = true
    return row
  })
  await delay(40)
  assert.equal(stopDone, true, 'preflight 阶段的 stop 不应被慢连接卡住')
  const row = await stopping
  assert.equal(row.state, 'stopped')

  gate.resolve(pool.transport)
  await assert.rejects(starting, STOPPED_DURING_START)
  assert.equal(manager.runtime.size, 0)
  assert.equal(handles.length, 0, 'preflight 被停止后不得再注册远端监听')
  // 本地也绝不能晚到地打开监听：端口立即可绑定。
  const rebind = realCreateServer()
  try {
    await new Promise((resolve, reject) => {
      rebind.once('error', reject)
      rebind.listen({ host: LOOPBACK, port }, resolve)
    })
  } finally {
    await new Promise((resolve) => rebind.close(resolve))
  }
})
