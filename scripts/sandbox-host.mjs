// 假 DSH 宿主（sandbox-host）：把插件的 `apply(ctx)` 放进一条真实的 Node http
// 环路里跑，不装 DSH、不连真机。这是「完全虚拟测试环境」的底座之一；环境隔离层在
// `scripts/sandbox-env.mjs`（另一个 agent 的文件），本文件不依赖它，只导出
// `createFakeHost`。
//
// 证明什么
//   * 插件把路由交给两个真实载体后，`/ssh-remote/*` 请求真的走 Node `http` 服务器
//     （loopback `127.0.0.1`，系统分配端口），请求/响应、状态码、404/405 都是真的。
//   * 双载体一致：web 载体（`webServer.register` + 原生 `(req,res)`）与桌面载体
//     （`connection.fetch.register` + `Request`/`Response`）能对同一条路由各自应答。
//   * `ctx` 的四个动词（`get`/`inject`/`effect`/`on`）真实实现：`lib/index.js` 的
//     `apply()` 可以原样调用；`registerTransports`（`lib/routes.js:173`）的注入、
//     注册、disposer 逆序释放都被真实执行。
//   * 反复 `createFakeHost()` / `close()` 不泄漏：全局 `process` 监听按具名函数摘除，
//     测试可在同一进程里连开多轮，`listenerCount` 回到基线。
//   * 失败可观测且不致命：handler 抛错 → 500 + `transportErrors`；进程级
//     `unhandledRejection`/`uncaughtException` → `fatal`，**进程不退出**。
//   * 故障注入钩子（`host.chaos`）：把**已登记**的某条路由临时变成「500 + JSON 错误体（带
//     `code`）/ 连接被立刻掐断 / 200 头 + 半截 body 后断流」，每个注入只消费一次命中；
//     `clear()` 后路由行为完全恢复原状。默认不启用，既有路由的默认行为与状态码不受影响。
//     chaos phase（`scripts/sandbox.mjs`）用这个钩子验证「出错之后不塌、解除后能恢复」。
//
// 不证明什么
//   * 客户端渲染（浏览器半、DOM、样式、i18n）——这里只有宿主半。
//   * 真机 SSH / 真 DSH 运行时——本文件不 import `lib/ssh.js`，不建任何出站连接，
//     除了 `127.0.0.1` 的 loopback 什么都没有。
//   * DSH 真实的事件顺序、真实服务实现（`agents`/`llm`/`sessions` 等默认就是
//     `null`，用来验证降级路径；需要时用 `services` 覆盖成桩）。
//
// 已知边界：detached 落盘只能给窗口，不能因果等待
//   * 真 `apply(ctx)` 之后，插件自己会 detached 地跑 `store.load()`（首次会写
//     `dsh-home/ssh-remote/state.json`，见 `lib/index.js:44` 的 `void ready.then(...)`）。
//     假宿主**不知道**这些游离工作，也不具备等待它们结束的因果钩子。
//   * 所以 `settle()` 只是给它们**固定长度的落盘窗口**（默认 100ms），不是「等它们
//     全部结束」。正确用法是 `await host.close()`（默认 `settleMs: 100`）之后再
//     `dispose()` 沙箱；`await host.close({ settleMs: 0 })` 是显式的**快速关闭**，
//     允许留下 `%TEMP%/dsh-ssh-sandbox-*` 残骸，由调用方自己清理。
//   * 真正的因果等待需要插件暴露 drain 钩子（`lib/index.js` 的 `ready` 之外再给一个
//     drain 接口）；0.6.x 可做，应在 `docs/BACKLOG.md` 记一条待办（本任务不改 docs，
//     本文件先不做，也不假装有）。
//
// 用法（驱动脚本按这个形状写）：
//   import { createFakeHost } from '../scripts/sandbox-host.mjs'
//   const host = await createFakeHost()          // 异步：listen 完成后才 resolve
//   const res = await fetch(`http://127.0.0.1:${host.port}/ssh-remote/x`)
//   host.ctx.inject(['webServer'], (inner) => { ... })
//   const res2 = await host.connectionFetch('/api/ssh-remote/x', { method: 'GET' })
//   await host.close()                          // 默认先 settle 100ms 再拆载体（推荐）
//   await host.close({ settleMs: 0 })           // 快速关闭：不等 detached 落盘（允许残骸）
//   await host.settle({ ms: 100 })              // 单独要一个落盘窗口；幂等，close 后也不抛
//   host.chaos.arm('throw', '/ssh-remote/x')    // 下一次命中该路径 → 500 + JSON{code}
//   host.chaos.arm('abort', '/ssh-remote/y')    // 下一次命中 → 连接被掐断
//   host.chaos.arm('half', '/ssh-remote/z')     // 下一次命中 → 200 头 + 半截 body 后断流
//   host.chaos.clear()                          // 解除全部注入；host.chaos.injected 是注入记录
//
// 可选 `options.services`：按服务名覆盖 `ctx.get` 的结果，值是 `null` 表示「服务缺失」
//   `await createFakeHost({ services: { webServer: null } })`   // 验证载体缺失降级
//   `await createFakeHost({ services: { agents: { list: () => [] } } })`
//
// 与 `scripts/sandbox-env.mjs` 的分工：那边负责 DSH_HOME / 文件系统隔离；本文件不写
// 磁盘、不读 `~/.dsh`、不碰环境变量，纯内存 + loopback。

