// 0.7.0 lifecycle race: a device action's request can pass its initial
// "not switching" check and still meet a runtime switch before its job takes
// the lifecycle lock. That job must fail busy without having written the
// attempt log / connState / retry state, persisted anything, or touched any
// service or the relay.
//
// The jobs API is replaced by a manual queue, so the switch is started
// deterministically in the window between the accepted request and the job.
import assert from 'node:assert/strict'
import test from 'node:test'
import { RemoteManager } from '../lib/remote.js'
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

function makeWorld({ serviceState = 'running', running = true, workspaceIds = ['w'] } = {}) {
  const world = {
    calls: [],
    saves: 0,
    installs: 0,
    installGate: null,
    installGates: null,
    installError: null,
    saveFail: null,
    stopFail: null,
    running: new Set(running ? workspaceIds : [])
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
    connError: '',
    logs: []
  }
  const workspaces = workspaceIds.map((id) => ({
    id,
    hostId: 'h',
    name: id,
    remotePath: `/srv/${id}`,
    desiredState: running ? 'running' : 'stopped',
    dshVersion: '0.6.0'
  }))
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
      if (world.saveFail) throw world.saveFail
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
    if (world.stopFail && world.stopFail(workspace)) throw new Error('refused stop')
    world.running.delete(workspace.id)
    workspace.desiredState = 'stopped'
  }
  manager.startWorkspace = async (_host, workspace) => {
    world.calls.push(`start:${workspace.id}`)
    world.running.add(workspace.id)
    workspace.desiredState = 'running'
    return runningStatus()
  }
  manager.restartWorkspace = async (_host, workspace) => {
    world.calls.push(`restart:${workspace.id}`)
    world.running.add(workspace.id)
    workspace.desiredState = 'running'
    return runningStatus()
  }
  // The force transaction's remote work is replaced by a gate; the real
  // ensureRuntime count/lock path stays in charge.
  manager.installRuntime = async (_host, options) => {
    const index = world.installs
    world.installs += 1
    const gate = world.installGates?.[index] || world.installGate
    if (gate) await gate.promise
    if (world.installError) throw world.installError
    // The real transaction restores the workspaces that were running, so the
    // host service state stays "running" after a successful reinstall.
    return { dshVersion: options?.version || '0.7.0', started: [...world.running] }
  }
  return world
}

function mount(world) {
  const routes = new Map()
  const jobs = []
  const bridge = {
    calls: [],
    async bootHostServices(id) { bridge.calls.push(`boot:${id}`) },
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
  registerHostRoutes({
    route: (path, handler) => routes.set(path, handler),
    ctx,
    store: world.store,
    pool: {},
    manager: world.manager,
    jobs: jobsApi,
    bridge,
    log: () => {}
  })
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

/** Every host field a failed lifecycle attempt must leave untouched. */
function snapshot(host) {
  return JSON.parse(JSON.stringify({
    serviceState: host.serviceState,
    stoppedAt: host.stoppedAt,
    disconnectedAt: host.disconnectedAt,
    connState: host.connState,
    connCheckedAt: host.connCheckedAt,
    connError: host.connError,
    logs: host.logs
  }))
}

for (const op of ['connect', 'restart', 'stop']) {
  test(`${op}：请求通过初检后、job 取得生命周期锁前切换开始 → job busy，host 日志/connState/retries/落库/服务/relay 全未变`, async () => {
    const world = makeWorld({
      serviceState: op === 'connect' ? 'stopped' : 'running',
      running: op !== 'connect'
    })
    const h = mount(world)
    const before = snapshot(world.host)
    const savesBefore = world.saves

    const answer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op })
    assert.equal(answer.status, 202, '请求初检时尚未切换，照常返回 job id')
    assert.equal(typeof answer.body.jobId, 'string')
    assert.equal(h.jobs.length, 1)

    // The old code wrote the attempt log / connState / a save here, before the
    // job ever tried to take the lifecycle lock.
    assert.deepEqual(snapshot(world.host), before, '请求阶段 host 日志与 connState 保持原样')
    assert.equal(world.saves, savesBefore, '请求阶段不落库')
    assert.deepEqual(world.calls, [], '请求阶段不调用工作区服务')
    assert.deepEqual(h.bridge.calls, [], '请求阶段不碰 relay')

    // The switch starts after the request passed its initial check and before
    // the job tries to acquire the lifecycle lock (it takes the count and the
    // host lock first).
    world.installGate = deferred()
    const force = world.manager.ensureRuntime(world.host, { force: true })
    await waitFor(() => world.installs === 1, 'force install start')

    await assert.rejects(runJob(h.jobs.at(-1)), (error) => {
      assert.match(error.message, BUSY)
      return true
    })

    assert.deepEqual(snapshot(world.host), before, 'busy 失败后 host 日志与 connState 原样保留')
    assert.equal(world.saves, savesBefore, 'busy 失败不落库')
    assert.deepEqual(world.calls, [], 'busy 失败不调用 stopWorkspace/startWorkspace/restartWorkspace')
    assert.deepEqual(h.bridge.calls, [], 'busy 失败不调用 stopHostServices/bootHostServices')
    assert.equal(world.manager.runtimeSwitching.get('h'), 1, '切换计数仍是那次切换自己的')
    assert.equal(world.manager.hostLocks.size, 1, '主机锁仍由那次切换持有')

    world.installGate.resolve()
    await force
    assert.equal(world.manager.runtimeSwitching.size, 0)
    assert.equal(world.manager.hostLocks.size, 0)
    assert.deepEqual(snapshot(world.host), before, '切换结束后也没有被这次失败的 job 改写')
  })
}

