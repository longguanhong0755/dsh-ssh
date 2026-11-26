// 0.5.0 settings/sidebar maturity acceptance (spec S.1/S.2/S.7, T, AGENTS.md §4).
//
// The browser halves are text-fragment parts concatenated into a classic
// script, so behaviour is exercised by extracting the pure helpers into a vm
// (same pattern as test/0.5.0-panel.test.mjs and test/quick-connect.test.mjs).
// The rest pins the source contracts that the DOM cannot be asked about here:
// dialog aria wiring, the 272px surface, and the terminology table.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { collectDictionaries, dictionaryDiff } from './i18n-parity.test.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const clientDir = join(repo, 'lib', 'client')
const read = (name) => readFileSync(join(clientDir, name), 'utf8')

const STORE = read('50-panel-store.js')
const LIST = read('51-panel-list.js')
const DETAIL = read('53-device-detail.js')
const IMPORT_DIALOG = read('56-import-dialog.js')
const DIAG = read('56-diagnostics.js')
const KNOWN_HOSTS = read('57-known-hosts.js')
const CREATE = read('64-create-dialog.js')
const STATE = read('66-dialog-state.js')
const FLOW = read('67-dialog-flow.js')
const SHELL = read('70-dialog-shell.js')
const QUICK = read('71-quick-connect.js')
const BACKGROUND = read('40-background-flow.js')
const PANEL_STYLE = read('31-styles-panel.js')

/** Slice one `function name(...) { ... }` out of a part (same helper as 0.5.0-panel). */
function extractFunction(source, name) {
  const patterns = [
    new RegExp(`^[ \\t]*function ${name}\\([^)]*\\) \\{`, 'mu'),
    new RegExp(`^[ \\t]*(?:const|let) ${name} = (?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*) => \\{`, 'mu')
  ]
  let match = null
  for (const pattern of patterns) {
    match = pattern.exec(source)
    if (match) break
  }
  assert.ok(match, `missing function ${name}`)
  let index = source.indexOf('{', match.index)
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
  return source.slice(match.index, index)
}

// Label-producing stub: known keys look like labels, unknown keys echo the key
// so the "missing translation" branch of each helper is observable.
const t = (key, params) => {
  if (params) return `${key}|${JSON.stringify(params)}`
  if (key.startsWith('error.stage.') || key.startsWith('error.action.')) return `label(${key})`
  return key
}

/** Evaluate the pure spec-T error helpers of 50-panel-store.js. */
function errorHelpers() {
  const start = STORE.indexOf('const SSH_ERROR_STAGE_RE')
  assert.ok(start > 0, 'error stage table moved')
  const detail = extractFunction(STORE, 'errorDetailOf')
  const end = STORE.indexOf(detail) + detail.length
  const body = STORE.slice(start, end)
  const names = ['errorStageOf', 'errorActionOf', 'errorStageLabel', 'errorActionLabel', 'errorDetailOf']
  return vm.runInNewContext(`(function () {\n${body}\nreturn { ${names.join(', ')} };\n})()`, { t })
}

const errors = errorHelpers()

/** Evaluate the pure Tab/initial-focus helpers of the 56 dialog a11y layer. */
function a11yHelpers() {
  const selector = /const SSH_DIALOG_FOCUSABLE = '([^']+)'/u.exec(IMPORT_DIALOG)
  assert.ok(selector, 'SSH_DIALOG_FOCUSABLE moved')
  const script = [
    '(function () {',
    `const SSH_DIALOG_FOCUSABLE = ${JSON.stringify(selector[1])};`,
    'let sshA11ySeq = 0;',
    extractFunction(IMPORT_DIALOG, 'sshA11yId'),
    extractFunction(IMPORT_DIALOG, 'sshModalTabTarget'),
    extractFunction(IMPORT_DIALOG, 'sshModalInitialTarget'),
    'return { sshA11yId, sshModalTabTarget, sshModalInitialTarget };',
    '})()'
  ].join('\n')
  return vm.runInNewContext(script, {})
}

const a11y = a11yHelpers()

const node = (name) => ({ name, focus() {} })
const A = node('a')
const B = node('b')
const C = node('c')

