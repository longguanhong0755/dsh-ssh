// 0.6.0 W9-2: the client's global unhandled-failure guard.
//
// The client parts contain 171 `void someAsync()` fire-and-forget calls. When one
// rejects, nothing is listening: the panel stays clean, the state goes stale and
// the next poll paints the old snapshot back. This round does not touch those call
// sites; it installs one idempotent pair of window listeners in `apply()` so an
// *escaped* failure still leaves a redacted console line, a counter
// (`window.__dshSshUnhandled`) and at most one quiet notice every 30 s.
//
// Method: the guard is a contiguous block of `90-apply.js` that needs nothing but
// `window`, `console`, `DICT`, `t()` and `showFilesNotice()`. The test slices that
// block out of the real part and compiles it with a fake window, so the handlers,
// the counters, the throttle and the redactor all run for real (no copy of the
// logic lives in the test). The only thing asserted statically is the shape a
// behavior cannot show: idempotence wiring, `try/catch` wrapping, i18n pairs.
//
// Not covered here: an actual rejection inside the running Web GUI. That needs
// clicking through the app; this file is static + pure-function evidence only.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Imported for the suite it registers, not for its exports: the guard adds a
// shared `app.*` key, so the whole-client zh/en parity tests belong to this
// file's run too. They are *not* called again from here: one scan of all the
// parts takes ~6 s (the collector re-walks the concatenated source for every
// key it maps back to a file), so the guard's own i18n check stays on 90.
import './i18n-parity.test.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = join(HERE, '..', 'lib', 'client')
const PART = /^\d\d-[a-z0-9-]+\.js$/u
const APPLY = readFileSync(join(CLIENT_DIR, '90-apply.js'), 'utf8')

const GUARD_START = "const UNHANDLED_GLOBAL = '__dshSshUnhandled'"
const GUARD_END = 'Object.assign(DICT.zh, {'
const GUARD = (() => {
  const from = APPLY.indexOf(GUARD_START)
  const to = APPLY.indexOf(GUARD_END)
  assert.ok(from >= 0, 'the guard block is missing from 90-apply.js')
  assert.ok(to > from, 'the guard block must come before the DICT assignment')
  // Start at the section comment so the slice is self-contained and readable.
  return APPLY.slice(APPLY.lastIndexOf('// ── W9-2', from), to)
})()

const EXPORTS = [
  'unhandledState',
  'unhandledReasonText',
  'redactClientText',
  'describeUnhandled',
  'showUnhandledNotice',
  'reportUnhandled',
  'onUnhandledRejection',
  'onWindowScriptError',
  'installUnhandledGuard',
  'disposeUnhandledGuard',
  'UNHANDLED_GLOBAL',
  'UNHANDLED_TEXT_LIMIT',
  'UNHANDLED_NOTICE_MIN_MS',
  'UNHANDLED_LOG_PREFIX'
]

/**
 * Compiles the real guard block against a stub host and returns its internals.
 * `showFilesNotice` / `t` are recorded instead of rendered: the notice component
 * itself is 84's, and 84 is not this task's file.
 */
function loadGuard(options = {}) {
  const added = []
  const removed = []
  const warns = []
  const notices = []
  const tCalls = []
  const fakeWindow = {
    addEventListener(name, handler) { added.push({ name, handler }) },
    removeEventListener(name, handler) { removed.push({ name, handler }) }
  }
  const fakeConsole = { warn: (...args) => warns.push(args.join(' ')) }
  const DICT = { zh: {}, en: {} }
  const t = (key) => { tCalls.push(key); return `T:${key}` }
  const showFilesNotice = (text) => { notices.push(text) }
  const factory = new Function(
    'window',
    'console',
    'DICT',
    't',
    'showFilesNotice',
    'Date',
    `${GUARD}\nreturn { ${EXPORTS.join(', ')} }`
  )
  const internals = factory(fakeWindow, fakeConsole, DICT, t, showFilesNotice, options.Date || Date)
  return { internals, fakeWindow, added, removed, warns, notices, tCalls, DICT }
}

