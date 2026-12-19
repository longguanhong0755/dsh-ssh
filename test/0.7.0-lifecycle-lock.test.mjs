// 0.7.0 lifecycle × forced runtime switch mutual exclusion.
//
// A forced runtime switch (reinstall) snapshots the host's workspaces, stops
// them, rewrites their config and starts them again, or rolls back. Every
// entry that starts/stops/removes/creates a workspace (workspace routes and
// device connect/restart/stop) shares the switch's per-host lock and is
// refused outright while the switch count is non-zero. These tests drive the
// real RemoteManager (real ensureRuntime / withHostLock / counting) and the
// real route modules, replacing only the remote work with gates.
import assert from 'node:assert/strict'
import test from 'node:test'
import { RemoteManager } from '../lib/remote.js'
import { registerWorkspaceRoutes } from '../lib/routes/workspaces.js'
import { registerHostRoutes } from '../lib/routes/hosts.js'

const BUSY = /运行时正在切换，请稍后再试。/u

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeWorld({ serviceState = 'running', running = true } = {}) {
  const world = {
    calls: [],
    events: [],
    saves: 0,
    installs: 0,
    stopGate: null,
    startGate: null,
    saveGate: null,
    bootGate: null,
    installGate: null,
    installGates: null,
    installError: null,
    running: new Set(running ? ['w'] : [])
  }
  const host = {
    id: 'h',
    name: 'fake',
    host: 'fake.example',
    username: 'dev',
    port: 22,
    serviceState,
    stoppedAt: '',
    disconnectedAt: '',
    connState: 'online',
    connCheckedAt: '',
    logs: []
  }
  const workspaces = [{
    id: 'w',
    hostId: 'h',
    name: 'ws',
    remotePath: '/srv/ws',
    desiredState: running ? 'running' : 'stopped',
    dshVersion: '0.6.0'
  }]
  world.host = host
  world.workspaces = workspaces
  const store = {
    settings: { dshVersion: '0.7.0' },
    workspaces,
    host(id) { return id === host.id ? host : null },
    workspace(id) { return workspaces.find((row) => row.id === id) || null },
    appendHostLog(target, level, message) { target.logs.push({ level, message }) },
    async save() {
      world.saves += 1
      // `saveGates` lets one test gate only a later save (the attempt log save
      // now happens before the transaction); an empty/missing entry falls back
      // to the single `saveGate` used by the other tests.
      const gate = world.saveGates && world.saveGates.length ? world.saveGates.shift() : world.saveGate
      if (gate) await gate.promise
    },
    async patchWorkspace(id, patch) {
      const row = workspaces.find((item) => item.id === id)
      if (row) Object.assign(row, patch)
    },
    async removeWorkspace(id) {
      const index = workspaces.findIndex((item) => item.id === id)
      if (index >= 0) workspaces.splice(index, 1)
    }
  }
  world.store = store
  const manager = new RemoteManager({ dshHome: '/tmp/dsh-e2e', pool: {}, store, log: () => {} })
  world.manager = manager

  const runningStatus = () => ({ state: 'running', active: true, subState: 'running', httpStatus: '200' })
  const stoppedStatus = () => ({ state: 'stopped', active: false, subState: 'dead', httpStatus: '000' })
  manager.status = async (_host, workspace) => (world.running.has(workspace.id) ? runningStatus() : stoppedStatus())
  manager.statusUncached = manager.status
  manager.stopWorkspace = async (_host, workspace) => {
    world.calls.push(`stop:${workspace.id}`)
    world.events.push('stop:in')
    if (world.stopGate) await world.stopGate.promise
    world.running.delete(workspace.id)
    workspace.desiredState = 'stopped'
    world.events.push('stop:out')
  }
  manager.startWorkspace = async (_host, workspace) => {
    world.calls.push(`start:${workspace.id}`)
    world.events.push('start:in')
    if (world.startGate) await world.startGate.promise
    world.running.add(workspace.id)
    workspace.desiredState = 'running'
    world.events.push('start:out')
    return runningStatus()
  }
  manager.restartWorkspace = async (_host, workspace) => {
    world.calls.push(`restart:${workspace.id}`)
    world.running.add(workspace.id)
    workspace.desiredState = 'running'
    return runningStatus()
  }
  manager.removeWorkspace = async (_host, workspace) => {
    world.calls.push(`remove:${workspace.id}`)
    world.running.delete(workspace.id)
  }
  // The real create() keeps its idle check + withHostLock; only the remote work
  // behind createNow is replaced.
  manager.createNow = async (_host, input) => {
    world.calls.push(`create:${input.remotePath}`)
    const created = {
      id: 'w-new',
      hostId: 'h',
      name: input.name || 'newname',
      remotePath: input.remotePath,
      desiredState: 'stopped',
      dshVersion: '0.7.0'
    }
    workspaces.push(created)
    world.running.add(created.id)
    return created
  }
  // The force transaction's remote work is replaced by a gate; the real
  // ensureRuntime count/lock path stays in charge.
  manager.installRuntime = async (_host, options) => {
    const index = world.installs
    world.installs += 1
    world.events.push(`install:in:${index}`)
    const gate = world.installGates?.[index] || world.installGate
    if (gate) await gate.promise
    if (world.installError) throw world.installError
    world.events.push(`install:out:${index}`)
    return { dshVersion: options?.version || '0.7.0' }
  }
  return world
}

