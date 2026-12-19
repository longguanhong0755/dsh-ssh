import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import net from 'node:net'
import { ForwarderPool } from '../lib/forwards.js'
import { createForwardsRoutes } from '../lib/routes/forwards.js'

const rule = (id, options = {}) => ({
  id, direction: 'remote', localPort: 4000, remoteHost: '127.0.0.1', remotePort: 4010,
  autoStart: true, lastActive: '2026-01-01T00:00:00.000Z', ...options
})

// No real ports or connections. A gate lets a test stop midway through a bind or close.
function setup(t, rules = [rule('a')]) {
  const host = { id: 'fake', forwards: rules }
  const store = { host: () => host, async patchHost(id, patch) { Object.assign(host, patch) } }
  const handles = []
  const pool = {
    transport: new EventEmitter(),
    forwardOut() { throw new Error('unexpected connection') },
    client() { return this.transport }, currentClient() { return this.transport },
    forwardRegistries: new WeakMap(),
    async forwardIn(owner, address, port, options) {
      const client = this.transport
      const registry = this.forwardRegistries.get(client) || { entries: new Map() }
      this.forwardRegistries.set(client, registry)
      const key = `${address}:${port}`
      const handle = { port, closed: 0, async close() {
        handle.closed++
        registry.entries.delete(key)
        await pool.closing?.promise
      } }
      handles.push(handle)
      await this.opening?.promise
      registry.entries.set(key, options)
      return handle
    }
  }
  const manager = new ForwarderPool({ pool, store })
  const action = createForwardsRoutes({ forwards: manager, store }).find(r => r.path.endsWith('/action'))
  async function post(body) {
    const req = Readable.from([Buffer.from(JSON.stringify({ hostId: host.id, ...body }))])
    req.method = 'POST'
    const res = { setHeader() {}, end(text) { this.data = JSON.parse(text) } }
    await action.handler(req, res)
    return { status: res.statusCode, ...res.data }
  }
  t.after(() => manager.dispose())
  return { manager, host, pool, handles, post }
}

const turn = () => new Promise(resolve => setImmediate(resolve))

test('reconnect during a manual stop cannot reopen or orphan a remote listener', async t => {
  const { manager, host, pool, handles } = setup(t)
  await manager.start(host, host.forwards[0])
  pool.closing = Promise.withResolvers()
  const stop = manager.stop(host, host.forwards[0])
  const restore = manager.startAll(host, { autoOnly: true })
  await turn()
  pool.closing.resolve()
  await Promise.all([stop, restore])
  assert.equal(handles.length, 1)
  assert.equal(handles[0].closed, 1)
  assert.equal(pool.transport.listenerCount('close'), 0)
  assert.equal(host.forwards[0].lastActive, '')
  assert.equal(manager.list(host)[0].state, 'stopped')
})

test('a slow first restore cannot reopen a second rule stopped during the batch', async t => {
  const { manager, host, pool, handles } = setup(t, [rule('a'), rule('b', { remotePort: 4011 })])
  await manager.start(host, host.forwards[1])
  await manager.markDisconnected(host.id)
  pool.opening = Promise.withResolvers()
  const restore = manager.startAll(host, { autoOnly: true })
  await turn()
  await manager.stop(host, host.forwards[1])
  pool.opening.resolve()
  await restore
  assert.deepEqual(handles.map(h => h.port), [4011, 4010])
  assert.equal(manager.list(host)[1].state, 'stopped')
  assert.equal(host.forwards[1].lastActive, '')
})

test('a saved rule stopped before startup loses its restore marker', async t => {
  const { manager, host, handles } = setup(t)
  await manager.stop(host, host.forwards[0])
  await manager.startAll(host, { autoOnly: true })
  assert.equal(host.forwards[0].lastActive, '')
  assert.equal(handles.length, 0)
})

for (const op of ['stop', 'dispose']) {
  test(`a remote bind that finishes after ${op} is released, never reported as restored`, async t => {
    const { manager, host, pool, handles } = setup(t)
    await manager.start(host, host.forwards[0])
    pool.transport = new EventEmitter()
    pool.opening = Promise.withResolvers()
    const restoring = manager.reconcile(host)
    await turn()
    assert.equal(handles.length, 2)
    await manager[op](host, host.forwards[0])
    pool.opening.resolve()
    const result = await restoring
    assert.deepEqual(handles.map(h => h.closed), [1, 1])
    assert.equal(result.restored, 0)
    assert.equal(pool.transport.listenerCount('close'), 0)
    assert.equal(manager.list(host)[0].boundPort, null)
  })
}

