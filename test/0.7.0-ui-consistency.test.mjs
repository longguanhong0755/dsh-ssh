import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const CLIENT_DIR = fileURLToPath(new URL('../lib/client/', import.meta.url))
const readPart = (name) => readFileSync(join(CLIENT_DIR, name), 'utf8')

const PRIMITIVES = readPart('35-ui-primitives.js')
const STORE = readPart('50-panel-store.js')
const LIST = readPart('51-panel-list.js')
const PANE = readPart('52-hosts-pane.js')
const DETAIL = readPart('53-device-detail.js')
const FLOW = readPart('40-background-flow.js')
const CODE_CHIP_CSS = readPart('36-styles-codechip.js')

/** The real function source, found by its top-level name (no brace-in-string). */
function extractFunction(source, name) {
  const start = source.search(new RegExp(`^[ \\t]*function ${name}\\(`, 'm'))
  assert.notEqual(start, -1, `missing function ${name}`)
  const body = source.indexOf(') {', start)
  assert.notEqual(body, -1, `missing body for ${name}`)
  let depth = 0
  for (let i = body + 2; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`unterminated function ${name}`)
}

function h(type, props, ...children) {
  const node = { type, props: { ...(props || {}) } }
  if (children.length === 1) node.props.children = children[0]
  else if (children.length > 1) node.props.children = children
  return node
}

const MESSAGES = {
  'common.errorCode': '错误码：{code}',
  'common.retry': '重试',
  'common.unknownError': '未知错误',
  'panel.attentionTitle': '需要处理',
  'panel.attentionMore': '还有 {count} 项',
  'panel.attentionLess': '收起'
}

function t(key, vars = {}) {
  let text = MESSAGES[key] ?? key
  for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const runtime = new Function(
  'h', 't', 'Icon', 'Btn', 'IconBtn', 'StateDot', 'PANEL_ATTENTION_LIMIT', 'panelAttentionActionLabel',
  [
    extractFunction(PRIMITIVES, 'joinClasses'),
    extractFunction(PRIMITIVES, 'CodeChip'),
    extractFunction(PRIMITIVES, 'ErrorRow'),
    extractFunction(PANE, 'PanelFieldError'),
    extractFunction(LIST, 'NeedAttentionSection'),
    'return { CodeChip, ErrorRow, PanelFieldError, NeedAttentionSection }'
  ].join('\n')
)(
  h, t, 'Icon', 'Btn', 'IconBtn', 'StateDot', 4,
  (item) => item.action === 'connect' ? '重试连接' : '查看'
)

function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (!node || typeof node !== 'object') return
  visit(node)
  if (node.props) walk(node.props.children, visit)
}

function nodes(tree) {
  const found = []
  walk(tree, (node) => { if (node.type) found.push(node) })
  return found
}

function hasClass(node, name) {
  return typeof node.props?.className === 'string' && node.props.className.split(/\s+/u).includes(name)
}

function codeChips(tree) {
  return nodes(tree).filter((node) => node.props?.['data-code-chip'] === 'true')
}

test('CodeChip is the one shared code surface, not a per-component copy', () => {
  assert.match(PRIMITIVES, /function CodeChip\(props\)/u)
  assert.match(PRIMITIVES, /exports\.CodeChip = CodeChip/u)
  assert.match(extractFunction(PRIMITIVES, 'ErrorRow'), /CodeChip\(\{ code: props\.code \}\)/u)
  assert.match(extractFunction(PANE, 'PanelFieldError'), /typeof CodeChip === 'function'/u)
  assert.match(extractFunction(PANE, 'PanelFieldError'), /CodeChip\(\{ code: codeText \}\)/u)
  assert.match(extractFunction(LIST, 'NeedAttentionSection'), /CodeChip\(\{ code: item\.code \}\)/u)
  assert.doesNotMatch(extractFunction(PANE, 'PanelFieldError'), /fontSize:\s*'11px'/u)
})

test('CodeChip renders the short code, full title and localized accessible name', () => {
  const chip = runtime.CodeChip({ code: 'ssh-timeout' })
  assert.equal(chip.type, 'span')
  assert.equal(chip.props.className, 'rem-pillchip')
  assert.equal(chip.props.title, 'ssh-timeout')
  assert.equal(chip.props['data-code-chip'], 'true')
  assert.equal(chip.props['aria-label'], '错误码：ssh-timeout')
  assert.equal(chip.props.children, 'ssh-timeout')
  assert.equal(chip.props.style, undefined)
})

