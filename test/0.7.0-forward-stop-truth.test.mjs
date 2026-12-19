// 0.7.0 端口转发停止语义：拿不到监听句柄时不得虚报「已停止」。
//
// 复现窗口：startEntry 已经进入 listenOn()/forwardIn() 的 await，但句柄还没
// 赋给 entry.server/entry.remote；stop 最多等 acquireGraceMs。等满仍未落定
// 时，旧代码会删掉 entry 并返回 state:'stopped'，可迟到 handle 随后才被关闭。
// 新契约：保留 entry（state:'stopping' + stopConfirmed:false），禁止再次启动/
// 自动启动；迟到 handle 仍由所有权检查关闭，关闭完成后才移除 entry、清
// lastActive、变 stopped 并通知界面。1 秒内正常关闭的路径保持原行为。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import { ForwarderPool } from '../lib/forwards.js'
import { createForwardsRoutes } from '../lib/routes/forwards.js'

const LOOPBACK = '127.0.0.1'
const STOPPED_DURING_START = /端口转发在启动过程中被停止/u
const LAST_ACTIVE = '2026-01-01T00:00:00.000Z'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const rule = (id, options = {}) => ({
  id,
  direction: 'remote',
  localPort: 4000,
  remoteHost: LOOPBACK,
  remotePort: 4010,
  autoStart: true,
  lastActive: LAST_ACTIVE,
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

/**
 * Remote-only fake: every forwardIn() returns a handle whose close() can be
 * gated, so the test controls both "no handle yet" and "handle not closed yet".
 */
function remoteSetup(t, { graceMs = 60, rules = [rule('a')] } = {}) {
  const host = { id: 'fake', name: 'fake', forwards: rules }
  const patches = []
  const pool = {
    transport: new EventEmitter(),
    forwardOut() { throw new Error('unexpected connection') },
    client() { return this.transport },
    currentClient() { return this.transport },
    forwardInCalls: 0,
    opening: null,
    closing: null,
    failLastActive: false,
    handles: [],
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
      pool.handles.push(handle)
      return handle
    }
  }
  const store = {
    host: () => host,
    async patchHost(id, patch) {
      if (pool.failLastActive) throw new Error('store unavailable')
      patches.push(patch)
      Object.assign(host, patch)
    }
  }
  const logs = []
  const changed = []
  const manager = new ForwarderPool({
    pool,
    store,
    log: (level, message) => logs.push({ level, message }),
    onChanged: (event) => changed.push(event),
    acquireGraceMs: graceMs
  })
  t.after(() => manager.dispose())
  return { manager, host, pool, store, patches, logs, changed }
}

async function postAction(routes, body) {
  const action = routes.find((item) => item.path.endsWith('/action'))
  const req = Readable.from([Buffer.from(JSON.stringify({ hostId: 'fake', ...body }))])
  req.method = 'POST'
  const res = { setHeader() {}, end(text) { this.data = JSON.parse(text) } }
  await action.handler(req, res)
  return { status: res.statusCode, ...res.data }
}

test('永不落定的远端注册：stop 等满宽限期返回 stopping/stopConfirmed:false，保留 entry 与 lastActive', async (t) => {
  const h = remoteSetup(t, { graceMs: 60 })
  h.pool.opening = Promise.withResolvers()
  h.pool.closing = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  const startOutcome = starting.then(() => null, (error) => error)
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const began = Date.now()
  const row = await h.manager.stop(h.host, h.host.forwards[0])
  assert.ok(Date.now() - began >= 50, 'stop 应先等满 acquireGraceMs')
  assert.equal(row.state, 'stopping')
  assert.equal(row.stopConfirmed, false)
  assert.equal(row.boundPort, null)
  assert.equal(h.manager.runtime.size, 1, '未确认停止必须保留运行记录')
  const listed = h.manager.list(h.host)[0]
  assert.equal(listed.state, 'stopping')
  assert.equal(listed.stopConfirmed, false)
  assert.equal(h.host.forwards[0].lastActive, LAST_ACTIVE, '未确认停止不得清 lastActive')

  // 未确认期间：再次 start / stop / autostart 都不能发起新的监听，也不能删 entry。
  const again = await h.manager.start(h.host, h.host.forwards[0])
  assert.equal(again.state, 'stopping')
  assert.equal(again.stopConfirmed, false)
  const retry = await h.manager.stop(h.host, h.host.forwards[0])
  assert.equal(retry.state, 'stopping')
  assert.equal(retry.stopConfirmed, false)
  assert.equal(h.pool.forwardInCalls, 1, '未确认期间不得再次发起 forwardIn')
  const auto = await h.manager.startAll(h.host, { autoOnly: true })
  assert.equal(auto.length, 0)
  assert.equal(h.pool.forwardInCalls, 1, 'autostart 不得重开尚未确认停止的规则')
  assert.equal(h.manager.runtime.size, 1)

  // 迟到 handle：close() 已开始但未完成时，entry 仍是 stopping，绝不先报 stopped。
  h.pool.opening.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1 && h.pool.handles[0].closed === 1), true)
  await delay(20)
  assert.equal(h.pool.handles[0].closeFinished, false)
  assert.equal(h.manager.runtime.size, 1, '句柄关闭未完成前不得移除 entry')
  assert.equal(h.manager.list(h.host)[0].state, 'stopping')
  assert.equal(h.manager.list(h.host)[0].stopConfirmed, false)
  assert.equal(h.host.forwards[0].lastActive, LAST_ACTIVE, '关闭未完成前不得清 lastActive')

  h.pool.closing.resolve()
  assert.equal(await until(() => h.manager.runtime.size === 0), true)
  const stopped = h.manager.list(h.host)[0]
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.stopConfirmed, undefined, '确认停止后不再带未确认标志')
  assert.equal(h.host.forwards[0].lastActive, '', '确认停止后才清 lastActive')
  assert.equal(h.pool.handles[0].closed, 1, '迟到 handle 只关闭一次')
  const error = await startOutcome
  assert.ok(error instanceof Error)
  assert.match(error.message, STOPPED_DURING_START)
  const last = h.changed.at(-1)
  assert.equal(last.hostId, 'fake')
  assert.equal(last.forwards[0].state, 'stopped', '关闭完成后才通知界面 stopped')

  // 确认停止之后 autostart 也不能自动重开（lastActive 已清）。
  const after = await h.manager.startAll(h.host, { autoOnly: true })
  assert.equal(after.length, 0)
  assert.equal(h.pool.forwardInCalls, 1)
  assert.equal(h.manager.runtime.size, 0)
})

