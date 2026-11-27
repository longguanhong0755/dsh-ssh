// 0.6.0 W5a-2 (B-06 client half): the line-level diff panel inside the conflict
// card of the remote editor bridge (`84-remote-files.js`), its styles in
// `38-styles-files.js` and its paired zh/en keys.
//
// The Host route is frozen (task-111):
//   GET /ssh-remote/files/conflict-diff?editId=<id>
//     * available:true  -> { hunks:[{op:'ctx'|'del'|'add', before, after, text}],
//                          truncated, baselineLines, remoteLines }
//     * available:false -> { reason:'not-in-conflict'|'too-large'|'binary'|'no-baseline' }
// and the diff direction is baseline → remote: `del` is a line the *remote*
// removed, `add` one the remote introduced. These tests read the real part
// sources (this repo has no DOM test environment and takes no new deps), plus
// two tiny `new Function` harnesses that exercise the pure helpers with a fake
// `h`/`t` -- no React, no fetch, no browser.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectDictionaries, dictionaryDiff } from './i18n-parity.test.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = join(HERE, '..', 'lib', 'client')
const FILES = readFileSync(join(CLIENT_DIR, '84-remote-files.js'), 'utf8')
const STYLE = readFileSync(join(CLIENT_DIR, '38-styles-files.js'), 'utf8')

/** The source text of one top-level `function name(...) { ... }` declaration. */
function functionSource(source, name) {
  const match = new RegExp(`^[ \\t]*function ${name}\\([^)]*\\) \\{`, 'mu').exec(source)
  assert.ok(match, `no top-level function ${name} in this part`)
  const open = match.index + match[0].length - 1 // the body's opening brace
  return source.slice(match.index, open + braced(source, open).length)
}

/** The balanced `{ ... }` slice whose opening brace sits at `open`. */
function braced(source, open) {
  assert.equal(source[open], '{', 'braced() must start at an opening brace')
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open, index + 1)
    }
  }
  assert.fail('unterminated block')
}

/** The object literal assigned by `const NAME = { ... }`. */
function constObject(source, name) {
  const marker = `const ${name} = `
  const at = source.indexOf(marker)
  assert.ok(at >= 0, `no ${marker.trim()} declaration`)
  const open = source.indexOf('{', at + marker.length)
  assert.ok(open > 0, `${name} is not an object literal`)
  return braced(source, open)
}

const SUMMARY = functionSource(FILES, 'RemoteFileConflictSummary')
const DIFF = functionSource(FILES, 'RemoteFileConflictDiff')
const NOTICE = functionSource(FILES, 'conflictDiffNotice')
const TOGGLE_MARKER = 'const toggleDiff = async () => {'
const TOGGLE = (() => {
  const at = SUMMARY.indexOf(TOGGLE_MARKER)
  assert.ok(at > 0, 'the conflict card declares the expand handler')
  return braced(SUMMARY, SUMMARY.indexOf('{', at + TOGGLE_MARKER.length - 1))
})()
const REASONS = constObject(FILES, 'REMOTE_DIFF_REASONS')

const DIFF_KEYS = [
  'editor.diffToggle',
  'editor.diffHide',
  'editor.diffHint',
  'editor.diffLines',
  'editor.diffLoading',
  'editor.diffFailed',
  'editor.diffEmpty',
  'editor.diffTruncated',
  'editor.diffTooLarge',
  'editor.diffBinary',
  'editor.diffUnavailable'
]

const DIFF_CLASSES = [
  'sshR-files-diff',
  'sshR-files-diff-toggle',
  'sshR-files-diff-hint',
  'sshR-files-diff-note',
  'sshR-files-diff-hunks',
  'sshR-files-diff-row',
  'sshR-files-diff-no',
  'sshR-files-diff-text'
]

// ── the expand toggle ─────────────────────────────────────────────────────

