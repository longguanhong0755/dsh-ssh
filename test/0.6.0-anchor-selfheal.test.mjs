// 0.6.0-W5b (BACKLOG B-29): 锚点目录自愈。
//
// 锚点目录是插件自己拥有的状态，却放在用户的 DSH 数据目录里：清理脚本、同步
// 工具或一次「删掉这个文件夹」都能把它删掉，而 store 记录还在。DSH 于是保留了
// 一个目录已经不存在的项目，手机的下一句 prompt 会在插件下面一层以裸校验错误
// 失败——用户无从下手。
//
// 修复的边界就是本文件钉住的东西：
//   1. 缺失就 `mkdir -p` 重建，然后**继续原流程**（不中断、不返回错误）；
//   2. 已存在的目录**零副作用**（不 mkdir、不动 mtime/mode），因此每次 attach
//      都跑一遍也不花钱；
//   3. 绝不删除、改名或覆盖：重建不能让「用户已经删掉的项目」复活，也不能吃掉
//      占在锚点路径上的文件；
//   4. 重建失败给出**可执行的**结构化错误（code + stage + hint/hintEn），
//      且文案与本机布局无关（规格 S.8 / AGENTS.md §11）。
//
// 失败含义：任一断言失败都表示「锚点目录又变成用户无解的状态」——要么带路径的
// 原始 fs 报错重新上线，要么自愈把别人的数据删了/覆盖了。

import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { sessionMethods } from '../lib/bridge/sessions.js'
import {
  anchorMissingError,
  anchorPath,
  anchorRoot,
  ensureAnchorDirectory,
  workspaceForAnchor
} from '../lib/native.js'

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** 每个 reconcile 用例都拿一份新的 lib/native.js：模块级 `projected` 不串场。 */
async function freshNative(tag) {
  return await import(`../lib/native.js?case=${tag}`)
}

async function tempRoot() {
  return await mkdtemp(join(tmpdir(), 'dsh-ssh-anchor-selfheal-'))
}

/** store 替身：只提供自愈路径用到的部分，从不落盘。 */
function makeStore(root, workspaces = []) {
  const rows = workspaces.map((workspace) => ({ hostId: 'host-1', ...workspace }))
  return {
    root,
    hosts: [],
    get workspaces() {
      return rows
    },
    host: () => null,
    workspace(id) {
      return rows.find((row) => row.id === String(id)) || null
    },
    async patchWorkspace(id, patch) {
      const row = this.workspace(id)
      if (row) Object.assign(row, patch)
      return row || null
    }
  }
}

function captureLog() {
  const lines = []
  return {
    lines,
    write: (level, message) => lines.push(`${level}: ${message}`),
    infos: () => lines.filter((line) => line.startsWith('info: ')),
    warns: () => lines.filter((line) => line.startsWith('warn: '))
  }
}

const WS = 'ws-heal-4f2a'

function makeWorkspace(extra = {}) {
  return { id: WS, name: 'dev-1 · linuxdo', remotePath: '/opt/linuxdo', ...extra }
}

/** 本机布局的每一种「不该出现在文案里」的拼写。 */
function forbiddenSpellings(root) {
  return [root, anchorRoot({ root }), join(root, 'anchors'), tmpdir()]
    .map((value) => String(value).replace(/[\\/]+$/u, ''))
    .filter((value) => value.length > 3)
}

function assertNoLocalLayout(label, text, root) {
  const flat = String(text ?? '')
  const needle = (value) => flat.replace(/\\/gu, '/').toLowerCase().includes(String(value).replace(/\\/gu, '/').toLowerCase())
  for (const spelling of forbiddenSpellings(root)) {
    assert.equal(needle(spelling), false, `${label} must not spell this machine's layout (${spelling}): ${flat}`)
  }
  assert.doesNotMatch(flat, /anchors[\\/]/iu, `${label} must not name the anchor directory: ${flat}`)
  assert.doesNotMatch(flat, /\bws-heal-4f2a\b/u, `${label} must not spell the anchor id: ${flat}`)
  assert.doesNotMatch(flat, /\bnativePath\b/u, `${label} must not name the internal field: ${flat}`)
}

