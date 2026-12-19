// A reinstall takes its version from the request body, and the runtime layer
// builds a remote install path from it. The route must therefore approve the
// value before it starts a job, stops a service or writes a log line -- and it
// must never echo a rejected value back, because that value is attacker text.
//
// These tests drive the real route with fakes for everything below it, so a
// regression shows up as an observable side effect (a job start, a bridge call,
// a log row, a pool call) rather than only as a missing assertion.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { runtimeMethods } from '../lib/remote/runtime.js'
import { ERROR_CATALOG } from '../lib/errors.js'
import { JobManager } from '../lib/jobs.js'
import { registerHostRoutes } from '../lib/routes/hosts.js'

const here = dirname(fileURLToPath(import.meta.url))

function makeHarness({ version, settings = { dshVersion: '0.6.0-dev.0' }, jobs: injectedJobs = null } = {}) {
  const host = {
    id: 'h-1',
    name: 'buildhost',
    host: 'build.example.com',
    serviceState: 'running',
    stoppedAt: '',
    disconnectedAt: '',
    connState: 'online',
    connCheckedAt: '2026-01-01T00:00:00.000Z',
    runtimeVersion: '0.6.0-dev.0',
    logs: []
  }
  const store = {
    settings,
    workspaces: [
      { id: 'w-1', hostId: 'h-1', name: 'api' },
      { id: 'w-2', hostId: 'h-1', name: 'web' },
      { id: 'w-3', hostId: 'h-other', name: 'not-this-host' }
    ],
    host: (id) => (id === host.id ? host : null),
    appendHostLog(idOrHost, level, message) {
      host.logs.push({ level, message })
    },
    saveCount: 0,
    async save() {
      this.saveCount += 1
    }
  }
  const calls = {
    jobs: [],
    jobsStarted: 0,
    stopHostServices: [],
    invalidateProfiles: [],
    bootHostServices: [],
    stopWorkspace: [],
    startWorkspace: [],
    ensureRuntime: [],
    reinstallRuntime: [],
    pool: 0
  }
  const manager = {
    installing: new Map(),
    assertRuntimeVersion: runtimeMethods.assertRuntimeVersion,
    async stopWorkspace(target, workspace) {
      calls.stopWorkspace.push({ hostId: target.id, workspace: workspace.id })
    },
    async startWorkspace(target, workspace) {
      calls.startWorkspace.push({ hostId: target.id, workspace: workspace.id })
    },
    async ensureRuntime(target, options) {
      calls.ensureRuntime.push({ hostId: target.id, ...options })
      return { ok: true }
    },
    async reinstallRuntime(target, options) {
      calls.reinstallRuntime.push({
        hostId: target.id,
        version: options.version,
        onLog: options.onLog,
        bridge: options.bridge,
        workspaceIds: store.workspaces.filter((row) => row.hostId === target.id).map((row) => row.id)
      })
      return { ok: true, started: ['w-1', 'w-2'], stopped: ['w-1', 'w-2'], keptStopped: [] }
    }
  }
  const bridge = {
    stopHostServices(id) {
      calls.stopHostServices.push(id)
    },
    bootHostServices(id) {
      calls.bootHostServices.push(id)
    },
    invalidateProfiles(id) {
      calls.invalidateProfiles.push(id)
    }
  }
  const jobs = injectedJobs || {
    start(name, fn) {
      calls.jobsStarted += 1
      calls.jobs.push({ name, fn })
      return { id: `job-${calls.jobsStarted}` }
    }
  }
  const pool = {
    async exec() {
      calls.pool += 1
      return { stdout: '' }
    },
    async run() {
      calls.pool += 1
      return { stdout: '' }
    },
    async upload() {
      calls.pool += 1
    },
    async writeFile() {
      calls.pool += 1
    }
  }
  const routes = new Map()
  const common = {
    route: (path, handler) => routes.set(path, handler),
    ctx: {},
    store,
    pool,
    manager,
    jobs,
    bridge,
    log: () => {}
  }
  registerHostRoutes(common)
  return { host, store, manager, bridge, jobs, pool, routes, calls, version, common }
}

