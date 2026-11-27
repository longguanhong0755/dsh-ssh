// 0.6.0 W2 / B-27 gap 2: the known-hosts dialog consumes the pending
// fingerprints the host-key check refused.
//
// The route already reports "recorded vs presented" (gap 1); this pins the
// client half. The client is a set of text fragments, so the contract is
// asserted at the source level:
//   * the dialog fetches `/ssh-remote/known-hosts/pending` and a failure there
//     degrades silently instead of turning the recorded-keys list into an error;
//   * each pending row shows the address, the time, and both fingerprint sides
//     grouped in fours (not one long hex run);
//   * the action reuses `POST /ssh-remote/known-hosts/confirm` with `{hostKey}`
//     only -- no credential field ever leaves the UI;
//   * the copy restates "this step is not a password" and why verify never
//     silently trusts a new key;
//   * no pending rows renders no block at all (no empty box);
//   * the five new dictionary keys are paired in zh/en.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectDictionaries, dictionaryDiff } from './i18n-parity.test.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = join(HERE, '..', 'lib', 'client')
const SOURCE = readFileSync(join(CLIENT_DIR, '57-known-hosts.js'), 'utf8')

/** The source text of one top-level `function name(...) { ... }` declaration. */
function functionSource(source, name) {
  const match = new RegExp(`^[ \\t]*function ${name}\\([^)]*\\) \\{`, 'mu').exec(source)
  assert.ok(match, `57-known-hosts.js has no function ${name}`)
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

/** The text between the first `startMarker` and the next `endMarker`. */
function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing marker ${startMarker}`)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.ok(end > start, `missing marker ${endMarker} after ${startMarker}`)
  return source.slice(start, end)
}

/** One `Object.assign(DICT.<lang>, {...})` block body from the part. */
function dictBlock(language) {
  const marker = `Object.assign(DICT.${language},`
  const index = SOURCE.indexOf(marker)
  assert.ok(index >= 0, `57-known-hosts.js has no DICT.${language} block`)
  const rest = SOURCE.slice(index + marker.length)
  const end = rest.indexOf('\n    })')
  return end >= 0 ? rest.slice(0, end) : rest
}

const PENDING_KEYS = [
  'knownHosts.pending.title',
  'knownHosts.pending.note',
  'knownHosts.pending.expected',
  'knownHosts.pending.presented',
  'knownHosts.pending.apply'
]

// ── fingerprint readability ────────────────────────────────────────────────

test('fingerprints are grouped in fours so the two sides can be compared', () => {
  // Pure helper: evaluate the extracted declaration instead of re-implementing it.
  const groupFingerprint = new Function(`return (${functionSource(SOURCE, 'groupFingerprint')})`)() // eslint-disable-line no-new-func

  assert.equal(groupFingerprint(''), '')
  assert.equal(groupFingerprint(null), '')
  assert.equal(groupFingerprint(undefined), '')
  assert.equal(groupFingerprint('SHA256:ab'), 'SHA256:ab')
  assert.equal(groupFingerprint('SHA256:abcdefghijkl'), 'SHA256:abcd efgh ijkl')
  assert.equal(groupFingerprint('  SHA256:abcdefghijkl  '), 'SHA256:abcd efgh ijkl')
  // A 43-character base64 body (real SHA256 fingerprint) has no long run left.
  const grouped = groupFingerprint(`SHA256:${'A'.repeat(43)}`)
  assert.match(grouped, /^SHA256:(?:[A-Za-z0-9+/=]{4} )+[A-Za-z0-9+/=]{1,4}$/u)
  assert.ok(grouped.startsWith('SHA256:'))
  const chunks = grouped.slice('SHA256:'.length).split(' ')
  assert.ok(chunks.every((chunk) => chunk.length <= 4), 'no fingerprint chunk is longer than four characters')
  // A value that is not a fingerprint is left alone rather than chopped into noise.
  assert.equal(groupFingerprint('not-a-fingerprint'), 'not-a-fingerprint')
})

// ── pending fetch: present and silent on failure ──────────────────────────

test('the dialog fetches the pending fingerprints', () => {
  const load = sliceBetween(SOURCE, 'const load = useCallback', '}, [])')
  assert.match(load, /api\('GET', '\/ssh-remote\/known-hosts\/pending'\)/u, 'the pending route is fetched')
  assert.match(load, /setPending\(Array\.isArray\(pendingData && pendingData\.entries\) \? pendingData\.entries : \[\]\)/u)
  // The recorded-keys list is still what decides loading/error state.
  assert.match(load, /api\('GET', '\/ssh-remote\/known-hosts'\)/u)
})

test('a pending fetch failure degrades silently, never failing the dialog', () => {
  const load = sliceBetween(SOURCE, 'const load = useCallback', '}, [])')
  // The pending call is the second request and sits in its own try/catch.
  const pendingCall = load.indexOf("'/ssh-remote/known-hosts/pending'")
  const guarded = load.lastIndexOf('try {', pendingCall)
  const caught = load.indexOf('} catch (error) {', pendingCall)
  assert.ok(guarded >= 0 && guarded < pendingCall, 'the pending call is inside a try block')
  assert.ok(caught > pendingCall, 'the pending call has its own catch')
  const pendingCatch = load.slice(caught, load.indexOf('}, [])', caught))
  assert.match(pendingCatch, /setPending\(\[\]\)/u, 'a failure falls back to "nothing pending"')
  assert.doesNotMatch(pendingCatch, /setLoadError|setLoading/u, 'the recorded-keys state is untouched')
})

// ── no pending rows -> no block ───────────────────────────────────────────

test('no pending rows renders no block at all', () => {
  const node = sliceBetween(SOURCE, 'const pendingRows =', 'const bodyNode')
  assert.match(node, /pending\.length > 0/u, 'the block is guarded by the pending count')
  assert.match(node, /:\s*null\s*$/u, 'an empty pending list renders nothing (no empty box)')
  // The block is only mounted from the ready state, next to the not-password note.
  const body = sliceBetween(SOURCE, 'const bodyNode =', 'return h(SshDialogShell')
  assert.match(body, /pendingNodes,/u, 'the pending block is part of the ready body')
})

// ── the action reuses confirm with the host key only ──────────────────────

test('the pending action reuses the confirm route with the host key only', () => {
  const node = sliceBetween(SOURCE, 'const pendingRows =', 'const bodyNode')
  // The pending UI never talks to the API itself: it delegates to confirmEntry.
  assert.doesNotMatch(node, /api\(/u, 'the pending block does not call the API directly')
  assert.match(node, /onClick: \(\) => void confirmEntry\(entry\)/u, 'the action runs the shared confirm path')

  const confirm = sliceBetween(SOURCE, 'const confirmEntry =', 'const openFingerprintConfirm')
  assert.match(
    confirm,
    /api\('POST', '\/ssh-remote\/known-hosts\/confirm', \{ hostKey: entry\.hostKey \}\)/u,
    'confirm posts the row key and nothing else'
  )
  assert.doesNotMatch(confirm, /\bpassword\b|\bpassphrase\b|\bprivateKey\b|\busername\b|\bauth\b/iu, 'no credential field is sent')
})

// ── row content ───────────────────────────────────────────────────────────

test('each pending row shows address, time and both grouped fingerprints', () => {
  const node = sliceBetween(SOURCE, 'const pendingRows =', 'const bodyNode')
  assert.match(node, /entry\.address \|\| entry\.hostKey/u, 'the row addresses the host key')
  assert.match(node, /knownHostsTime\(entry\.at\)/u, 'the refusal time is shown')
  assert.match(node, /groupFingerprint\(entry\.expected\)/u, 'the recorded side is grouped')
  assert.match(node, /groupFingerprint\(entry\.presented\)/u, 'the presented side is grouped')
  for (const key of ['knownHosts.pending.expected', 'knownHosts.pending.presented', 'knownHosts.pending.apply']) {
    assert.ok(node.includes(`t('${key}')`), `the row renders ${key}`)
  }
  assert.match(node, /'data-testid': 'known-hosts-pending-row'/u)
  // A missing side still renders the localized "none" instead of an empty cell.
  assert.match(node, /groupFingerprint\(entry\.expected\) \|\| t\('common\.none'\)/u)
  assert.match(node, /groupFingerprint\(entry\.presented\) \|\| t\('common\.none'\)/u)
  // The transport keeps up to 20 refusals; the rows scroll inside the block so
  // they cannot push the recorded keys out of the card.
  assert.match(node, /style: \{ maxHeight: '40vh', overflowY: 'auto' \}/u, 'the pending list is height-capped')
})

// ── copy: not a password + verify never silently trusts ───────────────────

test('the pending copy restates that this step is not a password', () => {
  const zh = dictBlock('zh')
  const en = dictBlock('en')
  assert.match(zh, /'knownHosts\.pending\.note': '[^']*不是密码/u)
  assert.match(en, /'knownHosts\.pending\.note': '[^']*not a password/iu)
  // The note explains the verify mode instead of leaving a silent trust.
  assert.match(zh, /'knownHosts\.pending\.note': '[^']*严格校验/u)
  assert.match(en, /'knownHosts\.pending\.note': '[^']*strict/iu)
  assert.match(zh, /'knownHosts\.pending\.note': '[^']*不会静默信任/u)
  assert.match(en, /'knownHosts\.pending\.note': '[^']*never silently trusts/iu)
})

// ── i18n pairs + dialog-level style contract ─────────────────────────────

test('the five new pending keys are paired in zh/en', () => {
  assert.equal(PENDING_KEYS.length, 5, 'at most five new keys were added')
  const dictionaries = collectDictionaries(CLIENT_DIR)
  const { missingEn, missingZh } = dictionaryDiff(dictionaries)
  assert.deepEqual({ missingEn, missingZh }, { missingEn: [], missingZh: [] })
  for (const key of PENDING_KEYS) {
    assert.ok(dictionaries.zh.has(key), `missing zh key ${key}`)
    assert.ok(dictionaries.en.has(key), `missing en key ${key}`)
  }
})

test('the pending block reuses the existing sshR- classes and adds no colour', () => {
  const node = sliceBetween(SOURCE, 'const pendingRows =', 'const bodyNode')
  const classes = [...node.matchAll(/className: '([^']+)'/gu)].flatMap((match) => match[1].split(/\s+/u))
  assert.ok(classes.length > 0, 'the block has class names')
  for (const name of new Set(classes)) {
    assert.match(name, /^(?:rem|sshR)-[a-zA-Z0-9-]+$/u, `${name} follows the class prefix contract`)
  }
  // No literal colour reaches the part (the stylesheet gate covers the CSS side).
  assert.doesNotMatch(node, /#[0-9a-fA-F]{3,8}\b|oklch\(/u, 'no hardcoded colour in the markup')
})
