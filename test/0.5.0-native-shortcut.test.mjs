import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const quick = readFileSync(new URL('../lib/client/71-quick-connect.js', import.meta.url), 'utf8')
const panel = readFileSync(new URL('../lib/client/51-panel-list.js', import.meta.url), 'utf8')
const apply = readFileSync(new URL('../lib/client/90-apply.js', import.meta.url), 'utf8')

function declarations() {
  const editable = quick.slice(quick.indexOf('    function quickIsEditableTarget('), quick.indexOf('    // LRU：'))
  const installer = quick.slice(quick.indexOf('    function installQuickConnectShortcut('), quick.indexOf('    // ── i18n', quick.indexOf('    function installQuickConnectShortcut(')))
  let opened = 0
  const install = new Function('t', 'openQuickConnect', `${editable}\n${installer}\nreturn installQuickConnectShortcut`)(
    (key) => key, () => { opened += 1 }
  )
  return { install, count: () => opened }
}

// ── H.1 regression gate: no global key capture in the quick connect shard ───
// 0.5.0 removed the palette's own Ctrl/Cmd+Shift+P handler: opening the palette
// is owned by the host shortcut service (`sshRemote.quickConnect`, registered
// with `defaults: {}`, i.e. unbound until the user binds it). The only global
// keydown listeners allowed in 71-quick-connect.js are the two modal-surface
// guards that existed when H.1 landed, and each must be narrowed to one key:
//   • document / 'Tab'    → focus trap: Tab from outside enters the search box
//   • window   / 'Escape' → close the palette from anywhere
// Everything below is a pure text detector so the must-fail controls can feed it
// deliberately violating fake source and prove the gate is not vacuously true.
const KEYDOWN_REGISTRATION = /\b(window|document|globalThis)(\.body|\.documentElement)?\s*\.\s*addEventListener\(\s*['"`]keydown['"`]\s*,\s*([A-Za-z_$][\w$]*)/gu
const MODIFIER_READ = /\b(?:ctrlKey|metaKey|shiftKey|altKey)\b/u
const MODIFIER_READ_ALL = /\b(?:ctrlKey|metaKey|shiftKey|altKey)\b/gu
const GUARD_KEY = /\b[A-Za-z_$][\w$]*\.key\s*[!=]==\s*['"]([^'"]+)['"]/gu
const SHORTCUT_LETTER_TOKENS = [
  /\bKeyP\b/gu,
  /\bkey\s*===\s*['"][Pp]['"]/gu,
  /\bcode\s*===\s*['"][Pp]['"]/gu
]
const SHORTCUT_CHORD_TEXT = /\b(?:Ctrl|Cmd|Command|Meta|Super)\s*\+\s*(?:Shift\s*\+\s*)?P\b/gu

const ALLOWED_GLOBAL_KEYS = new Map([
  ['document#Tab', 'the Tab focus trap (Tab from outside enters the search box)'],
  ['window#Escape', 'the Escape close guard']
])

// Blank out // and /* */ comments while keeping string/template bodies and all
// offsets intact, so comments can never trip the gate and line numbers stay
// meaningful. String literals stay because `'keydown'` must remain visible.
function stripComments(source) {
  let out = ''
  let quote = ''
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]
    if (quote) {
      out += char
      if (char === '\\') {
        out += source[index + 1] ?? ''
        index += 1
      } else if (char === quote) {
        quote = ''
      }
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      out += char
      continue
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        out += ' '
        index += 1
      }
      out += '\n'
      continue
    }
    if (char === '/' && next === '*') {
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        out += source[index] === '\n' ? '\n' : ' '
        index += 1
      }
      out += '  '
      index += 1
      continue
    }
    out += char
  }
  return out
}

function matchingBrace(source, openIndex) {
  let depth = 0
  let quote = ''
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === '\\') index += 1
      else if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

// Nearest definition of `name` before the registration offset, as source text.
function handlerDefinition(source, name, before) {
  const literal = name.replace(/\$/gu, '\\$')
  const patterns = [
    new RegExp(`\\b(?:const|let|var)\\s+${literal}\\s*=\\s*(?:async\\s*)?(?:function\\b[^{]*|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>)\\s*`, 'gu'),
    new RegExp(`\\b(?:async\\s+)?function\\s+${literal}\\s*\\([^)]*\\)\\s*`, 'gu')
  ]
  let open = -1
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(source)) !== null) {
      if (match.index >= before) continue
      const brace = source.indexOf('{', match.index + match[0].length)
      if (brace !== -1 && brace < before) open = brace
    }
  }
  if (open === -1) return null
  const close = matchingBrace(source, open)
  if (close === -1) return null
  return source.slice(open, close + 1)
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length
}