import { createServer } from 'node:http'

const LOOPBACK = '127.0.0.1'
/** 默认 settle 窗口：给插件 detached 的 store.load() 落盘的时间（见文件头「已知边界」）。 */
const DEFAULT_SETTLE_MS = 100
/**
 * `half` 注入：写完 200 头 + 半截 body 后隔这么久断流。留一点延迟是为了让响应头先真的
 * 到达客户端（「半截响应」而不是「连接直接失败」）；定时器登记在 host.chaos.timers 里，
 * `close()` 一定清掉，不许把 timer 留到进程退出。
 */
const CHAOS_HALF_DESTROY_MS = 40
/** 允许注入的故障类别：500 JSON / 连接被掐断 / 半截响应后断流。 */
const CHAOS_KINDS = new Set(['throw', 'abort', 'half'])

function messageOf(value) {
  if (value instanceof Error) return value.message || String(value)
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** 缺省 methods = 任意方法；否则大小写不敏感匹配（与 lib/routes.js 一致）。 */
function methodAllowed(methods, method) {
  if (!Array.isArray(methods) || methods.length === 0) return true
  const actual = String(method || 'GET').toUpperCase()
  return methods.some((item) => String(item).toUpperCase() === actual)
}

function writeJson(res, status, value) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(value))
}

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  })
}

/**
 * 建一个假宿主：真实 http 服务已经 listen 完成才 resolve。
 * @param {{ services?: Record<string, unknown> }} [options]
 */
