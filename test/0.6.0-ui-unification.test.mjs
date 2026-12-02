// 0.6.0 W3: unification pass. The complaint was 「这个太丑了……各种的地方都要做微调」,
// and the root cause was drift: the same UI role had several implementations, so
// surfaces disagreed on label typography, close-button glyph size, control height
// and radii. Nothing here is a redesign — every assertion pins a surface to the
// one in-repo implementation it was converged onto.
//
// The client is a set of text fragments with no DOM in this environment, so each
// test reads the shard source (or the built bundle where the contract is about
// the emitted markup) and asserts the convergence directly.
//
// Roles pinned below:
//   1. field labels  -> one `sshR-fieldLabel` primitive, native `WP` metrics
//   2. close buttons -> one icon-button box (28x28) and one glyph (14px)
//   3. Btn/IconBtn   -> forward `data-testid`/aria like Input already did
//   4. segmented     -> one `SegmentedControl` `group` mode, no DshUI delegation
//   5. badges        -> only spec-whitelisted tokens (no --dsw-static-violet-400)
//   6. missing states-> disabled/focus-visible/selected, and a chevronUp glyph
//   7. metrics       -> `.rem-select-trigger` matches `.rem-input`
//   8. dead selectors-> duplicate rules stay deleted
//   9. this file is the regression net for all of the above.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (path) => readFileSync(join(here, '..', path), 'utf8')

const STYLES = read('lib/client/30-styles.js')
const BASE = read('lib/client/31-styles-base.js')
const PRIMS = read('lib/client/35-ui-primitives.js')
const WIZARD = read('lib/client/69-dialog-body.js')
const CREATE = read('lib/client/64-create-dialog.js')
const BROWSER = read('lib/client/62-remote-browser.js')
const CLIENT_DIR = join(here, '..', 'lib', 'client')

/** One `.selector{...}` rule body out of a style shard. */
function rule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const match = new RegExp(`^${escaped}\\{([^}]*)\\}`, 'mu').exec(source)
  assert.ok(match, `missing rule for ${selector}`)
  return match[1]
}

