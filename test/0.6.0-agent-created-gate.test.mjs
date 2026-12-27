import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

// DSH 0.3.0-rc.5's `agent/created` is a serial event: creation awaits every
// listener before releasing queued input into the agent. These regressions pin
// that the plugin's listener stays pending until the store is ready and the
// bridge has finished attaching its agent hooks, so the stock local agent loop
// cannot take the first prompt (and fail with ACCOUNT_SIGN_IN_REQUIRED).
const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'index.js'), 'utf8')
const applySource = source.slice(source.indexOf('function apply(ctx) {'), source.indexOf('\nconst plugin ='))
assert.ok(applySource.startsWith('function apply(ctx) {'))

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function track(promise) {
  const state = { done: false, rejected: false }
  promise.then(() => { state.done = true }, () => { state.rejected = true })
  return state
}

function harness() {
  const load = deferred()
  const h = {
    load,
    logs: [],
    events: [],
    attached: [],
    attachGates: [],
    agents: [],
    timers: new Map(),
    listeners: new Map(),
    teardown: null
  }
  let clock = 0
  let serial = 0
  const store = {
    root: 'fake-root',
    secretStore: {},
    settings: { pluginSync: 'check' },
    hosts: [],
    workspaces: [],
    load: () => load.promise,
    host: () => null,
    async patchHost() {},
    async removeHost() {},
    async save() {},
    async dispose() { h.events.push(['store-dispose']) }
  }
  class Store { constructor() { return store } }
  class AsyncLocalStorage { getStore() { return undefined } run(_store, fn) { return fn() } }
  class Pool { dispose() { h.events.push(['pool-dispose']) } }
  class Manager {
    async syncAllPlugins() { return { available: true, rows: [] } }
    async probeConnection() { return 'connected' }
    async statusMany() { return [] }
    dispose() { h.events.push(['manager-dispose']) }
  }
  class Bridge {
    installLlmRouting() { return true }
    handleAgentCreated(payload) {
      h.attached.push(payload)
      h.events.push(['agent-attach', String(payload?.agent?.id ?? '')])
      const gate = h.attachGates.shift()
      return gate ? gate.promise : Promise.resolve()
    }
    dispose() { h.events.push(['bridge-dispose']) }
  }
  class Service { dispose() { return Promise.resolve() } list() { return [] } }
  const ctx = {
    effect(fn) { h.teardown = fn() },
    on(event, listener) {
      h.listeners.set(event, listener)
      return () => h.events.push([`${event}-listener-dispose`])
    },
    get(service) {
      if (service === 'agents') return { list: () => h.agents }
      return null
    }
  }
  const fakeTimer = (fn, ms) => {
    const handle = { id: ++serial, unref() {} }
    h.timers.set(handle, { due: clock + ms, fn })
    return handle
  }
  const context = {
    resolveDshHome: () => 'fake-home',
    console: { log() {}, warn() {}, error() {} },
    RemoteStore: Store, SSHPool: Pool, TargetPool: Pool, RemoteManager: Manager, JobManager: Service,
    TerminalManager: Service, ForwarderPool: Service, EditorManager: Service, TransferManager: Service,
    SessionBridge: Bridge, createRoutes: () => [], registerTransports: () => () => h.events.push(['routes-dispose']),
    reconcileNativeWorkspaces: async () => ({ available: true, rows: [] }),
    clearLocalPathCache: () => {},
    AsyncLocalStorage,
    createVisibilityPoll: () => ({ start() {}, dispose() {} }),
    readBody: async () => ({}), sendJson() {}, clampPollInterval: () => 5000, errorText: (error) => String(error),
    createPluginLog: () => (level, message) => h.logs.push([level, String(message)]),
    setTimeout: fakeTimer, clearTimeout: (handle) => h.timers.delete(handle),
    mkdir: async () => {}, writeFile: async () => {}, dirname: () => '', join: (...parts) => parts.join('/')
  }
  vm.runInNewContext(`${applySource}\nthis.apply = apply`, context, { filename: 'isolated-lib-index.js' })
  context.apply(ctx)
  h.attach = (payload) => {
    const listener = h.listeners.get('agent/created')
    assert.equal(typeof listener, 'function', 'apply must subscribe to agent/created')
    return listener(payload)
  }
  h.settle = async (rounds = 32) => { for (let i = 0; i < rounds; i++) await Promise.resolve() }
  h.close = async () => {
    const closing = h.teardown()
    await closing
    await h.settle()
    return closing
  }
  return h
}