test('CodeChip omits missing/blank codes and never truncates the title', () => {
  assert.equal(runtime.CodeChip({ code: '' }), null)
  assert.equal(runtime.CodeChip({ code: '   ' }), null)
  assert.equal(runtime.CodeChip({ code: null }), null)
  assert.equal(runtime.CodeChip({}), null)
  assert.equal(runtime.CodeChip({ code: 0 }).props.children, '0')

  const long = `ssh-${'a'.repeat(140)}`
  const chip = runtime.CodeChip({ code: `  ${long}  ` })
  assert.equal(chip.props.children, long)
  assert.equal(chip.props.title, long)
})

test('ErrorRow uses CodeChip when a code exists and keeps message/detail/actions', () => {
  let retried = 0
  let dismissed = 0
  const tree = runtime.ErrorRow({
    message: '连接失败',
    detail: 'SSH 连接超时',
    code: 'ssh-timeout',
    onRetry: () => { retried += 1 },
    onDismiss: () => { dismissed += 1 }
  })
  const chips = codeChips(tree)
  assert.equal(chips.length, 1)
  assert.equal(chips[0].props.className, 'rem-pillchip')
  assert.equal(chips[0].props.title, 'ssh-timeout')
  assert.equal(chips[0].props.children, 'ssh-timeout')
  assert.equal(chips[0].props['aria-label'], '错误码：ssh-timeout')

  const details = nodes(tree).filter((node) => hasClass(node, 'sshR-error-detail'))
  assert.equal(details.length, 1, 'the code must not be rendered as another detail line')
  assert.equal(details[0].props.children, 'SSH 连接超时')

  const retryButton = nodes(tree).find((node) => node.type === 'Btn')
  const dismissButton = nodes(tree).find((node) => node.type === 'IconBtn')
  assert.ok(retryButton)
  assert.ok(dismissButton)
  retryButton.props.onClick()
  dismissButton.props.onClick()
  assert.equal(retried, 1)
  assert.equal(dismissed, 1)

  assert.equal(codeChips(runtime.ErrorRow({ message: '连接失败' })).length, 0)
  assert.equal(codeChips(runtime.ErrorRow({ message: '连接失败', code: '  ' })).length, 0)
})

test('PanelFieldError uses the shared chip without its old inline style', () => {
  const tree = runtime.PanelFieldError({ id: 'host-err', message: '请填写线路地址', code: 'host-required' })
  assert.equal(tree.props.role, 'alert')
  assert.equal(tree.props.id, 'host-err')
  const chips = codeChips(tree)
  assert.equal(chips.length, 1)
  assert.equal(chips[0].props.className, 'rem-pillchip')
  assert.equal(chips[0].props.title, 'host-required')
  assert.equal(chips[0].props.children, 'host-required')
  assert.equal(chips[0].props['aria-label'], '错误码：host-required')
  assert.equal(chips[0].props.style, undefined)
  assert.equal(codeChips(runtime.PanelFieldError({ id: 'x', message: '错了' })).length, 0)
  assert.equal(runtime.PanelFieldError({ id: 'x', message: '' }), null)
})

test('NeedAttentionSection shows a chip only when the model item carries a code', () => {
  const item = {
    hostId: 'host-1',
    hostName: 'gpu-box',
    tone: 'danger',
    reason: '连接失败',
    detail: 'SSH 握手超时',
    action: 'connect',
    code: 'ssh-timeout'
  }
  const withCode = runtime.NeedAttentionSection({ items: [item] })
  const chips = codeChips(withCode)
  assert.equal(chips.length, 1)
  assert.equal(chips[0].props.title, 'ssh-timeout')
  assert.equal(chips[0].props.children, 'ssh-timeout')
  assert.equal(chips[0].props['aria-label'], '错误码：ssh-timeout')
  assert.ok(nodes(withCode).some((node) => node.props?.className === 'sshR-panel-attention-reasonline'))
  assert.ok(nodes(withCode).some((node) => hasClass(node, 'sshR-panel-attention-reason') && node.props.children === '连接失败 · SSH 握手超时'))
  assert.ok(nodes(withCode).some((node) => hasClass(node, 'sshR-panel-attention-name') && node.props.children === 'gpu-box'))
  assert.equal(nodes(withCode).filter((node) => node.type === 'button').length, 2)

  const withoutCode = runtime.NeedAttentionSection({ items: [{ ...item, code: undefined }] })
  assert.equal(codeChips(withoutCode).length, 0)
  assert.ok(nodes(withoutCode).some((node) => hasClass(node, 'sshR-panel-attention-reason')))
  assert.equal(runtime.NeedAttentionSection({ items: [] }), null)
})