test('busy 失败不清理待重试状态：重试请求的 job 失败后，原 retryWorkspaceIds 仍可再次重试', async () => {
  const world = makeWorld({ serviceState: 'running', running: true, workspaceIds: ['w1', 'w2'] })
  const h = mount(world)
  world.stopFail = (workspace) => workspace.id === 'w2'

  const first = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'stop' })
  assert.equal(first.status, 202)
  let retryIds
  await assert.rejects(runJob(h.jobs.at(-1)), (error) => {
    retryIds = error.result?.retryWorkspaceIds
    return true
  })
  assert.deepEqual(retryIds, ['w2'], '一次失败留下唯一可重试的工作区')
  world.stopFail = null

  const before = snapshot(world.host)
  const savesBefore = world.saves
  const callsBefore = [...world.calls]
  const bridgeBefore = [...h.bridge.calls]

  // The retry request passes the initial check (not switching yet). It must
  // not delete the retry state or write anything before its job runs.
  const retry = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'stop', retryWorkspaceIds: ['w2'] })
  assert.equal(retry.status, 202)
  assert.deepEqual(snapshot(world.host), before, '重试请求阶段不写 host 状态')
  assert.equal(world.saves, savesBefore, '重试请求阶段不落库')
  assert.deepEqual(world.calls, callsBefore, '重试请求阶段不调用服务')
  assert.deepEqual(h.bridge.calls, bridgeBefore, '重试请求阶段不碰 relay')

  // The switch begins before the retry job takes the lifecycle lock.
  world.installGate = deferred()
  const force = world.manager.ensureRuntime(world.host, { force: true })
  await waitFor(() => world.installs === 1, 'force install start')
  await assert.rejects(runJob(h.jobs.at(-1)), BUSY)

  assert.deepEqual(snapshot(world.host), before, 'busy 失败不改 host 状态')
  assert.equal(world.saves, savesBefore, 'busy 失败不落库')
  assert.deepEqual(world.calls, callsBefore, 'busy 失败不调用服务')
  assert.deepEqual(h.bridge.calls, bridgeBefore, 'busy 失败不碰 relay')

  world.installGate.resolve()
  await force

  // The retry state must have survived: the same ids still pass the scope
  // check and the retry actually runs only the failed workspace. (The old code
  // deleted it at request time, so this second retry would be refused 400.)
  const again = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'stop', retryWorkspaceIds: ['w2'] })
  assert.equal(again.status, 202, 'busy 失败不能删掉待重试状态')
  const result = await runJob(h.jobs.at(-1))
  assert.equal(result.stopped, true)
  assert.deepEqual(world.calls.slice(callsBefore.length), ['stop:w2'], '重试只操作失败的那个工作区')
  assert.equal(world.host.serviceState, 'stopped')
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

test('relay-only connect：切换期间仍被允许，保留请求阶段的尝试写入并只重连 relay（不受本次改动影响）', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  const h = mount(world)
  world.installGate = deferred()
  const force = world.manager.ensureRuntime(world.host, { force: true })
  await waitFor(() => world.installs === 1, 'force install start')
  const savesBefore = world.saves

  const relay = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'connect' })
  assert.equal(relay.status, 202, 'relay-only connect 在切换期间不被拒绝')
  // relay-only 不拿生命周期锁，也不会 busy 失败：它保留原有的请求阶段尝试写入。
  assert.equal(world.saves, savesBefore + 1, 'relay-only 仍在请求阶段落库一次')
  assert.equal(world.host.connState, 'connecting')
  assert.equal(world.host.disconnectedAt, '')
  assert.ok(world.host.logs.some((row) => String(row.message).includes('正在连接设备')))

  const result = await runJob(h.jobs.at(-1))
  assert.equal(result.connected, true)
  assert.deepEqual(h.bridge.calls, ['boot:h'])
  assert.deepEqual(world.calls, [], 'relay-only 不碰任何工作区服务')
  assert.equal(world.manager.runtimeSwitching.get('h'), 1, '切换仍在进行')

  world.installGate.resolve()
  await force
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