test('agent/created listener waits for store ready and bridge attach before resolving', async () => {
  const h = harness()
  const payload = { agent: { id: 'agent-new', whenIdle: () => new Promise(() => {}) } }
  const gate = deferred()
  h.attachGates.push(gate)
  const pending = h.attach(payload)
  assert.equal(typeof pending?.then, 'function', 'the listener must return an awaitable promise')
  const state = track(pending)
  await h.settle()
  assert.equal(h.attached.length, 0, 'nothing may attach while the store is still loading')
  assert.equal(state.done, false, 'the listener must not resolve before the store is ready')

  h.load.resolve()
  await h.settle()
  assert.equal(h.attached.length, 1)
  assert.equal(h.attached[0], payload)
  assert.equal(state.done, false, 'the listener must stay pending while bridge attach is in flight')

  gate.resolve()
  await h.settle()
  await pending
  assert.equal(state.done, true)
  assert.equal(state.rejected, false, 'listener must not reject after a successful attach')
  await h.close()
})

test('agent/created listener catches a store load failure without attaching or rejecting', async () => {
  const h = harness()
  const pending = h.attach({ agent: { id: 'agent-new' } })
  const state = track(pending)
  await h.settle()
  assert.equal(state.done, false)

  h.load.reject(new Error('state.json unreadable'))
  await h.settle()
  await pending
  assert.equal(state.rejected, false, 'a failed store load must be caught, not returned to DSH')
  assert.equal(h.attached.length, 0, 'a failed store load must not attach to the bridge')
  const storeFailures = h.logs.filter(([, message]) => message.includes('store load failed'))
  assert.equal(storeFailures.length, 1)
  assert.match(storeFailures[0][1], /state\.json unreadable/u)
  assert.equal(h.logs.filter(([, message]) => message.includes('bridge attach failed')).length, 0, 'the same failure must not be logged twice')
  await h.close()
})

test('agent/created listener catches and logs a bridge attach failure, resolving instead of rejecting', async () => {
  const h = harness()
  const gate = deferred()
  h.attachGates.push(gate)
  const pending = h.attach({ agent: { id: 'agent-new' } })
  const state = track(pending)
  h.load.resolve()
  await h.settle()
  assert.equal(h.attached.length, 1)
  assert.equal(state.done, false)

  gate.reject(new Error('ssh unavailable'))
  await h.settle()
  await pending
  assert.equal(state.rejected, false, 'a failed attach must be caught, not returned to DSH')
  assert.equal(state.done, true)
  const failures = h.logs.filter(([, message]) => message.includes('bridge attach failed'))
  assert.equal(failures.length, 1)
  assert.equal(failures[0][0], 'warn')
  assert.match(failures[0][1], /ssh unavailable/u)
  await h.close()
})

test('startup agents.list scan awaits attach before moving to the next existing agent', async () => {
  const h = harness()
  h.agents.push({ id: 'agent-1' }, { id: 'agent-2' })
  const first = deferred()
  const second = deferred()
  h.attachGates.push(first, second)
  h.load.resolve()
  await h.settle()
  assert.deepEqual(h.attached.map((payload) => payload.agent.id), ['agent-1'], 'the second agent waits for the first attach')

  first.resolve()
  await h.settle()
  assert.deepEqual(h.attached.map((payload) => payload.agent.id), ['agent-1', 'agent-2'])
  second.resolve()
  await h.settle()
  await h.close()
})

test('disposed startup scan and agent/created listener do not attach after close', async () => {
  const beforeReady = harness()
  beforeReady.agents.push({ id: 'agent-1' })
  await beforeReady.close()
  beforeReady.load.resolve()
  await beforeReady.settle()
  assert.equal(beforeReady.attached.length, 0, 'the startup scan must not attach after dispose')

  const duringAttach = harness()
  duringAttach.agents.push({ id: 'agent-1' }, { id: 'agent-2' })
  const gate = deferred()
  duringAttach.attachGates.push(gate)
  duringAttach.load.resolve()
  await duringAttach.settle()
  assert.equal(duringAttach.attached.length, 1)
  await duringAttach.close()
  gate.resolve()
  await duringAttach.settle()
  assert.equal(duringAttach.attached.length, 1, 'the startup scan must stop after dispose')

  const listener = harness()
  const pending = listener.attach({ agent: { id: 'late' } })
  await listener.close()
  listener.load.resolve()
  await listener.settle()
  await pending
  assert.equal(listener.attached.length, 0, 'the listener must not attach after dispose')
})