/**
 * 让「写这个目录」真的失败一次。POSIX 用 chmod；Windows 的只读位拦不住
 * mkdir，得用一条 deny ACL。返回还原函数——还原必须在 rm -rf 之前跑完，
 * 否则 deny 会连带拦住清理。
 */
async function denyWrites(dir) {
  if (process.platform !== 'win32') {
    await chmod(dir, 0o500)
    return async () => {
      await chmod(dir, 0o700)
    }
  }
  const who = process.env.USERNAME
  if (!who) return null
  try {
    execFileSync('icacls', [dir, '/deny', `${who}:(OI)(CI)(W)`], { stdio: 'pipe' })
  } catch {
    return null
  }
  return async () => {
    try {
      execFileSync('icacls', [dir, '/remove:d', who], { stdio: 'pipe' })
    } catch {
      // 还原尽力而为：临时目录随后由 rm -rf 清理，这里再抛会盖住真正的失败。
    }
  }
}

// ---------------------------------------------------------------------------
// 1. 缺目录就重建，并继续原流程
// ---------------------------------------------------------------------------

test('B-29: a missing anchor directory is recreated and the caller continues', async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const path = anchorPath(store, workspace)
    assert.equal(existsSync(path), false, 'the fixture starts with no anchor at all')

    const log = captureLog()
    const result = await ensureAnchorDirectory({ store, workspace, log: log.write })

    assert.equal(result.path, path)
    assert.equal(result.created, true, 'the caller is told this call made the directory')
    assert.ok(statSync(path).isDirectory(), 'the anchor directory now exists')
    assert.ok(statSync(anchorRoot(store)).isDirectory(), 'the anchor root was healed too')

    // 一条 info，且不含本机布局
    const infos = log.infos()
    assert.equal(infos.length, 1, `exactly one info line: ${JSON.stringify(log.lines)}`)
    assert.match(infos[0], /recreated/u)
    assert.ok(infos[0].includes('dev-1 · linuxdo'), 'the line names the project so a user can act on it')
    assert.deepEqual(log.warns(), [])
    assertNoLocalLayout('the heal log line', infos[0], root)

    // 第二次调用是幂等的：目录还在，就不再有副作用、不再重复记日志
    const again = await ensureAnchorDirectory({ store, workspace, log: log.write })
    assert.equal(again.created, false)
    assert.equal(log.infos().length, 1, 'a present directory does not log again')

    // 没有 workspace 的调用是编程错误，不是静默什么都不做
    await assert.rejects(() => ensureAnchorDirectory({ store }), TypeError)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. 父目录也不存在时逐层建出来
// ---------------------------------------------------------------------------

test('B-29: the whole anchor root is rebuilt level by level when the store root is gone', async () => {
  const raw = await tempRoot()
  try {
    // 合成一个「DSH 数据目录被整体清掉」的 store 根：它自己都不存在了。
    const root = join(raw, 'data', 'ssh-remote')
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const path = anchorPath(store, workspace)
    assert.equal(existsSync(root), false)

    const log = captureLog()
    const result = await ensureAnchorDirectory({ store, workspace, log: log.write })

    assert.equal(result.created, true)
    for (const level of [root, join(root, 'anchors'), path]) {
      assert.ok(statSync(level).isDirectory(), `${level} was created level by level`)
    }
    assert.equal(log.infos().length, 1)
    assertNoLocalLayout('the heal log line', log.infos()[0], root)
  } finally {
    await rm(raw, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. 目录存在时零副作用（含 mtime / mode）
// ---------------------------------------------------------------------------

test('B-29: an existing anchor directory is left completely untouched', async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const path = anchorPath(store, workspace)
    await mkdir(path, { recursive: true })
    const marker = join(path, 'sentinel.txt')
    await writeFile(marker, 'keep me', 'utf8')

    const before = await stat(path)
    const markerBefore = await stat(marker)

    const log = captureLog()
    for (let pass = 0; pass < 3; pass += 1) {
      const result = await ensureAnchorDirectory({ store, workspace, log: log.write })
      assert.equal(result.created, false, 'a present directory is never reported as created')
    }

    const after = await stat(path)
    const markerAfter = await stat(marker)
    assert.equal(after.mtimeMs, before.mtimeMs, 'the directory mtime must not move')
    assert.equal(after.birthtimeMs, before.birthtimeMs)
    assert.equal(after.mode, before.mode, 'no permission change either')
    assert.equal(markerAfter.mtimeMs, markerBefore.mtimeMs, 'nothing inside the directory is touched')
    assert.equal(await readFile(marker, 'utf8'), 'keep me', 'existing files survive')
    assert.deepEqual(log.lines, [], 'a healthy directory logs nothing at all')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. 路径被文件占住：结构化失败，且绝不删掉那个文件
// ---------------------------------------------------------------------------

test('B-29: a file sitting on the anchor path is a structured failure, never deleted', async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const path = anchorPath(store, workspace)
    await mkdir(anchorRoot(store), { recursive: true })
    await writeFile(path, 'user data that must survive', 'utf8')

    const log = captureLog()
    const error = await ensureAnchorDirectory({ store, workspace }).then(
      () => null,
      (failure) => failure
    )
    assert.ok(error, 'a path occupied by a file cannot be healed and must throw')

    // 结构化：能路由到 UI 的四个字段都在
    assert.equal(error.code, 'config-write-failed')
    assert.equal(error.stage, 'workspace/anchor-missing')
    assert.equal(error.retryable, true)
    assert.ok(error.hint.length > 0 && error.hintEn.length > 0)
    assert.ok(error.cause, 'the raw fs error stays available for logs')
    assert.equal(error.cause.code, 'ENOTDIR')

    // 文案与布局无关：不出现 anchors/、绝对路径、ws- id
    assertNoLocalLayout('the error message', error.message, root)
    assertNoLocalLayout('hint', error.hint, root)
    assertNoLocalLayout('hintEn', error.hintEn, root)

    // 绝不删除、绝不覆盖
    assert.ok(statSync(path).isFile(), 'the file is still there')
    assert.equal(await readFile(path, 'utf8'), 'user data that must survive')
    assert.deepEqual(log.lines, [], 'a failed heal does not claim to have healed anything')
    assert.equal(existsSync(join(path, 'anything')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('B-29: a file where the anchor root belongs fails the same way, without touching it', async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const rootPath = anchorRoot(store)
    await writeFile(rootPath, 'not a directory', 'utf8')

    const error = await ensureAnchorDirectory({ store, workspace }).then(
      () => null,
      (failure) => failure
    )
    assert.ok(error, 'mkdir -p under a file cannot succeed')
    // 这一条走的是真实 mkdir 的 ENOTDIR，错误码来自 fs 而不是合成的 ENOTDIR。
    assert.equal(error.code, 'config-write-failed')
    assert.equal(error.stage, 'workspace/anchor-missing')
    assert.match(error.message, /ENOTDIR/u, 'the errno survives into the copy')
    assertNoLocalLayout('the error message', error.message, root)

    assert.equal(await readFile(rootPath, 'utf8'), 'not a directory', 'the occupying file survives')
    assert.equal(existsSync(anchorPath(store, workspace)), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. 无写权限：结构化失败（同一套 hint），不假装自愈成功
// ---------------------------------------------------------------------------

test('B-29: an unwritable anchor root produces the same actionable failure', async (t) => {
  const root = await tempRoot()
  let restore = null
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const rootPath = anchorRoot(store)
    await mkdir(rootPath, { recursive: true })

    restore = await denyWrites(rootPath)
    if (!restore) {
      t.diagnostic('this platform cannot deny writes to the temp directory; nothing to assert')
      t.skip('write denial is not enforceable here')
      return
    }

    const error = await ensureAnchorDirectory({ store, workspace }).then(
      () => null,
      (failure) => failure
    )
    if (!error) {
      // 高权限账户可以绕过 ACL：这不是代码错，而是本机模拟不了。
      t.diagnostic('this account can still write inside a denied directory')
      t.skip('permission denial is not enforceable for this account')
      return
    }

    assert.equal(error.code, 'config-write-failed')
    assert.equal(error.stage, 'workspace/anchor-missing')
    assert.equal(error.retryable, true)
    assert.ok(error.hint.length > 0 && error.hintEn.length > 0)
    assert.match(error.message, /EPERM|EACCES/u, 'the errno survives into the copy')
    assertNoLocalLayout('the error message', error.message, root)
    assertNoLocalLayout('hint', error.hint, root)
    assert.equal(existsSync(anchorPath(store, workspace)), false, 'nothing half-created')
  } finally {
    if (restore) await restore()
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. 结构化错误本身（不经过文件系统）
// ---------------------------------------------------------------------------

test('B-29: anchorMissingError carries a code, a stage and both hints, and no path', () => {
  const bare = anchorMissingError()
  assert.equal(bare.code, 'config-write-failed')
  assert.equal(bare.stage, 'workspace/anchor-missing')
  assert.equal(bare.retryable, true)
  assert.ok(bare.hint.length > 0)
  assert.ok(bare.hintEn.length > 0)
  assert.equal(bare.cause, undefined)
  assert.doesNotMatch(bare.message, /[A-Za-z]:[\\/]|\/home\/|anchors/iu)

  // 原始 fs 报错只贡献 errno，消息里绝不带上它自带的路径
  const raw = Object.assign(new Error(`ENOENT: no such file or directory, mkdir 'C:\\Users\\x\\.dsh\\ssh-remote\\anchors\\ws-heal-4f2a'`), {
    code: 'ENOENT'
  })
  const wrapped = anchorMissingError(raw)
  assert.equal(wrapped.cause, raw)
  assert.match(wrapped.message, /ENOENT/u)
  assert.doesNotMatch(wrapped.message, /C:\\Users/u, 'the raw message (which spells the anchor) is not copied')
  assert.doesNotMatch(wrapped.message, /anchors/iu)
  assert.doesNotMatch(wrapped.message, /ws-heal-4f2a/u)

  // 两种语言的 hint 都在说下一步做什么，而不是说「出错了」
  assert.match(wrapped.hint, /确认|重新挂接/u)
  assert.match(wrapped.hintEn, /[Cc]heck|re-attach/u)
})

// ---------------------------------------------------------------------------
// 7. 接线：reconcileNativeWorkspaces 就是自愈点
// ---------------------------------------------------------------------------

/** 最小 @deepseek-ai/dsh-workspace 替身（按路径复用同一行）。 */
function makeRegistry() {
  const rows = new Map()
  let nextId = 0
  const canonical = (value) => String(value)
  return {
    createCalls: [],
    get(id) {
      return rows.get(String(id))
    },
    list() {
      return [...rows.values()]
    },
    async create(path, title) {
      const target = canonical(path)
      const existing = [...rows.values()].find((row) => row.path === target)
      if (existing) {
        this.createCalls.push({ path: target, id: existing.id, reused: true })
        return existing
      }
      nextId += 1
      const record = { id: `native-${nextId}`, path: target, title, sessionIds: [], async attachSession() {}, async setTitle() {} }
      rows.set(record.id, record)
      this.createCalls.push({ path: target, id: record.id, reused: false })
      return record
    },
    async delete(id) {
      return rows.delete(String(id))
    },
    async resolveByPath(path) {
      return [...rows.values()].find((row) => row.path === canonical(path)) || null
    },
    async listStoredHeaders() {
      return []
    },
    async indexHeaders() {}
  }
}

function ctxFor(registry) {
  return { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }
}

test('B-29: a projection pass rebuilds an anchor that something outside deleted', async () => {
  const native = await freshNative('selfheal-reconcile')
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const registry = makeRegistry()
    const ctx = ctxFor(registry)
    const log = captureLog()

    const first = await native.reconcileNativeWorkspaces({ ctx, store, log: log.write })
    assert.equal(first.rows.length, 1)
    const path = native.anchorPath(store, store.workspace(WS))
    assert.ok(statSync(path).isDirectory())
    const mtimeBefore = (await stat(path)).mtimeMs

    // 外部工具把整个 anchors 目录删掉（DSH 数据目录被清理的典型形态）
    await rm(native.anchorRoot(store), { recursive: true, force: true })
    assert.equal(existsSync(path), false)

    const heals = captureLog()
    const second = await native.reconcileNativeWorkspaces({ ctx, store, log: heals.write })

    assert.equal(second.rows.length, 1, 'the row is still projected after the heal')
    assert.equal(second.rows[0].id, WS)
    assert.equal(Object.hasOwn(second.rows[0], 'error'), false, 'a healed pass is not an error row')
    assert.ok(statSync(path).isDirectory(), 'the anchor directory is back')
    assert.ok((await stat(path)).mtimeMs >= mtimeBefore, 'the directory was really re-created')
    assert.equal(registry.list().length, 1, 'the same native row is reused, not duplicated')

    const healLine = heals.infos().filter((line) => line.includes('recreated'))
    assert.equal(healLine.length, 1, `exactly one heal line: ${JSON.stringify(heals.lines)}`)
    assertNoLocalLayout('the projection heal line', healLine[0], root)
    // 投影自己的 info 行本来就带锚点路径（既有残留风险，见 0.5.0-no-anchor-leak
    // 的 T10 注记）；本任务不改变那类日志，只要求新增的这一条是干净的。
    assert.deepEqual(heals.warns(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('B-29: a workspace whose anchor cannot be rebuilt becomes a structured error row', async () => {
  const native = await freshNative('selfheal-reconcile-failure')
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const registry = makeRegistry()
    await writeFile(native.anchorRoot(store), 'blocked', { flag: 'w' }).catch(() => null)

    // anchorRoot 的父目录存在、锚点根本身是文件：mkdir -p 必然 ENOTDIR。
    await mkdir(root, { recursive: true })

    const log = captureLog()
    const result = await native.reconcileNativeWorkspaces({ ctx: ctxFor(registry), store, log: log.write })

    assert.equal(result.rows.length, 1)
    const row = result.rows[0]
    assert.equal(row.id, WS)
    assert.equal(row.error, '工作区目录缺失且无法重建（ENOTDIR）')
    assert.equal(row.code, 'config-write-failed')
    assert.equal(row.stage, 'workspace/anchor-missing')
    assert.ok(row.hint.length > 0 && row.hintEn.length > 0)
    assert.equal(registry.list().length, 0, 'no row is projected without its directory')

    // 行内没有任何本机布局（错误文案与 hint 都要干净）
    for (const value of [row.error, row.hint, row.hintEn, row.stage]) {
      assertNoLocalLayout('the error row', value, root)
    }
    // warn 行同样不能带路径：它走的是 errorText(error)，而 error.message 已经只含 errno。
    const warns = log.warns()
    assert.equal(warns.length, 1, `exactly one warn line: ${JSON.stringify(log.lines)}`)
    assertNoLocalLayout('the projection warn line', warns[0], root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 8. 接线：桥接在 attach 之前自愈
// ---------------------------------------------------------------------------

/** 只提供 handleAgentCreated 需要的字段；attach 是探针。 */
function makeBridgeProbe(store, log) {
  const attached = []
  return {
    attached,
    probe: {
      store,
      enabled: true,
      log: log.write,
      async attach(agent, workspace) {
        attached.push({ agent, workspace })
      }
    }
  }
}

test('B-29: the bridge rebuilds the anchor before attaching a session', async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const cwd = anchorPath(store, workspace)
    // 会话真的从锚点目录发起，但目录已经不在了（外部删掉了）
    const { probe, attached } = makeBridgeProbe(store, captureLog())
    const agent = { session: { id: 'session-1', header: { cwd } } }
    assert.equal(workspaceForAnchor(store, cwd), workspace, 'the cwd is recognised as an anchor')

    await sessionMethods.handleAgentCreated.call(probe, { agent })

    assert.ok(statSync(cwd).isDirectory(), 'the anchor is back before attaching')
    assert.equal(attached.length, 1, 'the session is attached as before')
    assert.equal(attached[0].workspace, workspace)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('B-29: the bridge does not attach when the anchor cannot be rebuilt', async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const cwd = anchorPath(store, workspace)
    // 只放一个占位文件，锚点根自己得先存在：否则 writeFile 的 ENOENT 会让用例
    // 在准备阶段就失败，根本走不到「自愈失败」这条路径。
    await mkdir(anchorRoot(store), { recursive: true })
    await writeFile(cwd, 'blocked', 'utf8')

    const log = captureLog()
    const { probe, attached } = makeBridgeProbe(store, log)
    const agent = { session: { id: 'session-2', header: { cwd } } }

    await sessionMethods.handleAgentCreated.call(probe, { agent })

    assert.deepEqual(attached, [], 'attaching anyway would fail one layer lower with nothing actionable')
    const warns = log.warns()
    assert.equal(warns.length, 1, `exactly one warn line: ${JSON.stringify(log.lines)}`)
    assert.match(warns[0], /not attaching/u)
    assert.match(warns[0], /workspace\/anchor-missing|config-write-failed/u, 'the line names the condition')
    assertNoLocalLayout('the bridge warn line', warns[0], root)
    assert.equal(await readFile(cwd, 'utf8'), 'blocked', 'the occupying file survives')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('B-29: a hidden record keeps the pre-0.6.0 bridge behaviour (no heal, no error)', async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace({ nativeHidden: true })])
    const workspace = store.workspace(WS)
    const cwd = anchorPath(store, workspace)

    const log = captureLog()
    const { probe, attached } = makeBridgeProbe(store, log)
    const agent = { session: { id: 'session-3', header: { cwd } } }

    await sessionMethods.handleAgentCreated.call(probe, { agent })

    assert.equal(existsSync(cwd), false, '从侧栏隐藏 leaves no anchor behind; the heal does not resurrect it')
    assert.equal(attached.length, 1, 'the attach path itself is unchanged for a hidden record')
    assert.deepEqual(log.lines, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 9. 反向扫描：自愈产生的每条日志/错误都不许带上本机布局
// ---------------------------------------------------------------------------

test("B-29: no heal surface spells this machine's layout, whatever the failure", async () => {
  const root = await tempRoot()
  try {
    const store = makeStore(root, [makeWorkspace()])
    const workspace = store.workspace(WS)
    const log = captureLog()

    // 成功路径
    const healed = await ensureAnchorDirectory({ store, workspace, log: log.write })
    assert.equal(healed.created, true)

    // 第二次是幂等路径，也要干净（且什么都没记）
    await ensureAnchorDirectory({ store, workspace, log: log.write })

    for (const line of log.lines) assertNoLocalLayout('a heal log line', line, root)

    // 失败路径
    await rm(anchorRoot(store), { recursive: true, force: true })
    await writeFile(anchorRoot(store), 'blocked', { flag: 'w' }).catch(() => null)
    const failure = await ensureAnchorDirectory({ store, workspace, log: log.write }).then(
      () => null,
      (error) => error
    )
    assert.ok(failure, 'the second heal must fail on the occupying file')
    for (const value of [failure.message, failure.hint, failure.hintEn]) {
      assertNoLocalLayout('a heal failure field', value, root)
    }
    for (const line of log.lines) assertNoLocalLayout('a heal log line', line, root)

    // homedir 也不该出现在任何一条里（本机用户在临时目录下也算布局）
    for (const line of log.lines) {
      assert.equal(line.includes(homedir().replace(/[\\/]+$/u, '')), false, `a heal line names the local home: ${line}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