test('same-client repair leaves the replacement registered even on the next poll', async t => {
  const { manager, host, pool, handles } = setup(t)
  await manager.start(host, host.forwards[0])
  const { entries } = pool.forwardRegistries.get(pool.transport)
  entries.clear()
  assert.equal((await manager.reconcile(host)).restored, 1)
  assert.equal(entries.size, 1)
  assert.equal((await manager.reconcile(host)).restored, 0)
  assert.equal(handles.length, 2)
})

test('stop during preflight prevents late and duplicate starts, including transport watchers', async t => {
  const { manager, host, pool, handles } = setup(t)
  const gate = Promise.withResolvers()
  manager.clientOf = () => gate.promise
  const pending = Promise.allSettled([manager.start(host, host.forwards[0]), manager.start(host, host.forwards[0])])
  await manager.stop(host, host.forwards[0])
  gate.resolve(pool.transport)
  await pending
  assert.equal(handles.length, 0)
  assert.equal(pool.transport.listenerCount('close'), 0)
  assert.equal(manager.list(host)[0].state, 'stopped')
})

test('local and remote restore only running auto rules, use actual bound port and release on stop', async t => {
  const active = new Set()
  t.mock.method(net, 'createServer', () => Object.assign(new EventEmitter(), {
    listen({ host, port }) {
      assert.equal(host, '127.0.0.1')
      if (port === 4000 || active.has(port)) return this.emit('error', Object.assign(new Error('busy'), { code: 'EADDRINUSE' }))
      this.port = port
      active.add(port)
      this.emit('listening')
    },
    close(done) { active.delete(this.port); done() }
  }))
  const { manager, host, pool, handles } = setup(t, [rule('a'), rule('b', { direction: 'local' }),
    rule('never', { lastActive: '' }), rule('manual', { autoStart: false })])
  await manager.startAll(host, { autoOnly: true })
  await manager.markDisconnected(host.id)
  assert.equal(active.size, 0)
  assert.deepEqual(manager.list(host).map(r => r.state), ['error', 'error', 'stopped', 'stopped'])
  pool.transport = new EventEmitter()
  await Promise.all([manager.startAll(host, { autoOnly: true }), manager.startAll(host, { autoOnly: true })])
  assert.deepEqual(manager.list(host).map(r => r.boundPort), [4010, 39400, null, null])
  assert.equal(handles.length, 2)
  await manager.stopAll(host)
  assert.equal(active.size, 0)
  assert.equal(pool.transport.listenerCount('close'), 0)
})

test('editing only a label or auto flag in the full form does not interrupt traffic', async t => {
  const { manager, host, post, handles } = setup(t)
  await manager.start(host, host.forwards[0])
  const result = await post({ op: 'update', id: 'a', patch: { ...rule('a'), autoStart: false, label: 'demo' } })
  assert.equal(result.status, 200)
  assert.equal(result.forward.autoStart, false)
  assert.equal(handles.length, 1)
  assert.equal(handles[0].closed, 0)
})

test('port conflict preserves requested port and useful reason without leaking paths in row copies', async t => {
  const { manager, post } = setup(t)
  manager.forwardIn = async () => { throw new Error('4010 already in use C:\\Users\\demo\\.ssh\\id_test') }
  const result = await post({ op: 'start', id: 'a' })
  assert.equal(result.status, 400)
  assert.equal(result.forward.errorCode, 'forward-remote-denied')
  assert.equal(result.forward.boundPort, null)
  assert.match(result.forward.error, /4010.*already in use/u)
  assert.doesNotMatch(JSON.stringify(result), /id_test|Users/u)
})

test('pane reports the requested and actual port after recovery and cannot copy a stopped endpoint', () => {
  const source = readFileSync(new URL('../lib/client/65-forward-pane.js', import.meta.url), 'utf8')
  const DICT = { zh: {}, en: {} }
  const t = (key, data) => DICT.zh[key].replace(/\{(\w+)\}/gu, (_, k) => data[k])
  const pane = vm.runInNewContext(`${source}\n;({forwardAccessAddress, forwardStateSpec})`, { DICT, t })
  const local = rule('b', { direction: 'local', state: 'listening', boundPort: 39400 })
  assert.equal(pane.forwardAccessAddress(local), '127.0.0.1:39400')
  assert.equal(pane.forwardAccessAddress({ ...local, state: 'stopped', boundPort: null }), '')
  assert.match(pane.forwardStateSpec(local).text, /4000.*39400/u)
})
