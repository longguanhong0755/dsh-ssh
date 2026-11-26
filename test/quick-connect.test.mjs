// Static contract tests for the quick connect palette (spec H, 0.5.0).
//
// The browser parts are concatenated into one classic script inside the DSH
// carrier and cannot be imported by Node, so these tests read the sources and
// assert the pieces the spec pins: the shortcut predicate, the input-editable
// yield, the 8-entry recents LRU, instant client-side search, the group/command
// vocabulary, the keyboard flow, the overlay mask + token-only stylesheet, the
// zh/en key pairing and the O.2 exports.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const clientDir = join(here, '..', 'lib', 'client')
const read = (name) => readFileSync(join(clientDir, name), 'utf8')

const SRC = read('71-quick-connect.js')
const STYLE = read('36-styles-quick.js')

/** Slice one `function name(...) { ... }` or `const name = (...) => { ... }` out of a part. */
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

/** Keys added to one DICT half through `Object.assign(DICT.<lang>, {...})`. */
function dictKeys(source, lang) {
  const keys = new Set()
  const marker = `Object.assign(DICT.${lang}, {`
  let from = 0
  for (;;) {
    const start = source.indexOf(marker, from)
    if (start < 0) break
    const open = source.indexOf('{', start + marker.length - 1)
    let depth = 0
    let end = open
    for (; end < source.length; end += 1) {
      const char = source[end]
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) break
      }
    }
    for (const match of source.slice(open, end).matchAll(/'([^']+)':/gu)) keys.add(match[1])
    from = end + 1
  }
  return keys
}

/** Class tokens used in `className:` literals, mirroring scripts/classes.mjs. */
function usedClasses(source) {
  const names = new Set()
  for (const match of source.matchAll(/className:\s*(?:`([^`]*)`|'([^']*)'|"([^"]*)")/gu)) {
    for (const token of String(match[1] ?? match[2] ?? match[3] ?? '').split(/[\s${}?:]+/u)) {
      if (/^(?:rem|sshR)-[a-zA-Z0-9-]+$/u.test(token) && !token.endsWith('-')) names.add(token)
    }
  }
  return names
}

/** `const NAME = ['a', 'b']` string array evaluated in Node. */
function extractStringArray(source, name) {
  const match = source.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`, 'u'))
  assert.ok(match, `missing const ${name}`)
  return [...match[1].matchAll(/'([^']+)'/gu)].map((item) => item[1])
}

const COMMAND_IDS = extractStringArray(SRC, 'QUICK_COMMAND_ORDER')
const GROUP_IDS = extractStringArray(SRC, 'QUICK_GROUP_ORDER')

const SHORTCUT = new Function([
  extractFunction(SRC, 'quickIsShortcutEvent'),
  extractFunction(SRC, 'quickIsEditableTarget'),
  extractFunction(SRC, 'quickShouldHandleShortcut'),
  'return { quickIsShortcutEvent, quickIsEditableTarget, quickShouldHandleShortcut }'
].join('\n'))()

const RECENT_LIMIT = 8
const recentPush = new Function('QUICK_RECENT_LIMIT', `return (${extractFunction(SRC, 'quickRecentPush')})`)(RECENT_LIMIT)
const matchesQuery = new Function(`return (${extractFunction(SRC, 'quickMatchesQuery')})`)()

const shortcutEvent = (patch = {}) => ({
  key: 'p',
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  defaultPrevented: false,
  repeat: false,
  target: { tagName: 'BODY', isContentEditable: false },
  ...patch
})

test('the two quick connect parts keep their spec numbering and header', () => {
  assert.match(SRC, /^\/\/ part: 71-quick-connect -- /u)
  assert.match(STYLE, /^\/\/ part: 36-styles-quick -- /u)
  // The stylesheet is concatenated before the component that builds its classes.
  assert.ok('36-job-polling.js' < '36-styles-quick.js')
  assert.ok('36-styles-quick.js' < '67-dialog-flow.js')
  // 71 must sort after 70-dialog-shell.js, i.e. after the RemoteDialog body
  // closes: its declarations belong to the factory scope, not inside that body.
  assert.ok('70-dialog-shell.js' < '71-quick-connect.js')
  assert.ok('71-quick-connect.js' < '84-remote-files.js')
  assert.match(STYLE, /addCss\(QUICK_CSS, 'sshR-quick'\)/u)
})