function mount(world) {
  const routes = new Map()
  const jobs = []
  const bridge = {
    calls: [],
    async bootHostServices(id) {
      bridge.calls.push(`boot:${id}`)
      world.events.push('boot:in')
      if (world.bootGate) await world.bootGate.promise
      world.events.push('boot:out')
    },
    async stopHostServices(id) { bridge.calls.push(`stopHost:${id}`) },
    async cancelWorkspace(id) { bridge.calls.push(`cancel:${id}`) },
    invalidateProfiles(id) { bridge.calls.push(`invalidate:${id}`) }
  }
  const jobsApi = {
    start(title, fn, limits) {
      const job = { id: `job-${jobs.length + 1}`, title, fn, limits }
      jobs.push(job)
      return job
    }
  }
  const ctx = { get: () => null, inject: (_names, callback) => callback({ get: () => null }) }
  const register = (fn) => fn({
    route: (path, handler) => routes.set(path, handler),
    ctx,
    store: world.store,
    pool: {},
    manager: world.manager,
    jobs: jobsApi,
    bridge,
    log: () => {}
  })
  register(registerWorkspaceRoutes)
  register(registerHostRoutes)
  return { routes, jobs, bridge }
}

async function post(harness, path, body) {
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(key, value) { this.headers[String(key).toLowerCase()] = value },
    end(text) {
      this.text = String(text ?? '')
      this.body = this.text ? JSON.parse(this.text) : null
    }
  }
  const req = {
    method: 'POST',
    url: path,
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body ?? {}), 'utf8') }
  }
  await harness.routes.get(path)(req, res)
  return { status: res.statusCode, body: res.body, text: res.text }
}

function runJob(job, append = () => {}) {
  return job.fn(append, { signal: new AbortController().signal })
}