function listenersFrom(stripped) {
  const listeners = []
  let match
  while ((match = KEYDOWN_REGISTRATION.exec(stripped)) !== null) {
    const target = match[1] + (match[2] ?? '')
    const handler = match[3]
    const body = handlerDefinition(stripped, handler, match.index)
    const keys = []
    if (body) {
      for (const guard of body.matchAll(GUARD_KEY)) {
        if (!keys.includes(guard[1])) keys.push(guard[1])
      }
    }
    listeners.push({ target, handler, keys, body, index: match.index, line: lineOf(stripped, match.index) })
  }
  return listeners
}

function keydownListeners(source) {
  return listenersFrom(stripComments(source))
}

// Returns readable violations; an empty array means the shard is clean.
function findShortcutCaptureViolations(source) {
  const stripped = stripComments(source)
  const violations = []
  const listeners = listenersFrom(stripped)
  const found = new Set()

  for (const listener of listeners) {
    const label = `${listener.target}.addEventListener('keydown', ${listener.handler}) (line ${listener.line})`
    if (!listener.body) {
      violations.push(`cannot resolve the global keydown handler, so it cannot be proven safe: ${label}`)
      continue
    }
    if (MODIFIER_READ.test(listener.body)) {
      violations.push(`modifier chord inside a global keydown handler (that is a shortcut capture): ${label}`)
    }
    if (listener.keys.length !== 1) {
      violations.push(`global keydown handler is not narrowed to a single key: ${label}`)
      continue
    }
    const key = listener.keys[0]
    const id = `${listener.target}#${key}`
    if (!ALLOWED_GLOBAL_KEYS.has(id)) {
      violations.push(`global keydown capture for '${key}' is not allowed: ${label}`)
      continue
    }
    if (found.has(id)) {
      violations.push(`duplicate global keydown capture for '${key}': ${label}`)
      continue
    }
    found.add(id)
  }
  for (const [id, purpose] of ALLOWED_GLOBAL_KEYS) {
    if (!found.has(id)) violations.push(`expected global keydown listener for ${purpose} is missing: ${id.replace('#', ' / ')}`)
  }

  // Shard-wide scans: a modifier read anywhere means a keyboard chord is being
  // assembled, and KeyP / `key === 'p'` is the removed shortcut's letter.
  for (const match of stripped.matchAll(MODIFIER_READ_ALL)) {
    violations.push(`modifier-key read in the quick connect shard (line ${lineOf(stripped, match.index)}): ${match[0]}`)
  }
  for (const pattern of SHORTCUT_LETTER_TOKENS) {
    for (const match of stripped.matchAll(pattern)) {
      violations.push(`shortcut letter 'P' appears in executable code (line ${lineOf(stripped, match.index)}): ${match[0]}`)
    }
  }
  for (const match of stripped.matchAll(SHORTCUT_CHORD_TEXT)) {
    violations.push(`Ctrl/Cmd+Shift+P chord text appears in executable code (line ${lineOf(stripped, match.index)}): ${match[0]}`)
  }
  return [...new Set(violations)]
}

test('host command registers unbound and disposes', () => {
  const fixture = declarations()
  let command
  let disposed = 0
  const dispose = fixture.install({ get: (name) => {
    assert.equal(name, 'shortcuts')
    return { register(value) { command = value; return () => { disposed += 1 } } }
  } })
  assert.equal(command.id, 'sshRemote.quickConnect')
  assert.deepEqual(command.defaults, {})
  assert.deepEqual(command.regions, ['page'])
  assert.deepEqual(command.modals, [])
  const result = command.resolve({ region: 'page', modal: null, target: { tagName: 'BODY' } })
  assert.equal(result.status, 'handled')
  result.run()
  assert.equal(fixture.count(), 1)
  dispose()
  assert.equal(disposed, 1)
  assert.match(apply, /track\(installQuickConnectShortcut\(ctx\)\)/u)
})

test('resolve yields to editable, terminal and every modal even on Desktop', () => {
  const { install } = declarations()
  let command
  install({ get: () => ({ register(value) { command = value; return () => {} } }) })
  for (const context of [
    { region: 'editable', modal: null }, { region: 'terminal', modal: null },
    { region: 'page', modal: 'settings' }, { region: 'page', modal: 'other' },
    { region: 'page', modal: null, target: { tagName: 'INPUT' } },
    { region: 'page', modal: null, target: { tagName: 'SPAN', closest: () => ({}) } }
  ]) assert.equal(command.resolve(context).status, 'pass')
})

test('missing or throwing service never blocks plugin initialization', () => {
  const { install } = declarations()
  for (const ctx of [null, {}, { get: () => null }, { get() { throw Error('missing') } },
    { get: () => ({ register() { throw Error('duplicate') } }) }]) {
    assert.doesNotThrow(() => install(ctx)())
  }
})

