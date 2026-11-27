// 0.6.0 W2 / B-27 gap 3: the host-key checking mode is a real control on the
// connection form, not an invisible pass-through.
//
// `settings.hostKey*` used to be orphan keys: `hostKeyMode` travelled from
// hostToForm to /hosts/save but the user had no way to choose accept-new /
// verify / off. The client is a set of text fragments, so this pins the source
// contract instead of the DOM:
//   * the connection form renders a SegmentedControl for `hostKeyMode`;
//   * all three documented modes are offered;
//   * the control defaults to accept-new and the save payload reads the control;
//   * hostToForm / emptyHostForm backfill the same default;
//   * the hint copy is paired in zh/en and explains default + risk without
//     encouraging "off".

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectDictionaries, dictionaryDiff } from './i18n-parity.test.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = join(HERE, '..', 'lib', 'client')
const read = (name) => readFileSync(join(CLIENT_DIR, name), 'utf8')

const HOSTS = read('52-hosts-pane.js')
const SETTINGS = read('50-settings-section.js')

/** Slice one `function name(...) { ... }` out of a part (same helper as 0.5.0-panel). */
function extractFunction(source, name) {
  const match = new RegExp(`^[ \\t]*function ${name}\\([^)]*\\) \\{`, 'mu').exec(source)
  assert.ok(match, `missing function ${name}`)
  // Match ends on the body's opening brace; a destructured parameter list also
  // contains a `{`, so do not anchor on the first brace in the function header.
  let index = match.index + match[0].lastIndexOf('{')
  const bodyStart = index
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
  return source.slice(bodyStart, index)
}

const form = extractFunction(HOSTS, 'PanelHostForm')

/** The host-key mode control slice inside the connection form. */
function hostKeyControl() {
  const start = form.indexOf("h(Field, { label: t('settings.hostKey')")
  assert.ok(start >= 0, 'the connection form has no host-key control')
  const end = form.indexOf("t('settings.hostKeyHint')", start)
  assert.ok(end > start, 'the host-key hint is missing under the control')
  return form.slice(start, end)
}

/** One `Object.assign(DICT.<lang>, {...})` block body from the part. */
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

test('the connection form renders a SegmentedControl for host key mode', () => {
  const control = hostKeyControl()
  assert.match(control, /h\(SegmentedControl,\s*\{/u, 'a SegmentedControl draws the mode')
  assert.match(control, /h\(Field, \{ label: t\('settings\.hostKey'\) \}/u, 'the control sits in a labelled Field')
  // A one-line explanation lives under the control (reusing the existing hint style).
  assert.match(form, /className: 'rem-hint' \}, t\('settings\.hostKeyHint'\)/u)
})

test('all three modes are offered in accept-new / verify / off order', () => {
  const control = hostKeyControl()
  const at = (value) => control.indexOf(`value: '${value}'`)
  for (const value of ['accept-new', 'verify', 'off']) {
    assert.ok(at(value) >= 0, `option ${value} is offered`)
  }
  assert.ok(at('accept-new') < at('verify') && at('verify') < at('off'), 'modes keep the documented order')
})

test('the control defaults to accept-new and the save payload reads the control value', () => {
  const control = hostKeyControl()
  // The rendered value falls back to accept-new so a create form shows it selected.
  assert.match(control, /value: form\.hostKeyMode \|\| 'accept-new'/u)
  // Selecting a mode writes straight back into the form state.
  assert.match(control, /onChange: \(hostKeyMode\) => update\(\{ hostKeyMode \}\)/u)
  // The payload takes the value from the form (the control), never a hard-coded literal.
  assert.match(HOSTS, /hostKeyMode: form\.hostKeyMode(?: \|\| 'accept-new')?/u, 'payload uses the control value')
})

test('hostToForm and emptyHostForm backfill the same accept-new default', () => {
  const empty = extractFunction(SETTINGS, 'emptyHostForm')
  const toForm = extractFunction(SETTINGS, 'hostToForm')
  assert.match(empty, /hostKeyMode: 'accept-new'/u, 'a new form defaults to accept-new')
  assert.match(toForm, /hostKeyMode: host\.hostKeyMode \|\| 'accept-new'/u, 'an existing host keeps its mode, else accept-new')
})

test('i18n: the three labels and the hint are paired in zh/en', () => {
  const dicts = collectDictionaries(CLIENT_DIR)
  const { missingEn, missingZh } = dictionaryDiff(dicts)
  assert.deepEqual({ missingEn, missingZh }, { missingEn: [], missingZh: [] })
  for (const key of [
    'settings.hostKey',
    'settings.hostKeyAcceptNew',
    'settings.hostKeyVerify',
    'settings.hostKeyOff',
    'settings.hostKeyHint'
  ]) {
    assert.ok(dicts.zh.has(key), `missing zh key ${key}`)
    assert.ok(dicts.en.has(key), `missing en key ${key}`)
  }
})

test('the hint explains the default and the risk without encouraging off', () => {
  const zhHint = valueOf(dictBlock('zh'), 'settings.hostKeyHint')
  const enHint = valueOf(dictBlock('en'), 'settings.hostKeyHint')

  // Names the default (first-use trust)...
  assert.match(zhHint, /首次信任/u)
  assert.match(enHint, /trust on first use/iu)
  // ...states what goes wrong (risk)...
  assert.match(zhHint, /风险/u)
  assert.match(enHint, /risk/iu)
  // ...and only mentions "off" conditionally, never as a recommendation.
  assert.match(zhHint, /只有[^。]*才[^。]*关闭校验/u)
  assert.match(enHint, /only[^.]*off/iu)
})