async function callRoute(routes, path, { method = 'POST', body = null } = {}) {
  const handler = routes.get(path)
  assert.equal(typeof handler, 'function', `route ${path} must stay registered`)
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value
    },
    end(text) {
      this.text = text
    }
  }
  const req = {
    method,
    url: path,
    async *[Symbol.asyncIterator]() {
      if (body !== null) yield Buffer.from(JSON.stringify(body), 'utf8')
    }
  }
  await handler(req, res)
  let json = null
  try {
    json = JSON.parse(res.text)
  } catch {
    json = null
  }
  return { status: res.statusCode, text: res.text, json }
}

function reinstall(harness, version, extra = {}) {
  const body = { id: harness.host.id, op: 'reinstall', ...extra }
  if (version !== undefined) body.version = version
  return callRoute(harness.routes, '/ssh-remote/hosts/action', { body })
}

function assertNoSideEffects(harness, input) {
  const { calls, store, host } = harness
  assert.equal(calls.jobsStarted, 0, 'a rejected version must not start a job')
  assert.deepEqual(calls.jobs, [], 'no job function is even created')
  assert.deepEqual(calls.stopHostServices, [], 'no bridge service stop')
  assert.deepEqual(calls.stopWorkspace, [], 'no workspace stop')
  assert.deepEqual(calls.startWorkspace, [], 'no workspace start')
  assert.deepEqual(calls.ensureRuntime, [], 'no install attempt')
  assert.deepEqual(calls.reinstallRuntime, [], 'no reinstall transaction')
  assert.deepEqual(calls.invalidateProfiles, [], 'no profile invalidation')
  assert.deepEqual(calls.bootHostServices, [], 'no service boot')
  assert.equal(calls.pool, 0, 'no pool call reaches the remote host')
  assert.deepEqual(host.logs, [], 'no mutable log line is written before the check')
  assert.equal(store.saveCount, 0, 'the store is not saved for a rejected request')
  assert.equal(host.serviceState, 'running', 'the running service is left alone')
  if (input !== undefined) {
    assert.equal(host.logs.some((row) => String(row.message).includes(String(input))), false)
  }
}

test('reinstall rejects traversal and newline versions before any side effect', async () => {
  const invalid = [
    '../../../../tmp/pwn',
    '/etc/passwd',
    '1.2.3\n',
    '1.2.3 ',
    '1.2.3; rm -rf /',
    '1.2.3 --registry https://evil.invalid',
    'v1.2.3',
    '   ',
    42
  ]
  for (const input of invalid) {
    const harness = makeHarness()
    const result = await reinstall(harness, input)
    assert.equal(result.status, 400, `version ${JSON.stringify(input)} must be rejected`)
    assert.equal(result.json?.ok, false)
    assert.equal(result.json?.error, 'dsh 版本格式无效', 'the catalog message, not the input')
    // The guard throws a typed error, so the response must keep it: a client
    // that only received the sentence would lose the retry decision the code
    // carries. This is the same pass-through the /hosts/test catch already does.
    assert.equal(result.json?.code, 'runtime-version-invalid', 'the thrown code survives the catch')
    assert.equal(result.json?.hint, ERROR_CATALOG['runtime-version-invalid'].hint)
    assert.equal(result.json?.retryable, ERROR_CATALOG['runtime-version-invalid'].retryable)
    assert.equal(result.text.includes(String(input)), false, 'the rejected value is never echoed')
    assertNoSideEffects(harness, input)
  }
})

test('an uncoded action failure keeps the old body shape', async () => {
  // Only typed failures may gain `code`; an ordinary error must not start
  // carrying an empty `code` field, which the client would render as a chip.
  const harness = makeHarness()
  const result = await callRoute(harness.routes, '/ssh-remote/hosts/action', { body: { op: 'bogus' } })
  assert.equal(result.status, 400)
  assert.equal(result.json?.ok, false)
  assert.equal(Object.hasOwn(result.json, 'code'), false, 'no empty code is added to an uncoded failure')
  assert.equal(Object.hasOwn(result.json, 'hint'), false)
  assert.equal(Object.hasOwn(result.json, 'retryable'), false)
})