test('H.1: the shortcut is Ctrl/Cmd+Shift+P only, and yields in editable/claimed/repeat events', () => {
  const { quickIsShortcutEvent, quickShouldHandleShortcut } = SHORTCUT

  assert.equal(quickIsShortcutEvent(shortcutEvent({ ctrlKey: true, shiftKey: true })), true)
  assert.equal(quickIsShortcutEvent(shortcutEvent({ metaKey: true, shiftKey: true })), true, 'Cmd+Shift+P on macOS')
  assert.equal(quickIsShortcutEvent(shortcutEvent({ key: 'P', ctrlKey: true, shiftKey: true })), true, 'shifted key is uppercase')
  assert.equal(quickIsShortcutEvent(shortcutEvent({ ctrlKey: true })), false, 'Ctrl+P alone is not quick connect')
  assert.equal(quickIsShortcutEvent(shortcutEvent({ shiftKey: true })), false, 'Shift+P alone is not quick connect')
  assert.equal(quickIsShortcutEvent(shortcutEvent({ key: 'q', ctrlKey: true, shiftKey: true })), false)
  assert.equal(quickIsShortcutEvent(null), false)
  assert.equal(quickIsShortcutEvent('Alt+Shift+P'), false)

  assert.equal(quickShouldHandleShortcut(shortcutEvent({ ctrlKey: true, shiftKey: true })), true)
  assert.equal(quickShouldHandleShortcut(shortcutEvent({ ctrlKey: true, shiftKey: true, defaultPrevented: true })), false)
  assert.equal(quickShouldHandleShortcut(shortcutEvent({ ctrlKey: true, shiftKey: true, repeat: true })), false)

  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    assert.equal(quickShouldHandleShortcut(shortcutEvent({
      ctrlKey: true,
      shiftKey: true,
      target: { tagName, isContentEditable: false }
    })), false, `${tagName} lets the shortcut through`)
  }
  assert.equal(quickShouldHandleShortcut(shortcutEvent({
    ctrlKey: true,
    shiftKey: true,
    target: { tagName: 'DIV', isContentEditable: true }
  })), false, 'contenteditable lets the shortcut through')
  assert.equal(quickShouldHandleShortcut(shortcutEvent({
    ctrlKey: true,
    shiftKey: true,
    target: { tagName: 'SPAN', isContentEditable: false, closest: () => ({}) }
  })), false, '[contenteditable] ancestors let the shortcut through')

  // One capture-phase window listener, unregistered by the returned closure.
  const install = extractFunction(SRC, 'installQuickConnectShortcut')
  assert.match(install, /window\.addEventListener\('keydown', onKeyDown, true\)/u)
  assert.match(install, /window\.removeEventListener\('keydown', onKeyDown, true\)/u)
  assert.match(install, /if \(quickShortcutUninstall\) return \(\) => \{\}/u, 'only one listener may be installed')
  assert.match(install, /event\.repeat === true/u)
  assert.match(SRC, /let quickShortcutUninstall = null/u)
  // 90-apply owns registration; 71 must not inject the overlay itself.
  assert.equal(SRC.includes('shell.overlay'), false)
})

