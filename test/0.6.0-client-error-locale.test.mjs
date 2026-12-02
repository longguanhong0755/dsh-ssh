// 0.6.0 W5: an English UI must not show a Chinese failure sentence.
//
// The Host translates the actionable half of a catalogued failure (`hint` /
// `hintEn`) but sends the *message* exactly as the producer threw it, and most
// producers write the product language. `api()` therefore rewrites a Chinese
// message into English when — and only when — the UI language is English, and
// keeps the original sentence on the failure as `rawMessage`.
//
// Three contracts, all behavioural (the real part is executed in a vm with a
// stubbed fetch, no DOM and no network):
//   * zh UI: byte-identical to before. Same message, same hint, and no
//     `rawMessage` field appears on the failure at all;
//   * en UI: a Chinese message becomes the code's own English line, or one
//     generic sentence when the code has no line here — and the Chinese original
//     survives as `rawMessage`;
//   * a message that is already English is never rewritten, in either language,
//     so a producer's own wording cannot be silently dropped.
//
// This is presentation only: the response body is read, never changed. The wire
// shape stays pinned by `test/0.5.0-error-contract.test.mjs`, which this file
// does not touch.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { ERROR_CATALOG } from '../lib/errors.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = join(HERE, '..', 'lib', 'client')
const API = readFileSync(join(CLIENT_DIR, '20-api.js'), 'utf8')

/** The part body without its `// part:` header line. */
const BODY = API.slice(API.indexOf('\n') + 1)

/**
 * Run the real part and expose the helpers under test. `lang` is the UI
 * language, `payload` the JSON body a failed response returns.
 */
function harness({ lang = 'zh-CN', payload = {}, status = 500 } = {}) {
  const response = {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  }
  const document = { documentElement: { lang } }
  const context = {
    document,
    window: { location: { protocol: 'http:' } },
    fetch: async () => response,
    setTimeout,
    clearTimeout,
    AbortController,
    t: (key) => key,
    JSON,
    String,
    Error,
    console
  }
  return vm.runInNewContext(
    `(function () {\n${BODY}\nreturn { api, apiFailureMessage, rawFailureMessage, FAILURE_EN, CJK_TEXT, FAILURE_EN_GENERIC };\n})()`,
    context
  )
}

/** Run `api()` and return the failure it throws (asserting that it throws one). */
async function failureOf(options) {
  const { api } = harness(options)
  try {
    await api('GET', '/ssh-remote/test')
  } catch (error) {
    return error
  }
  assert.fail('api() must throw on a failed response')
}

const ZH_MESSAGE = '未检测到可用的 ssh-agent（SSH_AUTH_SOCK 未设置）：请先启动 ssh-agent 并加载私钥'

// ── the map itself ────────────────────────────────────────────────────────

test('英文表只覆盖真实存在的错误码，且每行都是英文', () => {
  const { FAILURE_EN } = harness()
  const keys = Object.keys(FAILURE_EN)
  assert.ok(keys.length > 0, 'the table is not empty')
  for (const code of keys) {
    assert.ok(ERROR_CATALOG[code], `${code} is a real ERROR_CATALOG code`)
  }
  for (const [code, line] of Object.entries(FAILURE_EN)) {
    assert.equal(typeof line, 'string', `${code} maps to a string`)
    assert.ok(line.trim().length > 0, `${code} is not empty`)
    assert.doesNotMatch(line, /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u, `${code} is English`)
    // No code is silently mapped to the generic sentence.
    assert.notEqual(line, harness().FAILURE_EN_GENERIC)
  }
})

test('中文表里没有英文表不认识的码：通用兜底句不含具体细节', () => {
  const { FAILURE_EN_GENERIC } = harness()
  assert.equal(typeof FAILURE_EN_GENERIC, 'string')
  assert.ok(FAILURE_EN_GENERIC.trim().length > 0)
  assert.doesNotMatch(FAILURE_EN_GENERIC, /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u)
  // A generic line names no device, code, path or port.
  assert.doesNotMatch(FAILURE_EN_GENERIC, /\d/u)
})

// ── zh path: byte-identical to before ─────────────────────────────────────

test('中文界面：消息原样透传，且失败对象上不出现 rawMessage', async () => {
  const payload = {
    ok: false, error: ZH_MESSAGE, code: 'ssh-agent-unavailable',
    hint: '先启动 ssh-agent', hintEn: 'Start ssh-agent first', retryable: false
  }
  const failure = await failureOf({ lang: 'zh-CN', payload, status: 400 })
  assert.equal(failure.message, ZH_MESSAGE, 'the Chinese sentence is untouched')
  assert.equal(failure.code, 'ssh-agent-unavailable')
  assert.equal(failure.hint, '先启动 ssh-agent', 'zh still prefers hint over hintEn')
  assert.equal(failure.retryable, false)
  assert.equal('rawMessage' in failure, false, 'no new field on the zh path')
})

test('中文界面：英文消息也不改写，任何消息都不加 rawMessage', async () => {
  const failure = await failureOf({
    lang: 'zh-CN',
    payload: { ok: false, error: 'Something already English', code: 'ssh-agent-unavailable' },
    status: 400
  })
  assert.equal(failure.message, 'Something already English')
  assert.equal('rawMessage' in failure, false)
})