test('the shared chip stylesheet keeps the capsule readable and single-line', () => {
  assert.match(CODE_CHIP_CSS, /^\/\/ part: 36-styles-codechip -- /u)
  assert.match(CODE_CHIP_CSS, /addCss\(CODE_CHIP_CSS, 'sshR-code-chip'\)/u)
  assert.match(CODE_CHIP_CSS, /\.rem-pillchip\[data-code-chip\]\{/u)
  assert.match(CODE_CHIP_CSS, /color:var\(--dsw-alias-label-caption\)/u)
  assert.match(CODE_CHIP_CSS, /border:0\.5px solid var\(--dsw-alias-border-l2\)/u)
  assert.match(CODE_CHIP_CSS, /font-size:var\(--dsw-font-xxxs-11-font-size\)/u)
  assert.match(CODE_CHIP_CSS, /max-width:100%/u)
  assert.match(CODE_CHIP_CSS, /overflow:hidden/u)
  assert.match(CODE_CHIP_CSS, /text-overflow:ellipsis/u)
  assert.match(CODE_CHIP_CSS, /white-space:nowrap/u)
  assert.match(CODE_CHIP_CSS, /cursor:default/u)
  assert.match(CODE_CHIP_CSS, /\.sshR-panel-attention-reasonline\[data-code-chip\]|\.sshR-panel-attention-reasonline \[data-code-chip\]/u)
  assert.doesNotMatch(CODE_CHIP_CSS, /#[0-9a-f]{3,8}\b|oklch\(/iu)
})

/** One `Object.assign(DICT.<lang>, {...})` block, including one-line blocks. */
function dictBlocks(source, lang) {
  const lines = source.split(/\r?\n/u)
  const marker = `Object.assign(DICT.${lang}, {`
  const blocks = []
  for (let start = 0; start < lines.length; start += 1) {
    if (!lines[start].includes(marker)) continue
    if (lines[start].trimEnd().endsWith('})')) {
      blocks.push(lines[start])
      continue
    }
    let end = start + 1
    for (; end < lines.length; end += 1) {
      if (/^\s*\}\)\s*$/u.test(lines[end])) break
    }
    assert.ok(end < lines.length, `unterminated ${marker} block at line ${start + 1}`)
    blocks.push(lines.slice(start, end + 1).join('\n'))
    start = end
  }
  return blocks
}

/** Baseline DICT (10 + 11) with every part override applied in build order. */
function effectiveDictionary() {
  const base = new Function(`${readPart('10-i18n-zh.js')}\n${readPart('11-i18n-en.js')}\nreturn DICT`)()
  for (const file of readdirSync(CLIENT_DIR).filter((name) => name.endsWith('.js')).sort()) {
    const source = readPart(file)
    for (const lang of ['zh', 'en']) {
      const blocks = dictBlocks(source, lang)
      if (blocks.length) new Function('DICT', blocks.join('\n'))(base)
    }
  }
  return base
}