test('H.3: the recent LRU keeps 8 ids, dedupes, and moves repeats to the front', () => {
  assert.match(SRC, /const QUICK_RECENT_KEY = 'dsh-ssh-remote\.quickRecent'/u)
  assert.match(SRC, /const QUICK_RECENT_LIMIT = 8/u)
  assert.match(SRC, /storage\.setItem\(QUICK_RECENT_KEY/u)
  assert.match(SRC, /storage\.getItem\(QUICK_RECENT_KEY/u)
  assert.match(SRC, /window\.localStorage/u)
  assert.match(SRC, /JSON\.parse/u)
  assert.match(SRC, /JSON\.stringify/u)

  assert.deepEqual(recentPush([], 'device:a', RECENT_LIMIT), ['device:a'])
  assert.deepEqual(recentPush(['device:a'], 'device:b', RECENT_LIMIT), ['device:b', 'device:a'])
  assert.deepEqual(recentPush(['device:a', 'device:b'], 'device:a', RECENT_LIMIT), ['device:a', 'device:b'], 'repeat moves to the front')
  assert.deepEqual(recentPush(['device:a'], '', RECENT_LIMIT), ['device:a'], 'empty ids are ignored')
  assert.deepEqual(recentPush(null, 'command:refresh', RECENT_LIMIT), ['command:refresh'])

  const overflow = []
  for (let index = 0; index < 12; index += 1) overflow.push(`device:${index}`)
  const list = recentPush(overflow, 'device:12', 3)
  assert.deepEqual(list, ['device:12', 'device:0', 'device:1'], 'limit trims from the tail')
  assert.equal(recentPush(Array.from({ length: 20 }, (_, index) => `device:${index}`), 'device:20').length, RECENT_LIMIT)
})

test('H.3: search is an instant case-insensitive client-side filter', () => {
  const device = {
    id: 'device:a',
    title: 'Prod Box',
    subtitle: 'root@10.0.0.5:2222',
    keywords: 'prod box root 10.0.0.5 2222'
  }
  assert.equal(matchesQuery(device, ''), true)
  assert.equal(matchesQuery(device, '   '), true)
  assert.equal(matchesQuery(device, 'PROD'), true)
  assert.equal(matchesQuery(device, '10.0.0.5'), true)
  assert.equal(matchesQuery(device, '2222'), true)
  assert.equal(matchesQuery(device, 'prod 2222'), true, 'space-separated words are ANDed')
  assert.equal(matchesQuery(device, 'prod staging'), false)
  assert.equal(matchesQuery(device, 'zzz'), false)
  assert.equal(matchesQuery(null, 'prod'), false)

  const projectItem = { title: 'api · prod', subtitle: '/srv/api', keywords: '/srv/api prod' }
  assert.equal(matchesQuery(projectItem, 'srv/api'), true, 'remote paths are searchable')

  const forwardItem = { title: '-L 39400 → 5432', subtitle: 'prod · 127.0.0.1:39400', keywords: '-L 39400 5432' }
  assert.equal(matchesQuery(forwardItem, '5432'), true, 'ports are searchable')

  const commandItem = { title: 'Reconnect all', keywords: 'reconnect retry all devices 全部 重连' }
  assert.equal(matchesQuery(commandItem, '重连'), true, 'command keywords are searchable')
})

test('H.2: groups, commands and the four content sections match the spec order', () => {
  assert.deepEqual(GROUP_IDS, ['recent', 'devices', 'projects', 'forwards', 'commands'])
  assert.deepEqual(COMMAND_IDS, ['create', 'import', 'refresh', 'reconnect', 'knownHosts', 'settings', 'panel'])

  // Empty input shows recents + commands; a query keeps the non-recent groups.
  const panel = extractFunction(SRC, 'QuickConnectPanel')
  assert.match(panel, /if \(!needle\) \{/u)
  assert.match(panel, /recentIds\.map\(\(id\) => byId\.get\(id\)\)\.filter\(Boolean\)/u)
  assert.match(panel, /item\.group === 'commands'/u)
  assert.match(panel, /QUICK_GROUP_ORDER\s*\n?\s*\.filter\(\(id\) => id !== 'recent'\)/u)
  assert.match(panel, /className: 'sshR-quick-group-head'/u, 'group headers survive a query')

  // Devices / projects / ports are built from the panel snapshot.
  assert.match(SRC, /quickDeviceItems\(hosts, workspaces\)/u)
  assert.match(SRC, /quickProjectItems\(workspaces, hosts\)/u)
  assert.match(SRC, /quickForwardItems\(forwardRows\)/u)
  assert.match(SRC, /panelPresence\(host, workspaces\)/u)
  assert.match(SRC, /`project:\$\{workspace\.id\}`/u)
  assert.match(SRC, /workspace\.hostName/u)
  assert.match(SRC, /workspace\.remotePath/u)

  // Ports come from the per-host forwards route and every failure is silent.
  assert.match(SRC, /GET', `\/ssh-remote\/forwards\?hostId=\$\{encodeURIComponent\(host\.id\)\}`/u)
  assert.match(SRC, /String\(row\.state \|\| ''\) === 'listening'/u)
  assert.match(SRC, /\.catch\(\(\) => \[\]\)/u, 'forwards failures must not surface')
  assert.match(SRC, /const port = quickForwardBoundPort\(row\)/u)
  assert.match(SRC, /disabled: !ready \|\| !available/u, 'commands stay disabled until a snapshot arrives')
})

test('H.2/H.4: actions reuse existing open paths and close the palette first', () => {
  // Device -> panel on that device; project -> the panel's file browser.
  assert.match(SRC, /openPanel\(\{ deviceId \}\)/u)
  assert.match(SRC, /store\.openFiles\(workspace\)/u)
  assert.match(SRC, /typeof navigatePanel === 'function'/u)

  // Dialog commands close the palette first, then open (H.4.5).
  const execute = extractFunction(SRC, 'execute')
  assert.ok(execute.indexOf('closeQuickConnect()') < execute.indexOf('item.run()'), 'the overlay closes before the action runs')
  assert.match(execute, /quickRemember\(item\.id\)/u)

  // Adapters keep typeof guards so a missing surface warns instead of crashing.
  assert.match(SRC, /typeof openImportDialog === 'function'/u)
  assert.match(SRC, /typeof openKnownHostsDialog === 'function'/u)
  assert.match(SRC, /typeof requestRemoteDialog === 'function'/u)
  assert.match(SRC, /typeof openSettings === 'function'/u)
  // Settings opens through the injected callback when present, else through the
  // official `settings.trigger` slot (the DSH desktop bridge's own fallback).
  assert.match(SRC, /data-slot="settings\.trigger"/u)
  assert.match(SRC, /trigger\.click\(\)/u)
  assert.match(SRC, /console\.warn\('\[dsh-ssh-remote\] quick connect action failed'/u)

  // Port row: copies 127.0.0.1:<port>; the 打开 action exists only for a live -L.
  assert.match(SRC, /typeof copyText !== 'function'/u)
  assert.match(SRC, /copyText\(address\)/u)
  assert.match(SRC, /row\.direction !== 'remote' && quickForwardBoundPort\(row\) > 0/u)
  assert.match(SRC, /window\.open\(`http:\/\/\$\{address\}`, '_blank'/u)

  // Focus is restored to the opener after close (H.4.3).
  assert.match(SRC, /state\.returnFocus = document\.activeElement/u)
  assert.match(SRC, /const target = quickPalette\.snapshot\.returnFocus/u)
  assert.match(SRC, /target\.focus\(\{ preventScroll: true \}\)/u)
  // Search is auto-focused and selected on open.
  assert.match(panelFocusSequence(), /input\.focus/u)
})

/** The panel's autofocus effect must focus and select the search input on open. */
function panelFocusSequence() {
  const panel = extractFunction(SRC, 'QuickConnectPanel')
  const start = panel.indexOf('input.select')
  assert.ok(start >= 0, 'the search input is selected on open')
  return panel
}

test('H.4: keyboard flow covers arrows, Tab, Enter, Escape and the hint row', () => {
  const panel = extractFunction(SRC, 'QuickConnectPanel')
  assert.match(panel, /event\.key === 'ArrowDown' \|\| event\.key === 'ArrowUp'/u)
  assert.match(panel, /moveActive\(event\.key === 'ArrowDown' \? 1 : -1\)/u)
  assert.match(panel, /event\.key === 'Tab'/u)
  assert.match(panel, /if \(inSearch\) focusList\(\)/u)
  assert.match(panel, /event\.key === 'Enter'/u)
  assert.match(panel, /event\.key === 'Escape'/u)
  assert.match(panel, /input\.select\(\)/u)
  // Arrows walk enabled rows only, wrapping at both ends.
  assert.match(panel, /const enabled = flatItems\.filter\(\(item\) => !item\.disabled\)/u)
  assert.match(panel, /% enabled\.length/u)
  assert.match(SRC, /'quick\.hint': '↑↓ 选择 · Enter 打开 · Esc 关闭'/u)
  // The shortcut hint sits in a footer row below the scrollable list.
  assert.match(panel, /className: 'sshR-quick-foot'/u)
  assert.match(panel, /className: 'sshR-quick-hint'/u)
})

test('the overlay draws its own mask (no Modal), is top-centered and fits a 272px sidebar', () => {
  assert.equal(/h\(Modal\b/u.test(SRC), false, 'H.1 draws its own mask instead of a Modal')
  assert.match(SRC, /className: 'sshR-quick-overlay'/u)
  assert.match(SRC, /className: 'sshR-quick'/u)
  assert.match(SRC, /role: 'dialog'/u)
  assert.match(SRC, /'aria-modal': 'true'/u)

  assert.match(STYLE, /\.sshR-quick-overlay\{[^}]*position:fixed/u)
  assert.match(STYLE, /\.sshR-quick-overlay\{[^}]*background:var\(--dsw-alias-bg-mask-1\)/u)
  assert.match(STYLE, /\.sshR-quick\{[^}]*width:min\(560px,calc\(100vw - 24px\)\)/u, 'max-width 560px, never wider than the window')
  assert.match(STYLE, /\.sshR-quick\{[^}]*max-height:min\(480px,70vh\)/u)
  assert.match(STYLE, /\.sshR-quick-body\{[^}]*overflow-y:auto/u, 'the list scrolls independently')
  assert.match(STYLE, /\.sshR-quick-body\{[^}]*padding:6px 6px 12px/u, '12px bottom padding')
  assert.match(STYLE, /@media \(max-width:340px\)/u, 'narrow-window adjustment for the 272px sidebar')
  assert.match(STYLE, /@media \(prefers-reduced-motion:reduce\)/u)
})

test('the stylesheet covers every sshR-quick class the palette builds', () => {
  const styled = new Set([...STYLE.matchAll(/\.((?:rem|sshR)-[a-zA-Z0-9-]+)/gu)].map((match) => match[1]))
  const used = [...usedClasses(SRC)].filter((token) => token.startsWith('sshR-quick'))
  assert.ok(used.length >= 12, `expected the palette classes, found ${used.join(', ')}`)
  for (const token of used) {
    assert.ok(styled.has(token), `71 builds .${token} without a rule in 36-styles-quick.js`)
  }
  // Active/disabled/focus states are all token-coloured, never hex.
  assert.match(STYLE, /\.sshR-quick-item\[data-active=true\]\{[^}]*background:var\(--dsw-alias-interactive-bg-active\)/u)
  assert.match(STYLE, /\.sshR-quick-item\[data-disabled=true\]/u)
  assert.match(STYLE, /\.sshR-quick-item:focus-visible\{[^}]*outline:2px solid var\(--dsw-alias-state-business-primary\)/u)
  assert.equal(STYLE.includes('#'), false, 'no raw hex colours in the stylesheet part')
  assert.equal(STYLE.includes('oklch('), false)
  assert.equal(STYLE.includes('rgba('), false)
  assert.equal(STYLE.includes('rgb('), false)
  assert.match(STYLE, /var\(--dsw-/u)
})

test('zh/en quick copy is paired and covers every group and command', () => {
  const zh = dictKeys(SRC, 'zh')
  const en = dictKeys(SRC, 'en')
  const quickZh = [...zh].filter((key) => key.startsWith('quick.'))
  const quickEn = [...en].filter((key) => key.startsWith('quick.'))
  assert.ok(quickZh.length >= 20, `quick zh keys: ${quickZh.length}`)
  assert.deepEqual(quickEn.sort(), quickZh.sort())
  for (const group of GROUP_IDS) assert.ok(zh.has(`quick.group.${group}`), `missing quick.group.${group}`)
  for (const command of COMMAND_IDS) assert.ok(zh.has(`quick.command.${command}`), `missing quick.command.${command}`)
  assert.match(SRC, /'quick\.loading': '正在读取设备…'/u)
  for (const key of ['quick.title', 'quick.searchPlaceholder', 'quick.listLabel', 'quick.noMatch', 'quick.unavailable']) {
    assert.ok(zh.has(key), `missing ${key}`)
  }
})

test('O.2 exports the four quick connect symbols and nothing else owns the overlay id', () => {
  for (const name of ['QuickConnectOverlay', 'openQuickConnect', 'closeQuickConnect', 'installQuickConnectShortcut']) {
    assert.match(SRC, new RegExp(`exports\\.${name} = ${name}`, 'u'))
    assert.match(SRC, new RegExp(`^[ \\t]{4}function ${name}\\(`, 'mu'))
  }
  assert.match(SRC, /function QuickConnectOverlay\(\)/u, 'the overlay component is exported for the integrator slot')
  // The palette store is module scope so the exported open/close work without a ref.
  assert.match(SRC, /const quickPalette = \(\(\) => \{/u)
  assert.match(SRC, /function openQuickConnect\(\) \{\s*quickPalette\.open\(\)/u)
  assert.match(SRC, /function closeQuickConnect\(\) \{\s*quickPalette\.close\(\)/u)
})