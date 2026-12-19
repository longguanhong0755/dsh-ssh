import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { setImmediate as flush } from 'node:timers/promises'
import { JobManager } from '../lib/jobs.js'

const part = (name) => readFileSync(new URL(`../lib/client/${name}.js`, import.meta.url), 'utf8')
const polling = part('36-job-polling')
const flow = part('40-background-flow')

// Drive actual polling logic with deterministic GET responses, no wall-clock waits.
function client(replies, lang = 'zh') {
  const calls = [], done = [], timers = new Set(), events = new Set(), state = []
  const DICT = { zh: {}, en: {} }
  let cleanup
  const scope = {
    DICT, t: (key, values) => (DICT[lang][key] || key).replace(/\{(\w+)\}/gu, (_, name) => values[name]),
    api: async (method, path) => {
      calls.push([method, path])
      if (method === 'POST') return path.endsWith('runtime-check') ? { runtime: { present: true } } : { jobId: 'j' }
      const next = replies.shift()
      if (next instanceof Error) throw next
      return { job: await next }
    },
    document: { hidden: false, addEventListener: (_, fn) => events.add(fn), removeEventListener: (_, fn) => events.delete(fn) },
    setTimeout: (fn) => { timers.add(fn); return fn }, clearTimeout: (fn) => timers.delete(fn),
    useState: (initial) => { const index = state.push(initial) - 1; return [initial, (value) => { state[index] = value }] },
    useEffect: (start) => { cleanup = start() },
    errorMessage: (error) => error.message, phaseChannelLabel: () => 'ssh', errorActionOf: () => '', errorStageOf: () => ''
  }
  const instance = runInNewContext(`${polling}\n${flow}\n;({ useJob, backgroundFlow })`, scope)
  return {
    ...instance, scope, state, calls, done, timers, events,
    watch() { instance.useJob('j', (job) => { done.push(job) }) },
    stop() { cleanup() },
    async tick() {
      assert.equal(timers.size, 1)
      const [fn] = timers
      timers.delete(fn)
      fn()
      await flush()
    }
  }
}

test('job lookup: a missing record ends automatic queries without claiming the remote task failed', async () => {
  const c = client([new Error('job not found')])
  c.watch()
  await flush()
  assert.equal(c.timers.size, 0)
  assert.equal(c.done[0].state, 'unconfirmed')
  assert.match(c.done[0].error, /不要重复|不要重试/u)
  assert.doesNotMatch(c.done[0].error, /请重新执行/u)
  c.stop()
  assert.equal(c.events.size, 0)
})

test('job lookup: hidden/visible transitions do not overlap GETs or fire completion twice', async () => {
  const pending = Promise.withResolvers()
  const c = client([pending.promise, { state: 'succeeded' }])
  c.watch()
  const [visible] = c.events
  visible()
  assert.equal(c.calls.length, 1)
  pending.resolve({ state: 'succeeded' })
  await flush()
  visible()
  await flush()
  assert.equal(c.calls.length, 1)
  assert.equal(c.done.length, 1)
  c.stop()
  assert.equal(c.timers.size, 0)
})

test('job lookup: transient errors preserve cursor, clear after recovery and never expose raw errors', async () => {
  const c = client([{ state: 'running', lines: ['one'], cursor: 1, incremental: true }, new Error('token=hidden'),
    { state: 'succeeded', lines: ['two'], cursor: 2, incremental: true }], 'en')
  c.watch()
  await flush()
  await c.tick()
  assert.match(c.state[1], /check|query/iu)
  assert.doesNotMatch(c.state[1], /hidden/u)
  await c.tick()
  assert.equal(c.state[1], '')
  assert.equal(c.calls[1][1], '/ssh-remote/jobs?id=j&since=1')
  assert.deepEqual(c.calls[1], c.calls[2])
  assert.deepEqual(Array.from(c.done[0].lines), ['one', 'two'])
  c.stop()
})

test('job lookup: malformed responses and persistent failures stop after bounded retries', async () => {
  const c = client([{}, null, { state: 'invalid' }, new Error('offline')])
  c.watch()
  await flush()
  for (let i = 0; i < 5 && c.timers.size; i++) await c.tick()
  assert.equal(c.timers.size, 0)
  assert.equal(c.done[0].state, 'unconfirmed')
  assert.ok(c.calls.every(([method]) => method === 'GET'))
  c.stop()
})

test('create flow: retry a transient status error without posting the job twice', async () => {
  const c = client([new Error('offline'), { state: 'succeeded', result: { id: 'workspace' } }])
  const run = c.backgroundFlow.startCreate({ host: { id: 'h' }, hostId: 'h' })
  await flush()
  assert.equal(c.backgroundFlow.snapshot.phase, 'running')
  await c.tick()
  await run
  assert.equal(c.backgroundFlow.snapshot.phase, 'done')
  assert.equal(c.backgroundFlow.snapshot.workspace.id, 'workspace')
  assert.equal(c.calls.filter(([, url]) => url.endsWith('/create')).length, 1)
})

test('background flow: the dead errorResult state field is gone while the real job failure path is unchanged', async () => {
  const c = client([{
    state: 'failed',
    error: 'boom',
    errorCode: 'svc-failed',
    errorHint: 'check the device',
    errorResult: { op: 'restart', items: [{ workspaceId: 'w1', name: 'proj', state: 'failed', phase: 'start', error: 'x' }], retryWorkspaceIds: ['w1'] }
  }])
  // Initial state no longer carries the field at all.
  assert.equal(Object.hasOwn(c.backgroundFlow.snapshot, 'errorResult'), false)
  const run = c.backgroundFlow.startCreate({ host: { id: 'h' }, hostId: 'h' })
  await flush()
  await run
  const failed = c.backgroundFlow.snapshot
  assert.equal(failed.phase, 'failed')
  // The failure still reaches the dialog through the real error fields...
  assert.equal(failed.error, 'boom')
  assert.equal(failed.errorCode, 'svc-failed')
  assert.equal(failed.errorHint, 'check the device')
  // ...but the flow state has no dead per-workspace copy: JobModal and
  // ServiceSection read job.errorResult straight from the poller snapshot.
  assert.equal(Object.hasOwn(failed, 'errorResult'), false)
  c.backgroundFlow.reset()
  assert.equal(Object.hasOwn(c.backgroundFlow.snapshot, 'errorResult'), false)
})

test('job snapshots and warning logs redact title, reason, code and workspace markers', async () => {
  const logs = []
  const jobs = new JobManager({ log: (_, text) => logs.push(text) })
  const privateText = 'C:\\Users\\hidden\\file ws-private nativePath anchors/hidden password=hidden'
  const job = jobs.start(privateText, async (append) => {
    append(privateText)
    throw Object.assign(new Error(privateText), { reason: privateText, hint: privateText, code: privateText })
  })
  await flush()
  assert.equal(job.state, 'failed')
  assert.doesNotMatch(JSON.stringify([jobs.snapshot(job), logs]), /hidden|ws-private|nativePath|anchors\//u)
  jobs.dispose()
})
