// 0.6.0 W8-A3: the regression lock for the virtual test harness.
//
// Two bases were written and smoke-tested by hand; this file makes that smoke
// repeatable so the "test inside a fully virtual environment" workflow cannot
// silently rot:
//
//   scripts/sandbox-env.mjs   env isolation: DSH_HOME/HOME/USERPROFILE + homedir()
//                             point into <tmp>/dsh-ssh-sandbox-*; assertIsolated()
//                             is fail-closed; the real ~/.dsh is only read for a
//                             before/after snapshot (group A).
//   scripts/sandbox-host.mjs  a fake DSH host: real loopback http carrier,
//                             in-process connection carrier, ctx.get/inject/
//                             effect/on, 404/405/500, reverse dispose (group B).
//
// Group C is the point of the whole exercise: the *real* plugin apply() runs
// inside a sandbox env, on the fake host, with every route served over
// 127.0.0.1 and no machine, no real DSH install, no real ~/.dsh write. Group D
// locks the degradation paths (missing carrier services, a throwing handler, an
// unresolved injection) so "only degrades, never throws" is enforced.
//
// Red lines this file itself observes: every test creates and disposes its own
// sandbox (no sharing across tests) and restores the env in a finally; nothing
// here reads/writes the real ~/.dsh except the read-only snapshot comparison;
// no outbound connection other than loopback; no real ssh/DSH binary.
//
// Run: node --test --test-reporter=tap test/0.6.0-sandbox-harness.test.mjs

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  TMP_ROOT_PREFIX,
  assertIsolated,
  createSandbox,
  installEnv,
  snapshotRealState,
  verifyRealStateUnchanged
} from '../scripts/sandbox-env.mjs'
import { createFakeHost } from '../scripts/sandbox-host.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const ENV_KEYS = ['DSH_HOME', 'HOME', 'USERPROFILE']

// ---------------------------------------------------------------------------
// 工具：路径形态 / env 快照 / 控制台捕获 / 沙箱与宿主生命周期
// ---------------------------------------------------------------------------

/** 同一路径的字面形态与 realpath 形态（Windows 临时目录是 8.3 短名）。 */
function pathForms(target) {
  const forms = new Set([resolve(target)])
  try {
    forms.add(resolve(realpathSync.native(target)))
  } catch {
    // 不存在的路径只比字面形态：判据因此更严格，不会更松。
  }
  return [...forms]
}

function insideAny(parent, child) {
  const base = resolve(parent)
  for (const form of pathForms(child)) {
    for (const parentForm of pathForms(base)) {
      if (form === parentForm) return true
      if (form.startsWith(parentForm.endsWith(sep) ? parentForm : parentForm + sep)) return true
    }
  }
  return false
}

/** 逐字符快照三个环境变量，含「原本是否存在」这个事实。 */
function envSnapshot() {
  const snapshot = {}
  for (const key of ENV_KEYS) {
    snapshot[key] = { present: key in process.env, value: process.env[key] }
  }
  return snapshot
}

function assertEnvRestored(snapshot) {
  for (const key of ENV_KEYS) {
    const saved = snapshot[key]
    if (saved.present) {
      assert.equal(process.env[key], saved.value, `${key} 未逐字符恢复为原值`)
    } else {
      assert.equal(key in process.env, false, `${key} 原为 undefined，restore 后必须不存在（不能是字符串 "undefined"）`)
    }
  }
}

/** 真 apply() 会打日志；测试里捕获，避免刷屏，同时保留给失败诊断。 */
function captureConsole() {
  const saved = { log: console.log, warn: console.warn, error: console.error }
  const lines = []
  const sink = (...args) => {
    lines.push(args.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join(' '))
  }
  console.log = sink
  console.warn = sink
  console.error = sink
  return {
    lines,
    restore() {
      console.log = saved.log
      console.warn = saved.warn
      console.error = saved.error
    }
  }
}

/**
 * 每个用例自己的沙箱：create → installEnv → body → finally restore + dispose。
 * restore/dispose 都是幂等的，所以 body 里再调一次也不会错。
 */
async function inSandbox(body) {
  const sandbox = createSandbox()
  const restore = installEnv(sandbox)
  try {
    return await body(sandbox, restore)
  } finally {
    try {
      restore()
    } finally {
      sandbox.dispose()
    }
  }
}