/** A declaration value out of a rule body, or null when the property is absent. */
function decl(body, property) {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;}]+)`, 'u').exec(body)
  return match ? match[1].trim() : null
}

/** Every client part, so a token/selector sweep cannot miss a shard. */
function clientParts() {
  return readdirSync(CLIENT_DIR)
    .filter((name) => name.endsWith('.js'))
    .map((name) => ({ name, text: readFileSync(join(CLIENT_DIR, name), 'utf8') }))
}

// ---------------------------------------------------------------- 1. labels

test('field labels converge on the Field primitive, matching native WP metrics', () => {
  // Native ground truth (analysis/primitives.txt): WP renders
  //   jsx('label', { htmlFor, id, className: 'mb-1.5 block text-ui-sm ...' })
  // i.e. a 6px bottom margin and a 13px muted label.
  const body = rule(STYLES, '.sshR-field>label,.sshR-fieldLabel')
  assert.equal(decl(body, 'display'), 'block', 'a label is its own line, like native WP')
  assert.equal(decl(body, 'font-size'), 'var(--dsw-font-xs-13-font-size)', '13px, native text-ui-sm')
  assert.equal(decl(body, 'margin-bottom'), '6px', 'native mb-1.5 = 6px')
  assert.equal(decl(body, 'color'), 'var(--ssh-muted)', 'native text-remote-foreground-muted')

  // The three ad-hoc label classes are gone: one role, one class.
  for (const dead of ['.rem-label', '.rem-create-label', '.rem-auth-label']) {
    assert.doesNotMatch(STYLES, new RegExp(`^\\${dead}\\{`, 'mu'), `${dead} must stay deleted`)
  }

  // Every call site that used to hand-roll a label now uses the primitive class.
  for (const [file, source] of [['69-dialog-body.js', WIZARD], ['64-create-dialog.js', CREATE]]) {
    assert.doesNotMatch(
      source,
      /className: 'rem-(label|create-label|auth-label)'/u,
      `${file} must not hand-roll a label any more`
    )
  }
  // The wizard's nine migrated sites and the create dialog's three.
  assert.ok(
    [...WIZARD.matchAll(/className: 'sshR-fieldLabel'/gu)].length >= 9,
    'the wizard renders every field label through the primitive'
  )
  assert.ok(
    [...CREATE.matchAll(/className: 'sshR-fieldLabel'/gu)].length >= 3,
    'the create dialog renders every field label through the primitive'
  )

  // Gap-based containers already space their children, so the label must not add
  // a second margin there (that was the double-spacing drift).
  const reset = rule(
    STYLES,
    '.rem-create-field>.sshR-fieldLabel,.rem-adv-group>.sshR-fieldLabel,.rem-auth-row>.sshR-fieldLabel'
  )
  assert.equal(decl(reset, 'margin-bottom'), '0')
})

// --------------------------------------------------------- 2. close buttons

test('icon buttons share one box and one glyph size', () => {
  // The role is `.rem-btn-icon`; it had drifted to 24x24 with a 12px glyph while
  // the modal variant already used 28x28 with 14px.
  const body = rule(STYLES, '.rem-btn-icon')
  assert.equal(decl(body, 'width'), '28px', 'one hit box for the icon-button role')
  assert.equal(decl(body, 'height'), '28px')
  assert.equal(decl(body, 'padding'), '0')

  const glyph = rule(STYLES, '.rem-btn-icon svg')
  assert.equal(decl(glyph, 'width'), '14px', 'one glyph size for the role')
  assert.equal(decl(glyph, 'height'), '14px')

  // The modal-scoped override must agree with the base rule, not diverge from it.
  const modal = rule(BASE, '.rem-primitive-modal .rem-btn-icon')
  assert.equal(decl(modal, 'width'), '28px')
  assert.equal(decl(modal, 'height'), '28px')
  const modalGlyph = rule(BASE, '.rem-primitive-modal .rem-btn-icon svg')
  assert.equal(decl(modalGlyph, 'width'), '14px')

  // `.rem-primitive-icon-btn` is the third implementation of the same role and
  // must not disagree either.
  const primitive = rule(BASE, '.rem-primitive-icon-btn')
  assert.equal(decl(primitive, 'width'), '28px')
  assert.equal(decl(primitive, 'height'), '28px')

  // The create dialog's close control is the shared primitive now, not a
  // one-off `.rem-create-close` rule.
  assert.doesNotMatch(STYLES, /^\.rem-create-close\{/mu, '.rem-create-close must stay deleted')
  assert.doesNotMatch(CREATE, /rem-create-close/u, 'the create dialog uses the shared close control')
  assert.match(CREATE, /h\(IconBtn, \{[\s\S]{0,200}?name: 'x'/u, 'close is an IconBtn')

  // The folder-remove control is the same role and must not carry its own glyph
  // size that contradicts the 14px convergence.
  assert.doesNotMatch(STYLES, /\.rem-folder-remove svg\{/u, 'no per-site glyph override')
})

// ------------------------------------------------------ 3. prop forwarding

test('Btn and IconBtn forward the same passthrough vocabulary as Input', () => {
  // `data-testid` used to be silently dropped by the primitive wrapper, so a
  // feature lane's test hook disappeared whenever the shell lane was live.
  for (const name of ['Btn', 'IconBtn']) {
    const start = PRIMS.indexOf(`function ${name}(props) {`)
    assert.ok(start >= 0, `${name} must exist`)
    const nextFn = PRIMS.indexOf('\n    function ', start + 10)
    const body = PRIMS.slice(start, nextFn > 0 ? nextFn : PRIMS.length)
    assert.match(body, /const passthrough = \{/u, `${name} builds a passthrough object`)
    assert.match(body, /'data-testid': props\['data-testid'\]/u, `${name} forwards data-testid`)
    // Both lanes must receive it: the shell atom and the fallback <button>.
    assert.equal(
      [...body.matchAll(/\.\.\.passthrough/gu)].length,
      2,
      `${name} spreads passthrough into both the DshUI and fallback branches`
    )
  }

  // Input is the idiom that was copied; it must keep the same contract.
  const inputStart = PRIMS.indexOf('function Input(props) {')
  const inputBody = PRIMS.slice(inputStart, PRIMS.indexOf('\n    function ', inputStart + 10))
  assert.match(inputBody, /'data-testid': props\['data-testid'\]/u)
  assert.equal([...inputBody.matchAll(/\.\.\.passthrough/gu)].length, 2)
})

// ----------------------------------------------------------- 4. segmented

test('the pressed-button segmented mode is one implementation and never delegates', () => {
  const start = PRIMS.indexOf('function SegmentedControl(props) {')
  const body = PRIMS.slice(start, PRIMS.indexOf('\n    function Pill(props)', start))

  // Opt-in only: the default tab-strip path must be untouched.
  assert.match(body, /if \(props\.group\) \{/u, 'group mode is opt-in')
  // It must NOT reach DshUI: the native segmented control has an outlined tab
  // look, which is a different visual language from the shell's `.rem-seg`.
  const groupBlock = body.slice(body.indexOf('if (props.group) {'), body.indexOf("if (DshUI && typeof DshUI.SegmentedControl"))
  assert.doesNotMatch(groupBlock, /DshUI/u, 'group mode must never delegate to the shell atom')
  assert.match(groupBlock, /role: 'group'/u)
  assert.match(groupBlock, /'aria-pressed':/u)
  assert.match(groupBlock, /'rem-seg'/u, 'group mode renders the shell look')

  // The free sites are migrated onto it...
  for (const [file, source, label] of [
    ['69-dialog-body.js', WIZARD, 'kind / install mode / docker input mode']
  ]) {
    assert.ok(
      [...source.matchAll(/h\(SegmentedControl, \{\s*\n\s*group: true/gu)].length >= 3,
      `${file}: the three free segmented sites go through the primitive (${label})`
    )
    // Exactly one hand-rolled `.rem-seg` div is left: the auth row, which stays
    // inline on purpose because a test extracts that exact source shape.
    const handRolled = [...source.matchAll(/className: 'rem-seg'/gu)].length
    assert.equal(handRolled, 1, `${file}: only the deliberately-inline auth row remains`)
  }

  // The untranslated literal is gone: the docker mode group used to pass
  // 'Docker' straight through as its aria-label.
  assert.doesNotMatch(WIZARD, /'aria-label': 'Docker'/u, 'the docker group label is translated now')
  assert.match(WIZARD, /label: t\('z\.dockerInputMode'\)/u)

  // The auth segmented row stays hand-written on purpose (a test extracts that
  // exact source shape), so the `.rem-seg` shell rules must still exist.
  assert.ok(rule(STYLES, '.rem-seg'), '.rem-seg stays for the auth row and group mode')
})

// -------------------------------------------------------------- 5. badges

test('badges use only spec-whitelisted tokens', () => {
  // `--dsw-static-violet-400` is outside the spec §A.3 whitelist. The docker
  // badge keeps its identity through the semantic "done" state instead.
  for (const part of clientParts()) {
    assert.doesNotMatch(
      part.text,
      /--dsw-static-violet-400/u,
      `${part.name} must not use the out-of-whitelist violet token`
    )
  }

  const badge = rule(STYLES, '.rem-badge-docker')
  assert.match(decl(badge, 'background') ?? '', /var\(--rem-docker-surface\)/u, 'badge uses the alias')
  assert.match(decl(badge, 'color') ?? '', /var\(--rem-docker-fg\)/u)

  // The alias trio resolves to a whitelisted token.
  const ui = rule(STYLES, '.rem-ui')
  assert.match(ui, /--rem-docker-fg:var\(--dsw-alias-state-done-primary\)/u)
  assert.match(ui, /--rem-docker-surface:color-mix\(in srgb,var\(--dsw-alias-state-done-primary\)/u)
  assert.match(ui, /--rem-docker-border:color-mix\(in srgb,var\(--dsw-alias-state-done-primary\)/u)
})

// --------------------------------------------------------- 6. missing states

test('interactive states that were missing now exist', () => {
  // The folder-add control could be disabled but had no disabled treatment.
  const add = rule(STYLES, '.rem-folder-add')
  assert.match(add, /cursor:pointer/u)
  const addDisabled = rule(STYLES, '.rem-folder-add:disabled')
  assert.equal(decl(addDisabled, 'cursor'), 'not-allowed')
  assert.ok(decl(addDisabled, 'opacity'), 'a disabled control must look disabled')

  // The folder list is focusable but had no ring; it is an inset ring because the
  // list is a bordered box and an outer ring would collide with the row border.
  const focus = rule(STYLES, '.rem-folder-add:focus-visible,.rem-folder-list:focus-visible')
  assert.match(focus, /outline:2px solid var\(--dsw-alias-state-business-primary\)/u)
  assert.equal(decl(focus, 'outline-offset'), '-2px', 'inset ring, the house pattern for boxed rows')

  // Hover and selected were one rule, so a selected row could not be told from a
  // hovered one. They are separate now.
  assert.doesNotMatch(
    STYLES,
    /^\.rem-select-item:hover,\.rem-select-item\[data-selected=true\]\{/mu,
    'hover and selected must not share one rule'
  )
  const hover = rule(STYLES, '.rem-select-item:hover:not([data-selected=true])')
  assert.ok(decl(hover, 'background'), 'hover keeps its own background')
  const selected = rule(STYLES, '.rem-select-item[data-selected=true]')
  assert.ok(decl(selected, 'background'), 'selected keeps its own background')
  assert.notEqual(
    decl(hover, 'background'),
    decl(selected, 'background'),
    'hover and selected must resolve to different tokens'
  )
  assert.equal(decl(selected, 'font-weight'), '500', 'selection is not colour-only')

  // The fallback icon set was missing `chevronUp`, so the glyph rendered as an
  // empty <svg>.
  assert.match(
    BROWSER,
    /chevronUp: \[\['path', \{ d: 'm18 15-6-6-6 6' \}\]\]/u,
    'the fallback ICONS table has a chevronUp path'
  )
  assert.match(BROWSER, /chevronDown: \[\['path', \{ d: 'm6 9 6 6 6-6' \}\]\]/u, 'sibling grammar')
})

// -------------------------------------------------------------- 7. metrics

test('the select trigger matches the input metrics', () => {
  // `.sshR-select-trigger` is the reference: 32px tall, radius-md, 0.5px border.
  const reference = rule(BASE, '.sshR-select-trigger')
  assert.equal(decl(reference, 'height'), '32px')
  assert.equal(decl(reference, 'border-radius'), 'var(--dsw-radius-md)')
  assert.match(decl(reference, 'border') ?? '', /^0\.5px solid/u)

  // `.rem-select-trigger` had drifted to 36px / radius-sm / 1px.
  const trigger = rule(STYLES, '.rem-select-trigger')
  assert.equal(decl(trigger, 'height'), '32px', 'same height as the reference')
  assert.equal(decl(trigger, 'border-radius'), 'var(--dsw-radius-md)', 'same radius as the reference')
  assert.match(decl(trigger, 'border') ?? '', /^0\.5px solid/u, 'same hairline as the reference')
  assert.equal(decl(trigger, 'box-sizing'), 'border-box')

  // ...and it must agree with the plain input it sits next to.
  const input = rule(STYLES, '.rem-input')
  assert.equal(decl(input, 'height'), decl(trigger, 'height'), 'trigger and input share a height')
  assert.equal(
    decl(input, 'border-radius'),
    decl(trigger, 'border-radius'),
    'trigger and input share a radius'
  )

  // The trigger's own vocabulary (colour aliases, layout) is preserved.
  assert.match(decl(trigger, 'background') ?? '', /var\(--rem-input\)/u)
  assert.match(decl(trigger, 'border') ?? '', /var\(--rem-input-border\)/u)
  assert.equal(decl(trigger, 'display'), 'flex')
})

// --------------------------------------------------------- 8. dead selectors

test('duplicate rules stay deleted', () => {
  // The device-row rules were declared twice: once with the picker (139-151) and
  // again in the onboarding block. Only one declaration of each may remain.
  for (const selector of [
    '.rem-device-icon',
    '.rem-device-name',
    '.rem-device-main',
    '.rem-device-desc'
  ]) {
    const count = [...STYLES.matchAll(new RegExp(`^\\${selector}\\{`, 'gmu'))].length
    assert.equal(count, 1, `${selector} must be declared exactly once, found ${count}`)
  }

  // `.rem-type-row` was byte-identical in two places.
  assert.equal(
    [...STYLES.matchAll(/^\.rem-type-row\{/gmu)].length,
    1,
    '.rem-type-row must be declared exactly once'
  )

  // `.rem-import-menu` was declared twice; the duplicate is gone, but its unique
  // `overscroll-behavior` was folded into the surviving rule rather than lost.
  assert.equal(
    [...STYLES.matchAll(/^\.rem-import-menu\{/gmu)].length,
    1,
    '.rem-import-menu must be declared exactly once'
  )
  assert.match(rule(STYLES, '.rem-import-menu'), /overscroll-behavior:contain/u, 'no declaration lost')

  // The rules that merely LOOKED dead are still live and must stay.
  for (const selector of [
    '.rem-device-link',
    '.rem-device-menu',
    '.rem-import-menu.rem-device-menu,.rem-floating-menu.rem-import-menu.rem-device-menu'
  ]) {
    assert.ok(rule(STYLES, selector), `${selector} is live and must be kept`)
  }
})

// ---------------------------------------------------------------- 9. i18n

test('the docker segmented label is translated in both languages', () => {
  const zh = read('lib/client/10-i18n-zh.js')
  const en = read('lib/client/11-i18n-en.js')
  for (const [lang, source] of [['zh', zh], ['en', en]]) {
    assert.match(
      source,
      /'z\.dockerInputMode':/u,
      `${lang} must carry the key the docker group now uses`
    )
  }
})
