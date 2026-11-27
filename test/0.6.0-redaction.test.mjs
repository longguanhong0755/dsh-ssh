// 0.6.0 W1-B (BACKLOG B-25 + B-14): one redaction implementation for every
// surface whose text leaves the plugin, and a `/ssh-remote/health` payload that
// cannot leak this machine's layout even when a field is added later.
//
// 形状约定：每类敏感串都有**正例**（被抹掉）与**反例**（正常文本不变）。
// 只有正例，「把整个字段删掉」也能过门禁；只有反例，「脱敏一切」也能过。
// 两类都要，规则才不是恒真。
//
// 本文件覆盖四件事：
//   1. 0.5.x 的两个名字（`redactDiagnosticText`/`redactDiagnosticValue`）仍是
//      同一实现，既有 0.5.0 断言原样通过（兼容壳，不改老调用方）；
//   2. 本机绝对路径（Windows 盘符、UNC、POSIX home）、`anchors/`、
//      `nativePath`、URL userinfo、`Bearer`、`token=`/`password=` 的字段；
//   3. 不误伤：版本号、普通 `http://host/path`、错误码/阶段、命令行样例、
//      以及**远端** Windows 路径（另一台机器的盘符不是本机泄漏）；
//   4. `/ssh-remote/health` 默认与 `deep=1` 的 payload 都走脱敏：显示文本里
//      没有 `anchors/`、`nativePath`、本机绝对路径、裸 `ws-` id；身份字段
//      （`workspaceId`/`sessionId`）保留，因为客户端按它匹配侧栏行。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildHealth, redactDiagnosticText, redactDiagnosticValue } from '../lib/health.js'
import { anchorPath } from '../lib/native.js'
import { registerHostExtraRoutes } from '../lib/routes/hosts-extra.js'
import { registerMiscRoutes } from '../lib/routes/misc.js'
import { REDACTED_PATH, REDACTED_SECRET, redactText, redactValue } from '../lib/util.js'

// ---------------------------------------------------------------------------
// 1. compatibility: the 0.5.x names are aliases, not a second implementation
// ---------------------------------------------------------------------------

const posixRoot = '/home/test/.dsh/ssh-remote'
const posixAnchor = `${posixRoot}/anchors/ws-example-123456`
const winAnchor = 'C:\\Users\\test\\.dsh\\ssh-remote\\anchors\\ws-example-123456'
const posixStore = {
  root: posixRoot,
  hosts: [{ id: 'h1', name: 'host' }],
  workspaces: [{ id: 'ws-example-123456', hostId: 'h1', name: 'project', remotePath: '/opt/project', nativePath: posixAnchor }]
}

test('the 0.5.x redaction names are aliases of the shared implementation', () => {
  assert.equal(redactDiagnosticText, redactText)
  assert.equal(redactDiagnosticValue, redactValue)
  assert.equal(REDACTED_PATH, '[local path]')
  assert.equal(REDACTED_SECRET, '[redacted]')

  // The four assertions 0.5.0 pinned in `0.5.0-diagnostic-privacy.test.mjs`,
  // re-stated here so a change to the shared implementation fails this file
  // first. Nothing is relaxed: the same inputs, the same outputs.
  assert.equal(redactDiagnosticText('failed anchors/ws-abc-123', posixStore), 'failed [local path]')
  assert.equal(
    redactDiagnosticText(`remote /opt/project failed ${winAnchor} retry later`, posixStore),
    'remote /opt/project failed [local path] retry later'
  )
  assert.equal(redactDiagnosticText(`${posixRoot}-backup`, { store: posixStore, home: false }), `${posixRoot}-backup`)
  assert.equal(
    redactDiagnosticText(`remote /opt/project; failed ${posixAnchor}`, posixStore),
    'remote /opt/project; failed [local path]'
  )
})

// ---------------------------------------------------------------------------
// 2. secrets: URL userinfo, Bearer, token=/password= values
// ---------------------------------------------------------------------------