test('无竞争时：非 relay-only connect 的尝试状态在 job 内写入并成功启动，请求阶段不写', async () => {
  const world = makeWorld({ serviceState: 'stopped', running: false })
  const h = mount(world)
  const before = snapshot(world.host)

  const answer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'connect' })
  assert.equal(answer.status, 202)
  assert.deepEqual(snapshot(world.host), before, '请求阶段不写 connState/日志')
  assert.equal(world.saves, 0)

  const result = await runJob(h.jobs.at(-1))
  assert.equal(result.connected, true)
  assert.equal(world.host.serviceState, 'running')
  assert.ok(world.host.logs.some((row) => String(row.message).includes('正在启动远端服务')),
    'job 取得锁后才写尝试日志')
  assert.deepEqual(world.calls, ['start:w'])
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

const preparing = (world) => world.host.logs
  .filter((row) => String(row.message).includes('正在准备重新安装远端服务')).length

test('reinstall：“正在准备重新安装”日志只在 job 真正开始（持有切换计数并轮到队列）后写，排队时不写', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  world.installGates = [deferred(), deferred()]
  const h = mount(world)

  const firstAnswer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(firstAnswer.status, 202)
  assert.equal(preparing(world), 0, 'reinstall 请求阶段不写“正在准备”日志')
  assert.equal(world.saves, 0, 'reinstall 请求阶段不落库')

  const firstRun = runJob(h.jobs.at(-1))
  await waitFor(() => world.installs === 1, 'first reinstall transaction start')
  assert.equal(preparing(world), 1, '第一个 job 真正开始后才写准备日志')
  assert.equal(world.manager.runtimeSwitching.get('h'), 2)

  const secondAnswer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(secondAnswer.status, 202)
  assert.equal(preparing(world), 1, '排队的第二个 reinstall 还不能留下准备日志')
  const secondRun = runJob(h.jobs.at(-1))
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(world.installs, 1, '第二个 reinstall 仍在排队')
  assert.equal(preparing(world), 1, '第二个 job 在队列里等待时仍不写日志')
  assert.equal(world.manager.runtimeSwitching.get('h'), 3)

  world.installGates[0].resolve()
  await firstRun
  await waitFor(() => world.installs === 2, 'second reinstall transaction start')
  assert.equal(preparing(world), 2, '轮到第二个 job 后才写它的准备日志')
  world.installGates[1].resolve()
  const second = await secondRun
  assert.equal(second.restarted, true)
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

test('排队中被取消的 reinstall：轮到时先看到 abort，不写“正在准备”日志也不开始事务', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  world.installGates = [deferred(), deferred()]
  const h = mount(world)

  const firstAnswer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(firstAnswer.status, 202)
  const firstRun = runJob(h.jobs.at(-1))
  await waitFor(() => world.installs === 1, 'first reinstall transaction start')
  assert.equal(preparing(world), 1)

  const secondAnswer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(secondAnswer.status, 202)
  const controller = new AbortController()
  const secondRun = h.jobs.at(-1).fn(() => {}, { signal: controller.signal })
  controller.abort()
  assert.equal(preparing(world), 1, '排队中的第二个 reinstall 被取消前也没写日志')

  world.installGates[0].resolve()
  await firstRun
  await assert.rejects(secondRun, (error) => error?.name === 'AbortError')
  assert.equal(world.installs, 1, '被取消的 reinstall 不开始事务')
  assert.equal(preparing(world), 1, '被取消的 reinstall 不写“正在准备”日志')
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})

test('reinstall 的尝试日志落库失败：回滚日志、不开始事务、释放切换计数', async () => {
  const world = makeWorld({ serviceState: 'running', running: true })
  const h = mount(world)
  const answer = await post(h, '/ssh-remote/hosts/action', { id: 'h', op: 'reinstall', version: '0.7.0' })
  assert.equal(answer.status, 202)
  world.saveFail = new Error('disk full')

  await assert.rejects(runJob(h.jobs.at(-1)), /disk full/u)
  assert.equal(world.saves, 1, '只尝试保存了那一笔尝试日志')
  assert.equal(preparing(world), 0, '落库失败时尝试日志回滚，不留在内存里')
  assert.equal(world.installs, 0, '尝试日志没落库就不开始重装事务')
  assert.equal(world.host.serviceState, 'running')
  assert.equal(world.manager.runtimeSwitching.size, 0)
  assert.equal(world.manager.hostLocks.size, 0)
})