test('force 事务进行中：工作区 stop/start/restart/remove/create 与设备 connect/restart/stop 全部被拒绝，manager 与 relay 一次都没被调用；relayOnly connect 照常', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  world.installGate = deferred()
  const h = mount(world)
  const force = world.manager.ensureRuntime(world.host, { force: true })
  await waitFor(() => world.installs === 1, 'force install start')
  assert.equal(world.manager.isRuntimeSwitching('h'), true)
  assert.equal(world.manager.runtimeSwitching.get('h'), 1)

  const rejected = []
  rejected.push(['workspace stop', await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })])
  rejected.push(['workspace start', await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })])
  rejected.push(['workspace restart', await post(h, '/ssh-remote/workspaces/action', { op: 'restart', id: 'w' })])
  rejected.push(['workspace remove', await post(h, '/ssh-remote/workspaces/action', { op: 'remove', id: 'w' })])
  rejected.push(['workspace create', await post(h, '/ssh-remote/workspaces/create', { hostId: 'h', remotePath: '/srv/new', name: 'new' })])
  // connect 只有在主机服务已停止（或无重试）时才真的启停工作区；此处置为 stopped。
  world.host.serviceState = 'stopped'
  rejected.push(['device connect', await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'connect' })])
  rejected.push(['device restart', await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'restart' })])
  rejected.push(['device stop', await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'stop' })])

  for (const [label, answer] of rejected) {
    assert.equal(answer.status, 400, `${label} 必须被拒绝（400）`)
    assert.equal(answer.body.ok, false, `${label} 必须 ok:false`)
    assert.match(answer.body.error, BUSY, `${label} 必须说明运行时正在切换`)
    assert.equal('jobId' in answer.body, false, `${label} 不能发 jobId`)
    assert.equal('code' in answer.body, false, `${label} 是临时提示，不新增错误码`)
  }
  assert.deepEqual(world.calls, [], '切换期间不能调用任何 manager 启停/移除/创建')
  assert.equal(h.jobs.length, 0, '被拒绝的请求不能起后台 job')
  assert.deepEqual(world.host.logs, [], '被拒绝的设备操作不能写尝试日志')
  assert.equal(world.saves, 0, '被拒绝的设备操作不能落库')
  assert.deepEqual(h.bridge.calls, [], '被拒绝的设备操作不能碰 relay')

  // relayOnly connect（主机服务未停止且无重试）：只重连本机 relay，不碰工作区，切换中仍可用。
  world.host.serviceState = 'running'
  const relay = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'connect' })
  assert.equal(relay.status, 202)
  assert.equal(h.jobs.length, 1)
  const connected = await runJob(h.jobs[0])
  assert.equal(connected.connected, true)
  assert.deepEqual(h.bridge.calls, ['boot:h'])
  assert.deepEqual(world.calls, [])

  world.installGate.resolve()
  await force
  assert.equal(world.manager.isRuntimeSwitching('h'), false)
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)

  // 切换结束后同样的操作恢复正常。
  const stopped = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(stopped.status, 200)
  assert.deepEqual(world.calls, ['stop:w'])
})

test('两个并发 force：计数不提前归零，第二个在第一个结束前不放行生命周期操作，两个事务不重叠', async () => {
  const world = makeWorld()
  world.installGates = [deferred(), deferred()]
  const h = mount(world)
  const first = world.manager.ensureRuntime(world.host, { force: true })
  await waitFor(() => world.installs === 1, 'first install start')
  const second = world.manager.ensureRuntime(world.host, { force: true })
  assert.equal(world.manager.runtimeSwitching.get('h'), 2, '排队的第二个 force 在拿到锁之前就计入切换')
  assert.equal(world.installs, 1, '第二个 force 必须等第一个结束')
  assert.deepEqual(world.events, ['install:in:0'])

  world.installGates[0].resolve()
  await first
  await waitFor(() => world.installs === 2, 'second install start')
  assert.equal(world.manager.runtimeSwitching.get('h'), 1, '第一个 force 结束时不能清掉第二个的计数')
  assert.deepEqual(world.events, ['install:in:0', 'install:out:0', 'install:in:1'])

  const refusedStop = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  const refusedStart = await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })
  assert.equal(refusedStop.status, 400)
  assert.match(refusedStop.body.error, BUSY)
  assert.equal(refusedStart.status, 400)
  assert.match(refusedStart.body.error, BUSY)
  assert.deepEqual(world.calls, [])
  assert.equal(h.jobs.length, 0)

  world.installGates[1].resolve()
  await second
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
  assert.deepEqual(world.events, ['install:in:0', 'install:out:0', 'install:in:1', 'install:out:1'])

  const ok = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(ok.status, 200)
  assert.deepEqual(world.calls, ['stop:w'])
})