/** An `unhandledrejection`-shaped event; `preventDefault` counts as swallowing. */
function rejectionEvent(reason) {
  return { type: 'unhandledrejection', reason, prevented: 0, preventDefault() { this.prevented += 1 } }
}

// ── 1. listeners, idempotence, disposer ──────────────────────────────────

test('apply() 装 unhandledrejection 与 error 两个监听器，且重复调用不再挂', () => {
  const { added, internals, fakeWindow } = loadGuard()
  assert.equal(internals.installUnhandledGuard(), internals.disposeUnhandledGuard, 'install returns its disposer')
  assert.deepEqual(added.map((entry) => entry.name), ['unhandledrejection', 'error'])
  // The counter object is published at install time, not only on first failure.
  assert.equal(fakeWindow.__dshSshUnhandled, internals.unhandledState)
  assert.deepEqual({ ...internals.unhandledState }, { rejections: 0, errors: 0, last: '' })
  // Second apply (plugin reloaded without unload) must not stack listeners.
  assert.equal(internals.installUnhandledGuard(), null)
  assert.equal(added.length, 2, 'still exactly one pair of listeners')
})

test('清理函数按名字移除两个监听器，重复清理是空操作', () => {
  const { internals, removed } = loadGuard()
  const dispose = internals.installUnhandledGuard()
  dispose()
  assert.deepEqual(removed.map((entry) => entry.name), ['unhandledrejection', 'error'])
  dispose()
  assert.equal(removed.length, 2, 'a second dispose does not remove twice')
})

test('安装幂等标记是模块级的 installed 变量', () => {
  assert.match(APPLY, /let unhandledGuardInstalled = false/u)
  assert.match(GUARD, /if \(unhandledGuardInstalled\) return null/u)
  assert.match(GUARD, /unhandledGuardInstalled = true/u)
  // apply() wires the disposer through ctx.effect, and only when it installed.
  const applyHead = APPLY.slice(APPLY.indexOf('function apply(ctx)'), APPLY.indexOf('ensureCss()'))
  assert.match(applyHead, /const stopUnhandledGuard = installUnhandledGuard\(\)/u)
  assert.match(applyHead, /ctx\.effect\(\(\) => stopUnhandledGuard, 'dsh-ssh-remote\.unhandled-guard'\)/u)
})

test('安装在 apply() 最早期：任何 DOM 触达（ensureCss）之前', () => {
  const applyAt = APPLY.indexOf('function apply(ctx) {')
  const installAt = APPLY.indexOf('installUnhandledGuard()', applyAt)
  const cssAt = APPLY.indexOf('ensureCss()', applyAt)
  assert.ok(installAt > applyAt && installAt < cssAt, 'the guard goes in before ensureCss()')
})

// ── 2. handlers never throw, never swallow ───────────────────────────────

// What "the whole body is wrapped" means, statically: a guard body may open with
// statements that cannot throw -- a declaration of a literal (`let text = ''`),
// a pure early return (`if (!installed) return`) or a literal reset -- and the
// first statement that can do real work must be `try {`. The `try` must have a
// `catch` and the guard must not rethrow: `try/finally` or a rethrowing `catch`
// would let the second failure escape, which is the exact thing this layer
// exists to prevent. The predicate is self-tested at the bottom of the test with
// synthetic bodies, so relaxing it cannot silently make it vacuous.
const LITERAL = "(?:''|\"\"|null|undefined|true|false|-?\\d[\\d_]*(?:\\.\\d+)?)"
const CANNOT_THROW = new RegExp(
  '^(?:' +
    `(?:const|let|var) [A-Za-z_$][\\w$]* = ${LITERAL};?` +
    `|[A-Za-z_$][\\w$.]* = ${LITERAL};?` +
    `|if \\([^()]*\\) return(?: ${LITERAL}|[A-Za-z_$][\\w$]*)?;?` +
    ')$',
  'u'
)
const TRY_HEAD = 'try {'