test('stop 重试（并发与串行）返回同一未确认状态，不重复发起也不提前删 entry', async (t) => {
  const h = remoteSetup(t, { graceMs: 50 })
  h.pool.opening = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const [first, second] = await Promise.all([
    h.manager.stop(h.host, h.host.forwards[0]),
    h.manager.stop(h.host, h.host.forwards[0])
  ])
  assert.equal(first.state, 'stopping')
  assert.equal(second.state, 'stopping')
  assert.equal(first.stopConfirmed, false)
  assert.equal(second.stopConfirmed, false)
  const third = await h.manager.stop(h.host, h.host.forwards[0])
  assert.equal(third.state, 'stopping')
  assert.equal(third.stopConfirmed, false)
  assert.equal(h.pool.forwardInCalls, 1)
  assert.equal(h.pool.handles.length, 0)
  assert.equal(h.manager.runtime.size, 1)

  // 清理现场，避免 t.after 的 dispose 留下悬挂定时器。
  h.pool.opening.resolve()
  assert.equal(await until(() => h.manager.runtime.size === 0), true)
})

test('正常路径：宽限期内拿到并关闭句柄，stop 仍返回 stopped 并清空 entry/lastActive', async (t) => {
  const h = remoteSetup(t, { graceMs: 400 })
  h.pool.opening = Promise.withResolvers()
  h.pool.closing = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  const startOutcome = starting.then(() => null, (error) => error)
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  let stopDone = false
  const stopping = h.manager.stop(h.host, h.host.forwards[0]).then((row) => {
    stopDone = true
    return row
  })
  await delay(30)
  assert.equal(stopDone, false, '句柄未落定且宽限期未满时 stop 不得先返回')
  h.pool.opening.resolve()
  assert.equal(await until(() => h.pool.handles.length === 1 && h.pool.handles[0].closed === 1), true)
  await delay(20)
  assert.equal(stopDone, false, 'handle.close() 未完成时 stop 不得先返回')
  h.pool.closing.resolve()
  const row = await stopping
  assert.equal(row.state, 'stopped')
  assert.equal(row.stopConfirmed, undefined)
  assert.equal(row.boundPort, null)
  assert.equal(h.manager.runtime.size, 0)
  assert.equal(h.host.forwards[0].lastActive, '')
  assert.equal(h.pool.handles[0].closeFinished, true)
  assert.equal(h.pool.handles[0].closed, 1)
  assert.ok((await startOutcome) instanceof Error)
  assert.equal(h.changed.at(-1).forwards[0].state, 'stopped')
})

