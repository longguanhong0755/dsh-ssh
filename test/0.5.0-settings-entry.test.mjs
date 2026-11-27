// B.4 #8 regression: the panel footer 设置 button must either really open
// settings or not render at all. 0.5.0-beta.1 shipped a button that hooked
// `ctx.layout.selectPanel('settings')`, which always throws because `settings`
// is not a `main` slot key — the catch swallowed it and the button was visible
// but dead.
//
// These assertions are source contracts: the opener is resolved against real
// runtime objects, and the DOM cannot be asked here, so we pin the shape that
// makes the runtime path correct.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const clientDir = join(repo, 'lib', 'client')
const read = (name) => readFileSync(join(clientDir, name), 'utf8')

const APPLY = read('90-apply.js')
const LIST = read('51-panel-list.js')
const QUICK = read('71-quick-connect.js')

/**
 * Strip comments so the assertions judge real code. The parts legitimately
 * document the removed `selectPanel('settings')` bug, and a comment cannot
 * open a settings page, so matching prose would be a false positive.
 */
function stripComments(source) {
  let out = ''
  let quote = null
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]
    if (quote !== null) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        index += 1
      } else if (char === quote) {
        quote = null
      }
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      out += char
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 1
      continue
    }
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      index = end === -1 ? source.length : end
      out += '\n'
      continue
    }
    out += char
  }
  return out
}

const APPLY_CODE = stripComments(APPLY)
const QUICK_CODE = stripComments(QUICK)