/**
 * Lines of `function <name>(`'s body in `source`. The body ends at the first
 * line that starts with `}` at or left of the signature's indentation (the guard
 * functions all open their body on the signature line and never nest a brace at
 * that level), so no brace counting over regex literals is needed.
 */
function bodyLinesOf(source, name) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line.trimStart().startsWith(`function ${name}(`))
  assert.ok(start >= 0, `missing function ${name}`)
  const indent = lines[start].match(/^\s*/u)[0].length
  const open = lines[start].indexOf('{')
  assert.ok(open > 0, `${name}(): expected the body to open on the signature line`)
  const body = [lines[start].slice(open + 1)]
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith('}') && lines[i].match(/^\s*/u)[0].length <= indent) break
    body.push(lines[i])
  }
  return body
}

/**
 * The first body statement that can do real work, or `null` once `try {` is the
 * next statement. `<no try {>` when the body ends before any `try` was found.
 */
function firstRiskyLine(body) {
  for (const raw of body) {
    const line = raw.trim()
    if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) continue
    if (line === TRY_HEAD) return null
    if (CANNOT_THROW.test(line)) continue
    return line
  }
  return '<no try {>'
}

/** Throws unless every statement in `function <name>(` that can throw sits inside
 *  a `try { ... } catch` and the catch does not rethrow. Exported so the check can
 *  be pointed at a deliberately-broken copy of the same source from outside the
 *  test (see the self-test at the bottom of the guard-shape test). */
export function assertGuardedBody(source, name) {
  const body = bodyLinesOf(source, name)
  const risky = firstRiskyLine(body)
  assert.equal(risky, null, `${name}(): the first statement that can throw must sit inside try {; found: ${risky}`)
  const text = body.join('\n')
  assert.match(text, /^\s*\} catch(?: \([^)]*\))? \{/mu, `${name}(): the try needs a catch`)
  assert.doesNotMatch(text, /^\s*throw\b/mu, `${name}(): a guard must not rethrow`)
}