test('迟到的启动失败（reject）也会收尾：entry 移除、stopped、lastActive 清空', async (t) => {
  const h = remoteSetup(t, { graceMs: 50 })
  h.pool.opening = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  const startOutcome = starting.then(() => null, (error) => error)
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const row = await h.manager.stop(h.host, h.host.forwards[0])
  assert.equal(row.state, 'stopping')
  assert.equal(row.stopConfirmed, false)
  assert.equal(h.manager.runtime.size, 1)

  h.pool.opening.reject(new Error('late forwardIn failure'))
  assert.equal(await until(() => h.manager.runtime.size === 0), true)
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
  assert.equal(h.manager.list(h.host)[0].stopConfirmed, undefined)
  assert.equal(h.host.forwards[0].lastActive, '')
  assert.ok((await startOutcome) instanceof Error)
  assert.equal(h.changed.at(-1).forwards[0].state, 'stopped')
})

test('lastActive 清理失败时，已确认的停止也不会被 autostart 重新打开', async (t) => {
  const h = remoteSetup(t, { graceMs: 50 })
  h.pool.opening = Promise.withResolvers()
  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const row = await h.manager.stop(h.host, h.host.forwards[0])
  assert.equal(row.state, 'stopping')
  h.pool.failLastActive = true
  h.pool.opening.resolve()
  assert.equal(await until(() => h.manager.runtime.size === 0), true)
  assert.equal(h.manager.list(h.host)[0].state, 'stopped')
  assert.equal(h.host.forwards[0].lastActive, LAST_ACTIVE, '写入失败时旧标记仍在')
  assert.ok(h.logs.some((entry) => entry.level === 'warn' && /转发运行状态失败/u.test(entry.message)))

  const auto = await h.manager.startAll(h.host, { autoOnly: true })
  assert.equal(auto.length, 0, '旧 lastActive 仍在时，手动停止的规则不得被 autostart 重开')
  assert.equal(h.pool.forwardInCalls, 1)
})

test('路由：stop 返回未确认行；未确认时 remove/update 返回 409 且规则保留，确认后可删除', async (t) => {
  const h = remoteSetup(t, { graceMs: 50 })
  h.pool.opening = Promise.withResolvers()
  const routes = createForwardsRoutes({ forwards: h.manager, store: h.store })
  const starting = h.manager.start(h.host, h.host.forwards[0])
  starting.catch(() => {})
  assert.equal(await until(() => h.pool.forwardInCalls === 1), true)

  const stopped = await postAction(routes, { op: 'stop', id: 'a' })
  assert.equal(stopped.status, 200)
  assert.equal(stopped.forward.state, 'stopping')
  assert.equal(stopped.forward.stopConfirmed, false)
  assert.equal(stopped.forwards[0].state, 'stopping')
  assert.equal(stopped.forwards[0].stopConfirmed, false)

  const removed = await postAction(routes, { op: 'remove', id: 'a' })
  assert.equal(removed.status, 409)
  assert.equal(removed.ok, false)
  assert.match(String(removed.error), /停止/u)
  assert.equal(h.host.forwards.length, 1, '停止未确认时不得删除规则')
  const updated = await postAction(routes, { op: 'update', id: 'a', patch: { ...rule('a'), label: 'changed' } })
  assert.equal(updated.status, 409)
  assert.equal(h.host.forwards[0].label, undefined, '停止未确认时不得改写规则')
  assert.equal(h.pool.forwardInCalls, 1, '停止未确认期间不得再次启动')

  h.pool.opening.resolve()
  assert.equal(await until(() => h.manager.runtime.size === 0), true)
  const after = await postAction(routes, { op: 'remove', id: 'a' })
  assert.equal(after.status, 200)
  assert.equal(after.ok, true)
  assert.equal(h.host.forwards.length, 0, '确认停止后才允许删除规则')
})

test('UI：stopping 且 stopConfirmed:false 显示「停止尚未确认」，期间禁用操作且轮询继续等确认', () => {
  const source = readFileSync(new URL('../lib/client/65-forward-pane.js', import.meta.url), 'utf8')
  const DICT = { zh: {}, en: {} }
  const t = (key, data) => DICT.zh[key].replace(/\{(\w+)\}/gu, (_, name) => data[name])
  const pane = vm.runInNewContext(`${source}\n;({ forwardStateSpec, DICT })`, { DICT, t })

  assert.equal(pane.DICT.zh['forwards.stateStopUnconfirmed'], '停止尚未确认')
  assert.equal(typeof pane.DICT.en['forwards.stateStopUnconfirmed'], 'string')
  assert.equal(pane.forwardStateSpec({ state: 'stopping', stopConfirmed: false }, '').text, '停止尚未确认')
  assert.equal(pane.forwardStateSpec({ state: 'stopping' }, '').text, '停止中')

  // 停止未确认期间：开始/停止按钮、编辑、删除、自动启动都不能再触发。
  assert.match(source, /const unconfirmed = row\?\.stopConfirmed === false/u)
  assert.match(source, /disabled: busy \|\| state === 'stopping'/u)
  assert.match(source, /if \(state === 'stopping'\) return/u)
  assert.match(source, /state === 'starting' \|\| state === 'listening' \|\| state === 'stopping'/u)
})