test('sidebar button opens quick connect and is absent in settings', () => {
  const start = panel.indexOf("surface === 'sidebar' ? h(IconBtn, {")
  assert.ok(start >= 0)
  const end = panel.indexOf('}) : null', start)
  const button = panel.slice(start, end)
  assert.match(button, /title: t\('quick\.title'\)/u)
  assert.match(button, /onClick: \(\) => openQuickConnect\(\)/u)
  let opens = 0
  const render = new Function('surface', 'h', 'IconBtn', 't', 'openQuickConnect', `return ${panel.slice(start, end + '}) : null'.length)}`)
  const h = (_component, props) => props
  assert.equal(render('settings', h, null, (v) => v, () => {}), null)
  render('sidebar', h, null, (v) => v, () => { opens += 1 }).onClick()
  assert.equal(opens, 1)
})

// Guards H.1: the shard must not take the global Ctrl/Cmd+Shift+P shortcut back.
test('H.1 gate: quick connect shard holds no global Ctrl/Cmd+Shift+P capture', () => {
  const violations = findShortcutCaptureViolations(quick)
  assert.deepEqual(violations, [], `unexpected global key capture in 71-quick-connect.js:\n${violations.join('\n')}`)
  // Prove the detector really inspected the shard instead of finding nothing:
  // exactly the two documented modal-surface guards, each narrowed to one key.
  const listeners = keydownListeners(quick)
  assert.deepEqual(
    listeners.map((listener) => `${listener.target}/${listener.keys.join('+') || '<none>'}`).sort(),
    ['document/Tab', 'window/Escape']
  )
})

// Anti-vacuity control #1. It must FAIL: the fake palette re-binds the removed
// global chord, which is exactly the regression this gate exists for.
test('H.1 gate control: fake shard with a Meta/Ctrl+Shift+P capture must FAIL', () => {
  const clean = `
    function QuickConnectPanel() {
      const onTabKeyDown = (event) => {
        if (!event || event.key !== 'Tab') return
        event.preventDefault()
      }
      document.addEventListener('keydown', onTabKeyDown, true)
      const onEscapeKeyDown = (event) => {
        if (!event || event.key !== 'Escape') return
        closeQuickConnect()
      }
      window.addEventListener('keydown', onEscapeKeyDown, true)
      return null
    }
  `
  const violating = `${clean}\n    function bindLegacyShortcut() {
      const onShortcutKeyDown = (event) => {
        if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return
        if (event.key !== 'P') return
        event.preventDefault()
        openQuickConnect()
      }
      window.addEventListener('keydown', onShortcutKeyDown, true)
      return () => window.removeEventListener('keydown', onShortcutKeyDown, true)
    }`
  const violations = findShortcutCaptureViolations(violating)
  assert.ok(violations.length > 0, 'the gate must fail when a global Ctrl/Cmd+Shift+P capture is present')
  assert.ok(
    violations.some((violation) => /global keydown capture for 'P' is not allowed/u.test(violation)),
    `expected a "capture for 'P'" violation, got:\n${violations.join('\n')}`
  )
  assert.ok(
    violations.some((violation) => /modifier chord inside a global keydown handler/u.test(violation)),
    `expected a modifier-chord violation, got:\n${violations.join('\n')}`
  )
  // Same fake minus the violating block passes: the failure is caused by the
  // injected capture, not by the detector being unable to read this source.
  assert.deepEqual(findShortcutCaptureViolations(clean), [])
})

// Anti-vacuity control #2. A modifier-free capture keyed on `event.code` has to
// fail too, so hiding the chord behind KeyboardEvent.code cannot slip through.
test('H.1 gate control: fake shard keyed on event.code === \'KeyP\' must FAIL', () => {
  const violating = `
    function bindLegacyShortcut() {
      const onKeyDown = (event) => {
        if (event.code !== 'KeyP') return
        event.preventDefault()
        openQuickConnect()
      }
      window.addEventListener('keydown', onKeyDown, true)
    }
  `
  const violations = findShortcutCaptureViolations(violating)
  assert.ok(violations.length > 0, 'the gate must fail on an event.code KeyP capture')
  assert.ok(
    violations.some((violation) => /is not narrowed to a single key/u.test(violation)),
    `expected a "not narrowed to a single key" violation, got:\n${violations.join('\n')}`
  )
  assert.ok(
    violations.some((violation) => /shortcut letter 'P' appears in executable code/u.test(violation)),
    `expected a KeyP token violation, got:\n${violations.join('\n')}`
  )
})

// The detector is text-based, so it must ignore comments: a future note saying
// "never bind Ctrl+Shift+P" must not fail the gate.
test('H.1 gate: comments mentioning the shortcut do not trip the gate', () => {
  const source = `
    // Never add metaKey + shiftKey + KeyP capture here (H.1).
    /* Ctrl+Shift+P is owned by the host shortcut service, not this shard. */
    function QuickConnectPanel() {
      const onTabKeyDown = (event) => {
        if (!event || event.key !== 'Tab') return
      }
      document.addEventListener('keydown', onTabKeyDown, true)
      const onEscapeKeyDown = (event) => {
        if (!event || event.key !== 'Escape') return
      }
      window.addEventListener('keydown', onEscapeKeyDown, true)
    }
  `
  assert.deepEqual(findShortcutCaptureViolations(source), [])
})