test('effective zh/en copy uses workspace and the one delete-device action', () => {
  const DICT = effectiveDictionary()
  const zh = DICT.zh
  const en = DICT.en

  assert.equal(zh['common.errorCode'], '错误码：{code}')
  assert.equal(en['common.errorCode'], 'Error code: {code}')
  assert.equal(zh['row.edit'], '编辑工作区')
  assert.equal(en['row.edit'], 'Edit workspace')
  assert.equal(zh['row.name'], '工作区名称')
  assert.equal(en['row.name'], 'Workspace name')
  assert.equal(zh['row.delete'], '删除工作区')
  assert.equal(en['row.delete'], 'Delete workspace')
  assert.equal(zh['row.deleteTitle'], '删除工作区')
  assert.equal(en['row.deleteTitle'], 'Delete workspace')
  assert.match(zh['row.deleteBody'], /只从本机删除/u)
  assert.match(zh['row.deleteBody'], /工作区/u)
  assert.match(en['row.deleteBody'], /^Deleted from this machine only\. The workspace /u)
  assert.equal(zh['row.deleting'], '正在删除…')
  assert.equal(en['row.deleting'], 'Deleting…')

  assert.equal(zh['device.removeDevice'], '删除设备')
  assert.equal(en['device.removeDevice'], 'Delete device')
  assert.equal(zh['device.removeDeviceTitle'], '删除这个设备？')
  assert.equal(en['device.removeDeviceTitle'], 'Delete this device?')
  assert.match(zh['device.removeDeviceDescription'], /工作区记录/u)
  assert.match(en['device.removeDeviceDescription'], /workspace records/u)
  assert.equal(zh['device.hideProjectDeviceNames'], '隐藏工作区行的设备名')
  assert.equal(en['device.hideProjectDeviceNames'], 'Hide device names in workspace rows')
  assert.match(zh['device.hideProjectDeviceNamesDescription'], /工作区行/u)
  assert.match(en['device.hideProjectDeviceNamesDescription'], /workspace rows/u)

  assert.equal(zh['panel.projects.openUnavailable'], '暂时不能打开：这个工作区还没有在本机 DSH 中建立')
  assert.equal(en['panel.projects.openUnavailable'], 'Cannot open yet: this workspace has not been set up in your local DSH')

  for (const key of ['job.interrupted', 'job.unconfirmed', 'job.unconfirmedMissing']) {
    assert.match(zh[key], /设备和工作区状态/u, key)
    assert.match(en[key], /device and workspace state/u, key)
  }
})

test('no effective user-facing copy still says 项目 / project / 移除设备', () => {
  const DICT = effectiveDictionary()
  const zhLegacy = /项目|移除设备|移除这个设备|正在移除/u
  const enLegacy = /\bprojects?\b|remove device|remove this device|removing/iu
  // `{projects}` in panel.summary is an interpolation variable consumed by 51,
  // not English prose; only the rendered sentence counts.
  const withoutPlaceholders = (text) => String(text ?? '').replace(/\{[a-zA-Z0-9_]+\}/gu, '')
  const remaining = Object.keys(DICT.zh).filter((key) =>
    zhLegacy.test(DICT.zh[key] ?? '') || enLegacy.test(withoutPlaceholders(DICT.en[key]))
  ).sort()
  assert.deepEqual(remaining, [])

  // 40's three sentences are ours and must be clean in both languages.
  for (const key of ['job.interrupted', 'job.unconfirmed', 'job.unconfirmedMissing']) {
    assert.doesNotMatch(DICT.zh[key], zhLegacy, key)
    assert.doesNotMatch(DICT.en[key], enLegacy, key)
  }
  assert.match(FLOW, /先检查设备和工作区状态/u)
  assert.match(DETAIL, /这个工作区还没有在本机 DSH 中建立/u)
  assert.match(STORE, /'row\.delete': '删除工作区'/u)
})

test('terminology.md records DSH native meaning and the delete/remove boundary', () => {
  const docs = readFileSync(new URL('../docs/terminology.md', import.meta.url), 'utf8')
  assert.match(docs, /DSH 把用户打开、由 DSH 记住的工作目录叫\*\*工作区（workspace）\*\*/u)
  assert.match(docs, /远程工作区/u)
  assert.match(docs, /本机工作区/u)
  assert.match(docs, /删除设备 \/ Delete device/u)
  assert.match(docs, /删除工作区 \/ Delete workspace/u)
  assert.match(docs, /移除文件夹/u)
  assert.match(docs, /Remove folder/u)
  assert.match(docs, /不再写「移除设备」/u)
  assert.doesNotMatch(docs, /保留“项目”说法/u)
  assert.doesNotMatch(docs, /展示层不再出现“项目”/u)
})
