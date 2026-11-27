// 0.6.0 W4b-1: `lib/client/83-transfers.js` + `lib/client/39-styles-transfers.js`.
//
// Two layers of contract:
//   * behaviour: the pure formatters are evaluated from the real part source
//     (not re-implemented) so a null total never becomes a fake 100% bar, an
//     unknown state falls back to `transfers.state.unknown`, an ETA is never
//     invented, and a file name is only ever the basename of `currentFile`;
//   * source shape: the panel only talks to the four transfer routes, polls at
//     900ms behind a visibility check with real disposers, drives the progress
//     bar through the inline `--sshR-progress` variable, adds no literal colour,
//     and pairs every new dictionary key in zh/en.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectDictionaries, dictionaryDiff } from './i18n-parity.test.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = join(HERE, '..', 'lib', 'client')
const SOURCE = readFileSync(join(CLIENT_DIR, '83-transfers.js'), 'utf8')
const STYLE_SOURCE = readFileSync(join(CLIENT_DIR, '39-styles-transfers.js'), 'utf8')

/** The source text of one top-level `function name(...) { ... }` declaration. */
function functionSource(source, name) {
  const match = new RegExp(`^[ \\t]*function ${name}\\([^)]*\\) \\{`, 'mu').exec(source)
  assert.ok(match, `83-transfers.js has no function ${name}`)
  const start = match.index
  let index = start + match[0].length - 1 // the body's opening brace
  let depth = 0
  for (; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        index += 1
        break
      }
    }
  }
  return source.slice(start, index)
}