test('S.2: both entry points render the same surface with one title hierarchy', () => {
  const APPLY = read('90-apply.js')
  const DEVICE_PAGE = read('54-device-page.js')
  // keep both entries wired: settings.section + sidebar.panellist + main
  assert.match(APPLY, /slots\.inject\('settings\.section'/u)
  assert.match(APPLY, /'sidebar\.panellist'/u)
  assert.match(APPLY, /slots\.inject\('main'/u)
  // the settings entry renders the same PanelRoot as the panel (surface flag only)
  assert.match(DEVICE_PAGE, /PanelRoot,\s*\{\s*surface:\s*'settings'\s*\}/u)
  // the panel draws one h1-level title in its header; sections use h2/h3
  assert.match(LIST, /sshR-panel-title/u)
  // on the settings surface the host page already renders settings.title, so the
  // panel keeps its heading for assistive tech only (no duplicate visible title).
  assert.match(LIST, /surface === 'settings'[\s\S]{0,240}sshR-sr-only/u)
  // both surfaces read the same label from the shared dictionary (read-only use).
  assert.match(APPLY, /label: \(\) => t\('settings\.title'\)/u)
  const ZH = read('10-i18n-zh.js')
  const EN = read('11-i18n-en.js')
  assert.match(ZH, /'settings\.title': '远程设备'/u)
  assert.match(EN, /'settings\.title': 'Remote devices'/u)
  assert.match(ZH, /'panel\.heading': '远程设备'/u)
  assert.doesNotMatch(DEVICE_PAGE, /<h1|h\('h1'/u)
})

test('dangerous confirmations start on Cancel so Enter never destroys', () => {
  const HOSTS = read('52-hosts-pane.js')
  const cancelFirst = /h\(Btn, \{ key: 'cancel'[^}]*autoFocus: true/gu
  assert.equal((HOSTS.match(cancelFirst) || []).length, 2, 'remove + host action modals')
  assert.match(DETAIL, /h\(Btn, \{ key: 'cancel'[^}]*autoFocus: true/u)
  assert.match(HOSTS, /kind: 'danger', loading: busy/u)
  assert.match(DETAIL, /kind: 'danger', loading: busy/u)
})

test('S.2/T: error rows surface stage + human action, tolerate old payloads', () => {
  assert.equal(errors.errorStageOf({ stage: 'ssh/auth' }), 'ssh/auth')
  assert.equal(errors.errorStageOf({ stage: 'file/read' }), 'file/read')
  assert.equal(errors.errorStageOf({ stage: 'forward/local' }), 'forward/local')
  assert.equal(errors.errorStageOf({ stage: 'ssh/typo' }), '')
  assert.equal(errors.errorStageOf({ stage: 'file/' }), '')
  assert.equal(errors.errorStageOf({}), '')
  assert.equal(errors.errorStageOf(null), '')
  assert.equal(errors.errorStageOf(new Error('plain')), '')

  assert.equal(errors.errorActionOf({ action: 'retry' }), 'retry')
  assert.equal(errors.errorActionOf({ action: 'review-host-key' }), 'review-host-key')
  assert.equal(errors.errorActionOf({ action: 'Retry!' }), '')
  assert.equal(errors.errorActionOf({}), '')
  assert.equal(errors.errorActionOf(undefined), '')

  assert.match(errors.errorStageLabel('ssh/auth'), /^error\.stage\.label\|/u)
  assert.match(errors.errorStageLabel('file/read'), /label\(error\.stage\.file\)/u)
  assert.match(errors.errorStageLabel('forward/local'), /label\(error\.stage\.forward\)/u)
  assert.equal(errors.errorStageLabel('ssh/typo'), '')
  assert.equal(errors.errorStageLabel(''), '')
  assert.match(errors.errorActionLabel('edit-credentials'), /error\.action\.editCredentials/u)
  assert.equal(errors.errorActionLabel('delete-everything'), '')

  const both = errors.errorDetailOf({ stage: 'ssh/auth', action: 'retry' })
  assert.match(both, /label\(error\.stage\.ssh\.auth\).* · error\.action\.label\|/u)
  assert.match(errors.errorDetailOf({ stage: 'ssh/auth' }), /error\.stage\.ssh\.auth/u)
  assert.match(errors.errorDetailOf({ action: 'retry' }), /error\.action\.label\|/u)
  assert.equal(errors.errorDetailOf({}), '')
  assert.equal(errors.errorDetailOf(null), '')
  // legacy payload: only message/hint/code, no stage/action
  assert.equal(errors.errorDetailOf({ message: 'x', hint: 'y', code: 'ssh-connect-failed' }), '')
})

test('T: stage vocabulary in the UI matches lib/errors.js', () => {
  const ERRORS = readFileSync(join(repo, 'lib', 'errors.js'), 'utf8')
  assert.match(ERRORS, /ERROR_STAGE_BY_CODE/u)
  assert.ok(ERRORS.includes('FAMILY_STAGE = /^(?:file|forward)\\/'), 'FAMILY_STAGE family rule moved')
  // 50 re-validates instead of trusting the wire
  assert.match(STORE, /SSH_ERROR_STAGE_RE = \/\^\(\?:ssh\\\/\(\?:network\|auth\|hostkey\)/u)
  assert.match(STORE, /SSH_ERROR_ACTION_KEYS = \{/u)
  for (const stage of ['ssh.network', 'ssh.auth', 'ssh.hostkey', 'remote.deploy', 'remote.runtime', 'bridge.protocol', 'bridge.disconnected', 'workspace.anchor-missing', 'file', 'forward']) {
    assert.match(STORE, new RegExp(`'error\\.stage\\.${stage.replace(/\./gu, '\\.')}'`, 'u'), `zh stage ${stage}`)
  }
})

test('T: every surface consumes the shared stage/action helpers', () => {
  assert.match(DIAG, /errorStageOf\(error\)/u)
  assert.match(DIAG, /errorDetailOf\(\{ stage: state\.errorStage, action: state\.errorAction \}\)/u)
  assert.match(DIAG, /state\.retryable === false \? null/u)
  assert.match(BACKGROUND, /errorStage: errorStageOf\(error\)/u)
  assert.match(BACKGROUND, /errorAction: errorActionOf\(error\)/u)
  assert.match(read('69-dialog-body.js'), /displayErrorStage/u)
  assert.match(LIST, /errorDetailOf\(snapshot\.error\)/u)
  assert.match(DETAIL, /errorDetailOf\(error\)/u)
})

test('dialog a11y: Tab wraps at both edges, enters from outside, empty list is safe', () => {
  assert.equal(a11y.sshModalTabTarget([A, B, C], B, false), C)
  assert.equal(a11y.sshModalTabTarget([A, B, C], C, false), A)
  assert.equal(a11y.sshModalTabTarget([A, B, C], A, true), C)
  assert.equal(a11y.sshModalTabTarget([A, B, C], B, true), A)
  assert.equal(a11y.sshModalTabTarget([A, B, C], node('outside'), false), A)
  assert.equal(a11y.sshModalTabTarget([A, B, C], node('outside'), true), C)
  assert.equal(a11y.sshModalTabTarget([], A, false), null)
  assert.equal(a11y.sshModalTabTarget(null, A, false), null)
  assert.equal(a11y.sshModalTabTarget([A, null, B], B, false), A)
})

test('dialog a11y: initial focus prefers [data-autofocus], else first focusable, else card', () => {
  const marked = { matches: () => true, querySelector: () => null }
  const first = node('first')
  const rootWithMarker = {
    querySelector: (sel) => (sel === '[data-autofocus="true"]' ? marked : null),
    querySelectorAll: () => [first]
  }
  assert.equal(a11y.sshModalInitialTarget(rootWithMarker), marked)

  const rootWithoutMarker = { querySelector: () => null, querySelectorAll: () => [first, node('second')] }
  assert.equal(a11y.sshModalInitialTarget(rootWithoutMarker), first)

  const bare = { querySelector: () => null, querySelectorAll: () => [] }
  assert.equal(a11y.sshModalInitialTarget(bare), bare)
  assert.equal(a11y.sshModalInitialTarget(null), null)

  const idA = a11y.sshA11yId('sshR-dialog')
  const idB = a11y.sshA11yId('sshR-dialog')
  assert.notEqual(idA, idB)
})

test('dialog a11y: every self-drawn overlay is wired to the shared layer', () => {
  // 56 import/known-hosts shell: labelledby + describedby, no bare aria-label
  assert.match(IMPORT_DIALOG, /'aria-labelledby': titleId/u)
  assert.match(IMPORT_DIALOG, /'aria-describedby': props\.subtitle \? descId : undefined/u)
  assert.match(IMPORT_DIALOG, /h\('h2', \{ className: 'sshR-dialog-title', id: titleId \}/u)
  assert.match(IMPORT_DIALOG, /sshModalScrollLock\(true\)/u)
  assert.match(IMPORT_DIALOG, /sshModalTabTarget\(sshDialogFocusables\(node\)/u)

  // RemoteDialog: hook in 66, ids + aria on the 70 card
  assert.match(STATE, /const wizardRef = useSshModalA11y\(true\)/u)
  assert.match(SHELL, /ref: wizardRef/u)
  assert.match(SHELL, /'aria-labelledby': a11yTitleId/u)
  assert.match(SHELL, /'aria-describedby': header\.preview \|\| header\.desc \? a11yDescId : undefined/u)
  assert.match(SHELL, /tabIndex: -1/u)
  // leave confirm stays a primitive Modal with the safe action focused
  assert.match(SHELL, /autoFocus: true/u)

  // Create project + folder trust: both self-drawn cards use the layer
  assert.equal((CREATE.match(/useSshModalA11y\(true\)/gu) || []).length, 2)
  assert.match(CREATE, /['"]?data-autofocus['"]?\s*:/u)
  assert.doesNotMatch(CREATE, /window\.confirm\s*\(/u)

  // Quick palette keeps its own Tab cycle but locks scroll and traps from outside
  assert.match(QUICK, /sshModalScrollLock\(true\)/u)
  assert.match(QUICK, /sshDialogStack\.length > 0/u)

  // Nested dialogs own Escape: the wizard must not close under a 56 dialog
  assert.match(FLOW, /if \(sshDialogStack\.length > 0\) return/u)
})

test('loading/error/empty: states announce busy and empty lists offer a next step', () => {
  assert.match(LIST, /role: 'status', 'aria-busy': 'true'/u)
  assert.match(LIST, /'aria-busy': snapshot\.status === 'loading' \? 'true' : undefined/u)
  assert.match(LIST, /panel\.emptyCreate/u)
  assert.match(LIST, /panel\.searchClear/u)
  assert.match(DETAIL, /role: 'status', 'aria-busy': 'true'/u)
  assert.match(DETAIL, /panel\.projects\.emptyHint/u)
  assert.match(DETAIL, /onOpenTerminalHome/u)
  assert.match(DIAG, /role: 'status', 'aria-busy': 'true'/u)
  // retry stays available unless the Host marks the error permanent
  assert.match(LIST, /snapshot\.error\.retryable === false \? null : refreshNow/u)
  // disabled/busy controls in the dialogs use the primitive loading flag
  assert.match(DETAIL, /loading: busy/u)
})

test('272px sidebar: rows shrink and ellipsize instead of scrolling sideways', () => {
  assert.match(PANEL_STYLE, /\.sshR-panel-row\{[^}]*grid-template-columns:minmax\(0,1fr\)/u)
  assert.match(PANEL_STYLE, /\.sshR-panel-li\{[^}]*min-width:0/u)
  assert.match(PANEL_STYLE, /\.sshR-panel-row-meta\{[^}]*min-width:0/u)
  assert.match(PANEL_STYLE, /\.sshR-panel-name\{[^}]*text-overflow:ellipsis/u)
  assert.match(PANEL_STYLE, /\.sshR-panel-field-value\{[^}]*text-overflow:ellipsis/u)
  assert.doesNotMatch(PANEL_STYLE, /overflow-x:\s*scroll/u)
  assert.doesNotMatch(LIST, /width:\s*['"]?272/u)
  // the settings page is the same root with a wider shell, not a second layout
  assert.match(PANEL_STYLE, /\.sshR-panel-root\[data-surface="settings"\]\{[^}]*max-width:880px/u)
})

const dicts = collectDictionaries(clientDir)

test('i18n: new stage/action/terminology keys exist in both languages', () => {
  const { missingEn, missingZh } = dictionaryDiff(dicts)
  assert.deepEqual({ missingEn, missingZh }, { missingEn: [], missingZh: [] })

  const keys = [
    'error.stage.label',
    'error.stage.ssh.network',
    'error.stage.ssh.auth',
    'error.stage.ssh.hostkey',
    'error.stage.remote.deploy',
    'error.stage.remote.runtime',
    'error.stage.bridge.protocol',
    'error.stage.bridge.disconnected',
    'error.stage.workspace.anchor-missing',
    'error.stage.file',
    'error.stage.forward',
    'error.action.label',
    'error.action.retry',
    'error.action.editCredentials',
    'error.action.reviewHostKey',
    'panel.projects.emptyHint',
    'job.interrupted'
  ]
  for (const key of keys) {
    assert.ok(dicts.zh.has(key), `missing zh key ${key}`)
    assert.ok(dicts.en.has(key), `missing en key ${key}`)
  }
  assert.ok(dicts.zh.size > 400)
})

/** Read one single-quoted zh value out of a part (i18n values in this feature are plain). */
function zhValue(source, key) {
  const pattern = new RegExp(`'${key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}'\\s*:\\s*'([^']*)'`, 'u')
  const match = pattern.exec(source)
  assert.ok(match, `missing zh value for ${key}`)
  return match[1]
}

/** Same for an English value in a part that holds both language blocks. */
function enValue(source, key) {
  const blocks = source.split('Object.assign(DICT.en,')
  assert.ok(blocks.length > 1, 'no DICT.en block in the part')
  return zhValue(blocks[blocks.length - 1], key)
}

test('terminology: devices/workspaces/host-key fingerprint are consistent in zh copy', () => {
  const summary = zhValue(STORE, 'panel.summary')
  assert.match(summary, /设备/u)
  assert.match(summary, /工作区/u)
  assert.equal(zhValue(STORE, 'panel.fields.projects'), '工作区')
  assert.equal(zhValue(STORE, 'panel.section.projects'), '工作区')
  assert.equal(zhValue(STORE, 'panel.sort.projects'), '工作区数')
  assert.match(zhValue(STORE, 'panel.searchPlaceholder'), /工作区/u)
  assert.match(zhValue(STORE, 'panel.danger.description'), /主机密钥指纹/u)
  assert.match(zhValue(STORE, 'panel.danger.description'), /工作区/u)
  assert.match(zhValue(KNOWN_HOSTS, 'knownHosts.subtitle'), /主机密钥指纹/u)
  assert.match(zhValue(QUICK, 'quick.searchPlaceholder'), /工作区/u)
  assert.equal(zhValue(QUICK, 'quick.group.projects'), '工作区')
  assert.match(zhValue(BACKGROUND, 'job.interrupted'), /任务已中断/u)

  // Baseline keys still say 项目 in the frozen 10/11/12 parts; this part
  // overrides the ones its surfaces read (see the override block at the end).
  assert.equal(zhValue(STORE, 'z.project.create'), '创建工作区')
  assert.equal(zhValue(STORE, 'z.project.name'), '工作区名称')
  assert.equal(zhValue(STORE, 'z.project.createFailed'), '创建工作区失败')
  assert.equal(zhValue(STORE, 'diag.noWorkspace'), '这台设备还没有工作区')
  assert.match(zhValue(STORE, 'onboarding.step3'), /工作区/u)
  assert.match(zhValue(STORE, 'device.removeDeviceDescription'), /工作区/u)
  assert.match(zhValue(STORE, 'device.reinstallRemoteServiceHint'), /工作区/u)
  assert.match(enValue(STORE, 'z.project.create'), /^Create workspace$/u)
  assert.match(enValue(STORE, 'diag.noWorkspace'), /workspace/u)
  assert.match(enValue(STORE, 'onboarding.step3'), /workspace/u)

  // no quoted user copy may still say 项目 in the three owned surfaces
  for (const [name, source] of [['50-panel-store.js', STORE], ['57-known-hosts.js', KNOWN_HOSTS], ['71-quick-connect.js', QUICK]]) {
    assert.doesNotMatch(source, /'[^'\n]*项目[^'\n]*'/u, `${name} still has 项目 in a string literal`)
  }

  const doc = join(repo, 'docs', 'terminology.md')
  assert.ok(existsSync(doc), 'docs/terminology.md is missing')
  const text = readFileSync(doc, 'utf8')
  for (const term of ['设备', '工作区', '主机密钥指纹', 'device', 'workspace', 'host key fingerprint']) {
    assert.ok(text.includes(term), `terminology.md lacks ${term}`)
  }
})