test('不在切换时：工作区 stop/start/restart/remove/create 与设备 stop/restart/connect 都按原逻辑执行', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  const h = mount(world)

  assert.equal((await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })).status, 200)
  assert.deepEqual(world.calls, ['stop:w'])

  const start = await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })
  assert.equal(start.status, 202)
  await runJob(h.jobs.at(-1))
  assert.equal(world.calls.at(-1), 'start:w')

  const restart = await post(h, '/ssh-remote/workspaces/action', { op: 'restart', id: 'w' })
  assert.equal(restart.status, 202)
  await runJob(h.jobs.at(-1))
  assert.equal(world.calls.at(-1), 'restart:w')

  const create = await post(h, '/ssh-remote/workspaces/create', { hostId: 'h', remotePath: '/srv/new', name: 'new' })
  assert.equal(create.status, 202)
  await runJob(h.jobs.at(-1))
  assert.ok(world.calls.includes('create:/srv/new'))

  const devStop = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'stop' })
  assert.equal(devStop.status, 202)
  await runJob(h.jobs.at(-1))
  assert.equal(world.host.serviceState, 'stopped')

  const devRestart = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'restart' })
  assert.equal(devRestart.status, 202)
  await runJob(h.jobs.at(-1))
  assert.equal(world.host.serviceState, 'running')

  // 主机服务为 stopped 时 connect 走真正的启停工作区路径（非 relayOnly）。
  world.host.serviceState = 'stopped'
  const devConnect = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'connect' })
  assert.equal(devConnect.status, 202)
  await runJob(h.jobs.at(-1))
  assert.equal(world.host.serviceState, 'running')

  const remove = await post(h, '/ssh-remote/workspaces/action', { op: 'remove', id: 'w' })
  assert.equal(remove.status, 202)
  await runJob(h.jobs.at(-1))
  assert.ok(world.calls.includes('remove:w'))

  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

test('操作先拿到主机锁时 force 等它结束（FIFO），操作不被误拒，无死锁', async () => {
  const world = makeWorld()
  world.startGate = deferred()
  const h = mount(world)
  const accepted = await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })
  assert.equal(accepted.status, 202)
  const run = runJob(h.jobs.at(-1))
  await waitFor(() => world.events.includes('start:in'), 'workspace start in flight')

  const force = world.manager.ensureRuntime(world.host, { force: true })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(world.installs, 0, 'force 必须排在正在执行的操作之后')
  assert.equal(world.manager.isRuntimeSwitching('h'), true, '已排队的 force 已经计入切换')
  // 已排队的 force 也算切换中：之后新的生命周期操作被拒绝。
  const refused = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(refused.status, 400)
  assert.match(refused.body.error, BUSY)

  world.startGate.resolve()
  await run
  await force
  assert.deepEqual(world.events, ['start:in', 'start:out', 'install:in:0', 'install:out:0'])
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)

  // 直接执行的 stop 同样持锁到状态探测结束。
  world.stopGate = deferred()
  const stopping = post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  await waitFor(() => world.events.includes('stop:in'), 'workspace stop in flight')
  const force2 = world.manager.ensureRuntime(world.host, { force: true })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(world.installs, 1, '第二个 force 必须排在直接 stop 之后')
  world.stopGate.resolve()
  assert.equal((await stopping).status, 200)
  await force2
  assert.deepEqual(world.events.slice(-4), ['stop:in', 'stop:out', 'install:in:1', 'install:out:1'])
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

test('reinstall job 从事务到设备状态提交都持有切换计数：提交窗口内新启停仍被拒绝，完成后恢复', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  world.installGate = deferred()
  const h = mount(world)
  const accepted = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(accepted.status, 202)
  const job = h.jobs.at(-1)
  const savesAtRequest = world.saves
  assert.equal(savesAtRequest, 0, 'reinstall 请求阶段不写尝试日志、不落库')
  assert.deepEqual(world.host.logs, [], 'reinstall 请求阶段不写尝试日志')
  const running = job.fn(() => {}, { signal: new AbortController().signal })
  await waitFor(() => world.installs === 1, 'reinstall transaction start')
  assert.equal(world.saves, savesAtRequest + 1, '任务真正开始后才写“正在准备重新安装”的尝试日志')
  assert.ok(world.host.logs.some((row) => String(row.message).includes('正在准备重新安装远端服务')),
    'job 持有切换计数后才落下尝试日志')
  assert.equal(world.manager.runtimeSwitching.get('h'), 2, '路由外层持有 + 内部 force 持有')

  const midSwitch = await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })
  assert.equal(midSwitch.status, 400)
  assert.match(midSwitch.body.error, BUSY)

  // 让事务返回后的设备状态保存停在窗口内：内部 force 计数已释放，路由外层仍持有。
  world.saveGate = deferred()
  world.installGate.resolve()
  await waitFor(() => world.saves === savesAtRequest + 2, 'device-state commit save')
  assert.equal(world.manager.runtimeSwitching.get('h'), 1)
  const duringCommit = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(duringCommit.status, 400)
  assert.match(duringCommit.body.error, BUSY)
  const deviceDuringCommit = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'restart' })
  assert.equal(deviceDuringCommit.status, 400)
  assert.match(deviceDuringCommit.body.error, BUSY)
  assert.deepEqual(world.calls, [], '提交窗口内不能有任何启停/移除')
  assert.equal(h.jobs.length, 1, '提交窗口内被拒绝的设备操作不能起 job')

  world.saveGate.resolve()
  const result = await running
  assert.equal(result.restarted, true)
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)

  const after = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(after.status, 200)
  assert.deepEqual(world.calls, ['stop:w'])
})