test('reinstall rejects a body version even when the pinned settings version is valid', async () => {
  const harness = makeHarness({ settings: { dshVersion: '0.6.0-beta.1' } })
  const result = await reinstall(harness, '../0.6.0-beta.1')
  assert.equal(result.status, 400)
  assertNoSideEffects(harness, '../0.6.0-beta.1')
})

test('a valid prerelease reinstall reuses one validated version inside the job', async () => {
  const version = '0.6.0-beta.2'
  const harness = makeHarness()
  const result = await reinstall(harness, version)
  assert.equal(result.status, 202)
  assert.equal(result.json?.ok, true)
  assert.equal(result.json?.jobId, 'job-1')
  assert.equal(harness.calls.jobsStarted, 1)
  assert.equal(harness.calls.stopWorkspace.length, 0, 'stops happen inside the job, not while validating')

  const job = harness.calls.jobs[0]
  assert.equal(job.name, `reinstall ${harness.host.name}`)
  await job.fn((text) => harness.host.logs.push({ level: 'job', message: text }))

  // The route hands the whole live part (stops, directory switch, config
  // rewrite, starts) to one manager transaction; it no longer stops the relay
  // or workspaces before it, and it never drives individual stop/start calls.
  assert.equal(harness.calls.reinstallRuntime.length, 1, 'one reinstall transaction')
  assert.equal(harness.calls.reinstallRuntime[0].hostId, 'h-1')
  assert.equal(harness.calls.reinstallRuntime[0].version, version, 'the validated value is reused verbatim')
  assert.deepEqual(harness.calls.reinstallRuntime[0].workspaceIds, ['w-1', 'w-2'], 'only workspaces of this host')
  assert.equal(typeof harness.calls.reinstallRuntime[0].onLog, 'function', 'job output streams through the transaction')
  assert.equal(harness.calls.reinstallRuntime[0].bridge, harness.bridge, 'the transaction gets the bridge for profile invalidation')
  assert.deepEqual(harness.calls.stopHostServices, [], 'the route no longer stops relay services up front')
  assert.deepEqual(harness.calls.stopWorkspace, [], 'the manager transaction owns workspace stops')
  assert.deepEqual(harness.calls.startWorkspace, [], 'the manager transaction owns workspace starts')
  assert.deepEqual(harness.calls.ensureRuntime, [], 'the route does not call install steps directly')
  assert.deepEqual(harness.calls.bootHostServices, ['h-1'], 'the relay reconnects after the transaction')
  assert.deepEqual(harness.calls.invalidateProfiles, ['h-1'], 'the relay profile cache is refreshed')
  assert.equal(harness.calls.pool, 0, 'the route itself makes no remote call')
  assert.equal(harness.host.serviceState, 'running')
  assert.ok(harness.host.logs.some((row) => String(row.message).includes(`dsh ${version} 已重新安装`)), 'the job commits its log line')
})

test('the pinned settings version is validated and reused when the body omits it', async () => {
  const version = '0.6.0-dev.0'
  const harness = makeHarness({ settings: { dshVersion: version } })
  const result = await reinstall(harness, undefined)
  assert.equal(result.status, 202)
  await harness.calls.jobs[0].fn(() => {})
  assert.equal(harness.calls.reinstallRuntime[0].version, version)
})

test('a rolled-back reinstall logs its failure, keeps the old state and reconnects the relay', async () => {
  const harness = makeHarness()
  harness.manager.reinstallRuntime = async () => {
    harness.calls.reinstallRuntime.push({ hostId: harness.host.id, version: harness.version })
    throw new Error('switch failed')
  }
  const result = await reinstall(harness, '0.6.0-beta.2')
  assert.equal(result.status, 202)
  const job = harness.calls.jobs[0]
  await assert.rejects(
    () => job.fn((text) => harness.host.logs.push({ level: 'job', message: text })),
    /switch failed/u
  )
  assert.equal(harness.host.serviceState, 'running', 'the previous service state is not overwritten by a failed reinstall')
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.deepEqual(harness.calls.invalidateProfiles, [], 'a failed switch must not pretend profiles changed')
  assert.deepEqual(harness.calls.bootHostServices, ['h-1'], 'the relay reconnects to the restored old services')
  assert.ok(harness.host.logs.some((row) => row.level === 'error' && String(row.message).includes('重新安装失败')), 'the failure is written to the device log')
})