/** 只跑假宿主，不装 env、不 import 插件。 */
async function withHost(options, body) {
  const host = await createFakeHost(options)
  try {
    return await body(host)
  } finally {
    await host.close()
  }
}

/** 真插件集成助手：沙箱 env + 真 apply() + 假宿主，finally 里全部收回。 */
let pluginModule = null
async function loadPlugin() {
  // 首次 import 发生在已经装好沙箱 env 之后，与驱动脚本的用法一致。
  if (!pluginModule) pluginModule = await import('../lib/index.js')
  return pluginModule
}

/**
 * `host.close()` 只释放插件登记过的东西；真 apply() 自己启动的 detached 异步
 * 工作（`store.load()` → 首次 `state.json` 落盘）不会被等待。如果立刻
 * `sandbox.dispose()`，那次写在 rmSync 之后仍可能 `mkdir` 并把沙箱根重新建出来，
 * 在系统临时目录留下 `dsh-ssh-sandbox-*` 残骸。这里给 in-flight 写一个很短的窗口，
 * 让它落进沙箱、再由 dispose() 统一删掉。
 *
 * 这是底座缺「settle 钩子」的已知限制（已汇报 root），不影响任何断言：所有用例
 * 的真环境零改动判据仍由 snapshot/verify 独立证明。
 */
function settleDetachedWork() {
  return new Promise((done) => setTimeout(done, 100))
}

async function inPluginSandbox(body, options = {}) {
  const sandbox = createSandbox()
  const restore = installEnv(sandbox)
  const realStateBefore = snapshotRealState(sandbox.realHome)
  let host = null
  try {
    sandbox.assertIsolated()
    const plugin = await loadPlugin()
    host = await createFakeHost(options)
    const capture = captureConsole()
    try {
      assert.doesNotThrow(() => plugin.apply(host.ctx), '真 apply(ctx) 不应抛错')
    } finally {
      capture.restore()
    }
    return await body({ sandbox, host, plugin, realStateBefore, logs: capture.lines })
  } finally {
    try {
      if (host) {
        await host.close()
        await settleDetachedWork()
      }
    } finally {
      try {
        restore()
      } finally {
        sandbox.dispose()
      }
    }
  }
}

// ---------------------------------------------------------------------------
// A. sandbox-env：环境隔离层
// ---------------------------------------------------------------------------

test('A1 createSandbox 建出 root/dshHome/home/.ssh/work，且都在系统临时目录之下', async () => {
  const sandbox = createSandbox()
  try {
    assert.ok(basename(sandbox.root).startsWith(TMP_ROOT_PREFIX), `临时根应以 ${TMP_ROOT_PREFIX} 开头: ${sandbox.root}`)
    for (const [label, dir] of [
      ['root', sandbox.root],
      ['dshHome', sandbox.dshHome],
      ['home', sandbox.home],
      ['.ssh', join(sandbox.home, '.ssh')],
      ['work', sandbox.work]
    ]) {
      assert.equal(existsSync(dir), true, `${label} 目录不存在: ${dir}`)
      assert.equal(insideAny(tmpdir(), dir), true, `${label} 不在 os.tmpdir() 之下: ${dir}`)
    }
    assert.equal(isAbsolute(sandbox.realHome), true, 'realHome 应是绝对路径')
    assert.equal(sandbox.realHomeSource, 'import', '默认真家目录来自模块 import 时的 homedir()')
    assert.equal(sandbox.realDshHome, join(sandbox.realHome, '.dsh'))
  } finally {
    sandbox.dispose()
  }
  assert.equal(existsSync(sandbox.root), false, 'dispose 后临时根必须删除')
})

test('A2 installEnv 把 homedir()/DSH_HOME 指向沙箱，restore 后逐字符回到原值', async () => {
  const before = envSnapshot()
  const realHomedir = homedir()
  const sandbox = createSandbox()
  const restore = installEnv(sandbox)
  try {
    assert.equal(homedir(), sandbox.home, 'homedir() 应解析到沙箱家目录')
    assert.equal(process.env.DSH_HOME, sandbox.dshHome)
    assert.equal(process.env.HOME, sandbox.home)
    assert.equal(process.env.USERPROFILE, sandbox.home)
  } finally {
    restore()
  }
  assertEnvRestored(before)
  assert.equal(homedir(), realHomedir, 'restore 后 homedir() 应回到真家目录')
  try {
    sandbox.assertIsolated()
    assert.fail('restore 之后不应再通过 assertIsolated')
  } catch (error) {
    assert.notEqual(error.code, undefined, 'restore 后 assertIsolated 必须以带 code 的错误失败')
  } finally {
    sandbox.dispose()
  }
})