function stubT(key, vars) {
  const table = {
    'transfers.taskFiles': '{done}/{total} files',
    'transfers.taskUnnamed': 'Transfer'
  }
  let text = table[key] ?? key
  if (vars) for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const PURE_NAMES = [
  'transferStateKey',
  'transferPercent',
  'transferBytesText',
  'transferRateText',
  'transferEtaText',
  'transferBaseName',
  'transferTaskName'
]
const pure = new Function(
  't',
  `${PURE_NAMES.map((name) => functionSource(SOURCE, name)).join('\n')}\nreturn { ${PURE_NAMES.join(', ')} }`
)(stubT) // eslint-disable-line no-new-func

const TRANSFER_KEYS = [
  'transfers.title',
  'transfers.count',
  'transfers.refresh',
  'transfers.empty',
  'transfers.emptyHint',
  'transfers.upload',
  'transfers.loadFailed',
  'transfers.noHost',
  'transfers.cancel',
  'transfers.cancelling',
  'transfers.eta',
  'transfers.failedFallback',
  'transfers.taskFiles',
  'transfers.taskUnnamed',
  'transfers.state.queued',
  'transfers.state.running',
  'transfers.state.done',
  'transfers.state.failed',
  'transfers.state.cancelled',
  'transfers.state.unknown'
]

// ── part shape ────────────────────────────────────────────────────────────

test('分片头合法，正文不含 export / require / import', () => {
  assert.equal(SOURCE.split('\n')[0], '// part: 83-transfers -- transfer queue panel')
  assert.ok(!/\bexport\b/u.test(SOURCE), '正文不得出现 export')
  assert.ok(!/\brequire\s*\(/u.test(SOURCE), '正文不得出现 require(')
  assert.ok(!/\bimport\s+[\w{*]/u.test(SOURCE), '正文不得出现 import 语句')
})

test('组件与纯函数都是顶层 function 声明', () => {
  assert.match(SOURCE, /^ {4}function TransferQueue\(props\) \{/mu)
  assert.match(SOURCE, /^ {4}function TransferRow\(props\) \{/mu)
  for (const name of PURE_NAMES) assert.match(SOURCE, new RegExp(`^ {4}function ${name}\\(`, 'mu'))
  // The two props W4b-2 passes.
  assert.match(SOURCE, /const hostId = String\(\(props && props\.hostId\) \|\| ''\)/u)
  assert.match(SOURCE, /typeof props\.onOpenFiles === 'function'/u)
})

// ── pure formatters ───────────────────────────────────────────────────────

test('transferStateKey：已知态映射到 transfers.state.*，未知态回落 unknown', () => {
  assert.equal(pure.transferStateKey('queued'), 'transfers.state.queued')
  assert.equal(pure.transferStateKey('running'), 'transfers.state.running')
  assert.equal(pure.transferStateKey('done'), 'transfers.state.done')
  assert.equal(pure.transferStateKey('failed'), 'transfers.state.failed')
  assert.equal(pure.transferStateKey('cancelled'), 'transfers.state.cancelled')
  assert.equal(pure.transferStateKey('weird'), 'transfers.state.unknown')
  assert.equal(pure.transferStateKey(null), 'transfers.state.unknown')
  assert.equal(pure.transferStateKey(undefined), 'transfers.state.unknown')
})

test('transferPercent：totalBytes 缺失/为 0 返回 null，否则 0..100 整数', () => {
  assert.equal(pure.transferPercent({ totalBytes: 0, transferredBytes: 10 }), null)
  assert.equal(pure.transferPercent({ transferredBytes: 10 }), null)
  assert.equal(pure.transferPercent(null), null)
  assert.equal(pure.transferPercent({}), null)
  assert.equal(pure.transferPercent({ totalBytes: 200, transferredBytes: 100 }), 50)
  assert.equal(pure.transferPercent({ totalBytes: 3, transferredBytes: 1 }), 33)
  assert.equal(pure.transferPercent({ totalBytes: 100, transferredBytes: 0 }), 0)
  assert.equal(pure.transferPercent({ totalBytes: 100, transferredBytes: 250 }), 100)
  const pct = pure.transferPercent({ totalBytes: 7, transferredBytes: 2 })
  assert.ok(Number.isInteger(pct) && pct >= 0 && pct <= 100, 'percent is an integer in range')
})

test('transferBytesText / transferRateText：B/KiB/MiB/GiB 与人话速率', () => {
  assert.equal(pure.transferBytesText(0), '0 B')
  assert.equal(pure.transferBytesText(512), '512 B')
  assert.equal(pure.transferBytesText(1024), '1.0 KiB')
  assert.equal(pure.transferBytesText(1536), '1.5 KiB')
  assert.equal(pure.transferBytesText(1048576), '1.0 MiB')
  assert.equal(pure.transferBytesText(1073741824), '1.0 GiB')
  assert.equal(pure.transferBytesText(-1), '')
  assert.equal(pure.transferBytesText(undefined), '')
  assert.equal(pure.transferBytesText(NaN), '')
  assert.equal(pure.transferRateText(0), '')
  assert.equal(pure.transferRateText(undefined), '')
  assert.equal(pure.transferRateText(1024), '1.0 KiB/s')
})

test('transferEtaText：缺失/无意义返回空串，不伪造 0s', () => {
  for (const bad of [undefined, null, NaN, -5, 0, Infinity]) {
    assert.equal(pure.transferEtaText(bad), '', `eta ${String(bad)} has no meaningful text`)
  }
  assert.equal(pure.transferEtaText(0.4), '<1s')
  assert.equal(pure.transferEtaText(5), '5s')
  assert.equal(pure.transferEtaText(65), '1m 5s')
  assert.equal(pure.transferEtaText(3600), '1h 0m')
})

test('transferTaskName：单文件取 currentFile 的 basename，多文件用计数文案', () => {
  assert.equal(
    pure.transferTaskName({ files: { total: 1, done: 0 }, progress: { currentFile: 'C:\\Users\\me\\a.txt' } }),
    'a.txt'
  )
  assert.equal(
    pure.transferTaskName({ files: { total: 1 }, progress: { currentFile: '/var/log/build.log' } }),
    'build.log'
  )
  assert.equal(pure.transferTaskName({ files: { total: 1 }, progress: { currentFile: '/a/b/' } }), 'b')
  assert.equal(
    pure.transferTaskName({ files: { total: 3, done: 1 }, progress: { currentFile: '/x/y.txt' } }),
    '1/3 files'
  )
  assert.equal(pure.transferTaskName({ files: { total: 3, done: 3 }, progress: {} }), '3/3 files')
  assert.equal(pure.transferTaskName({ files: { total: 1 }, progress: {} }), 'Transfer')
  const base = pure.transferBaseName('C:\\dir\\sub\\file.bin')
  assert.equal(base, 'file.bin')
  assert.ok(!/[/\\]/u.test(base), 'basename never keeps a separator')
})

// ── route surface ─────────────────────────────────────────────────────────

test('只调用 /transfer/list|status|cancel|enqueue|retry 这五个路径', () => {
  const hits = [...SOURCE.matchAll(/\/ssh-remote\/transfer\/([a-z-]+)/gu)].map((match) => match[1])
  assert.ok(hits.length > 0, 'the panel talks to the transfer routes')
  const allowed = new Set(['list', 'status', 'cancel', 'enqueue', 'retry'])
  for (const name of hits) assert.ok(allowed.has(name), `unexpected endpoint ${name}`)
  // W4b-1 reads the list and posts the cancel; status/enqueue belong to W4b-2 and
  // retry to W4c-2b (a failed/cancelled task resumes from its `.part`).
  assert.ok(
    SOURCE.includes("api('GET', `/ssh-remote/transfer/list?hostId=${encodeURIComponent(hostId)}`)"),
    'the list call filters by hostId'
  )
  assert.ok(SOURCE.includes("api('POST', '/ssh-remote/transfer/cancel', { id })"), 'cancel posts the task id only')
  assert.ok(SOURCE.includes("api('POST', '/ssh-remote/transfer/retry', { id })"), 'retry posts the task id only')
})

// ── polling + visibility ──────────────────────────────────────────────────

test('轮询间隔 900，且每个 interval 都有 disposer（不裸用 setInterval）', () => {
  assert.match(SOURCE, /const TRANSFER_POLL_MS = 900/u)
  assert.match(SOURCE, /setInterval\(tick, TRANSFER_POLL_MS\)/u)
  const opened = (SOURCE.match(/setInterval\(/gu) || []).length
  const closed = (SOURCE.match(/clearInterval\(/gu) || []).length
  assert.ok(opened >= 1, 'the panel polls')
  assert.ok(closed >= opened, `every setInterval is cleared (${opened} opened, ${closed} cleared)`)
})

test('可见性：隐藏时不轮询，恢复可见立刻刷一次，监听有移除', () => {
  assert.match(SOURCE, /document\.visibilityState !== 'visible'/u, 'the tick skips a hidden page')
  assert.match(SOURCE, /document\.visibilityState === 'visible'/u, 'becoming visible refreshes at once')
  assert.match(SOURCE, /addEventListener\('visibilitychange', onVisibility\)/u)
  assert.match(SOURCE, /removeEventListener\('visibilitychange', onVisibility\)/u)
  assert.doesNotMatch(SOURCE, /addEventListener\('keydown'/u, 'no new global keyboard listener')
})

// ── progress bar + colour ─────────────────────────────────────────────────

test('进度条用内联 --sshR-progress，pct 为 null 时显示不确定态', () => {
  assert.ok(SOURCE.includes("'--sshR-progress': percent + '%'"), 'the fill width is an inline CSS variable')
  assert.match(SOURCE, /'data-indeterminate': percent === null \? 'true' : 'false'/u)
  assert.match(STYLE_SOURCE, /var\(--sshR-progress/u, 'the stylesheet reads the variable')
})

test('无裸颜色 / 无 #rrggbb（组件与样式两处）', () => {
  for (const text of [SOURCE, STYLE_SOURCE]) {
    assert.doesNotMatch(text, /#[0-9a-fA-F]{3,8}\b/u)
    assert.doesNotMatch(text, /\boklch\s*\(/iu)
  }
})

// ── i18n ──────────────────────────────────────────────────────────────────

test('i18n：新增 key 在 zh/en 成对，字典整体无单边 key', () => {
  const dictionaries = collectDictionaries(CLIENT_DIR)
  const { missingEn, missingZh } = dictionaryDiff(dictionaries)
  assert.deepEqual({ missingEn, missingZh }, { missingEn: [], missingZh: [] })
  for (const key of TRANSFER_KEYS) {
    assert.ok(dictionaries.zh.has(key), `missing zh key ${key}`)
    assert.ok(dictionaries.en.has(key), `missing en key ${key}`)
  }
  const used = new Set([...SOURCE.matchAll(/t\('(transfers\.[a-zA-Z0-9_.]+)'/gu)].map((match) => match[1]))
  for (const key of used) {
    assert.ok(dictionaries.zh.has(key) && dictionaries.en.has(key), `used-but-unpaired ${key}`)
  }
})