test('冲突卡片有「查看远端改动」按钮：稳定 testid + 展开状态 + 复用紧凑按钮外观', () => {
  assert.match(SUMMARY, /const \[diffOpen, setDiffOpen\] = useState\(false\)/u)
  assert.ok(SUMMARY.includes("'data-testid': 'file-conflict-diff-toggle'"), 'the toggle carries the stable test id')
  assert.ok(SUMMARY.includes("'aria-expanded': diffOpen ? 'true' : 'false'"), 'the toggle reports its state')
  // The shell button wrapper does not forward data-testid, so the toggle is a
  // plain <button> wearing the existing compact toolbar-button class.
  assert.match(SUMMARY, /className: 'sshR-files-tool-btn sshR-files-diff-toggle'/u)
  assert.ok(SUMMARY.includes("onClick: () => { void toggleDiff() }"), 'the click drives the handler')
  assert.match(SUMMARY, /diffOpen \? t\('editor\.diffHide'\) : t\('editor\.diffToggle'\)/u)
  // Adjacent actions still render with or without the folder shortcut.
  assert.match(SUMMARY, /onOpenDir\s*\?\s*h\(Btn, \{ size: 'sm', kind: 'ghost', onClick: onOpenDir \}/u)
})

test('展开才请求：请求只发生在点击回调里，组件体顶层没有无条件的 fetch', () => {
  const calls = [...FILES.matchAll(/api\('GET',/gu)].filter((match) => FILES.slice(match.index, match.index + 200).includes('conflict-diff'))
  assert.equal(calls.length, 1, 'exactly one conflict-diff request in the part')
  const callAt = FILES.indexOf("api('GET', `/ssh-remote/files/conflict-diff")
  assert.ok(callAt > 0, 'the route is called through api()')
  // The call sits inside the click handler's balanced block ...
  const toggleStart = FILES.indexOf(TOGGLE_MARKER)
  assert.ok(callAt > toggleStart, 'the request lives after the handler declaration')
  assert.ok(callAt < toggleStart + TOGGLE.length, 'the request lives inside the handler block')
  // ... and nothing before it in the component fetches on mount/render.
  const beforeHandler = SUMMARY.slice(0, SUMMARY.indexOf(TOGGLE_MARKER))
  assert.doesNotMatch(beforeHandler, /api\(/u, 'nothing in the component body requests before the click')
  const mountEffect = SUMMARY.slice(SUMMARY.indexOf('useEffect('), SUMMARY.indexOf('}, [])'))
  assert.ok(mountEffect.length > 0, 'the unmount guard is an effect')
  assert.doesNotMatch(mountEffect, /api\(/u, 'the mount effect only sets the unmount flag')
})

test('收起只丢弃，不请求；请求参数只有 editId', () => {
  const callAt = TOGGLE.indexOf("api('GET',")
  assert.ok(callAt > 0, 'the handler issues the request')
  const collapse = TOGGLE.slice(0, callAt)
  assert.match(collapse, /if \(diffOpen\) \{/u, 'the handler branches on the open state first')
  assert.match(collapse, /setDiffOpen\(false\)/u)
  assert.match(collapse, /setDiff\(null\)/u, 'collapsing drops what was fetched')
  assert.doesNotMatch(collapse, /api\(/u, 'collapsing never touches the network')
  const request = TOGGLE.slice(callAt)
  assert.ok(request.includes('/ssh-remote/files/conflict-diff?editId='), 'the query is the edit id')
  assert.ok(request.includes('encodeURIComponent(editId)'), 'the id is encoded')
  assert.doesNotMatch(request, /&/u, 'editId is the only query parameter')
  assert.match(TOGGLE, /if \(!editId\) \{[\s\S]*?setDiffState\('failed'\)/u, 'a missing id fails instead of asking')
  // No body: a GET with only the URL, so no local path can ride along.
  assert.doesNotMatch(TOGGLE, /api\('GET',[^)]*,\s*\{/u, 'the request carries no body')
})

test('离开冲突态即丢弃：卸载后晚到的响应不再写回状态', () => {
  assert.match(SUMMARY, /const mountedRef = useRef\(true\)/u)
  assert.match(SUMMARY, /useEffect\(\(\) => \{[\s\S]*?mountedRef\.current = true[\s\S]*?return \(\) => \{ mountedRef\.current = false \}[\s\S]*?\}, \[\]\)/u)
  assert.match(TOGGLE, /if \(!mountedRef\.current\) return/u, 'a late response is dropped after unmount')
  // The card itself is only mounted while the bar is in the conflict state.
  assert.match(FILES, /state === 'conflict'[\s\S]{0,120}h\(RemoteFileConflictSummary/u)
})

// ── the four unavailable reasons ──────────────────────────────────────────

test('四种 reason 各有一句 i18n 文案，未知 reason 兜底也不空白', () => {
  for (const reason of ['not-in-conflict', 'too-large', 'binary', 'no-baseline']) {
    assert.ok(REASONS.includes(`'${reason}'`), `the mapping names ${reason}`)
  }
  assert.ok(REASONS.includes("'too-large': 'editor.diffTooLarge'"))
  assert.ok(REASONS.includes("'binary': 'editor.diffBinary'"))
  assert.ok(REASONS.includes("'not-in-conflict': 'editor.diffUnavailable'"))
  assert.ok(REASONS.includes("'no-baseline': 'editor.diffUnavailable'"))
  const notice = new Function('t', 'REMOTE_DIFF_REASONS', `${NOTICE}\nreturn conflictDiffNotice`)(
    (key) => `T:${key}`,
    new Function(`return ${REASONS}`)() // eslint-disable-line no-new-func
  )
  assert.equal(notice('too-large'), 'T:editor.diffTooLarge')
  assert.equal(notice('binary'), 'T:editor.diffBinary')
  assert.equal(notice('not-in-conflict'), 'T:editor.diffUnavailable')
  assert.equal(notice('no-baseline'), 'T:editor.diffUnavailable')
  assert.equal(notice('something-new'), 'T:editor.diffUnavailable', 'an unknown reason still says something')
  assert.equal(notice(''), 'T:editor.diffUnavailable')
  assert.match(DIFF, /data\.available !== true[\s\S]*?conflictDiffNotice/u, 'available:false goes through the mapping')
})

test('可用/不可用的四种界面态：loading、failed、unavailable、empty 各有文案', () => {
  for (const key of ['editor.diffLoading', 'editor.diffFailed', 'editor.diffEmpty']) {
    assert.ok(DIFF.includes(`t('${key}')`), `${key} is rendered`)
  }
  assert.match(DIFF, /data\.available !== true/u)
  assert.match(DIFF, /shown\.length === 0/u)
  assert.ok(DIFF.includes("t('editor.diffHint')"), 'the direction hint is always shown')
  assert.match(DIFF, /data\.truncated === true\)? \|\| hunks\.length > shown\.length/u)
  assert.ok(DIFF.includes("t('editor.diffTruncated', { count: shown.length })"))
  assert.ok(DIFF.includes("t('editor.diffLines', { before: beforeLines, after: afterLines })"))
})

// ── rendering, exercised with a fake h/t ──────────────────────────────────

function fakeH(type, props, ...children) {
  return { type, props: props || {}, children: children.flat() }
}
function fakeT(key, vars) {
  if (!vars) return key
  return `${key} ${JSON.stringify(vars)}`
}
function renderDiff(data, state) {
  const notice = new Function('t', 'REMOTE_DIFF_REASONS', `${NOTICE}\nreturn conflictDiffNotice`)(
    fakeT,
    new Function(`return ${REASONS}`)() // eslint-disable-line no-new-func
  )
  const factory = new Function(
    'h',
    't',
    'conflictDiffNotice',
    'REMOTE_DIFF_MAX_ROWS',
    `${functionSource(FILES, 'conflictDiffLineNo')}\n${DIFF}\nreturn RemoteFileConflictDiff`
  )
  const Component = factory(fakeH, fakeT, notice, 400)
  return Component({ data, state })
}
function texts(node, out = []) {
  if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
  else if (node && Array.isArray(node.children)) for (const child of node.children) texts(child, out)
  return out
}
function find(node, predicate) {
  if (node && predicate(node)) return node
  if (node && Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = find(child, predicate)
      if (hit) return hit
    }
  }
  return null
}

test('hunks 渲染：等宽行号列 + data-op，add/del 缺的一侧行号为空', () => {
  const tree = renderDiff({
    available: true,
    reason: '',
    hunks: [
      { op: 'ctx', before: 12, after: 12, text: 'unchanged' },
      { op: 'del', before: 13, after: null, text: 'remote removed this' },
      { op: 'add', before: null, after: 13, text: 'remote added this' }
    ],
    truncated: false,
    baselineLines: 20,
    remoteLines: 19
  }, 'ready')
  assert.equal(tree.props.className, 'sshR-files-diff')
  const rows = tree.children
    .filter((child) => child && child.props)
    .flatMap((child) => (child.children || []).filter((row) => row && row.props && row.props['data-op']))
  assert.equal(rows.length, 3, 'one row per hunk')
  assert.deepEqual(rows.map((row) => row.props['data-op']), ['ctx', 'del', 'add'])
  const [ctx, del, add] = rows
  assert.deepEqual(texts(ctx), ['12', '12', 'unchanged'])
  assert.deepEqual(texts(del), ['13', '', 'remote removed this'])
  assert.deepEqual(texts(add), ['', '13', 'remote added this'])
  assert.equal(rows[0].children[0].props.className, 'sshR-files-diff-no')
  assert.equal(rows[0].children[2].props.className, 'sshR-files-diff-text')
  assert.ok(texts(tree).includes('editor.diffLines {"before":20,"after":19}'))
  assert.ok(texts(tree).includes('editor.diffHint'))
})

test('渲染态覆盖：二进制 / 不可用 / 无差异 / 截断 / 加载中 / 失败', () => {
  const binary = texts(renderDiff({ available: false, reason: 'binary', hunks: [], truncated: false }, 'ready'))
  assert.ok(binary.includes('editor.diffBinary'))
  assert.ok(!binary.includes('editor.diffEmpty'), 'unavailable is not the same as identical')

  const large = texts(renderDiff({ available: false, reason: 'too-large', hunks: [], truncated: false }, 'ready'))
  assert.ok(large.includes('editor.diffTooLarge'))

  const stale = texts(renderDiff({ available: false, reason: 'no-baseline', hunks: [], truncated: false }, 'ready'))
  assert.ok(stale.includes('editor.diffUnavailable'))

  const identical = texts(renderDiff({ available: true, reason: '', hunks: [], truncated: false, baselineLines: 3, remoteLines: 3 }, 'ready'))
  assert.ok(identical.includes('editor.diffEmpty'))

  const truncated = texts(renderDiff({
    available: true,
    reason: '',
    hunks: [{ op: 'add', before: null, after: 1, text: 'x' }],
    truncated: true,
    baselineLines: 1,
    remoteLines: 2
  }, 'ready'))
  assert.ok(truncated.some((text) => text.startsWith('editor.diffTruncated')), 'truncated says how much is shown')

  assert.ok(texts(renderDiff(null, 'loading')).includes('editor.diffLoading'))
  assert.ok(texts(renderDiff(null, 'failed')).includes('editor.diffFailed'))
})

test('行数上限：超出 400 行只渲染 400 行并给出截断提示', () => {
  const hunks = Array.from({ length: 500 }, (unused, index) => ({ op: 'ctx', before: index + 1, after: index + 1, text: `line ${index + 1}` }))
  const tree = renderDiff({ available: true, reason: '', hunks, truncated: false, baselineLines: 500, remoteLines: 500 }, 'ready')
  const rows = tree.children
    .filter((child) => child && child.props)
    .flatMap((child) => (child.children || []).filter((row) => row && row.props && row.props['data-op']))
  assert.equal(rows.length, 400)
  assert.ok(texts(tree).some((text) => text === 'editor.diffTruncated {"count":400}'))
})

// ── i18n ──────────────────────────────────────────────────────────────────

test('i18n：editor.diff.* 中英成对，且只声明在 84', () => {
  const dictionaries = collectDictionaries(CLIENT_DIR)
  assert.deepEqual(dictionaryDiff(dictionaries), { missingEn: [], missingZh: [] })
  for (const key of DIFF_KEYS) {
    for (const lang of ['zh', 'en']) {
      const where = dictionaries[lang].get(key)
      assert.ok(where, `missing ${lang} key ${key}`)
      assert.equal(where.file, '84-remote-files.js', `${key} (${lang}) is declared in ${where.file}, expected 84`)
    }
  }
  // Every literal `t('editor.diff…')` in the part is paired.
  for (const match of FILES.matchAll(/t\('(editor\.diff[a-zA-Z0-9_.]*)'/gu)) {
    const key = match[1]
    assert.ok(dictionaries.zh.has(key) && dictionaries.en.has(key), `used-but-unpaired key ${key}`)
  }
})

test('方向文案：zh 说「你打开时 / 远端」，en 说 "you opened / remote"', () => {
  // Read the values straight out of the two Object.assign blocks: the
  // dictionary collector only keeps locations, not text.
  const zhBlock = FILES.slice(FILES.indexOf('Object.assign(DICT.zh, {'), FILES.indexOf('Object.assign(DICT.en, {'))
  const enBlock = FILES.slice(FILES.indexOf('Object.assign(DICT.en, {'), FILES.indexOf('const REMOTE_FILES_PREFIX'))
  const value = (block, key) => {
    const match = new RegExp(`'${key}': '([^']*)'`, 'u').exec(block)
    assert.ok(match, `${key} is declared in its block`)
    return match[1]
  }
  assert.match(value(zhBlock, 'editor.diffHint'), /你打开时/u)
  assert.match(value(zhBlock, 'editor.diffHint'), /远端/u)
  assert.match(value(enBlock, 'editor.diffHint'), /you opened/u)
  assert.match(value(enBlock, 'editor.diffHint'), /remote/u)
  assert.match(value(zhBlock, 'editor.diffTooLarge'), /文件太大/u)
  assert.match(value(zhBlock, 'editor.diffBinary'), /二进制/u)
  assert.match(value(zhBlock, 'editor.diffToggle'), /远端/u)
})

// ── styles ────────────────────────────────────────────────────────────────

test('样式：每个新类在 38-styles-files.js 有规则，行号与内容对齐', () => {
  for (const name of DIFF_CLASSES) {
    assert.ok(FILES.includes(name), `84 does not use ${name}`)
    assert.ok(STYLE.includes(`.${name}{`) || STYLE.includes(`.${name} `) || STYLE.includes(`.${name}[`), `38 has no rule for .${name}`)
  }
  assert.match(STYLE, /\.sshR-files-diff-no\{[^}]*text-align:right/u, 'line numbers are right-aligned so the columns line up')
  assert.match(STYLE, /\.sshR-files-diff-no\{[^}]*font-variant-numeric:tabular-nums/u)
  assert.match(STYLE, /\.sshR-files-diff-hunks\{[^}]*font-family:var\(--dsw-font-markdown-code-block-font-family\)/u, 'mono face from a --dsw-font-* token')
  assert.match(STYLE, /\.sshR-files-diff-row\{[^}]*display:flex/u)
  assert.match(STYLE, /\.sshR-files-diff-text\{[^}]*white-space:pre/u)
  // Op tones come from the tokens the edit bar already uses.
  assert.match(STYLE, /\.sshR-files-diff-row\[data-op="add"\][^{]*\{[^}]*--dsw-alias-state-success-primary/u)
  assert.match(STYLE, /\.sshR-files-diff-row\[data-op="del"\][^{]*\{[^}]*--dsw-alias-state-error-primary/u)
})

test('样式：不引入裸颜色，只用 --dsw-* token / color-mix', () => {
  assert.doesNotMatch(STYLE, /#[0-9a-fA-F]{3,8}\b/u)
  assert.doesNotMatch(STYLE, /\boklch\s*\(/iu)
  const diffCss = STYLE.slice(STYLE.indexOf('.sshR-files-diff'), STYLE.indexOf('/* Narrow preview tab'))
  assert.ok(diffCss.length > 0, 'the diff rules are in this part')
  for (const declaration of diffCss.matchAll(/(?:color|background|border|font-family)\s*:[^;}]+/gu)) {
    const text = declaration[0]
    if (/transparent|none|inherit|currentColor/u.test(text)) continue
    assert.match(text, /var\(--dsw-|color-mix\(in srgb,var\(--dsw-/u, `no token in: ${text}`)
  }
})

// ── privacy + timers ──────────────────────────────────────────────────────

test('隐私：diff 面板只显示内容与行号，不出现临时路径 / anchors / ws- / nativePath', () => {
  for (const source of [SUMMARY, DIFF, TOGGLE]) {
    assert.doesNotMatch(source, /localPath|localDir|nativePath|anchors\/|\bws-/u)
    assert.doesNotMatch(source, /console\./u)
    assert.doesNotMatch(source, /\b(?:import|export|require)\b/u)
  }
  // Only the edit id crosses the wire: no host id, no remote path in the query.
  assert.doesNotMatch(TOGGLE, /conflict-diff\?[^`]*&/u)
  assert.doesNotMatch(TOGGLE, /hostId|remotePath|path=/u)
})

test('定时器/监听器：84 的 setInterval/setTimeout 仍然全部有清理，diff 面板不加新的', () => {
  const count = (source, pattern) => (source.match(pattern) || []).length
  assert.ok(count(FILES, /setInterval\(/gu) >= 1, 'the status poll still exists')
  assert.ok(
    count(FILES, /clearInterval\(/gu) >= count(FILES, /setInterval\(/gu),
    'every setInterval in 84 is cleared'
  )
  assert.ok(
    count(FILES, /clearTimeout\(/gu) >= count(FILES, /setTimeout\(/gu),
    'every setTimeout in 84 is cleared'
  )
  for (const source of [SUMMARY, DIFF]) {
    assert.doesNotMatch(source, /setInterval\(|setTimeout\(/u, 'the diff panel schedules nothing')
    assert.doesNotMatch(source, /addEventListener\(/u, 'the diff panel registers no listener')
  }
})