test('A3 沙箱内 assertIsolated 通过（三条判据全部满足）', async () => {
  await inSandbox(async (sandbox) => {
    assert.doesNotThrow(() => assertIsolated(sandbox))
    assert.doesNotThrow(() => sandbox.assertIsolated())
  })
})

test('A4 fail-closed：把 DSH_HOME 改回真值后 assertIsolated throw，并指出判据', async () => {
  await inSandbox(async (sandbox) => {
    const realDshHome = join(sandbox.realHome, '.dsh')
    process.env.DSH_HOME = realDshHome
    try {
      assert.throws(
        () => assertIsolated(sandbox),
        (error) => {
          assert.equal(error.code, 'SANDBOX_ENV_DSH_HOME', '错误码应指出 DSH_HOME 判据')
          assert.match(error.message, /DSH_HOME/u)
          assert.ok(error.message.includes(realDshHome), '报错信息应带上当前（真）DSH_HOME 值')
          return true
        }
      )
    } finally {
      process.env.DSH_HOME = sandbox.dshHome
    }
    assert.doesNotThrow(() => assertIsolated(sandbox), '把 env 拨回沙箱后应重新通过')
  })
})

// ---------------------------------------------------------------------------
// C. 真插件集成：沙箱 env 里跑真 apply()，两条载体都走真 http/Response
// ---------------------------------------------------------------------------

const HEALTH_PATH = '/ssh-remote/health'

test('C1 真 apply(ctx) 不抛，且 webServer/connection 两个载体都注入成功', async () => {
  await inPluginSandbox(async ({ host }) => {
    const injected = new Map(host.injections.map((entry) => [entry.names.join(','), entry]))
    assert.equal(injected.get('webServer')?.resolved, true, 'injections 应记录 webServer resolved:true')
    assert.equal(injected.get('connection')?.resolved, true, 'injections 应记录 connection resolved:true')
    assert.ok(host.routes.length > 0, '真 apply() 之后 web 载体应登记了路由')
    assert.deepEqual(host.fatal, [], `apply() 不应产生 fatal: ${JSON.stringify(host.fatal)}`)
  })
})

test('C2 GET /ssh-remote/health 走真 http 返回 200 + ok:true + plugin', async () => {
  await inPluginSandbox(async ({ host }) => {
    const response = await fetch(`http://127.0.0.1:${host.port}${HEALTH_PATH}`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.plugin, '@looooong/dsh-ssh')
    assert.ok(host.requests.length >= 1, '假宿主应记录到这条请求')
    assert.deepEqual(host.fatal, [])
  })
})

// ---------------------------------------------------------------------------
// A（续）。sandbox-env：其余 fail-closed 判据、真环境只读比对、dispose 幂等
// ---------------------------------------------------------------------------

test('A5 fail-closed：root 指向真家目录的伪对象 throw', () => {
  const sandbox = createSandbox()
  try {
    const fake = {
      root: sandbox.realHome,
      dshHome: sandbox.dshHome,
      home: sandbox.home,
      work: sandbox.work,
      realHome: sandbox.realHome
    }
    assert.throws(
      () => assertIsolated(fake),
      (error) => {
        assert.equal(error.code, 'SANDBOX_ROOT_NOT_TMP', '沙箱根在真家目录上必须被拒')
        assert.match(error.message, /临时目录/u)
        return true
      }
    )
  } finally {
    sandbox.dispose()
  }
})

