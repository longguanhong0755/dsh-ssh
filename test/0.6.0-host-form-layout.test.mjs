// 0.6.0 W2: the 「新建连接」 card (PanelHostForm, rendered through the shared
// Modal in 52-hosts-pane.js) had a horizontal scrollbar and a cramped layout.
//
// Four separate causes, each pinned below because the client is a set of text
// fragments with no DOM in the test environment:
//   * `.rem-primitive-modal-content` set `overflow-y:auto` with no `overflow-x`,
//     so content wider than the column became a horizontal scrollbar instead of
//     being clipped (the house pattern `.sshR-scroll` always sets both);
//   * the host-key labels carried the raw ssh tokens (`首次信任（accept-new）`),
//     which sized the segmented track to ~550px inside a 332px column. The
//     tokens moved into `settings.hostKeyHint`, so the ssh vocabulary is still
//     reachable from the UI;
//   * `.sshR-panel-form-grid` gave the 5-digit port field the same width as the
//     address, so host/port now takes the wizard's `minmax(0,1fr) 6rem`
//     split through a modifier class, while the genuinely equal-weight WSL and
//     key/passphrase pairs keep the base rule;
//   * `30-styles.js` capped `.rem-dialog.rem-modal` with `max-width:32rem`,
//     which 31-styles-base.js has overridden at equal specificity since the
//     primitives rewrite (the build appends CSS_PARTS after CSS), so the
//     declaration was dead and misleading about the real width.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (path) => readFileSync(join(here, '..', path), 'utf8')

const BASE = read('lib/client/31-styles-base.js')
const PANEL = read('lib/client/31-styles-panel.js')
const STYLES = read('lib/client/30-styles.js')
const HOSTS = read('lib/client/52-hosts-pane.js')

/** One `.selector{...}` rule body out of a style shard. */
function rule(source, selector) {
  const match = new RegExp(`^\\${selector}\\{([^}]*)\\}`, 'mu').exec(source)
  assert.ok(match, `missing rule for ${selector}`)
  return match[1]
}

/** One `Object.assign(DICT.<lang>, {...})` block body from the pane. */
function dictBlock(language) {
  const marker = `Object.assign(DICT.${language},`
  const index = HOSTS.indexOf(marker)
  assert.ok(index >= 0, `52-hosts-pane.js has no DICT.${language} block`)
  const rest = HOSTS.slice(index + marker.length)
  const end = rest.indexOf('\n    })')
  return end >= 0 ? rest.slice(0, end) : rest
}

function valueOf(block, key) {
  const match = new RegExp(`'${key}'\\s*:\\s*'([^']*)'`, 'u').exec(block)
  assert.ok(match, `missing translation value for ${key}`)
  return match[1]
}

/** The `h('div', { className: ... }` grid wrappers in render order. */
function formGrids() {
  return [...HOSTS.matchAll(/className: '(sshR-panel-form-grid[^']*)'/gu)].map((match) => match[1])
}

test('the modal content column clips overflow instead of scrolling sideways', () => {
  const content = rule(BASE, '.rem-primitive-modal-content')
  assert.match(content, /overflow-x:hidden/u, 'a too-wide child must be clipped, not scrolled')
  assert.match(content, /overflow-y:auto/u, 'vertical scrolling is still the modal behaviour')
  // Same contract as the house scroll container, which has always set both.
  assert.match(rule(BASE, '.sshR-scroll'), /overflow-x:hidden/u)
})