export async function createFakeHost(options = {}) {
  const requests = [] // 每个 http 请求一条 { method, path, status }
  const transportErrors = [] // { kind: 'clientError' | 'error', message }
  const fatal = [] // { kind, message }；kind 见下（前两种是任务书规定的进程级，后两种是额外可观测性）
  const effects = [] // { label, dispose, disposed }
  const injections = [] // { names, resolved }
  const registered = [] // web 载体原始路由项（含 handler）
  const connectionRoutes = [] // connection 载体路由项（含 fetch）
  const routes = [] // 供驱动枚举的镜像：[{ kind, path, methods }]
  const disposers = [] // 全部可释放对象，close() 逆序释放
  const listeners = new Map() // event -> [cb]
  let port = 0
  let closed = false

  // ---- 载体 ---------------------------------------------------------------
  const webServer = {
    register(item) {
      assertOpen()
      if (!item || typeof item.path !== 'string') {
        throw new TypeError('sandbox-host: webServer.register needs a route item with a string path')
      }
      registered.push(item)
      syncRoutes()
      return addDisposable('webServer', item.path, () => {
        const index = registered.indexOf(item)
        if (index >= 0) registered.splice(index, 1)
        syncRoutes()
      })
    }
  }

  const connection = {
    fetch: {
      register(route) {
        assertOpen()
        if (!route || typeof route.path !== 'string') {
          throw new TypeError('sandbox-host: connection.fetch.register needs a route with a string path')
        }
        if (typeof route.fetch !== 'function') {
          throw new TypeError(`sandbox-host: connection route ${route.path} has no fetch()`)
        }
        connectionRoutes.push(route)
        return addDisposable('connection', route.path, () => {
          const index = connectionRoutes.indexOf(route)
          if (index >= 0) connectionRoutes.splice(index, 1)
        })
      }
    }
  }

  // 默认只有两个真载体；其余服务默认 null，正好用来验证 apply() 的降级路径。
  const services = {
    webServer,
    connection,
    agents: null,
    llm: null,
    workspaceRegistry: null,
    sessions: null,
    directoryPicker: null,
    ...(options.services || {})
  }

  // ---- ctx ----------------------------------------------------------------
  function get(name) {
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(services, name)) return null
    return services[name] ?? null
  }

  function inject(names, callback) {
    assertOpen()
    if (typeof callback !== 'function') throw new TypeError('sandbox-host: ctx.inject needs a callback')
    const list = Array.isArray(names) ? [...names] : [names]
    const resolved = list.every((name) => get(name) !== null)
    injections.push({ names: list, resolved })
    if (!resolved) return () => {} // 与真实 Cordis 一致：服务没到，回调不执行
    // Cordis 的 inner 是本插件的子上下文；这里直接用同一个 ctx（inner.get === get），
    // 插件侧只用 inner.get(...)，语义等价。
    const result = callback(ctx)
    let released = false
    return addDisposable('inject', `inject(${list.join(',')})`, () => {
      if (released) return
      released = true
      if (typeof result === 'function') result()
    })
  }

  function effect(fn, label) {
    assertOpen()
    if (typeof fn !== 'function') throw new TypeError('sandbox-host: ctx.effect needs a callback')
    // 回调必须同步执行；它抛出的错**不兜**，原样抛给 apply() —— lib/index.js:367-401
    // 的 apply() 把清理逻辑整个包在这个回调的返回值里，兜住会把 apply 的失败变成静默。
    const result = fn()
    const record = {
      label: label === undefined ? `effect#${effects.length + 1}` : String(label),
      dispose: typeof result === 'function' ? result : null,
      disposed: false
    }
    effects.push(record)
    return addDisposable('effect', record.label, record.dispose, record)
  }

  function on(event, callback) {
    assertOpen()
    if (typeof callback !== 'function') throw new TypeError('sandbox-host: ctx.on needs a callback')
    const bucket = listeners.get(event) || []
    bucket.push(callback)
    listeners.set(event, bucket)
    let released = false
    return addDisposable('on', event, () => {
      if (released) return
      released = true
      const current = listeners.get(event)
      const index = current ? current.indexOf(callback) : -1
      if (index >= 0) current.splice(index, 1)
    })
  }

  function emit(event, payload) {
    // 监听器抛错只记账，绝不让宿主（或驱动脚本）崩。
    for (const callback of [...(listeners.get(event) || [])]) {
      try {
        callback(payload)
      } catch (error) {
        fatal.push({ kind: 'listenerError', message: messageOf(error) })
      }
    }
  }

  const ctx = { get, inject, effect, on, emit }

  // ---- 故障注入钩子（chaos phase 专用；默认不启用） ------------------------
  // 语义：`arm(kind, path, times)` 让**下 times 次命中该 path** 的请求在执行真正 handler
  // 之前被替换成一次故障；未被 arm 的路径、以及 `clear()` 之后的请求完全走原逻辑。
  // 每个注入都记账到 `injected`（kind/path/method），驱动用它断言「注入真的发生了」，
  // 而不是把「请求本来就 500」误当成注入生效。
  const chaos = {
    queue: [],
    injected: [],
    timers: new Set(),
    arm(kind, path, times = 1) {
      assertOpen()
      if (!CHAOS_KINDS.has(kind)) {
        throw new TypeError(`sandbox-host: unknown chaos kind ${JSON.stringify(kind)}（可选: throw,abort,half）`)
      }
      if (typeof path !== 'string' || !path.startsWith('/')) {
        throw new TypeError('sandbox-host: chaos path must be a path starting with /')
      }
      const count = Number.isInteger(times) && times > 0 ? times : 1
      chaos.queue.push({ kind, path, remaining: count })
    },
    clear() {
      chaos.queue.length = 0
    }
  }

  function takeChaos(pathname) {
    for (const entry of chaos.queue) {
      if (entry.remaining > 0 && entry.path === pathname) {
        entry.remaining -= 1
        return entry
      }
    }
    return null
  }

  function runChaos(entry, req, res) {
    chaos.injected.push({ kind: entry.kind, path: entry.path, method: req.method })
    if (entry.kind === 'throw') {
      // 真抛再兜住：证明「处理器抛错」被宿主接住并转成 500 JSON（带 code），进程不崩。
      try {
        throw new Error('chaos: injected route handler failure')
      } catch (error) {
        transportErrors.push({ kind: 'error', message: messageOf(error) })
        writeJson(res, 500, { ok: false, code: 'SANDBOX_CHAOS_INJECTED', error: messageOf(error) })
      }
      return
    }
    if (entry.kind === 'abort') {
      // 传输被掐断：请求刚进来就销毁两侧 socket（真实网络抖动/远端重启的宿主侧等价物）。
      try {
        req.destroy()
      } catch {
        // socket already gone
      }
      try {
        res.destroy()
      } catch {
        // socket already gone
      }
      return
    }
    // half：先真的写出 200 头 + 半截 JSON body，再断流；客户端必须能 settle，不许 hang。
    try {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('connection', 'close')
      res.write('{"ok":true,"chaos":')
      const timer = setTimeout(() => {
        chaos.timers.delete(timer)
        try {
          res.destroy()
        } catch {
          // socket already gone
        }
      }, CHAOS_HALF_DESTROY_MS)
      chaos.timers.add(timer)
    } catch (error) {
      transportErrors.push({ kind: 'error', message: messageOf(error) })
      try {
        res.destroy()
      } catch {
        // socket already gone
      }
    }
  }

  // ---- 释放与记账 ---------------------------------------------------------
  function assertOpen() {
    if (closed) throw new Error('sandbox-host: host is already closed')
  }

  function addDisposable(kind, label, dispose, record = null) {
    const entry = { kind, label, dispose, disposed: false, record }
    disposers.push(entry)
    return () => safeRelease(entry)
  }

  function safeRelease(entry) {
    if (entry.disposed) return
    entry.disposed = true
    if (entry.record) entry.record.disposed = true
    try {
      if (typeof entry.dispose === 'function') entry.dispose()
    } catch (error) {
      fatal.push({ kind: 'disposeError', message: messageOf(error) })
    }
  }

  function syncRoutes() {
    routes.length = 0
    for (const item of registered) {
      routes.push({ kind: item.kind || 'exact', path: item.path, methods: item.methods })
    }
  }

  // ---- http 分派 ----------------------------------------------------------
  const server = createServer((req, res) => {
    handleHttp(req, res)
  })

  function handleHttp(req, res) {
    let recorded = false
    const record = () => {
      if (recorded) return
      recorded = true
      requests.push({ method: req.method, path: pathnameOf(req), status: res.statusCode })
    }
    // finish 和 close 都可能触发（abort 时没有 finish），用标志保证一请求一条。
    res.once('finish', record)
    res.once('close', record)

    try {
      const pathname = pathnameOf(req)
      const route = registered.find(
        (item) => (item.kind || 'exact') === 'exact' && item.path === pathname
      )
      if (!route) {
        writeJson(res, 404, { ok: false, error: 'not found' })
        return
      }
      if (!methodAllowed(route.methods, req.method)) {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      // 故障注入：只命中被 arm 的路径；消费一次就回到原逻辑（`clear()` 立刻全部恢复）。
      const injected = takeChaos(pathname)
      if (injected) {
        runChaos(injected, req, res)
        return
      }
      let result
      try {
        result = route.handler(req, res)
      } catch (error) {
        failHandler(res, error)
        return
      }
      // handler 大多是 async；同步返回值也允许（与真实载体一致）。
      if (result && typeof result.then === 'function') {
        result.catch((error) => failHandler(res, error))
      }
    } catch (error) {
      // 分派自身出错也必须兜住，绝不让假宿主崩。
      failHandler(res, error)
    }
  }

  function failHandler(res, error) {
    transportErrors.push({ kind: 'error', message: messageOf(error) })
    try {
      if (res.writableEnded || res.headersSent) {
        // 已经写出半截响应：只能断开，避免客户端挂住。
        res.destroy()
        return
      }
      writeJson(res, 500, { ok: false, error: 'internal error' })
    } catch {
      try {
        res.destroy()
      } catch {
        // socket already gone
      }
    }
  }

  function pathnameOf(req) {
    const raw = typeof req.url === 'string' && req.url ? req.url : '/'
    try {
      return new URL(raw, `http://${LOOPBACK}:${port}`).pathname
    } catch {
      return raw.split('?')[0] || '/'
    }
  }

  // ---- connection 载体（进程内 Request/Response，不走网络） ---------------
  async function connectionFetch(pathOrUrl, init = {}) {
    assertOpen()
    const raw = String(pathOrUrl || '/')
    let pathname
    let search = ''
    try {
      const parsed = new URL(raw, `http://${LOOPBACK}:${port}`)
      pathname = parsed.pathname
      search = parsed.search
    } catch {
      pathname = raw.split('?')[0] || '/'
      search = raw.includes('?') ? `?${raw.slice(raw.indexOf('?') + 1)}` : ''
    }
    // 驱动脚本可以用插件侧写法（/ssh-remote/x）或载体侧写法（/api/ssh-remote/x）。
    if (pathname.startsWith('/ssh-remote/')) pathname = `/api${pathname}`

    const route = connectionRoutes.find((item) => item.path === pathname)
    if (!route) return jsonResponse(404, { ok: false, error: 'not found' })
    const request = new Request(`http://${LOOPBACK}:${port}${pathname}${search}`, init)
    if (!methodAllowed(route.methods, request.method)) {
      return jsonResponse(405, { ok: false, error: 'method not allowed' })
    }
    try {
      return await route.fetch(request)
    } catch (error) {
      // 双载体一致：handler 抛错 → 500 + 记 transportErrors，不炸宿主。
      transportErrors.push({ kind: 'error', message: messageOf(error) })
      return jsonResponse(500, { ok: false, error: 'internal error' })
    }
  }

  // ---- 进程/服务级兜底（具名函数，close 时摘除） --------------------------
  const onUnhandledRejection = (reason) => {
    fatal.push({ kind: 'unhandledRejection', message: messageOf(reason) })
  }
  const onUncaughtException = (error) => {
    fatal.push({ kind: 'uncaughtException', message: messageOf(error) })
  }
  const onClientError = (error, socket) => {
    transportErrors.push({ kind: 'clientError', message: messageOf(error) })
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    } catch {
      try {
        socket.destroy()
      } catch {
        // socket already gone
      }
    }
  }
  const onServerError = (error) => {
    transportErrors.push({ kind: 'error', message: messageOf(error) })
  }

  // ---- listen -------------------------------------------------------------
  await new Promise((resolve, reject) => {
    const onListening = () => {
      server.off('error', onListenError)
      resolve()
    }
    const onListenError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    server.once('error', onListenError)
    server.once('listening', onListening)
    server.listen(0, LOOPBACK)
  })
  const address = server.address()
  port = address && typeof address === 'object' ? address.port : 0

  server.on('clientError', onClientError)
  server.on('error', onServerError)
  // 有监听器在，Node 不会因 uncaughtException 直接退出：这正是要验证的「不崩」。
  process.on('unhandledRejection', onUnhandledRejection)
  process.on('uncaughtException', onUncaughtException)

  syncRoutes()

  // ---- settle -------------------------------------------------------------
  // 给插件 detached 的落盘工作一个固定窗口（见文件头「已知边界」）。语义：
  //   * 幂等：第一次调用真正开始窗口，之后同一窗口内/窗口后的调用复用同一个
  //     promise（不会叠加等待）。
  //   * `ms` 缺省 100；`ms: 0` 表示「跳过等待」，**不算** settle 跑过——这样
  //     `await host.close({ settleMs: 0 })` 之后仍可 `await host.settle()` 补一个
  //     窗口，`host.settled` 也能区分「真等过」与「没等」。
  //   * close 之后调用也不抛：窗口已跑过就立刻 resolve，否则照常开窗口（此时
  //     server 已停、插件已释放，但 detached 工作仍可能没落完）。
  let settled = false
  let settlePromise = null

  /** undefined/null → 默认 100；非有限数/负数 → 0（宽容，不抛）。 */
  function settleDelayOf(value) {
    if (value === undefined || value === null) return DEFAULT_SETTLE_MS
    const ms = Number(value)
    if (!Number.isFinite(ms) || ms < 0) return 0
    return ms
  }

  function settle(options = {}) {
    const requested = options && typeof options === 'object' ? options.ms : undefined
    const ms = settleDelayOf(requested)
    if (ms === 0) return Promise.resolve() // 显式 skip：不开窗口，也不算已 settle
    if (settled) return Promise.resolve()
    if (!settlePromise) {
      settlePromise = new Promise((resolve) => setTimeout(resolve, ms)).then(() => {
        settled = true
      })
    }
    return settlePromise
  }

  // ---- close --------------------------------------------------------------
  let closing = null
  function close(options = {}) {
    if (!closing) {
      const requested = options && typeof options === 'object' ? options.settleMs : undefined
      closing = closeOnce(settleDelayOf(requested))
    }
    return closing
  }

  async function closeOnce(settleMs) {
    // 0) 先给插件 detached 的落盘一个窗口，再拆载体——顺序很重要：server 一停、
    //    effect 一释放，调用方紧接着 dispose() 沙箱，晚到的写会在 rmSync 之后
    //    把沙箱根重新建出来。`settleMs: 0` 跳过这一步（显式快速关闭）。
    await settle({ ms: settleMs })
    // 1) 停止接收并断开所有连接（含长轮询），再释放插件注册的东西。
    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve())
        // Node 18.2+：close() 只停止新连接，已在途的连接（长轮询）要主动断开，
        // 否则 close 回调会一直等下去。
        server.closeAllConnections?.()
      })
    }
    // 2) 逆序释放：LIFO 与 DSH 插件卸载一致；释放过程中新登记的对象也要被释放，
    //    所以循环到没有未释放条目为止（新条目总是排在最前面）。
    for (let index = disposers.findLastIndex((entry) => !entry.disposed); index >= 0; index = disposers.findLastIndex((entry) => !entry.disposed)) {
      safeRelease(disposers[index])
    }
    // 3) 注入钩子的残留：未消费的计划与「半截响应」的定时器全部清掉（不留给进程退出）。
    for (const timer of chaos.timers) clearTimeout(timer)
    chaos.timers.clear()
    chaos.queue.length = 0
    // 4) 摘掉全局监听，让 process.listenerCount 回到基线（幂等）。
    process.off('unhandledRejection', onUnhandledRejection)
    process.off('uncaughtException', onUncaughtException)
    server.off('clientError', onClientError)
    server.off('error', onServerError)
    listeners.clear()
    closed = true
    // 返回对象带 `settled`：这次 close 是否真的等过落盘窗口。`settleMs: 0` 是
    // 显式跳过，`settled` 为 false（残骸由调用方负责）；`settleMs` 保留调用方
    // 请求的窗口长度，便于在断言里把「没等」与「等了多久」分开说。
    return { settled, settleMs }
  }

  return {
    ctx,
    server,
    port,
    routes,
    requests,
    transportErrors,
    fatal,
    effects,
    injections,
    chaos,
    connectionFetch,
    close,
    settle,
    get settled() {
      return settled
    }
  }
}

export default { createFakeHost }