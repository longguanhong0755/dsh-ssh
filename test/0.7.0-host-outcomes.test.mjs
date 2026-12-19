import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHostRoutes } from '../lib/routes/hosts.js'

function device(initial = 'running') {
  const host = { id: 'h', name: 'test', serviceState: initial, serviceLogs: [], stoppedAt: initial === 'stopped' ? 'before' : '' }
  const rows = ['a', 'b', 'other'].map(id => ({ id, hostId: id === 'other' ? 'elsewhere' : 'h', name: id, desiredState: initial }))
  const running = new Set(initial === 'running' ? ['a', 'b'] : [])
  const calls = [], lines = [], probes = []
  const store = {
    host: id => id === 'h' ? host : null, workspaces: rows, settings: {},
    appendHostLog(target, level, message) { target.serviceLogs.push({ level, message }) },
    async save() {}
  }
  const manager = {
    async startWorkspace(_, row) { calls.push(`start ${row.id}`); running.add(row.id); row.desiredState = 'running' },
    async stopWorkspace(_, row) { calls.push(`stop ${row.id}`); running.delete(row.id); row.desiredState = 'stopped' },
    async status(_, row, opts) {
      probes.push([row.id, opts])
      return running.has(row.id) ? { active: true, state: 'running', httpStatus: '200' } : { active: false, state: 'stopped', subState: 'dead' }
    }
  }
  let action, run
  registerHostRoutes({
    route(path, fn) { if (path === '/ssh-remote/hosts/action') action = fn }, store, manager, log() {},
    jobs: { start(_, fn) { run = fn; return { id: 'job' } } },
    bridge: {
      async stopHostServices() { calls.push('stop bridge') },
      async bootHostServices() { calls.push('boot bridge') },
      disconnectHost() { calls.push('disconnect') }
    }
  })
  async function request(op, extra) {
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
    await action({ method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ id: 'h', op, ...extra })) } }, res)
    return res
  }
  async function job(op, extra) {
    const res = await request(op, extra)
    assert.equal(res.statusCode, 202)
    assert.deepEqual(res.body, { ok: true, jobId: 'job' })
    return run(line => lines.push(line))
  }
  return { host, rows, running, calls, lines, probes, manager, store, job, request }
}

for (const op of ['connect', 'restart', 'stop']) {
  test(`${op}: one failed workspace rejects the job and retry leaves successful services alone`, async () => {
    const d = device(op === 'connect' ? 'stopped' : 'running')
    const method = op === 'stop' ? 'stopWorkspace' : 'startWorkspace'
    const action = d.manager[method]
    d.manager[method] = async (host, row) => {
      if (row.id === 'b') {
        row.desiredState = op === 'stop' ? 'stopped' : 'running'
        throw new Error('refused C:\\Users\\demo\\private\\key.pem')
      }
      return action(host, row)
    }
    let result
    await assert.rejects(d.job(op), error => {
      result = error.result
      return true
    })
    assert.equal(d.host.serviceState, 'error')
    assert.deepEqual(result.items.map(item => [item.workspaceId, item.state]), [['a', 'succeeded'], ['b', 'failed']])
    assert.deepEqual(result.retryWorkspaceIds, ['b'])
    assert.equal(result.op, op)
    assert.doesNotMatch(JSON.stringify([result, d.host.serviceLogs, d.lines]), /key\.pem|远端服务已重启|远端服务已停止/u)
    assert.equal(d.rows[1].desiredState, op === 'stop' ? 'running' : 'stopped')
    assert.ok(d.probes.every(([, opts]) => opts.fresh && opts.skipLog))
    d.calls.length = 0
    d.manager[method] = action
    const retry = await d.job(op, { retryWorkspaceIds: result.retryWorkspaceIds })
    assert.equal(retry[{ connect: 'connected', restart: 'restarted', stop: 'stopped' }[op]], true)
    assert.deepEqual(d.calls.filter(call => call !== 'boot bridge'), [op === 'stop' ? 'stop b' : 'start b'])
    assert.equal(d.host.serviceState, op === 'stop' ? 'stopped' : 'running')
  })
}

test('restart: a silent stop failure must not lead to a second start', async () => {
  const d = device()
  const stop = d.manager.stopWorkspace
  d.manager.stopWorkspace = async (host, row) => { if (row.id === 'a') await stop(host, row) }
  await assert.rejects(d.job('restart'), error => error.result.items[1].phase === 'stop')
  assert.equal(d.calls.includes('start b'), false)
  assert.equal(d.host.serviceState, 'error')
})

test('stop: an unreachable probe is unconfirmed even if the command resolved', async () => {
  const d = device()
  d.manager.status = async () => ({ state: 'unreachable', active: false })
  await assert.rejects(d.job('stop'), error => error.result.items.every(item => item.state === 'unconfirmed'))
  assert.equal(d.host.serviceState, 'error')
  assert.equal(d.host.stoppedAt, '')
})

test('disconnect and relay-only connect never stop or start a workspace', async () => {
  const d = device()
  assert.equal((await d.request('disconnect')).statusCode, 200)
  assert.equal((await d.job('connect')).connected, true)
  assert.deepEqual(d.calls, ['disconnect', 'boot bridge'])
  assert.deepEqual(d.probes, [])
})
