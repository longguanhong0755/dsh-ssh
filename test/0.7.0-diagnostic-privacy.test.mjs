import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { redactText, redactValue } from '../lib/util.js'
import { registerHostExtraRoutes } from '../lib/routes/hosts-extra.js'

const context = { home: '/home/fixture', tmp: false }

test('wizard preflight filters successful responses in both languages without changing check results', async () => {
  const result = { ok: true, target: { version: '0.2.2-rc.5', engines: '>=22 <25' }, checks: [{
    id: 'registry', state: 'warn', title: '镜像不可达', titleEn: 'Registry unreachable',
    detail: 'https://demo:fixture@example.invalid/（HTTP 403）', detailEn: 'https://demo:fixture@example.invalid/ (HTTP 403)',
    hint: '密码：fixture，请重试', hintEn: 'token=fixture, retry', nativePath: '/fixture'
  }] }
  const routes = new Map()
  registerHostExtraRoutes({
    route: (path, handler) => routes.set(path, handler),
    store: { host: () => ({ id: 'sample' }), ...context },
    manager: { preflight: async () => result }
  })
  const req = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from('{"hostId":"sample"}') } }
  const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
  await routes.get('/ssh-remote/hosts/preflight')(req, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.doesNotMatch(JSON.stringify(res.body), /fixture|nativePath/u)
  const { preflight } = res.body
  assert.deepEqual(preflight.target, result.target)
  const [check] = preflight.checks
  for (const name of ['id', 'state', 'title', 'titleEn']) assert.equal(check[name], result.checks[0][name])
  for (const name of ['detail', 'detailEn']) assert.match(check[name], /example\.invalid.*HTTP 403/u)
  assert.match(check.hint, /请重试/u)
  assert.match(check.hintEn, /retry/u)
  assert.match(result.checks[0].hint, /fixture/u)
})

test('diagnostics hide quoted path tails with spaces while keeping remote paths and surrounding instructions', () => {
  const remote = 'Z:\\Project Files\\keep'
  for (const path of ['C:\\Folder Name\\fixture.txt', '\\\\server\\Shared Folder\\fixture', '/home/fixture/My Files/fixture.txt', 'anchors/ws-demo 123/fixture']) {
    assert.equal(redactText(`open '${path}' retry`, context), "open '[local path]' retry")
    assert.equal(redactText(`无法打开“${path}”，请重试`, context), '无法打开“[local path]”，请重试')
  }
  assert.equal(redactText(`remote "${remote}"`, { ...context, keep: [remote] }), `remote "${remote}"`)
  assert.equal(redactText('open "https://example.invalid/path"', context), 'open "https://example.invalid/path"')
})

test('diagnostic text and structured bilingual fields mask credentials without erasing ordinary hints', () => {
  const value = redactValue({
    nested: [{ password: 'fixture value', api_key: 'fixture', accessToken: 'fixture', secret: 'fixture' }],
    hint: '密码："fixture value"，请重试', hintEn: "'password': 'fixture value', retry",
    logs: ['Authorization: Basic Zml4dHVyZQ==', '令牌=fixture', '登录口令：fixture', 'API 密钥：fixture'],
    passwordStored: true, code: 'authentication-failed'
  }, context)
  assert.doesNotMatch(JSON.stringify(value), /fixture|Zml4dHVyZQ/u)
  assert.equal(value.hint, '密码：[redacted]，请重试')
  assert.equal(value.hintEn, "'password': [redacted], retry")
  assert.equal(value.passwordStored, true)
  assert.equal(value.code, 'authentication-failed')
  assert.equal(redactText('密码认证失败。请检查私钥和令牌。', context), '密码认证失败。请检查私钥和令牌。')
})