test('90-apply never routes settings through layout.selectPanel', () => {
  // The exact bug: `main` has no `settings` key, so this call always threw and
  // the neighbouring catch turned it into a dead button.
  assert.equal(
    /selectPanel\s*\(\s*['"]settings['"]/u.test(APPLY_CODE),
    false,
    '90-apply must not call layout.selectPanel("settings"): that key is not registered in the main slot'
  )
})

test('90-apply reads the settings store handle off the sidebar.settings entry', () => {
  // Main path: StoredEntry.store is a public field; StoreDecl may be a handle
  // or a factory, and the shape is probed before an action is driven.
  assert.match(APPLY, /entries\s*\(\s*['"]sidebar\.settings['"]\s*\)/u)
  assert.match(APPLY, /entry\s*&&\s*entry\.store|entry\.store/u)
  // A StoreFactory declaration must be called to get its handle.
  assert.match(APPLY, /typeof declaration === 'function'\s*\?\s*declaration\(\)/u)
  // Never drive an action before confirming this really is the settings store.
  assert.match(APPLY, /typeof snapshot\.open !== 'boolean'/u)
  assert.match(APPLY, /actions\.openSection\s*\(/u)
  // The section id must match this plugin's own settings.section registration,
  // or the shell opens on somebody else's section.
  const sectionId = APPLY.match(/const SETTINGS_SECTION_ID = '([^']+)'/u)?.[1]
  assert.ok(sectionId, 'SETTINGS_SECTION_ID must be declared once')
  assert.match(
    APPLY,
    new RegExp(`name: 'settings\\.section',\\s*id: '${sectionId}'`, 'u'),
    `SETTINGS_SECTION_ID "${sectionId}" must equal the id of the settings.section registration`
  )
})

test('90-apply falls back to the account menu, then hides the button', () => {
  // Fallback 2: the launcher seat is occupied by AccountMenu, whose button is
  // the one that actually renders; `settings.trigger` is only a suppressed
  // fallback and must not be probed again.
  assert.match(APPLY, /\[data-slot="settings\.launcher"\] button\[aria-haspopup="menu"\]/u)
  assert.equal(
    /\[data-slot="settings\.trigger"\]/u.test(APPLY),
    false,
    'settings.trigger has no occupant in this install; probing it is the old broken selector'
  )
  // Fallback 3: no opener -> undefined -> PanelList hides the button.
  assert.match(APPLY, /return undefined/u)
})

test('success is judged by the settings modal appearing, not by a missing throw', () => {
  assert.match(APPLY, /\[data-shortcut-modal="settings"\]\[role="dialog"\]\[aria-modal="true"\]/u)
  // 800ms window, per B.4 #8.
  assert.match(APPLY, /if \(settingsModalOpen\(\)\) settingsOpening = false\s+else tryMenu\(\)[\s\S]*?800\)/u)
})

test('the settings opener never throws and warns at most once', () => {
  // Every level is guarded: a DSH change must degrade, not break apply().
  const guardedBlocks = APPLY.match(/try\s*\{/gu)?.length ?? 0
  assert.ok(guardedBlocks >= 4, 'the settings levels must each be guarded')
  // One warning per session, not one per click.
  assert.match(APPLY, /if \(settingsWarned\) return/u)
})

test('PanelList hides the footer button when no opener was injected', () => {
  // The visible-but-dead button is the regression; the guard must remain a
  // truthiness check on the injected callback.
  assert.match(LIST, /surface !== 'settings' && openSettings/u)
  assert.match(LIST, /t\('panel\.settings'\)/u)
})

test('the quick-connect palette shares the same opener instead of probing settings.trigger', () => {
  // Comments may explain the old selector, so assert on the query expression.
  assert.equal(
    /querySelector(?:All)?\s*\(\s*['"]\[data-slot="settings\.trigger"\]/u.test(QUICK_CODE),
    false,
    '71 must not probe the seat that has no occupant'
  )
  assert.doesNotMatch(QUICK_CODE, /querySelector\(QUICK_SETTINGS_LAUNCHER\)/u)
  // It must consume the opener 90-apply registers, not a free `openSettings`
  // identifier that was never declared in this part.
  assert.match(QUICK, /registerSettingsSurfaceProvider/u)
  assert.match(QUICK, /exports\.registerSettingsSurfaceProvider/u)
  assert.match(APPLY, /registerSettingsSurfaceProvider\(/u)
  // The never-declared free variable must be gone for good.
  assert.equal(
    /typeof openSettings === 'function'/u.test(QUICK),
    false,
    '71 must not read an undeclared `openSettings` identifier'
  )
})

function settingsHarness({ storeAction, menuAction, hasMenu = false } = {}) {
  let modal = false
  let disposed = false
  let mounted = false
  let nextTimer = 0
  const timers = new Map()
  const warnings = []
  const listeners = []
  let related = true
  let unrelatedClicks = 0
  const trigger = { click: () => {}, getAttribute: (name) => name === 'aria-controls' && related ? 'account-menu' : name === 'aria-expanded' ? 'true' : null }
  const menu = { getAttribute: (name) => name === 'role' ? 'menu' : null, querySelectorAll: () => menuAction ? [{ textContent: 'Settings', click: () => menuAction(() => { modal = true }) }] : [] }
  const document = {
    querySelector: (selector) => selector.includes('data-shortcut-modal') ? (modal ? {} : null) : (hasMenu ? trigger : null),
    getElementById: (id) => id === 'account-menu' ? menu : null,
    querySelectorAll: () => [{ textContent: 'Settings', click: () => { unrelatedClicks++ } }],
    dispatchEvent: () => {}
  }
  const ctx = { get: () => ({ entries: () => storeAction ? [{ store: { create: () => ({ getSnapshot: () => ({ open: false }), actions: { openSection: (id) => storeAction(id, () => { modal = true }) } }) } }] : [] }) }
  const start = APPLY.indexOf('      const SETTINGS_SECTION_ID')
  const end = APPLY.indexOf('      // Host service', start)
  const factory = new Function('ctx', 'document', 'setTimeout', 'clearTimeout', 'console', 't', 'KeyboardEvent', 'useState', 'useEffect', 'h', 'PanelRoot', `${APPLY.slice(start, end)}\nreturn { buildOpenSettings, disposeSettingsTimers, SettingsAwarePanel };`)
  const api = factory(ctx, document, (fn, delay) => { const id = ++nextTimer; timers.set(id, { fn, delay }); return id }, (id) => timers.delete(id), { warn: (...args) => warnings.push(args) }, () => 'Settings', class {}, () => [0, () => listeners.push('update')], (fn) => { if (!mounted) { mounted = true; api.cleanup = fn() } }, (component, props) => props, () => {})
  return { ...api, warnings, listeners, timers, unrelated() { related = false }, get unrelatedClicks() { return unrelatedClicks }, tick(delay) { for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.fn() } }, unmount() { if (api.cleanup) api.cleanup(); mounted = false }, dispose() { disposed = true; api.disposeSettingsTimers() }, get disposed() { return disposed } }
}

test('settings store opens the requested section and remains available', () => {
  const calls = []
  const h = settingsHarness({ storeAction: (id, open) => { calls.push(id); open() } })
  h.buildOpenSettings()()
  h.tick(800)
  assert.deepEqual(calls, ['ssh-remote'])
  assert.equal(typeof h.buildOpenSettings(), 'function')
  assert.equal(h.warnings.length, 0)
})

test('silent store failure falls back to menu and verifies its modal', () => {
  let menuCalls = 0
  const h = settingsHarness({ storeAction() {}, hasMenu: true, menuAction(open) { menuCalls++; open() } })
  h.buildOpenSettings()()
  h.tick(800)
  h.tick(60)
  h.tick(800)
  assert.equal(menuCalls, 1)
  assert.equal(typeof h.buildOpenSettings(), 'function')
})

test('failure hides mounted panel entry and notifies exactly once', () => {
  const h = settingsHarness({ storeAction() {} })
  assert.equal(typeof h.SettingsAwarePanel({}).openSettings, 'function')
  h.buildOpenSettings()()
  h.tick(800)
  assert.equal(h.SettingsAwarePanel({}).openSettings, undefined)
  assert.equal(h.listeners.length, 1)
  assert.equal(h.warnings.length, 1)
})

test('silent menu failure also hides the shared opener', () => {
  const h = settingsHarness({ storeAction() {}, hasMenu: true, menuAction() {} })
  h.buildOpenSettings()()
  h.tick(800)
  h.tick(60)
  h.tick(800)
  assert.equal(h.buildOpenSettings(), undefined)
  assert.equal(h.warnings.length, 1)
})

test('unrelated menus are never clicked without a verified account-menu relationship', () => {
  const h = settingsHarness({ storeAction() {}, hasMenu: true, menuAction() { assert.fail('unrelated menu') } })
  h.unrelated()
  h.buildOpenSettings()()
  h.tick(800)
  h.tick(60)
  assert.equal(h.unrelatedClicks, 0)
  assert.equal(h.buildOpenSettings(), undefined)
})

test('failure remains hidden until a fresh panel mount, then permits a user retry', () => {
  let works = false
  let calls = 0
  const h = settingsHarness({ storeAction(id, open) { calls++; if (works) open() } })
  h.SettingsAwarePanel({})
  h.buildOpenSettings()()
  h.tick(800)
  assert.equal(h.buildOpenSettings(), undefined)
  assert.equal(calls, 1)
  h.unmount()
  works = true
  const props = h.SettingsAwarePanel({})
  assert.equal(typeof props.openSettings, 'function')
  assert.equal(calls, 1)
  props.openSettings()
  h.tick(800)
  assert.equal(calls, 2)
  assert.equal(typeof h.buildOpenSettings(), 'function')
})

test('unmount and disposal cancel listeners and pending timers', () => {
  const h = settingsHarness({ storeAction() {}, hasMenu: true })
  h.SettingsAwarePanel({})
  h.unmount()
  h.buildOpenSettings()()
  h.dispose()
  assert.equal(h.timers.size, 0)
  h.tick(800)
  assert.equal(h.listeners.length, 0)
  assert.equal(h.warnings.length, 0)
})

test('every part concatenated by the client build starts with its // part: header', async () => {
  // Build-order regressions are silent: build-client.mjs strips exactly this
  // first line and concatenates the rest, so a part without it corrupts the
  // boundary between two parts with no error.
  const HEADER = /^\/\/ part: \S+ -- \S/u
  const parts = readdirSync(clientDir).filter((name) => name.endsWith('.js')).sort()
  assert.ok(parts.length > 0, 'lib/client must contain parts')
  const missing = []
  for (const name of parts) {
    const firstLine = readFileSync(join(clientDir, name), 'utf8').split('\n', 1)[0]
    if (!HEADER.test(firstLine)) missing.push(`${name}: ${JSON.stringify(firstLine)}`)
  }
  assert.deepEqual(missing, [], 'every part must start with `// part: <name> -- <concern>`')
})