test('reinstall 失败路径在失败记录提交前仍拒绝新启停，最终释放计数后恢复', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  world.installError = new Error('switch failed')
  const h = mount(world)
  const accepted = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(accepted.status, 202)
  const job = h.jobs.at(-1)
  const savesAtRequest = world.saves
  // 第一笔 save 是 job 开始时的尝试日志（放行）；只拦住失败记录的提交保存。
  const failureGate = deferred()
  world.saveGates = [null, failureGate]
  const running = job.fn(() => {}, { signal: new AbortController().signal })
  await waitFor(() => world.saves === savesAtRequest + 2, 'failure log commit save')
  assert.equal(world.manager.runtimeSwitching.get('h'), 1, '失败记录的提交仍在切换计数内')
  const duringCommit = await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })
  assert.equal(duringCommit.status, 400)
  assert.match(duringCommit.body.error, BUSY)
  assert.deepEqual(world.calls, [])

  failureGate.resolve()
  await assert.rejects(running, /switch failed/u)
  assert.equal(world.manager.runtimeSwitching.size, 0, '失败后计数必须归零')
  assert.equal(world.manager.hostLocks.size, 0)

  const after = await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })
  assert.equal(after.status, 202)
  await runJob(h.jobs.at(-1))
  assert.deepEqual(world.calls, ['start:w'])
})

test('设备 connect/stop/restart job 与切换互斥：job 先拿锁时 force 等待；切换中非 relayOnly 动作被拒且不落库；relayOnly 仍走原路', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  world.stopGate = deferred()
  const h = mount(world)

  const accepted = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'stop' })
  assert.equal(accepted.status, 202)
  const run = runJob(h.jobs.at(-1))
  await waitFor(() => world.events.includes('stop:in'), 'device stop in flight')

  const force = world.manager.ensureRuntime(world.host, { force: true })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(world.installs, 0, 'force 必须等持有主机锁的设备 job 结束')
  assert.equal(world.manager.isRuntimeSwitching('h'), true)

  world.stopGate.resolve()
  await run
  await force
  assert.deepEqual(world.events, ['stop:in', 'stop:out', 'install:in:0', 'install:out:0'])
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)

  // 切换进行中：非 relayOnly 的设备动作在请求边界被拒绝，不写尝试日志、不落库、不碰 relay、不起 job。
  world.installGate = deferred()
  world.installs = 0
  world.events.length = 0
  const force2 = world.manager.ensureRuntime(world.host, { force: true })
  await waitFor(() => world.installs === 1, 'second switch start')
  const jobsBefore = h.jobs.length
  const bridgeBefore = h.bridge.calls.length
  const savesBefore = world.saves
  const logsBefore = world.host.logs.length
  world.host.serviceState = 'stopped'
  const refusedConnect = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'connect' })
  const refusedRestart = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'restart' })
  const refusedStop = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'stop' })
  for (const answer of [refusedConnect, refusedRestart, refusedStop]) {
    assert.equal(answer.status, 400)
    assert.match(answer.body.error, BUSY)
    assert.equal('jobId' in answer.body, false)
  }
  assert.equal(h.jobs.length, jobsBefore, '被拒绝的设备动作不能起 job')
  assert.equal(h.bridge.calls.length, bridgeBefore, '被拒绝的设备动作不能碰 relay')
  assert.equal(world.saves, savesBefore, '被拒绝的设备动作不能落库')
  assert.equal(world.host.logs.length, logsBefore, '被拒绝的设备动作不能写尝试日志')
  assert.deepEqual(world.calls.filter((call) => call === 'stop:w'), ['stop:w'], '只有先前那个设备 stop job 动过工作区')

  // relayOnly connect（主机服务未停止、无重试）仍走原路：只重连 relay，不碰工作区。
  world.host.serviceState = 'running'
  const relay = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'connect' })
  assert.equal(relay.status, 202)
  const relayResult = await runJob(h.jobs.at(-1))
  assert.equal(relayResult.connected, true)
  assert.equal(h.bridge.calls.at(-1), 'boot:h')
  assert.deepEqual(world.calls, ['stop:w'])

  world.installGate.resolve()
  await force2
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