// Exercise the real dialog's button and text with a synthetic ready state. The
// fake clipboard only records the string, never reading or writing the desktop.
const source = readFileSync(new URL('../lib/client/56-diagnostics.js', import.meta.url), 'utf8')
function dialog(data, lang = 'en', copyOk = true) {
  let state = { phase: 'ready', data }
  let copied
  const DICT = { zh: {}, en: {} }
  const render = vm.runInNewContext(`${source}\n;DiagnosticsDialog`, {
    DICT, React: { Fragment: 'fragment' }, Icon: 'Icon', Modal: 'Modal',
    t: (key) => DICT[lang][key] || key,
    h: (type, props, ...children) => ({ type, props, children }),
    useEffect() {}, useState: () => [state, (update) => { state = update(state) }],
    copyText: async (text) => { copied = text; return copyOk }
  })
  const view = () => render({ host: { name: 'fixture-device' } })
  return {
    verdict: () => view().children[1].children[0],
    async copy() {
      const [, button] = view().props.footer.children[1].children
      button.props.onClick()
      await new Promise((resolve) => setImmediate(resolve))
      return { report: JSON.parse(copied), state }
    }
  }
}

test('copy button only shares constrained status, check ids, time and versions, with no free text or identities', async () => {
  const data = {
    at: '2026-01-01T00:00:00.000Z',
    host: { name: 'fixture-host', username: 'fixture-user' }, hostKey: { fingerprint: 'fixture-key' },
    workspace: { id: 'ws-fixture-id', remotePath: '/srv/fixture' }, logs: ['fixture log'],
    target: { version: '0.2.2-rc.5', engines: '>=22.15.0 <25', source: 'fixture' },
    status: { active: true, httpStatus: 200, pid: 4242, detail: 'fixture' },
    preflight: { ok: false, checks: [
      { id: 'home', state: 'error', detail: 'fixture', detailEn: 'fixture', hint: 'fixture', hintEn: 'fixture' },
      { id: 'fixture', state: 'warn' }, { id: 'node', state: 'fixture' }
    ] }, future: { password: 'fixture' }
  }
  for (const lang of ['en', 'zh']) {
    const { report, state } = await dialog(data, lang).copy()
    assert.equal(state.copied, true)
    assert.doesNotMatch(JSON.stringify(report), /fixture|4242/u)
    assert.equal(report[0].at, data.at)
    assert.equal(report[0].target.version, data.target.version)
    assert.equal(report[0].target.engines, data.target.engines)
    assert.deepEqual(report[0].status, { active: true, httpStatus: 200 })
    assert.deepEqual(report[0].preflight.checks[0], { id: 'home', state: 'error' })
    assert.equal(data.logs[0], 'fixture log')
  }
  const malformed = { ...data, target: { version: '0.2.2-fixture', engines: 'fixture' }, at: 'fixture', status: { active: 'fixture', httpStatus: 'fixture' } }
  assert.doesNotMatch(JSON.stringify((await dialog(malformed).copy()).report), /fixture/u)
  for (const httpStatus of ['200', '000']) {
    const { report } = await dialog({ ...data, status: { active: false, httpStatus } }).copy()
    assert.equal(report[0].status.httpStatus, httpStatus)
  }
})

test('an incomplete preflight does not give an all-clear and clipboard failures do not invite sharing raw logs', async () => {
  for (const lang of ['zh', 'en']) {
    for (const preflight of [{ ok: false, degraded: true, checks: [], error: 'fixture' }, { ok: true, degraded: true, checks: [{ id: 'transport', state: 'warn' }] }]) {
      const ui = dialog({ preflight }, lang, false)
      const verdict = ui.verdict()
      assert.match(verdict.props.className, /is-(warn|error)/u)
      assert.match(verdict.children[1].children[0], lang === 'zh' ? /未完成/u : /incomplete/iu)
      const { report, state } = await ui.copy()
      assert.equal(report[0].preflight.degraded, true)
      assert.equal(state.copied, false)
      assert.doesNotMatch(state.copyError, /手动选中|select the report/iu)
      assert.match(state.copyError, lang === 'zh' ? /复制失败/u : /could not copy/iu)
    }
  }
  assert.match(dialog({ preflight: { ok: true, checks: [{ id: 'node', state: 'ok' }] } }).verdict().props.className, /is-ok/u)
})
