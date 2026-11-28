// 0.6.0 W7-4: 两处「日志脱了、用户可见面没脱」的同类缺陷。
//
// 本文件钉住三件事：
//   1. `lib/native.js` 原生投影的失败行 `rows[].error` 也过 `redactText`：
//      和同一函数的 warn 日志行同一条边界。`code`/`stage`/`hint`/`hintEn` 按
//      约定保留原样（producer 构造成 path-free 的短文案）。
//   2. `hint`/`hintEn` 是**刻意不脱敏**的：它们由 `anchorMissingError` 这类
//      producer 构造成 path-free。本文件用一条断言把当前 producer 的产出锁成
//      「确实不含本机路径」，避免「不脱敏」这条决定在无证据的情况下漂移。
//   3. `sendRedactedError` 只有一份实现：`hosts-extra.js` 从 `transfer.js`
//      import，不再保本地副本；两条路由对同一个含路径的错误，返回体
//      message/hint/hintEn 都不含路径，且逐字段相等（等价性证明）。
//
// 反向断言：不含路径的正常中文文案不被误伤，原样返回。

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { REDACTED_PATH } from '../lib/util.js'
import { anchorMissingError, reconcileNativeWorkspaces } from '../lib/native.js'
import { registerHostExtraRoutes } from '../lib/routes/hosts-extra.js'
import { createTransferRoutes } from '../lib/routes/transfer.js'

// 一条**本机绝对路径**：drive 形态，`DRIVE_PATH` 在任何平台都能抹掉，不依赖
// 本机真实的 homedir。
const LOCAL_PATH = 'C:\\Users\\X\\.dsh\\ws-abc\\p'
const RAW_MESSAGE = `ENOENT: no such file or directory, open '${LOCAL_PATH}'`

// ── fixtures ─────────────────────────────────────────────────────────────

function makeStore(root, workspaces = [], hosts = {}) {
  const rows = workspaces.map((workspace) => ({ hostId: 'host-1', ...workspace }))
  return {
    root,
    hosts: [],
    settings: {},
    get workspaces() {
      return rows
    },
    host(id) {
      return hosts[String(id || '')] || null
    },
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

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(text) {
      this.body = String(text ?? '')
    }
  }
}

function postRequest(url, body) {
  const stream = Readable.from([Buffer.from(JSON.stringify(body ?? {}))])
  stream.method = 'POST'
  stream.url = url
  return stream
}

function getRequest(url) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = url
  return req
}

/** 一个含本机路径的失败：message / hint / hintEn 三段都可读、都带路径。 */
function pathError() {
  const error = new Error(RAW_MESSAGE)
  error.code = 'config-write-failed'
  error.hint = `检查 ${LOCAL_PATH} 是否可写`
  error.hintEn = `Check write access to ${LOCAL_PATH}`
  error.retryable = true
  return error
}

function transferStub(error) {
  return {
    enqueueUpload: async () => {
      throw error
    },
    enqueueDownload: async () => {
      throw error
    },
    snapshot() {
      throw error
    },
    list() {
      return []
    },
    cancel() {
      return null
    },
    retry() {
      return null
    }
  }
}

/** 走 hosts-extra 的真实路由（/hosts/preflight），拿到它的失败响应。 */
async function callHostsExtra(error, store) {
  const routes = new Map()
  const route = (path, handler) => routes.set(path, handler)
  registerHostExtraRoutes({
    route,
    ctx: {},
    store,
    pool: {},
    manager: {
      preflight: async () => {
        throw error
      }
    },
    jobs: {},
    bridge: {},
    log: () => {},
    homeDir: tmpdir()
  })
  const handler = routes.get('/ssh-remote/hosts/preflight')
  assert.equal(typeof handler, 'function', 'preflight route must be registered')
  const res = fakeResponse()
  await handler(postRequest('/ssh-remote/hosts/preflight', { hostId: 'h1' }), res)
  return res
}

/** 走 transfer 的真实路由（/transfer/status），拿到它的失败响应。 */
async function callTransfer(error, store) {
  const routes = createTransferRoutes({ transfer: transferStub(error), store, log: () => {} })
  const entry = routes.find((item) => item.path === '/ssh-remote/transfer/status')
  assert.ok(entry, 'status route must be registered')
  const res = fakeResponse()
  await entry.handler(getRequest('/ssh-remote/transfer/status?id=transfer-m1-aa11'), res)
  return res
}

// ── 1. native 失败行脱敏 ─────────────────────────────────────────────────