test('an uncertain reinstall keeps the record and does not reconnect the relay', async () => {
  const harness = makeHarness()
  harness.manager.reinstallRuntime = async (host) => {
    host.runtimeUpgrade = { phase: 'recovery-required', committed: false }
    throw new Error('switch state unknown')
  }
  const result = await reinstall(harness, '0.6.0-beta.2')
  assert.equal(result.status, 202)
  const job = harness.calls.jobs[0]
  await assert.rejects(
    () => job.fn((text) => harness.host.logs.push({ level: 'job', message: text })),
    /switch state unknown/u
  )
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required', 'the unclear record is kept for manual recovery')
  assert.deepEqual(harness.calls.bootHostServices, [], 'an unclear remote state is not booted blindly')
  assert.ok(harness.host.logs.some((row) => row.level === 'error' && String(row.message).includes('重新安装失败')))
})

test('the reinstall job forwards its abort signal to the transaction and cancellation stops the job', async () => {
  const jobs = new JobManager()
  const harness = makeHarness({ jobs })
  let signalSeen = null
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  harness.manager.reinstallRuntime = async (target, options) => {
    harness.calls.reinstallRuntime.push({ hostId: target.id, version: options.version })
    signalSeen = options.signal
    markStarted()
    return await new Promise((resolve, reject) => {
      const fail = () => {
        const error = new Error('reinstall cancelled')
        error.name = 'AbortError'
        reject(error)
      }
      if (options.signal?.aborted) return fail()
      options.signal?.addEventListener('abort', fail, { once: true })
    })
  }
  const result = await reinstall(harness, '0.6.0-beta.2')
  assert.equal(result.status, 202)
  const jobId = result.json?.jobId
  assert.equal(typeof jobId, 'string')
  await started
  assert.ok(signalSeen, 'the route passes the job signal to manager.reinstallRuntime')
  assert.equal(signalSeen.aborted, false)
  const job = jobs.jobs.get(jobId)
  assert.equal(typeof job?.abort, 'function')

  job.abort()
  for (let attempt = 0; attempt < 100 && job.state === 'running'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(signalSeen.aborted, true, 'cancelling the job aborts the transaction signal')
  assert.equal(job.state, 'failed')
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.deepEqual(harness.calls.bootHostServices, ['h-1'], 'the old relay is reconnected after a cancelled transaction')
  assert.ok(harness.host.logs.some((row) => row.level === 'error' && String(row.message).includes('重新安装失败')))
})

test('a reinstall with no running workspaces clears a stale running service state', async () => {
  const version = '0.6.0-beta.2'
  const harness = makeHarness()
  harness.manager.reinstallRuntime = async (target, options) => {
    harness.calls.reinstallRuntime.push({ hostId: target.id, version: options.version })
    options.onLog?.('[ssh-remote:install] 已准备完成')
    return { ok: true, started: [], stopped: [], keptStopped: ['w-1', 'w-2'] }
  }
  const result = await reinstall(harness, version)
  assert.equal(result.status, 202)
  await harness.calls.jobs[0].fn((text) => harness.host.logs.push({ level: 'job', message: text }))

  assert.equal(harness.host.serviceState, 'stopped', 'a stale running flag is not kept when nothing runs')
  assert.ok(harness.host.stoppedAt, 'the stopped timestamp is recorded')
  assert.equal(harness.host.disconnectedAt, '')
  assert.equal(harness.host.connState, 'connecting')
  assert.equal(harness.host.connCheckedAt, '')
  const messages = harness.host.logs.map((row) => String(row.message))
  assert.ok(messages.includes('没有工作区需要恢复运行，远端服务保持停止。'))
  assert.equal(messages.some((message) => message.includes('远端服务已启动')), false)
  assert.ok(messages.some((message) => message.includes(`dsh ${version} 已重新安装`)))
  assert.deepEqual(harness.calls.bootHostServices, ['h-1'], 'the existing reconnect hook still runs once')
})
