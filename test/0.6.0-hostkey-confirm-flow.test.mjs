// 0.6.0 W2 / B-27 closing piece: the wizard's "trust the new host key" action
// must behave like the known-hosts dialog, not like a second, mode-blind door.
//
// It used to POST a wizard-only trust route that forgot the stored key for any
// mode, so a device on `verify` could be told
// "trust it" and a device on `off` could be told a fingerprint had been cleared.
// That route had no other caller and a `GET` side nobody used, so it is deleted;
// the wizard now goes through `POST /ssh-remote/known-hosts/confirm {hostKey}`,
// the same route the known-hosts dialog uses, which decides from the device's
// own `hostKeyMode`.
//
// The client is a set of text fragments, so the contract is asserted at the
// source level:
//   * no source (lib/** except the generated bundle, test/**) mentions the dead
//     route any more;
//   * the wizard reads `/known-hosts/pending` to find this device's refused
//     fingerprint and posts only `{hostKey}` to confirm — a request that carries
//     a credential is refused by the route, and this step is not a login;
//   * a missing pending row stops with an actionable message instead of posting
//     an empty host key;
//   * `accept-new` retries the connection, `verify` and `off` never do: they
//     explain the mode and the fingerprints instead;
//   * the outcome block shows both fingerprint sides grouped in fours plus the
//     "this is not a password" note;
//   * the two new dictionary keys are paired in zh/en and the wording is reused
//     from the known-hosts dialog instead of duplicated.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectDictionaries, dictionaryDiff } from './i18n-parity.test.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const CLIENT_DIR = join(REPO, 'lib', 'client')
const FLOW = readFileSync(join(CLIENT_DIR, '67-dialog-flow.js'), 'utf8')
const BODY = readFileSync(join(CLIENT_DIR, '69-dialog-body.js'), 'utf8')
const KNOWN_HOSTS = readFileSync(join(CLIENT_DIR, '57-known-hosts.js'), 'utf8')
const HOST_ROUTES = readFileSync(join(REPO, 'lib', 'routes', 'hosts.js'), 'utf8')
const GENERATED_BUNDLE = 'client.js'

// Built at runtime so this file does not carry the dead path it forbids.
const DEAD_ROUTE = ['/ssh-remote', 'hosts', 'hostkey'].join('/')
const DEAD_SUFFIX = ['hosts', 'hostkey'].join('/')

/** The text of the brace block that starts at (or just after) `marker`. */
function braceBlock(source, marker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `missing marker ${marker}`)
  let index = source.indexOf('{', start)
  assert.ok(index > start, `${marker} has no opening brace`)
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

/** Every file under `dir`, recursively. */
function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

const TRUST = braceBlock(FLOW, 'const trustHostKey = async () => {')

// ── the dead route ─────────────────────────────────────────────────────────

test('no shipped source mentions the removed host-key route any more', () => {
  const offenders = []
  // The generated bundle is rebuilt from the parts below, so it is not a source;
  // every other file (host routes, client parts, tests) must be clean.
  for (const file of [...walk(join(REPO, 'lib')), ...walk(join(REPO, 'test'))]) {
    if (file.endsWith(join('lib', GENERATED_BUNDLE))) continue
    const text = readFileSync(file, 'utf8')
    if (text.includes(DEAD_ROUTE) || text.includes(DEAD_SUFFIX)) offenders.push(file)
  }
  assert.deepEqual(offenders, [], 'the forgotten host-key route still appears in the sources')
})