test('native projection row.error goes through redactText; code/stage/hint survive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-row-redact-'))
  try {
    const store = makeStore(root, [{ id: 'ws-redact-4f2a', name: 'dev-1 · linuxdo', remotePath: '/opt/linuxdo' }])
    // 一个「将来的 producer」：消息里直接是本机绝对路径，不是 anchorMissingError
    // 那种 path-free 的短文案 —— 这正是 row.error 必须再脱一次的边界。
    const raw = new Error(RAW_MESSAGE)
    raw.code = 'config-write-failed'
    raw.stage = 'workspace/anchor-missing'
    raw.hint = '检查本机数据目录可写'
    raw.hintEn = 'Check that the local data directory is writable'
    const registry = {
      list: () => [],
      async create() {
        throw raw
      }
    }
    const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }
    const warns = []
    const result = await reconcileNativeWorkspaces({
      ctx,
      store,
      log: (level, message) => {
        if (level === 'warn') warns.push(message)
      }
    })

    assert.equal(result.rows.length, 1)
    const row = result.rows[0]
    assert.equal(row.id, 'ws-redact-4f2a')
    // 关键断言：行里的 error 被抹成本机路径占位，且原始盘符路径不在。
    assert.ok(row.error.includes(REDACTED_PATH), `row.error must carry the mask marker: ${row.error}`)
    assert.equal(row.error.includes('C:\\Users\\X'), false, `row.error leaked a local drive path: ${row.error}`)
    // 可执行的一半原样保留（producer 保证 path-free，不脱敏）。
    assert.equal(row.code, 'config-write-failed')
    assert.equal(row.stage, 'workspace/anchor-missing')
    assert.equal(row.hint, '检查本机数据目录可写')
    assert.equal(row.hintEn, 'Check that the local data directory is writable')

    // 同一条 warn 日志行也干净（行为不变，作为对照）。
    assert.equal(warns.length, 1, `exactly one warn line: ${JSON.stringify(warns)}`)
    assert.equal(warns[0].includes('C:\\Users\\X'), false, `warn line leaked a path: ${warns[0]}`)
    assert.ok(warns[0].includes(REDACTED_PATH), `warn line must carry the mask marker: ${warns[0]}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── 2. hint/hintEn：刻意不脱敏 + producer 确实 path-free ─────────────────

test('hint/hintEn stay verbatim by design because the producer builds them path-free', () => {
  const produced = anchorMissingError({ code: 'ENOTDIR' })
  const DRIVE_PATH = /(?<![A-Za-z0-9_.+-])[A-Za-z]:[\\/]/u
  const ANCHORS_SEGMENT = /anchors[\\/]/iu
  for (const [label, text] of [
    ['message', produced.message],
    ['hint', produced.hint],
    ['hintEn', produced.hintEn]
  ]) {
    assert.doesNotMatch(String(text), DRIVE_PATH, `${label} from anchorMissingError must stay path-free: ${text}`)
    assert.doesNotMatch(String(text), ANCHORS_SEGMENT, `${label} must not name the anchor directory: ${text}`)
  }
  // 「path-free」不是空话：这两段确实有内容，否则断言会假绿。
  assert.ok(produced.hint.length > 0 && produced.hintEn.length > 0, 'the producer must ship real actionable copy')
})

// ── 3. sendRedactedError 只有一份实现，两条路由逐字段等价 ─────────────────

test('sendRedactedError is a single implementation; hosts-extra and transfer agree field-for-field', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-sre-shared-'))
  try {
    // 同一个含路径的错误对象，喂给两条真实路由。
    const store = makeStore(root, [], { h1: { id: 'h1', name: '构建机' } })

    const hostsRes = await callHostsExtra(pathError(), store)
    const transferRes = await callTransfer(pathError(), store)

    assert.equal(hostsRes.statusCode, 400)
    assert.equal(transferRes.statusCode, 400)
    const hostsBody = JSON.parse(hostsRes.body)
    const transferBody = JSON.parse(transferRes.body)

    // 等价性：一份实现 => 两个入口对同一错误返回完全相同的字段。
    assert.deepEqual(hostsBody, transferBody, 'both route families must use the same sendRedactedError')

    // 且三段可读文案都不带本机路径、都带遮罩占位。
    for (const key of ['error', 'hint', 'hintEn']) {
      const value = String(hostsBody[key] ?? '')
      assert.equal(value.includes('C:\\Users\\X'), false, `${key} leaked a local drive path: ${value}`)
      assert.ok(value.includes(REDACTED_PATH), `${key} must carry the mask marker: ${value}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('hosts-extra.js imports sendRedactedError from transfer.js instead of keeping a local copy', () => {
  const source = readFileSync(new URL('../lib/routes/hosts-extra.js', import.meta.url), 'utf8')
  assert.match(source, /import\s*\{\s*sendRedactedError\s*\}\s*from\s*'\.\/transfer\.js'/u, 'hosts-extra must import the shared helper')
  assert.doesNotMatch(source, /function\s+sendRedactedError\s*\(/u, 'hosts-extra must not define a second copy')
})

// ── 4. 负向：不含路径的正常文案不被误伤 ─────────────────────────────────

test('a path-free Chinese error message passes through unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-sre-clean-'))
  try {
    const store = makeStore(root, [], { h1: { id: 'h1', name: '构建机' } })
    const normal = new Error('这个传输任务还没结束')
    normal.hint = '等它结束，或先取消再重试。'
    const res = await callTransfer(normal, store)
    const body = JSON.parse(res.body)
    assert.equal(body.error, '这个传输任务还没结束')
    assert.equal(body.hint, '等它结束，或先取消再重试。')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