test('holdRuntimeSwitch 引用计数：嵌套/并行持有只在最后一个结束时清零，异常也释放', async () => {
  const manager = new RemoteManager({ dshHome: '/tmp/dsh-e2e', pool: {}, store: { settings: {}, workspaces: [] }, log: () => {} })
  assert.equal(manager.isRuntimeSwitching('h'), false)
  manager.assertRuntimeIdle('h')

  const gate = deferred()
  const outer = manager.holdRuntimeSwitch('h', async () => {
    manager.beginRuntimeSwitch('h')
    try {
      await gate.promise
    } finally {
      manager.endRuntimeSwitch('h')
    }
  })
  assert.equal(manager.runtimeSwitching.get('h'), 2)
  assert.throws(() => manager.assertRuntimeIdle('h'), BUSY)
  gate.resolve()
  await outer
  assert.equal(manager.isRuntimeSwitching('h'), false)
  assert.equal(manager.runtimeSwitching.size, 0)
  manager.assertRuntimeIdle('h')

  await assert.rejects(manager.holdRuntimeSwitch('h', async () => { throw new Error('boom') }), /boom/u)
  assert.equal(manager.isRuntimeSwitching('h'), false)
  assert.equal(manager.runtimeSwitching.size, 0)

  // 不同主机互不影响。
  manager.beginRuntimeSwitch('other')
  manager.assertRuntimeIdle('h')
  assert.throws(() => manager.assertRuntimeIdle('other'), BUSY)
  manager.endRuntimeSwitch('other')
  assert.equal(manager.runtimeSwitching.size, 0)
})

test('两个并发 reinstall 请求：整个 job（含设备状态提交）串行，第二个事务不在第一个提交期间开始，期间生命周期操作一直被拒', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  world.installGates = [deferred(), deferred()]
  const h = mount(world)
  const firstAnswer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(firstAnswer.status, 202)
  const firstRun = runJob(h.jobs.at(-1))
  await waitFor(() => world.installs === 1, 'first reinstall transaction start')

  const secondAnswer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(secondAnswer.status, 202)
  const secondRun = runJob(h.jobs.at(-1))
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(world.installs, 1, '第二个 reinstall 不能在第一个事务进行中开始')
  assert.equal(world.manager.runtimeSwitching.get('h'), 3, '第一个外层+内层，第二个外层（排队中）')
  const refused = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(refused.status, 400)
  assert.match(refused.body.error, BUSY)

  // 第一个事务返回后停在设备状态提交：第二个 job 仍必须等第一个 job 整个结束。
  const savesBeforeCommit = world.saves
  world.saveGate = deferred()
  world.installGates[0].resolve()
  await waitFor(() => world.saves === savesBeforeCommit + 1, 'first reinstall commit save')
  assert.equal(world.installs, 1, '第一个 job 还在提交设备状态时，第二个事务不能开始')
  assert.equal(world.manager.runtimeSwitching.get('h'), 2, '两个 job 的外层各一个，第一个内层已释放')
  const duringCommit = await post(h, '/ssh-remote/workspaces/action', { op: 'start', id: 'w' })
  assert.equal(duringCommit.status, 400)
  assert.match(duringCommit.body.error, BUSY)

  world.saveGate.resolve()
  await firstRun
  await waitFor(() => world.installs === 2, 'second reinstall transaction start')
  assert.equal(world.manager.runtimeSwitching.get('h'), 2, '第一个 job 结束后只剩第二个的外层+内层')
  const stillRefused = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(stillRefused.status, 400)
  assert.match(stillRefused.body.error, BUSY)
  assert.deepEqual(world.calls, [])

  world.installGates[1].resolve()
  const second = await secondRun
  assert.equal(second.restarted, true)
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
  const ok = await post(h, '/ssh-remote/workspaces/action', { op: 'stop', id: 'w' })
  assert.equal(ok.status, 200)
  assert.deepEqual(world.calls, ['stop:w'])
})