test('lib/routes/hosts.js drops the route but keeps its neighbours', () => {
  assert.ok(!HOST_ROUTES.includes(DEAD_SUFFIX), 'the route registration is gone')
  assert.ok(!HOST_ROUTES.includes(DEAD_ROUTE), 'no handler for the dead path is left')
  // The neighbouring routes must survive the deletion.
  assert.match(HOST_ROUTES, /route\('\/ssh-remote\/hosts\/test'/u)
  assert.match(HOST_ROUTES, /route\('\/ssh-remote\/hosts\/save'/u)
  assert.match(HOST_ROUTES, /route\('\/ssh-remote\/hosts\/delete'/u)
  // The route was the only place that trusted a host key through the device id.
  assert.doesNotMatch(HOST_ROUTES, /trust: true/u, 'no trust flag is left behind')
  assert.doesNotMatch(HOST_ROUTES, /pool\.forgetHostKey/u, 'the pool call went with the route')
})

// ── the wizard goes through confirm ────────────────────────────────────────

test('the wizard resolves the pending fingerprint before confirming', () => {
  assert.match(TRUST, /api\('GET', '\/ssh-remote\/known-hosts\/pending'\)/u, 'the pending list is the source')
  assert.match(TRUST, /pendingEntryForDevice\(entries\)/u, 'the device is matched, not guessed')
  // The match prefers the device id the route resolves server-side, then the
  // saved address (device line or the form while the device is unsaved).
  const match = braceBlock(FLOW, 'const pendingEntryForDevice = (entries) => {')
  assert.match(match, /editingId \|\| bg\.hostId/u, 'the devicest id is the first key')
  assert.match(match, /entry\.hosts\.some/u, 'the pending row names the devices behind the address')
  assert.match(match, /row\.host\.toLowerCase\(\) === row\.host\.toLowerCase\(\)|toLowerCase\(\)/u, 'the address fallback is case-insensitive')
  assert.match(FLOW, /const pendingAddressRows = \(host\) => \{/u, 'device lines are read from routes')
  assert.match(FLOW, /Array\.isArray\(host\?\.routes\)/u, 'multi-line devices are covered')
})

test('confirm receives the host key only — never a credential', () => {
  assert.match(
    TRUST,
    /api\('POST', '\/ssh-remote\/known-hosts\/confirm', \{ hostKey \}\)/u,
    'the confirm body is exactly { hostKey }'
  )
  assert.doesNotMatch(
    TRUST,
    /\bpassword\b|\bpassphrase\b|\bprivateKey\b|\bprivateKeyPath\b|\busername\b|\bauth\b/iu,
    'no credential field is read or sent by the fingerprint step'
  )
  assert.equal((TRUST.match(/api\(/gu) || []).length, 2, 'the step makes exactly two requests: pending, confirm')
  assert.ok(!TRUST.includes(DEAD_ROUTE), 'the deleted route is not called from the wizard')
})

test('no call site pairs a credential with the confirm route', () => {
  for (const file of walk(join(REPO, 'lib'))) {
    if (file.endsWith(join('lib', GENERATED_BUNDLE))) continue
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('known-hosts/confirm')) continue
      // Route registration and prose name the path but carry no body.
      if (/route\(|\/\*\*|^\s*\*|^\s*\/\//u.test(line)) continue
      assert.match(line, /hostKey/u, `${file}: the confirm call names the host key`)
      assert.doesNotMatch(line, /password|passphrase|privateKey|username|\bauth\b/iu, `${file}: no credential on the confirm call`)
    }
  }
})

test('a missing pending row stops instead of posting an empty host key', () => {
  const guard = TRUST.indexOf('if (!hostKey) {')
  const post = TRUST.indexOf("'/ssh-remote/known-hosts/confirm'")
  assert.ok(guard >= 0, 'the empty host key is guarded')
  assert.ok(post > guard, 'the guard runs before the confirm call')
  const guarded = TRUST.slice(guard, post)
  assert.match(guarded, /'no-evidence'/u, 'the wizard records why it stopped')
  assert.match(guarded, /return/u, 'nothing is sent')
})

// ── mode branches ──────────────────────────────────────────────────────────

test('accept-new retries the connection; verify and off never do', () => {
  assert.match(TRUST, /const forgotten = data\?\.forgotten === true/u, 'the success path requires forgotten')
  assert.match(TRUST, /if \(mode === 'accept-new' && forgotten\)/u, 'only accept-new can clear the record')
  assert.equal((TRUST.match(/retryConnection\(/gu) || []).length, 1, 'exactly one retry call exists')
  const accept = TRUST.indexOf("mode === 'accept-new' && forgotten")
  const retry = TRUST.indexOf('retryConnection()')
  assert.ok(accept >= 0 && retry > accept, 'the retry lives inside the accept-new branch')
  assert.match(TRUST, /setHostKeyConfirm\(\{ status: 'accepted', \.\.\.fingerprints \}\)/u)
  // verify / off are recorded as their own statuses and the code after that point
  // contains no retry at all.
  const modes = TRUST.indexOf("mode === 'verify' || mode === 'off'")
  assert.ok(modes > retry, 'the mode explanation comes after the retry branch')
  assert.ok(
    TRUST.slice(modes).startsWith("mode === 'verify' || mode === 'off' ? mode : 'error'"),
    'both modes are stored as their own status, and anything else is an error'
  )
  assert.ok(!TRUST.slice(modes).includes('retryConnection'), 'verify/off do not reconnect')
})

test('the outcome block names every mode and both failure paths', () => {
  const texts = braceBlock(BODY, 'const hostKeyTexts = {')
  assert.match(texts, /accept(?:ed)?: \{[^}]*'knownHosts\.confirmed'/u, 'accept-new')
  assert.match(texts, /'knownHosts\.confirm\.wizardReconnecting'/u, 'the accepted key is reconnecting')
  assert.match(texts, /verify: \{[^}]*'knownHosts\.confirmModeVerify'/u, 'verify explains itself')
  assert.match(texts, /off: \{[^}]*'knownHosts\.confirmModeOff'/u, 'off explains itself')
  assert.match(texts, /'knownHosts\.confirm\.wizardNoPending'/u, 'a missing pending row is actionable')
  assert.match(texts, /'knownHosts\.notFoundRefreshed'/u, 'a vanished record is named')
  // The three mode branches are not collapsed into one generic message.
  assert.equal((texts.match(/confirmModeVerify|confirmModeOff|knownHosts\.confirmed/gu) || []).length, 3)
})

test('the retry only happens after the record is really gone', () => {
  // The success branch is the only one that retries, so the wizard cannot claim
  // success for a mode that records nothing. The retry clears the error itself
  // (`retryConnection` does `setError('')`), and the answer is stored after it so
  // an idle-flow retry, which re-runs the form submission, cannot wipe it.
  const accepted = TRUST.slice(TRUST.indexOf("mode === 'accept-new' && forgotten"), TRUST.indexOf("mode === 'verify' || mode === 'off'"))
  const retryAt = accepted.indexOf('retryConnection()')
  assert.ok(retryAt >= 0, 'the success branch retries')
  assert.ok(
    accepted.indexOf("setHostKeyConfirm({ status: 'accepted'") > retryAt,
    'the accepted answer is stored after the retry'
  )
  assert.doesNotMatch(TRUST, /setError\('/u, 'no other branch clears the failure by hand')
})

// ── the block itself ──────────────────────────────────────────────────────

test('both fingerprint sides are grouped, not one long run', () => {
  const rows = sliceBetween(BODY, 'const hostKeyRows = []', 'const hostKeyText = hostKeyConfirm')
  assert.match(rows, /groupFingerprint\(hostKeyConfirm\.presented\)/u, 'the presented side is grouped')
  assert.match(rows, /groupFingerprint\(hostKeyConfirm\.expected\)/u, 'the recorded side is grouped')
  assert.match(rows, /'knownHosts\.pending\.presented'/u, 'the presented label')
  assert.match(rows, /'knownHosts\.pending\.expected'/u, 'the recorded label')
  assert.match(rows, /'knownHosts\.columns\.algorithm'/u, 'the algorithm is shown when the transport reports it')
  assert.match(rows, /hostKeyConfirm\.algorithm/u)
  assert.match(rows, /'data-testid': 'remote-host-key-presented'/u)
  assert.match(rows, /'data-testid': 'remote-host-key-expected'/u)
  // One grouping implementation only: the helper lives in 57 and is shared.
  assert.equal((KNOWN_HOSTS.match(/function groupFingerprint\(/gu) || []).length, 1)
  assert.doesNotMatch(BODY, /function groupFingerprint\(/u, '69 does not copy the grouping helper')
  assert.doesNotMatch(FLOW, /function groupFingerprint\(/u, '67 does not copy the grouping helper')
})

test('the block restates that confirming a fingerprint is not a password', () => {
  const card = sliceBetween(BODY, 'const hostKeyConfirmNode = hostKeyText', 'const subContext = {')
  assert.match(card, /t\('knownHosts\.confirm\.notPassword'\)/u)
  assert.match(card, /'data-testid': 'remote-host-key-not-password'/u)
  assert.doesNotMatch(card, /<input|type: 'password'/u, 'no password input appears in the fingerprint step')
})

test('the outcome survives the failed block and the button cannot double-post', () => {
  // An accepted key starts a new attempt, which hides the failed block, so the
  // answer is mounted next to it instead of inside it.
  const failed = BODY.indexOf("className: 'rem-status-block'")
  const node = BODY.indexOf('hostKeyConfirmNode,')
  assert.ok(failed >= 0 && node > failed, 'the outcome is mounted after the failed block')
  assert.match(
    sliceBetween(BODY, '// the block has to stay readable while the new attempt runs.', "className: 'rem-log'"),
    /hostKeyConfirmNode,/u
  )
  // One click, one request.
  assert.match(BODY, /disabled: hostKeyBusy/u)
  assert.match(BODY, /'aria-busy': hostKeyBusy \? 'true' : undefined/u)
  assert.match(BODY, /onClick: \(\) => void trustHostKey\(\)/u)
  assert.match(TRUST, /if \(hostKeyBusy\) return/u)
  assert.match(TRUST, /finally \{\n\s*setHostKeyBusy\(false\)/u, 'the busy flag is always released')
})

test('a previous outcome does not leak into the next attempt', () => {
  const connect = braceBlock(FLOW, 'const connectSaved = (host) => {')
  assert.match(connect, /setHostKeyConfirm\(null\)/u, 'a saved-device connect resets the answer')
  const submit = braceBlock(FLOW, 'const submitSettings = async () => {')
  assert.match(submit, /setHostKeyConfirm\(null\)/u, 'a fresh form connect resets the answer')
  const back = braceBlock(FLOW, 'const backToConfig = () => {')
  assert.match(back, /setHostKeyConfirm\(null\)/u, 'editing the device resets the answer')
  // The retry drops a mode explanation from the attempt that just failed but keeps
  // the accepted answer, which the confirm path stores again right after it.
  const retry = braceBlock(FLOW, 'const retryConnection = () => {')
  assert.match(
    retry,
    /setHostKeyConfirm\(\(old\) => \(old && old\.status === 'accepted' \? old : null\)\)/u,
    'the retry keeps the accepted message and drops stale advice'
  )
})

// ── i18n ───────────────────────────────────────────────────────────────────

test('the wording is reused from the known-hosts dialog, not duplicated', () => {
  const reused = [
    'knownHosts.confirmed',
    'knownHosts.confirmModeVerify',
    'knownHosts.confirmModeOff',
    'knownHosts.confirm.notPassword',
    'knownHosts.pending.title',
    'knownHosts.pending.presented',
    'knownHosts.pending.expected',
    'knownHosts.columns.address',
    'knownHosts.columns.algorithm',
    'knownHosts.notFoundRefreshed',
    'knownHosts.error.read'
  ]
  const dictionaries = collectDictionaries(CLIENT_DIR)
  for (const key of reused) {
    assert.ok(dictionaries.zh.has(key), `missing zh key ${key}`)
    assert.ok(dictionaries.en.has(key), `missing en key ${key}`)
  }
})

test('only the two wizard keys were added, and they are paired in zh/en', () => {
  const wizardKeys = [...new Set([...KNOWN_HOSTS.matchAll(/'knownHosts\.confirm\.wizard[A-Za-z]+'/gu)].map((match) => match[0].slice(1, -1)))]
  assert.deepEqual(wizardKeys.sort(), ['knownHosts.confirm.wizardNoPending', 'knownHosts.confirm.wizardReconnecting'])

  const dictionaries = collectDictionaries(CLIENT_DIR)
  const { missingEn, missingZh } = dictionaryDiff(dictionaries)
  assert.deepEqual({ missingEn, missingZh }, { missingEn: [], missingZh: [] })
  for (const key of wizardKeys) {
    assert.ok(dictionaries.zh.has(key), `missing zh key ${key}`)
    assert.ok(dictionaries.en.has(key), `missing en key ${key}`)
  }
  // The new copy says the thing it has to say in both languages.
  assert.match(KNOWN_HOSTS, /'knownHosts\.confirm\.wizardNoPending': '[^']*没找到这台设备/u)
  assert.match(KNOWN_HOSTS, /'knownHosts\.confirm\.wizardNoPending': '[^']*Known hosts/iu)
  assert.match(KNOWN_HOSTS, /'knownHosts\.confirm\.wizardReconnecting': '[^']*正在重新连接/u)
  assert.match(KNOWN_HOSTS, /'knownHosts\.confirm\.wizardReconnecting': '[^']*reconnecting/iu)
})

// ── style contract for the new block ──────────────────────────────────────

test('the new block reuses documented classes and adds no colour', () => {
  const card = sliceBetween(BODY, 'const hostKeyConfirmNode = hostKeyText', 'const subContext = {')
  const classes = [...card.matchAll(/className: '([^']+)'/gu)].flatMap((match) => match[1].split(/\s+/u))
  assert.ok(classes.length > 0, 'the block has class names')
  for (const name of new Set(classes)) {
    assert.match(name, /^(?:rem|sshR)-[a-zA-Z0-9-]+$/u, `${name} follows the class prefix contract`)
  }
  assert.doesNotMatch(card, /#[0-9a-fA-F]{3,8}\b|oklch\(/u, 'no hardcoded colour in the markup')
})