test('中文界面：没有 error 字段时仍回落到 HTTP 状态码', async () => {
  const failure = await failureOf({ lang: 'zh-CN', payload: {}, status: 503 })
  assert.equal(failure.message, 'HTTP 503')
  assert.equal('rawMessage' in failure, false)
})

// ── en path: Chinese message replaced, original kept ──────────────────────

test('英文界面：中文消息换成该错误码的英文行，中文原文留在 rawMessage', async () => {
  const { FAILURE_EN } = harness()
  const payload = {
    ok: false, error: ZH_MESSAGE, code: 'ssh-agent-unavailable',
    hint: '先启动 ssh-agent', hintEn: 'Start ssh-agent, then retry.', retryable: false
  }
  const failure = await failureOf({ lang: 'en-US', payload, status: 400 })
  assert.equal(failure.message, FAILURE_EN['ssh-agent-unavailable'])
  assert.doesNotMatch(failure.message, /[\u3400-\u4dbf\u4e00-\u9fff]/u, 'the shown line has no CJK')
  assert.equal(failure.rawMessage, ZH_MESSAGE, 'the Host sentence survives')
  // Everything else is untouched: the same code, the English hint, retryable.
  assert.equal(failure.code, 'ssh-agent-unavailable')
  assert.equal(failure.hint, 'Start ssh-agent, then retry.')
  assert.equal(failure.retryable, false)
})

test('英文界面：码不在表里时用一句通用英文，并保留 rawMessage', async () => {
  const { FAILURE_EN, FAILURE_EN_GENERIC } = harness()
  // `file-missing` is thrown by lib/editor.js but is not in ERROR_CATALOG.
  assert.equal(ERROR_CATALOG['file-missing'], undefined, 'the fixture code is really outside the catalog')
  assert.equal(FAILURE_EN['file-missing'], undefined)
  const chinese = '文件不存在：/home/u/a.txt'
  const failure = await failureOf({
    lang: 'en-US',
    payload: { ok: false, error: chinese, code: 'file-missing' },
    status: 404
  })
  assert.equal(failure.message, FAILURE_EN_GENERIC)
  assert.equal(failure.rawMessage, chinese)
  // The generic line carries no detail from the original sentence.
  assert.doesNotMatch(failure.message, /home\/u|\/a\.txt/u)
})

test('英文界面：没有 code 的中文消息也只换成通用英文', async () => {
  const { FAILURE_EN_GENERIC } = harness()
  const chinese = '未知的 mode：sync'
  const failure = await failureOf({ lang: 'en-US', payload: { ok: false, error: chinese }, status: 400 })
  assert.equal(failure.message, FAILURE_EN_GENERIC)
  assert.equal(failure.rawMessage, chinese)
})

test('英文界面：本来就是英文的消息不改写，也不加 rawMessage', async () => {
  const failure = await failureOf({
    lang: 'en-US',
    payload: { ok: false, error: 'Connection refused', code: 'remote-host-unreachable' },
    status: 502
  })
  assert.equal(failure.message, 'Connection refused', 'a producer sentence in English is kept')
  assert.equal('rawMessage' in failure, false)
})

test('英文界面：HTTP 状态码兜底不受影响', async () => {
  const failure = await failureOf({ lang: 'en-US', payload: {}, status: 500 })
  assert.equal(failure.message, 'HTTP 500')
  assert.equal('rawMessage' in failure, false)
})

// ── the detector ──────────────────────────────────────────────────────────

test('CJK 检测覆盖常用与扩展区，纯英文/数字/emoji 不命中', () => {
  const { CJK_TEXT } = harness()
  for (const text of ['连接失败', '錯誤', '漢字', '𠀀𠀁']) {
    assert.ok(CJK_TEXT.test(text), `${text} is detected as Chinese`)
  }
  for (const text of ['Connection failed', 'HTTP 503', '', 'ünïcode', '🙂', 'ok ✅']) {
    assert.equal(CJK_TEXT.test(text), false, `${JSON.stringify(text)} is not Chinese`)
  }
})

test('只有中文界面之外的语言才改写：其他语言按原样显示', async () => {
  const failure = await failureOf({
    lang: 'ja-JP',
    payload: { ok: false, error: ZH_MESSAGE, code: 'ssh-agent-unavailable' },
    status: 400
  })
  assert.equal(failure.message, ZH_MESSAGE, 'only an English UI gets the English line')
  assert.equal('rawMessage' in failure, false)
})

// ── the rewrite is presentation-only ─────────────────────────────────────

test('20-api 不往请求或响应体里写字段：线上形状没变', () => {
  // The failure is built from the parsed body; nothing is written back into it.
  assert.doesNotMatch(BODY, /data\.(?:error|code|hint|hintEn|retryable)\s*=/u, 'no write into the payload')
  assert.doesNotMatch(BODY, /\berrorEn\b/u, 'no new wire field is invented')
  assert.doesNotMatch(BODY, /headers\[['"]?x-/u)
  // The request itself is still method + json body only.
  assert.match(BODY, /options\.headers\['content-type'\] = 'application\/json'/u)
})