test('两个入口 handler 与上报路径整体包在 try/catch 里', () => {
  for (const name of [
    'onUnhandledRejection',
    'onWindowScriptError',
    'reportUnhandled',
    'showUnhandledNotice',
    'describeUnhandled',
    'unhandledReasonText',
    'redactClientText',
    'installUnhandledGuard',
    'disposeUnhandledGuard'
  ]) {
    assertGuardedBody(GUARD, name)
  }

  // The predicate above was widened on purpose, so prove it still fails on the
  // shapes it exists to catch. Synthetic sources only: the product part is not
  // touched, and the positive cases are the exact shapes of the real code.
  const body = (statements) => `function probe(window) {\n${statements}\n}`
  assert.doesNotThrow(() => assertGuardedBody(body('  try {\n    work()\n  } catch {\n  }'), 'probe'))
  assert.doesNotThrow(() => assertGuardedBody(
    body("  let text = ''\n  if (!window) return null\n  try {\n    text = work()\n  } catch {\n    text = ''\n  }"),
    'probe'
  ))
  // A naked call, or a call hidden in a declaration, must not pass as preamble.
  assert.throws(() => assertGuardedBody(body("  reportUnhandled('rejections', window)"), 'probe'),
    /first statement that can throw must sit inside try \{; found: reportUnhandled/u)
  assert.throws(() => assertGuardedBody(body('  const text = work()\n  try {\n    use(text)\n  } catch {\n  }'), 'probe'),
    /found: const text = work\(\)/u)
  // An early return is only "safe" while its condition cannot run code.
  assert.throws(() => assertGuardedBody(body('  if (work()) return null\n  try {\n    use()\n  } catch {\n  }'), 'probe'),
    /found: if \(work\(\)\) return null/u)
  // No try at all, try/finally, and a rethrowing catch all still fail.
  assert.throws(() => assertGuardedBody(body("  let text = ''"), 'probe'), /<no try \{>/u)
  assert.throws(() => assertGuardedBody(body('  try {\n    work()\n  } finally {\n  }'), 'probe'), /the try needs a catch/u)
  assert.throws(() => assertGuardedBody(
    body('  try {\n    work()\n  } catch (error) {\n    throw error\n  }'),
    'probe'
  ), /a guard must not rethrow/u)

  // Same probe against the real product text, unwrapped in memory only: remove
  // `describeUnhandled`'s `try {` and the relaxed predicate must fail on the now
  // naked `text = redactClientText(...)` call. This is what proves the widening
  // did not turn "is this body guarded?" into a tautology.
  const UNWRAPPED = GUARD.replace(
    /function describeUnhandled\(reason\) \{\n\s*let text = ''\n\s*try \{\n(\s*text = redactClientText)/u,
    "function describeUnhandled(reason) {\n      let text = ''\n$1"
  )
  assert.notEqual(UNWRAPPED, GUARD, 'the unwrap fixture must actually change the source')
  assert.doesNotThrow(() => assertGuardedBody(GUARD, 'describeUnhandled'), 'the real body passes')
  assert.throws(
    () => assertGuardedBody(UNWRAPPED, 'describeUnhandled'),
    /describeUnhandled\(\): the first statement that can throw must sit inside try \{; found: text = redactClientText/u
  )
})

test('handler 吃得下 null / undefined / 字符串 / DOMException / 循环引用 / 会抛的 getter，且绝不二次抛错', () => {
  const { internals } = loadGuard()
  internals.installUnhandledGuard()
  const circular = { message: '' }
  circular.self = circular
  const explosive = Object.defineProperty({}, 'message', { get() { throw new Error('getter blew up') } })
  const domException = Object.assign(Object.create(null), { name: 'NotAllowedError', message: 'user denied' })
  const reasons = [null, undefined, '', '直接抛字符串', new Error('boom'), domException, circular, explosive, 0, false, Symbol('s'), 10n]
  for (const reason of reasons) {
    assert.doesNotThrow(() => internals.onUnhandledRejection(rejectionEvent(reason)))
  }
  // Every rejection is counted, including the unreadable ones.
  assert.equal(internals.unhandledState.rejections, reasons.length)
  // An unreadable reason still yields a readable sentence, not an empty `last`.
  assert.equal(internals.describeUnhandled(explosive), 'unknown error')
  assert.equal(internals.describeUnhandled(null), 'null')
  assert.equal(internals.describeUnhandled(domException), 'NotAllowedError: user denied')
  assert.match(internals.describeUnhandled(circular), /\[circular\]/u)
  assert.equal(internals.unhandledState.last, '10', 'the last reason was 10n')
})

test('只接脚本错误：资源加载错误（target 是元素）被忽略，真正的脚本错误计数', () => {
  const { internals, fakeWindow } = loadGuard()
  internals.installUnhandledGuard()
  const element = { tagName: 'IMG' }
  internals.onWindowScriptError({ target: element, message: 'Failed to load', error: null })
  assert.equal(internals.unhandledState.errors, 0, 'resource errors are not ours')
  internals.onWindowScriptError({ target: fakeWindow, message: 'Uncaught ReferenceError: x', error: null })
  internals.onWindowScriptError({ target: undefined, message: 'Uncaught TypeError', error: new TypeError('bad') })
  assert.equal(internals.unhandledState.errors, 2)
  assert.equal(internals.unhandledState.rejections, 0)
  assert.match(internals.unhandledState.last, /bad/u)
})

test('兜底不吞掉浏览器自己的报错：从不 preventDefault', () => {
  const { internals } = loadGuard()
  internals.installUnhandledGuard()
  const event = rejectionEvent(new Error('boom'))
  internals.onUnhandledRejection(event)
  assert.equal(event.prevented, 0)
  assert.doesNotMatch(GUARD, /preventDefault\(/u)
})

// ── 3. normalisation + redaction ─────────────────────────────────────────

test('计数对象形状固定 {rejections, errors, last}，last 是可读单行且已脱敏', () => {
  const { internals, warns } = loadGuard()
  internals.installUnhandledGuard()
  internals.onUnhandledRejection(rejectionEvent(new Error('write C:\\Users\\a\\secret.txt with Bearer abc failed')))
  assert.deepEqual(Object.keys(internals.unhandledState).sort(), ['errors', 'last', 'rejections'])
  assert.equal(internals.unhandledState.rejections, 1)
  assert.equal(internals.unhandledState.errors, 0)
  const last = internals.unhandledState.last
  assert.doesNotMatch(last, /a\\secret\.txt/u, 'no local path in the counter')
  assert.doesNotMatch(last, /Bearer abc/u, 'no credential in the counter')
  assert.match(last, /\[local path\]/u)
  assert.match(last, /\[redacted\]/u)
  assert.doesNotMatch(last, /\n/u, 'one line')
  assert.equal(warns.length, 1)
  assert.ok(warns[0].startsWith('[dsh-ssh-remote] 未处理的异步错误: '), warns[0])
  assert.ok(warns[0].includes(last), 'the console line carries the same redacted sentence')
})

test('脱敏：Windows 盘符、`/` 绝对路径、Bearer、token=、password=、URL userinfo', () => {
  const { internals } = loadGuard()
  const cases = [
    ['open C:\\Users\\a\\b\\file.txt failed', /\[local path\]/u, /Users/u],
    ['ENOENT /home/a/b/file.txt', /\[local path\]/u, /home\/a\/b/u],
    ['at D:/work/repo/lib/x.js:12', /\[local path\]/u, /work\/repo/u],
    ['Authorization: Bearer abc.def-123', /Bearer \[redacted\]/u, /abc\.def/u],
    ['GET /x?token=abc123', /token=\[redacted\]/u, /abc123/u],
    ['password=hunter2', /password=\[redacted\]/u, /hunter2/u],
    ['ssh://user:pw@host:22', /ssh:\/\/\[redacted\]@host:22/u, /:pw@/u]
  ]
  for (const [input, kept, gone] of cases) {
    const out = internals.redactClientText(input)
    assert.match(out, kept)
    assert.doesNotMatch(out, gone, `still leaks in: ${out}`)
  }
  // A URL is not this machine's layout and must stay readable.
  assert.equal(internals.redactClientText('see https://example.test/a/b'), 'see https://example.test/a/b')
})

test('短句截断到 200 字符，超长错误不把计数对象撑爆', () => {
  const { internals } = loadGuard()
  internals.installUnhandledGuard()
  internals.onUnhandledRejection(rejectionEvent(new Error('x'.repeat(4000))))
  assert.ok(internals.unhandledState.last.length <= 201, `length ${internals.unhandledState.last.length}`)
  assert.match(internals.unhandledState.last, /…$/u)
  assert.equal(internals.UNHANDLED_TEXT_LIMIT, 200)
})

test('循环引用被标成 [circular]，不是抛错也不是空串', () => {
  const { internals } = loadGuard()
  const circular = { code: 'x' }
  circular.self = circular
  assert.match(internals.unhandledReasonText(circular), /\[circular\]/u)
})

// ── 4. user hint: throttled, and reuses 84's notice ──────────────────────

test('用户提示最多 30 秒一次，走 84 既有的 showFilesNotice + 自己的 i18n key', () => {
  assert.match(GUARD, /const UNHANDLED_NOTICE_MIN_MS = 30000/u)
  let now = 1_000_000
  const { internals, notices, tCalls } = loadGuard({ Date: { now: () => now } })
  internals.installUnhandledGuard()
  internals.onUnhandledRejection(rejectionEvent(new Error('first')))
  assert.equal(notices.length, 1)
  assert.deepEqual(tCalls, ['app.unhandledError'])
  internals.onUnhandledRejection(rejectionEvent(new Error('second')))
  assert.equal(notices.length, 1, 'throttled inside 30 s')
  assert.equal(internals.unhandledState.rejections, 2, 'but still counted')
  now += 29_999
  internals.onUnhandledRejection(rejectionEvent(new Error('third')))
  assert.equal(notices.length, 1, 'still inside the window')
  now += 1
  internals.onUnhandledRejection(rejectionEvent(new Error('fourth')))
  assert.equal(notices.length, 2, 'one hint per 30 s')
})

test('提示组件本身失败也不影响计数与日志', () => {
  const added = []
  const warns = []
  const factory = new Function(
    'window',
    'console',
    'DICT',
    't',
    'showFilesNotice',
    `${GUARD}\nreturn { installUnhandledGuard, onUnhandledRejection, unhandledState }`
  )
  const internals = factory(
    { addEventListener: (name, handler) => added.push({ name, handler }), removeEventListener() {} },
    { warn: (...args) => warns.push(args.join(' ')) },
    { zh: {}, en: {} },
    (key) => key,
    () => { throw new Error('notice host exploded') }
  )
  internals.installUnhandledGuard()
  assert.doesNotThrow(() => internals.onUnhandledRejection(rejectionEvent(new Error('boom'))))
  assert.equal(internals.unhandledState.rejections, 1)
  assert.equal(warns.length, 1)
})

// ── 5. i18n pair, declared in 90's own block ─────────────────────────────

test('app.unhandledError 在 90-apply.js 自己的 DICT 块里成对声明', () => {
  const zhBlock = APPLY.slice(APPLY.indexOf('Object.assign(DICT.zh, {'))
  const enBlock = APPLY.slice(APPLY.indexOf('Object.assign(DICT.en, {'))
  const zhPair = /^\s*Object\.assign\(DICT\.zh, \{\s*'app\.unhandledError': '([^']+)'/u.exec(zhBlock)
  const enPair = /^\s*Object\.assign\(DICT\.en, \{\s*'app\.unhandledError': '([^']+)'/u.exec(enBlock)
  assert.ok(zhPair, 'the zh copy sits in 90 own zh block')
  assert.ok(enPair, 'the en copy sits in 90 own en block')
  assert.match(zhPair[1], /[\u4e00-\u9fff]/u, 'the zh copy is Chinese')
  assert.doesNotMatch(enPair[1], /[\u4e00-\u9fff]/u, 'the en copy is English')
  assert.notEqual(zhPair[1], enPair[1])
  // 90 owns exactly one pair of blocks, so the new key is not side-loaded elsewhere.
  assert.equal([...APPLY.matchAll(/Object\.assign\(DICT\.zh, \{/gu)].length, 1, '90 declares one zh block')
  assert.equal([...APPLY.matchAll(/Object\.assign\(DICT\.en, \{/gu)].length, 1, '90 declares one en block')
  // ...and no *other* part declares the key on its own: a one-sided copy
  // somewhere else would slip past the block check above. Whole-client zh/en
  // parity is the imported i18n-parity suite's job; it runs once in this same
  // command, so it is not repeated here (a full scan costs ~6 s).
  const otherDeclarers = readdirSync(CLIENT_DIR)
    .filter((name) => PART.test(name) && name !== '90-apply.js')
    .filter((name) => readFileSync(join(CLIENT_DIR, name), 'utf8').includes("'app.unhandledError'"))
  assert.deepEqual(otherDeclarers, [], 'only 90 declares app.unhandledError')
})

// ── 6. this layer does not replace per-call-site handling ────────────────

test('兜底只观不吞：不动那 171 个调用点，也不假装修好它们', () => {
  // One call site for the whole plugin, not one per surface (the declaration
  // itself is not a call: filter `function installUnhandledGuard()` out first).
  const calls = [...APPLY.replace(/function installUnhandledGuard\(\)/gu, '').matchAll(/installUnhandledGuard\(\)/gu)]
  assert.equal(calls.length, 1)
  // No promise plumbing smuggled in: the guard never touches Promise or `void`
  // (the section comment mentions `void`; only code lines count).
  const code = GUARD.split('\n').filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*')).join('\n')
  assert.doesNotMatch(code, /\bPromise\b/u)
  assert.doesNotMatch(code, /\bvoid\s/u)
})