test('credentials are masked but their field names still read', () => {
  const cases = [
    ['https://ci:s3cr3t-token@example.com/repo.git', /s3cr3t-token/u, /https:\/\/\[redacted\]@example\.com\/repo\.git/u],
    ['Authorization: Bearer abc.def-123.456', /abc\.def-123/u, /Bearer \[redacted\]/u],
    ['GET /ssh-remote/x?token=abc123&page=2', /abc123/u, /token=\[redacted\]/u],
    ['password=hunter2', /hunter2/u, /password=\[redacted\]/u],
    ['"refresh_token":"rt-9a8b"', /rt-9a8b/u, /\[redacted\]/u],
    ['api_key: k-123456789', /k-123456789/u, /api_key: \[redacted\]/u]
  ]
  for (const [input, forbidden, expected] of cases) {
    const output = redactText(input)
    assert.doesNotMatch(output, forbidden, `${input} must not keep the credential (got ${output})`)
    assert.match(output, expected, `${input} must keep its readable half (got ${output})`)
  }

  // A bare username is the identity a user recognises, not a credential: only
  // the `user:password@` form is masked.
  assert.equal(redactText('ssh://root@10.0.0.5/srv/app'), 'ssh://root@10.0.0.5/srv/app')
  assert.equal(redactText('https://user:pw@host/x'), 'https://[redacted]@host/x')
})

// ---------------------------------------------------------------------------
// 3. this machine's layout: drive, UNC, home, anchors/, nativePath
// ---------------------------------------------------------------------------

const winStore = {
  root: 'C:\\Users\\test\\.dsh\\ssh-remote',
  hosts: [{ id: 'h1', name: 'dev-win', defaultPath: 'C:\\work' }],
  workspaces: [
    {
      id: 'ws-redact-4f2a',
      hostId: 'h1',
      remotePath: 'D:\\work\\demo',
      nativePath: 'C:\\Users\\test\\.dsh\\ssh-remote\\anchors\\ws-redact-4f2a'
    }
  ]
}
const winContext = { store: winStore, home: 'C:\\Users\\test' }

test('local absolute paths are masked in every spelling', () => {
  // Windows drive path that is the store root, plus the anchor tail.
  assert.equal(
    redactText('EACCES: C:\\Users\\test\\.dsh\\ssh-remote\\anchors\\ws-redact-4f2a', winContext),
    `EACCES: ${REDACTED_PATH}`
  )
  // A drive path that is not the store root is still this machine.
  assert.equal(redactText('cannot open C:\\Temp\\dsh.log', { store: winStore, home: false }), `cannot open ${REDACTED_PATH}`)
  // Unc.
  assert.equal(redactText('copy \\\\fileserver\\share\\report.txt done'), `copy ${REDACTED_PATH} done`)
  // POSIX home, given as the local home of the synthetic context.
  assert.equal(redactText('saved under /home/ci/.dsh/state.json', { home: '/home/ci' }), `saved under ${REDACTED_PATH}`)
  // A relative `anchors/` spelling never sits under an absolute root.
  assert.equal(redactText('missing anchors/ws-abc-123', { home: false }), `missing ${REDACTED_PATH}`)
  // The machine's own temp root, the shape an fs error actually carries.
  assert.equal(redactText(`ENOENT: mkdir '${posixAnchor}'`, posixStore), `ENOENT: mkdir '${REDACTED_PATH}'`)

  // A *remote* Windows path is the other machine: masking it would be the bug.
  assert.equal(redactText('workdir D:\\work\\demo failed', winContext), 'workdir D:\\work\\demo failed')
  assert.equal(redactText('remote /opt/project; failed anchors/ws-abc-123', posixStore), 'remote /opt/project; failed [local path]')
})

test('nativePath never travels as a field, only as a masked value', () => {
  assert.deepEqual(
    redactValue({ id: 'ws-redact-4f2a', nativePath: winStore.root, nested: { nativePath: '/x', keep: 'dev-1' } }, winContext),
    { id: 'ws-redact-4f2a', nested: { keep: 'dev-1' } }
  )
  // ...and the value form is still masked when it appears in free text.
  assert.equal(redactValue(`nativePath is ${winStore.workspaces[0].nativePath}`, winContext), `nativePath is ${REDACTED_PATH}`)
})