test('A6 fail-closed：root 指向 os.tmpdir() 之外（仓库根）throw', () => {
  const sandbox = createSandbox()
  try {
    const fake = {
      root: REPO_ROOT,
      dshHome: join(REPO_ROOT, 'dsh-home'),
      home: join(REPO_ROOT, 'home'),
      work: join(REPO_ROOT, 'work'),
      realHome: sandbox.realHome
    }
    assert.throws(
      () => assertIsolated(fake),
      (error) => {
        assert.equal(error.code, 'SANDBOX_ROOT_NOT_TMP', '仓库根不在临时目录之下，必须被拒')
        assert.match(error.message, /临时目录/u)
        return true
      }
    )
  } finally {
    sandbox.dispose()
  }
})

test('A7 沙箱内写一批文件后 verifyRealStateUnchanged().ok === true（真环境零改动）', () => {
  const sandbox = createSandbox()
  try {
    const before = snapshotRealState(sandbox.realHome)
    assert.equal(before.realHome, sandbox.realHome)
    assert.equal(before.target, join(sandbox.realHome, '.dsh', 'ssh-remote'))

    // 全部写在沙箱里：一旦隔离失效，这里会落到真 ~/.dsh，比对就会红。
    mkdirSync(join(sandbox.dshHome, 'ssh-remote'), { recursive: true })
    writeFileSync(join(sandbox.dshHome, 'ssh-remote', 'state.json'), '{"version":3}\n')
    writeFileSync(join(sandbox.home, '.ssh', 'known_hosts'), 'sandbox-only\n')
    writeFileSync(join(sandbox.work, 'note.txt'), 'x\n')

    const check = verifyRealStateUnchanged(before)
    assert.equal(check.ok, true, `真环境被改动: ${check.diffs.join(', ')}`)
    assert.deepEqual(check.diffs, [])
    assert.equal(check.target, before.target)
    assert.deepEqual(check.ignored, [])
  } finally {
    sandbox.dispose()
  }
})

test('A8 dispose 幂等：目录消失、env 收回、二次调用不抛', () => {
  const before = envSnapshot()
  const sandbox = createSandbox()
  const restore = installEnv(sandbox)
  try {
    assert.equal(existsSync(sandbox.root), true)
    assert.doesNotThrow(() => sandbox.dispose())
    assert.equal(sandbox.disposed, true)
    assert.equal(existsSync(sandbox.root), false, 'dispose 应删掉整个临时根')
    assertEnvRestored(before)
    assert.notEqual(process.env.DSH_HOME, sandbox.dshHome, 'dispose 后 DSH_HOME 必须收回')
    assert.doesNotThrow(() => sandbox.dispose(), '二次 dispose 必须是不抛的 no-op')
    assert.doesNotThrow(() => restore(), 'restore 本身也幂等')
  } finally {
    try {
      restore()
    } finally {
      sandbox.dispose()
    }
  }
  assertEnvRestored(before)
})

// ---------------------------------------------------------------------------
// B. sandbox-host：假宿主 + 真 loopback 载体
// ---------------------------------------------------------------------------

test('B1 createFakeHost 拿到正整数 port，未知路径走真 http 返回 404', async () => {
  await withHost(undefined, async (host) => {
    assert.equal(Number.isInteger(host.port), true, 'port 应是整数')
    assert.ok(host.port > 0, `port 应 > 0，实际 ${host.port}`)
    const response = await fetch(`http://127.0.0.1:${host.port}/nope`)
    assert.equal(response.status, 404)
    assert.equal(host.requests.length, 1)
    assert.equal(host.requests[0].path, '/nope')
    assert.equal(host.requests[0].status, 404)
  })
})

test('B2 webServer.register 后同路径 200，routes 镜像同步出现该 path', async () => {
  await withHost(undefined, async (host) => {
    const webServer = host.ctx.get('webServer')
    assert.ok(webServer && typeof webServer.register === 'function')
    const dispose = webServer.register({
      kind: 'exact',
      path: '/x',
      handler: (req, res) => {
        res.statusCode = 200
        res.setHeader('content-type', 'text/plain')
        res.end('x-ok')
      }
    })
    try {
      assert.ok(host.routes.some((item) => item.path === '/x'), 'routes 镜像应出现 /x')
      const response = await fetch(`http://127.0.0.1:${host.port}/x`)
      assert.equal(response.status, 200)
      assert.equal(await response.text(), 'x-ok')
    } finally {
      dispose()
    }
  })
})