test('host/port uses a narrow port column while the equal-weight pairs do not', () => {
  // The base rule stays equal-weight for the WSL and key/passphrase pairs.
  assert.match(
    rule(PANEL, '.sshR-panel-form-grid'),
    /grid-template-columns:minmax\(0,1fr\) minmax\(0,1fr\)/u,
    'the shared grid stays equal-weight'
  )
  // The modifier narrows only the second column, matching the wizard's rule.
  assert.match(
    rule(PANEL, '.sshR-panel-form-grid-port'),
    /grid-template-columns:minmax\(0,1fr\) 6rem/u,
    'the port column is 6rem, like .rem-grid-host in the wizard'
  )
  assert.match(rule(STYLES, '.rem-grid-host'), /grid-template-columns:minmax\(0,1fr\) 6rem/u)

  // Exactly one of the three grids in the form opts into the narrow variant,
  // and it is the host/port one (the first grid the form renders).
  const grids = formGrids()
  assert.equal(grids.length, 3, 'the form still renders three two-column grids')
  const narrow = grids.filter((value) => value.includes('sshR-panel-form-grid-port'))
  assert.equal(narrow.length, 1, 'only the host/port pair is narrowed')
  assert.ok(grids[0].includes('sshR-panel-form-grid-port'), 'the narrowed grid is the host/port row')
  assert.ok(grids[0].includes('sshR-panel-form-grid'), 'the modifier is additive, not a replacement')

  // Pin the pairing by content so a later reorder cannot silently move it.
  const hostRow = HOSTS.slice(
    HOSTS.indexOf("className: 'sshR-panel-form-grid sshR-panel-form-grid-port'"),
    HOSTS.indexOf("t('z.wslDistro')")
  )
  assert.match(hostRow, /t\('settings\.host'\)/u)
  assert.match(hostRow, /t\('settings\.port'\)/u)
})

test('the host-key labels drop the ssh tokens and the hint picks them up', () => {
  for (const language of ['zh', 'en']) {
    const block = dictBlock(language)
    const labels = [
      valueOf(block, 'settings.hostKeyAcceptNew'),
      valueOf(block, 'settings.hostKeyVerify'),
      valueOf(block, 'settings.hostKeyOff')
    ]
    for (const label of labels) {
      assert.doesNotMatch(label, /[()（）]/u, `${language} label "${label}" still carries a parenthetical`)
      assert.doesNotMatch(label, /accept-new|verify/u, `${language} label "${label}" still spells a raw mode token`)
    }
    // The tokens are not lost: the hint maps each button to its ssh value.
    const hint = valueOf(block, 'settings.hostKeyHint')
    for (const token of ['accept-new', 'verify', 'off']) {
      assert.ok(hint.includes(token), `the ${language} hint must still name "${token}"`)
    }
    // And the hint keeps its job: name the default, state the risk, never
    // recommend "off".
    assert.match(hint, language === 'zh' ? /首次信任/u : /trust on first use/iu)
    assert.match(hint, language === 'zh' ? /风险/u : /risk/iu)
    assert.match(hint, language === 'zh' ? /只有[^。]*才[^。]*关闭/u : /only[^.]*off/iu)
  }
})

test('the card is widened through the Modal width prop, not a new :has() rule', () => {
  const form = HOSTS.slice(HOSTS.indexOf('function PanelHostForm'), HOSTS.indexOf('function PanelRoot'))
  assert.match(form, /h\(Modal, \{\s*open: true,(?:\s*\/\/[^\n]*\n)*\s*width: 560,/u, 'the form asks for a wider card')
  // 560 must keep selecting the medium bucket in 35-ui-primitives.js
  // (width >= 440 -> medium, width >= 640 -> wide), and that bucket must exist.
  assert.match(rule(BASE, '.rem-primitive-modal-medium'), /width:min\(560px,100%\)/u)
  assert.match(rule(BASE, '.rem-dialog.rem-modal.medium'), /width:min\(560px,calc\(100vw - 2rem\)\)/u)
})

test('the dead width caps are gone from 30-styles.js', () => {
  const modal = rule(STYLES, '.rem-dialog.rem-modal')
  assert.doesNotMatch(modal, /max-width:32rem/u, '31-styles-base.js overrides this at equal specificity and wins')
  assert.doesNotMatch(modal, /max-height/u, 'the max-height was overridden by the same rule')
  // The positioning the rule exists for is untouched.
  assert.match(modal, /top:50%/u)
  assert.match(modal, /transform:translate\(-50%,-50%\)/u)
  // `.wide` was dead for the same reason and went with it; the live cap lives
  // in 31-styles-base.js, which is appended after this sheet.
  assert.doesNotMatch(STYLES, /\.rem-dialog\.rem-modal\.wide\{/u)
  assert.match(rule(BASE, '.rem-dialog.rem-modal.wide'), /width:min\(760px,calc\(100vw - 2rem\)\)/u)
})