test('ordinary text is not mistaken for a path or a secret', () => {
  const untouched = [
    'node v22.23.2 on dsh 0.6.0-beta.1',
    'registry https://registry.npmjs.org/@looooong/dsh-ssh',
    'see http://host/path?page=2 for details',
    'remote-authentication-failed',
    'workspace/anchor-missing',
    'ssh -i ~/.ssh/id_ed25519 -p 2222 root@10.0.0.5',
    'npm install -g @looooong/dsh-ssh',
    'scp ./dist/app.tgz user@host:/opt/app/',
    '[remote] workdir /opt/linuxdo',
    'SHA256:abc123',
    '1/2 个 anchor 目录存在'
  ]
  for (const text of untouched) {
    assert.equal(redactText(text), text, `redaction must leave normal text alone: ${text}`)
  }
  // Values, not strings, pass through: numbers and booleans are not text.
  assert.deepEqual(redactValue({ ok: true, counts: { hosts: 2 }, error: '' }), { ok: true, counts: { hosts: 2 }, error: '' })
})

// ---------------------------------------------------------------------------
// 4. /ssh-remote/health: default and deep
// ---------------------------------------------------------------------------

const IDENTITY_KEY = /^(?:id|.*Ids?|.*Id|.*Key|code|stage|action)$/u
/** `ws-<base36>-<hex>`: an id shape may only appear in an identity field. */
const WS_ID_SHAPE = /\bws-[a-z0-9]{1,20}-[a-z0-9]{1,12}\b/u
const ANCHORS_SEGMENT = /(?:^|[\s"'`(=:,[\]{}\\\/])anchors[\\/]/iu
const NATIVE_PATH_SPELLING = /nativePath/iu

/**
 * Find anything a user could read as this machine's layout. Identity fields are
 * skipped on purpose: `/health` answers `anchors[].workspaceId`, and the client
 * matches sidebar rows by it -- an id is an identity, not a diagnostic string.
 */
function displayLeaks(value, { root = '' } = {}) {
  const findings = []
  const check = (text, path, identity) => {
    if (identity) return
    if (WS_ID_SHAPE.test(text)) findings.push(`ws- id in display text at ${path}: ${text}`)
    if (ANCHORS_SEGMENT.test(text)) findings.push(`anchors/ segment at ${path}: ${text}`)
    if (NATIVE_PATH_SPELLING.test(text)) findings.push(`nativePath spelling at ${path}: ${text}`)
    if (root && text.includes(root)) findings.push(`local root at ${path}: ${text}`)
  }
  const walk = (node, path, identity) => {
    if (typeof node === 'string') return check(node, path, identity)
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`, identity))
      return
    }
    if (node && typeof node === 'object') {
      for (const [key, item] of Object.entries(node)) {
        walk(item, `${path}.${key}`, identity || IDENTITY_KEY.test(key))
      }
    }
  }
  walk(value, '<payload>', false)
  return findings
}

async function makeStore(t, { poisonName = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ssh-redaction-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const host = { id: 'h1', kind: 'ssh', name: 'dev-1', host: '192.0.2.10', port: 22, username: 'ops', defaultPath: '~' }
  const workspace = {
    id: 'ws-redact-4f2a',
    hostId: 'h1',
    name: poisonName ? `${root}/anchors/ws-redact-4f2a` : 'dev-1 · proj',
    remotePath: '/srv/proj'
  }
  await mkdir(anchorPath({ root }, workspace), { recursive: true })
  const hosts = [host]
  const workspaces = [workspace]
  return {
    root,
    hosts,
    workspaces,
    settings: {},
    host: (id) => hosts.find((row) => row.id === id) || null,
    async save() {}
  }
}

function makeRoutes(store, manager = {}, overrides = {}) {
  const routes = new Map()
  const common = {
    route: (path, handler) => routes.set(path, handler),
    ctx: { get: () => null },
    store,
    pool: { ssh: { entries: new Map() }, hostKeyFor: () => 'SHA256:fixture-fingerprint' },
    manager,
    jobs: {},
    bridge: null,
    log: () => {},
    homeDir: tmpdir(),
    ...overrides
  }
  registerMiscRoutes(common)
  registerHostExtraRoutes(common)
  return routes
}

async function call(routes, path, { method = 'GET', body = null } = {}) {
  const handler = routes.get(path.split('?')[0])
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
  return { status: res.statusCode, headers: res.headers, json: JSON.parse(res.text) }
}

test('the default /health payload keeps the field list and leaks no layout', async (t) => {
  const store = await makeStore(t)
  const answer = await call(makeRoutes(store), '/ssh-remote/health')
  assert.equal(answer.status, 200)

  // The 0.5.0 field list is frozen: redaction changes values, never the shape.
  assert.deepEqual(Object.keys(answer.json).sort(), [
    'anchors',
    'bridge',
    'checks',
    'counts',
    'generatedAt',
    'ok',
    'plugin',
    'revisions',
    'uptimeSec'
  ])
  assert.deepEqual(displayLeaks(answer.json, store), [])
  const text = JSON.stringify(answer.json)
  assert.equal(text.includes(store.root), false, 'the store root must not travel')
  assert.equal(text.includes('nativePath'), false)
  assert.doesNotMatch(text, /anchors[\\/]/iu)

  // Positive: the report still answers the operational question, and the
  // identity field the client matches on survives.
  assert.equal(answer.json.ok, true)
  assert.equal(answer.json.counts.workspaces, 1)
  assert.equal(answer.json.anchors.length, 1)
  assert.equal(answer.json.anchors[0].present, true)
  assert.equal(answer.json.anchors[0].workspaceId, 'ws-redact-4f2a')
  assert.ok(answer.json.checks.some((check) => check.id === 'anchor'))
  assert.ok(answer.json.revisions.native.length > 0)
})

test('a poisoned workspace name is masked at the /health boundary, not deleted', async (t) => {
  const store = await makeStore(t, { poisonName: true })
  const answer = await call(makeRoutes(store), '/ssh-remote/health')
  assert.equal(answer.status, 200)
  assert.deepEqual(displayLeaks(answer.json, store), [])
  // The row is still there and still says the anchor exists -- only the path
  // is gone, so "delete the field" is not what makes this test pass.
  assert.equal(answer.json.anchors.length, 1)
  assert.equal(answer.json.anchors[0].present, true)
  assert.equal(answer.json.anchors[0].name, REDACTED_PATH)
})

test('deep=1 is redacted too, and keeps the probe evidence', async (t) => {
  const store = await makeStore(t)
  const manager = {
    async status() {
      throw new Error(`EACCES ${store.root}/anchors/ws-redact-4f2a -> C:\\Temp\\dsh.log: retry later`)
    }
  }
  const answer = await call(makeRoutes(store, manager), '/ssh-remote/health?deep=1')
  assert.equal(answer.status, 200)
  assert.deepEqual(displayLeaks(answer.json, store), [])
  const text = JSON.stringify(answer.json)
  assert.equal(text.includes(store.root), false)
  assert.doesNotMatch(text, /C:\\\\Temp/u)

  const runtime = answer.json.checks.find((check) => check.id === 'runtime')
  assert.ok(runtime, 'deep=1 still produces the runtime check')
  assert.equal(runtime.state, 'warn')
  assert.equal(runtime.workspaces[0].state, 'error')
  // Positive: the useful half of the probe error is still readable.
  assert.match(runtime.workspaces[0].error, /EACCES/u)
  assert.match(runtime.workspaces[0].error, /retry later/u)
  assert.doesNotMatch(runtime.workspaces[0].error, /anchors|ws-redact/u)

  // buildHealth redacts the probe error itself, so even the internal report a
  // caller might log is clean for this surface.
  const report = await buildHealth({ store, manager, deep: true })
  assert.deepEqual(displayLeaks(report, store), [])
})

test('diagnostic payloads and their failures share the same redaction', async (t) => {
  const store = await makeStore(t)
  const manager = {
    async preflight() {
      return { ok: true, checks: [{ id: 'node', state: 'ok', detail: 'v22.23.2' }] }
    },
    async status() {
      return { state: 'running', httpStatus: 200, pid: 4242, error: `stale ${store.root}/anchors/ws-redact-4f2a` }
    },
    async logs() {
      return ['[remote] workdir /srv/proj', '[remote] token=abc123', 'local copy C:\\Temp\\dsh.log'].join('\n')
    }
  }
  const answer = await call(makeRoutes(store, manager), '/ssh-remote/diagnostics?id=h1')
  assert.equal(answer.status, 200)
  const text = JSON.stringify(answer.json)
  assert.equal(text.includes(store.root), false, 'the copied report must not carry the store root')
  assert.doesNotMatch(text, /anchors[\\/]/iu)
  assert.doesNotMatch(text, /abc123/u)
  assert.doesNotMatch(text, /C:/u)
  // Positive: the remote evidence a bug report needs is intact.
  assert.match(text, /\/srv\/proj/u)
  assert.match(text, /v22\.23\.2/u)
  assert.equal(answer.json.diagnostics.host.name, 'dev-1')

  // A failed preflight degrades inside the route (the page still renders), and
  // its one-line reason carries the same treatment.
  const degradedManager = {
    ...manager,
    async preflight() {
      throw new Error(`EACCES ${store.root}\\anchors\\ws-redact-4f2a: retry later`)
    }
  }
  const degraded = await call(makeRoutes(store, degradedManager), '/ssh-remote/diagnostics?id=h1')
  assert.equal(degraded.status, 200)
  assert.equal(degraded.json.diagnostics.preflight.degraded, true)
  assert.equal(degraded.json.diagnostics.preflight.error.includes(store.root), false)
  assert.doesNotMatch(degraded.json.diagnostics.preflight.error, /anchors[\\/]/iu)
  assert.match(degraded.json.diagnostics.preflight.error, /EACCES.*retry later/u)

  // The route's own 400 carries `message`/`hint`/`hintEn` through `redactText`.
  const failingPool = {
    ssh: { entries: new Map() },
    hostKeyFor() {
      throw Object.assign(new Error(`EACCES ${store.root}\\anchors\\ws-redact-4f2a`), {
        code: 'remote-connection-unknown',
        hint: `check ${store.root} and retry`,
        hintEn: `check ${store.root}`
      })
    }
  }
  const failed = await call(makeRoutes(store, manager, { pool: failingPool }), '/ssh-remote/diagnostics?id=h1')
  assert.equal(failed.status, 400)
  assert.equal(failed.json.ok, false)
  for (const field of ['error', 'hint', 'hintEn']) {
    assert.equal(typeof failed.json[field], 'string')
    assert.equal(failed.json[field].includes(store.root), false, `${field} must not carry the store root`)
    assert.doesNotMatch(failed.json[field], /anchors[\\/]/iu, `${field} must not carry an anchor path`)
  }
  assert.match(failed.json.error, /EACCES/u)
  assert.equal(failed.json.code, 'remote-connection-unknown')

  // The preflight route is the other diagnostic surface a user reads.
  const preflight = await call(makeRoutes(store, { ...manager, async preflight() {
    throw Object.assign(new Error(`EACCES ${store.root}\\anchors\\ws-redact-4f2a`), {
      code: 'remote-connection-unknown',
      hint: `check ${store.root} and retry`
    })
  } }), '/ssh-remote/hosts/preflight', { method: 'POST', body: { hostId: 'h1' } })
  assert.equal(preflight.status, 400)
  assert.equal(preflight.json.ok, false)
  assert.equal(preflight.json.error.includes(store.root), false)
  assert.doesNotMatch(preflight.json.error, /anchors[\\/]/iu)
  assert.ok(preflight.json.hint.length > 0, 'a catalogued failure still carries its hint')
})