test('B3 调用 disposer 后同路径回到 404，routes 镜像里的 path 也消失', async () => {
  await withHost(undefined, async (host) => {
    const dispose = host.ctx.get('webServer').register({
      path: '/gone',
      handler: (req, res) => {
        res.statusCode = 200
        res.end('alive')
      }
    })
    const url = `http://127.0.0.1:${host.port}/gone`
    assert.equal((await fetch(url)).status, 200)
    dispose()
    assert.equal(host.routes.some((item) => item.path === '/gone'), false)
    assert.equal((await fetch(url)).status, 404)
  })
})

test('B4 声明 methods:[\'GET\'] 的路由用 POST 命中返回 405', async () => {
  await withHost(undefined, async (host) => {
    const dispose = host.ctx.get('webServer').register({
      path: '/only-get',
      methods: ['GET'],
      handler: (req, res) => {
        res.statusCode = 200
        res.end('get-ok')
      }
    })
    try {
      const url = `http://127.0.0.1:${host.port}/only-get`
      assert.equal((await fetch(url)).status, 200)
      assert.equal((await fetch(url, { method: 'POST' })).status, 405)
    } finally {
      dispose()
    }
  })
})

test('B5 connectionFetch 返回真 Response 实例，缺路由时也是 Response(404)', async () => {
  await withHost(undefined, async (host) => {
    const dispose = host.ctx.get('connection').fetch.register({
      path: '/api/x',
      methods: ['GET'],
      fetch: async () => new Response('c-ok', { status: 200 })
    })
    try {
      const hit = await host.connectionFetch('/api/x')
      assert.equal(hit instanceof Response, true, 'connectionFetch 应返回真 Response')
      assert.equal(hit.status, 200)
      assert.equal(await hit.text(), 'c-ok')
      const miss = await host.connectionFetch('/api/missing')
      assert.equal(miss instanceof Response, true)
      assert.equal(miss.status, 404)
    } finally {
      dispose()
    }
  })
})

test('B6 close() 时 effect/inject 的 dispose 逆序执行（LIFO）', async () => {
  const host = await createFakeHost()
  const order = []
  try {
    host.ctx.effect(() => () => order.push('effect-a'), 'a')
    host.ctx.inject(['webServer'], () => () => order.push('inject-b'))
    host.ctx.effect(() => () => order.push('effect-c'), 'c')
    assert.equal(host.effects.length, 2)
    await host.close()
    assert.deepEqual(order, ['effect-c', 'inject-b', 'effect-a'], 'dispose 顺序必须与登记顺序相反')
    assert.deepEqual(host.effects.map((record) => record.disposed), [true, true])
  } finally {
    await host.close()
  }
})

test('B7 close() 后 unhandledRejection/uncaughtException 监听数回到基线', async () => {
  const rejectionBaseline = process.listenerCount('unhandledRejection')
  const exceptionBaseline = process.listenerCount('uncaughtException')
  const host = await createFakeHost()
  try {
    assert.equal(process.listenerCount('unhandledRejection'), rejectionBaseline + 1)
    assert.equal(process.listenerCount('uncaughtException'), exceptionBaseline + 1)
  } finally {
    await host.close()
  }
  assert.equal(process.listenerCount('unhandledRejection'), rejectionBaseline)
  assert.equal(process.listenerCount('uncaughtException'), exceptionBaseline)
})

test('B8 close() 幂等：重复调用不抛，server 停止监听', async () => {
  const host = await createFakeHost()
  await host.close()
  assert.equal(host.server.listening, false)
  await assert.doesNotReject(async () => {
    await host.close()
    await host.close()
  })
})

// ---------------------------------------------------------------------------
// C（续）。真插件集成：双载体一致、路由镜像回收、fatal、真环境零改动
// ---------------------------------------------------------------------------

test('C3 双载体一致：同一 health 路由 web 与 connectionFetch 状态码相同', async () => {
  await inPluginSandbox(async ({ host }) => {
    const web = await fetch(`http://127.0.0.1:${host.port}${HEALTH_PATH}`)
    const connection = await host.connectionFetch(HEALTH_PATH)
    assert.equal(connection instanceof Response, true, '桌面载体也要返回真 Response')
    assert.equal(connection.status, web.status, '双载体对同一路由必须给同一状态码')
    const webBody = await web.json()
    const connectionBody = await connection.json()
    assert.equal(webBody.ok, connectionBody.ok)
    assert.equal(webBody.plugin, connectionBody.plugin)
    assert.deepEqual(host.fatal, [])
  })
})

test('C4 真 apply() 后 routes 镜像非空，close() 后归零', async () => {
  await inPluginSandbox(async ({ host }) => {
    const before = host.routes.length
    assert.ok(before > 0, `apply() 后 web 载体路由数应 > 0，实际 ${before}`)
    assert.ok(
      host.routes.some((item) => item.path === HEALTH_PATH),
      'routes 镜像里应有 /ssh-remote/health'
    )
    await host.close()
    assert.equal(host.routes.length, 0, 'close() 释放载体后 routes 镜像必须归零')
    assert.equal(host.server.listening, false)
  })
})

test('C5 真 apply() 全流程 host.fatal 为空（进程级异常一条都没有）', async () => {
  await inPluginSandbox(async ({ host }) => {
    await fetch(`http://127.0.0.1:${host.port}${HEALTH_PATH}`)
    await host.connectionFetch(HEALTH_PATH)
    await fetch(`http://127.0.0.1:${host.port}/ssh-remote/does-not-exist`)
    assert.deepEqual(host.fatal, [], `不应有进程级 fatal: ${JSON.stringify(host.fatal)}`)
  })
})

test('C6 真 apply() 全流程后真 ~/.dsh 快照零改动', async () => {
  await inPluginSandbox(async ({ host, realStateBefore }) => {
    const health = await fetch(`http://127.0.0.1:${host.port}${HEALTH_PATH}`)
    assert.equal(health.status, 200)
    await health.json()
    await host.connectionFetch(HEALTH_PATH)
    await host.close()
    const check = verifyRealStateUnchanged(realStateBefore)
    assert.equal(check.ok, true, `真 ~/.dsh 被改动: ${check.diffs.join(', ')}`)
    assert.equal(check.target, realStateBefore.target)
  })
})

// ---------------------------------------------------------------------------
// D. 反例/降级：服务缺失、handler 抛错、注入不满足
// ---------------------------------------------------------------------------

test('D1 两个载体服务都缺失时真 apply() 只降级：不抛、0 路由、请求 404、fatal 空', async () => {
  await inPluginSandbox(
    async ({ host }) => {
      assert.equal(host.routes.length, 0, '没有 webServer 载体就不该登记任何路由')
      const injected = new Map(host.injections.map((entry) => [entry.names.join(','), entry]))
      assert.equal(injected.get('webServer')?.resolved, false, 'missing service must be resolved:false')
      assert.equal(injected.get('connection')?.resolved, false)
      const response = await fetch(`http://127.0.0.1:${host.port}${HEALTH_PATH}`)
      assert.equal(response.status, 404)
      assert.deepEqual(host.fatal, [])
    },
    { services: { webServer: null, connection: null } }
  )
})

test('D2 handler 抛错 → 500 且 transportErrors 记一条，宿主仍能应答下一个请求', async () => {
  await withHost(undefined, async (host) => {
    const dispose = host.ctx.get('webServer').register({
      path: '/boom',
      handler: () => {
        throw new Error('boom')
      }
    })
    try {
      const boom = await fetch(`http://127.0.0.1:${host.port}/boom`)
      assert.equal(boom.status, 500)
      assert.equal(host.transportErrors.length, 1)
      assert.match(host.transportErrors[0].message, /boom/u)
      // 宿主没被 handler 炸掉：下一条请求照常分派。
      const next = await fetch(`http://127.0.0.1:${host.port}/nope`)
      assert.equal(next.status, 404)
      assert.deepEqual(host.fatal, [])
    } finally {
      dispose()
    }
  })
})

test('D3 ctx.inject 拿不到服务时不回调，记录下来 resolved:false', async () => {
  await withHost(undefined, async (host) => {
    let calls = 0
    const dispose = host.ctx.inject(['llm'], () => {
      calls += 1
      return () => {}
    })
    try {
      assert.equal(calls, 0, '服务缺失时 callback 不应执行')
      const last = host.injections.at(-1)
      assert.deepEqual(last.names, ['llm'])
      assert.equal(last.resolved, false)
      assert.doesNotThrow(() => dispose())
    } finally {
      dispose()
    }
  })
})