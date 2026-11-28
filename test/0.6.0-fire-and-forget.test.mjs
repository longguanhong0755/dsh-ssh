// 0.6.0 W9-1: the fire-and-forget gate has to prove its own point.
//
// `scripts/check-fire-and-forget.mjs` exists because Node 15+ turns an unhandled
// promise rejection into a fatal error: one bare `void asyncCall()` whose promise
// rejects takes the whole DSH host process down ("跑着跑着就报错"). A static gate
// that always answers "clean" is worse than no gate, so this file proves three
// things for real:
//   1. the scanner reports the dangerous shape, and only that shape;
//   2. the whitelist excuses exactly the reviewed statements, and rots loudly
//      (a stale entry must fail the gate, not silently hide a future call site);
//   3. detached calls with `.catch` really do keep the process alive -- two child
//      processes, identical except for the handler, must exit 0 and 1.
// Section 6 does the same for the second rule (W9-4): a statement-level `.then()`
// chain whose tail has no rejection handler is the same crash as a bare `void`.
// The CLI half is exercised on a throw-away copy of the script (never the real
// tree), so the stale-entry exit path is a genuine `process.exit(1)` and not just
// a unit test of `checkWhitelistFreshness`.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  auditFireAndForget,
  checkWhitelistFreshness,
  checkWhitelistShape,
  DIR_SKIP,
  formatFindings,
  repoRoot,
  scanSource,
  WHITELIST,
  whitelistedFor
} from '../scripts/check-fire-and-forget.mjs'

const GATE = join(repoRoot, 'scripts', 'check-fire-and-forget.mjs')
const FIXTURE_FILE = 'lib/fixture.js'

/** Temp dirs registered for cleanup instead of littering `analysis/`. */
const tempRoots = []
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}
after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true })
})

/** Scan an array of source lines as one host file. */
function scan(lines, file = FIXTURE_FILE) {
  return scanSource(file, lines.join('\n'))
}

/** A throw-away repo tree (`root/lib/...`) so the real walker runs on a fixture. */
function fixtureRepo(files) {
  const root = tempDir('dsh-ff-fixture-')
  for (const [name, source] of Object.entries(files)) {
    const target = join(root, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, source, 'utf8')
  }
  return root
}

/** Run a file through the same node binary the suite runs on. */
function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', ...options })
}

/** Run a throw-away probe script and return its spawnSync result. */
function runProbe(source) {
  const script = join(tempDir('dsh-ff-probe-'), 'probe.mjs')
  writeFileSync(script, `${source}\n`, 'utf8')
  return runNode([script])
}

// ── 1. the scanner reports the crash shape ───────────────────────────────

test('a bare `void this.poll(state)` is a finding, with file and line', () => {
  const { findings, covered } = scan(['export function tick(state) {', '  void this.poll(state)', '}'])
  assert.equal(findings.length, 1, JSON.stringify(findings))
  assert.equal(findings[0].file, FIXTURE_FILE)
  assert.equal(findings[0].line, 2)
  assert.match(findings[0].statement, /void this\.poll\(state\)/u)
  assert.deepEqual(covered, [])
})

test('.catch on the same line, on the next line, or after a multi-line .then() is handled', () => {
  const { findings, covered } = scan([
    'void a().catch(handler)',
    'void b()',
    '  .catch(handler)',
    'void c()',
    '  .then(() => {',
    '    use(1)',
    '  })',
    '  .catch(handler)',
    'void d()?.catch?.(handler)'
  ])
  assert.deepEqual(findings, [])
  assert.equal(covered.length, 4, `.catch() written in each of the four shapes is one handled call`)
})

test('comments, string literals and a `void` on a non-call are not candidates', () => {
  const { findings } = scan([
    '// void this.poll(state) is described here',
    '/* void this.other(state) was removed */',
    "const text = 'void nope()'",
    'void size',
    'void (async () => {})()'
  ])
  // Only the detached IIFE is a real fire-and-forget call.
  assert.deepEqual(findings.map((item) => item.line), [5])
})

test('a finding is actionable: file:line, the statement, and the fix shape', () => {
  const { findings } = scan(['void this.poll(state)'])
  const text = formatFindings(findings)
  assert.match(text, /lib\/fixture\.js:1/u)
  assert.match(text, /void this\.poll\(state\)/u)
  assert.match(text, /\.catch\(/u)
})

// ── 2. the whitelist excuses precisely and rots loudly ───────────────────

test('a whitelist entry excuses only its own statement; the others stay findings', () => {
  const { findings } = scan(['void this.killWarm(state, warm)', 'void this.persist()', 'void this.cleanup()'])
  assert.equal(findings.length, 3)
  const entries = [{ file: FIXTURE_FILE, snippet: 'void this.persist()', reason: 'fixture entry with a long enough reason' }]
  assert.equal(whitelistedFor(findings[1], entries)?.snippet, 'void this.persist()')
  assert.equal(whitelistedFor(findings[0], entries), undefined)
  assert.deepEqual(checkWhitelistFreshness(findings, entries), [])
})

test('a whitelist entry that matches no finding is stale', () => {
  const { findings } = scan(['void this.killWarm(state, warm)'])
  const entries = [{ file: FIXTURE_FILE, snippet: 'void this.ghost()', reason: 'stale fixture entry that matches nothing' }]
  const errors = checkWhitelistFreshness(findings, entries)
  assert.equal(errors.length, 1)
  assert.match(errors[0], /matches no fire-and-forget statement/u)
})

test('an entry matching two identical statements is stale: a snippet must stay unique', () => {
  // This is exactly why the seven killWarm call sites got a real `.catch`
  // instead of an escape: two of those files hold the same statement verbatim,
  // so a snippet cannot name one of them.
  const { findings } = scan(['void this.killWarm(state, warm)', 'void this.killWarm(state, warm)'])
  const entries = [{ file: FIXTURE_FILE, snippet: 'void this.killWarm(state, warm)', reason: 'duplicate-match fixture entry' }]
  const errors = checkWhitelistFreshness(findings, entries)
  assert.equal(errors.length, 1)
  assert.match(errors[0], /matches 2 statements/u)
})

test('the whitelist shape guard rejects short snippets, blank reasons and repeats', () => {
  const errors = checkWhitelistShape(
    [
      { file: 'lib/a.js', snippet: 'void x', reason: 'too short' },
      { file: 'lib/a.js', snippet: 'void this.realCall()', reason: 'a perfectly good enough reason for a fixture' },
      { file: 'lib/a.js', snippet: 'void this.realCall()', reason: 'a perfectly good enough reason for a fixture' }
    ],
    []
  )
  assert.ok(errors.some((line) => /needs a snippet of at least 8/u.test(line)), errors.join('\n'))
  assert.ok(errors.some((line) => /has no real reason/u.test(line)), errors.join('\n'))
  assert.ok(errors.some((line) => /repeats snippet/u.test(line)), errors.join('\n'))
})

test('the real whitelist is well-formed and every entry names an existing file', () => {
  assert.deepEqual(checkWhitelistShape(), [])
  for (const entry of WHITELIST) {
    assert.ok(entry.reason.length >= 20, `${entry.file} ${entry.snippet} needs a real reason`)
    assert.ok(existsSync(join(repoRoot, entry.file)), `whitelist entry ${entry.file} does not exist`)
  }
})

// ── 3. the real repository, and a fixture repo through the real walker ───

test('the real host half is clean and the gate is not vacuous', () => {
  const { files, findings, covered } = auditFireAndForget()
  assert.ok(files.length > 50, `only ${files.length} files scanned -- did lib/ move?`)
  assert.ok(covered.length > 30, `only ${covered.length} handled calls seen -- did the scanner break?`)
  assert.deepEqual(
    findings.filter((item) => !whitelistedFor(item)).map((item) => `${item.file}:${item.line}`),
    [],
    'a detached call whose promise can reject must own a .catch or a reasoned whitelist entry'
  )
})

test('the real whitelist has not rotted: every entry still matches a finding', () => {
  const { findings } = auditFireAndForget()
  assert.deepEqual(
    checkWhitelistFreshness(findings),
    [],
    'a stale escape hides a future crash point at that call site -- remove or relocate it'
  )
})

test('the walker finds a fixture finding but skips lib/client/** and whole-file exemptions', () => {
  const root = fixtureRepo({
    'lib/bare.js': 'export const tick = (state) => {\n  void this.poll(state)\n}\n',
    'lib/handled.js': 'void this.persist().catch(handler)\n',
    'lib/client/50-panel.js': 'void api("POST", "/x")\n',
    'lib/client.js': 'void something()\n',
    'lib/secrets.js': 'void CredFree(ptr)\n'
  })
  assert.deepEqual(DIR_SKIP, ['lib/client'], 'the browser half cannot crash the host process')
  const { files, findings } = auditFireAndForget({ root })
  assert.ok(files.includes('lib/bare.js'), `walker missed lib/bare.js: ${JSON.stringify(files)}`)
  assert.deepEqual(
    findings.map((item) => [item.file, item.line]),
    [['lib/bare.js', 2]],
    'the browser half, the generated bundle and the C# interop template are exempt'
  )
})

// ── 4. the CLI really fails on a stale escape ────────────────────────────
// A unit test cannot prove `process.exit(1)`, so rewrite a copy of the gate in a
// temp tree (the copy's `repoRoot` becomes that tree) and run it as a child.

/** @param {object[]} entries replacement WHITELIST @param {object} files fixture host files */
function gateCopy(entries, files) {
  const root = fixtureRepo(files)
  mkdirSync(join(root, 'scripts'), { recursive: true })
  const source = readFileSync(GATE, 'utf8')
  const rewritten = source.replace(
    /export const WHITELIST = \[[\s\S]*?\n\]/u,
    () => `export const WHITELIST = ${JSON.stringify(entries, null, 2)}`
  )
  assert.notEqual(rewritten, source, 'the WHITELIST rewrite must actually change the gate source')
  writeFileSync(join(root, 'scripts', 'check-fire-and-forget.mjs'), rewritten, 'utf8')
  return root
}

const STALE_FIXTURE = { 'lib/a.js': 'export function discard(x) {\n  if (x) void this.ghost(x)\n}\n' }

test('CLI: a stale whitelist entry exits 1 instead of hiding future code', () => {
  const root = gateCopy(
    [{ file: 'lib/a.js', snippet: 'void this.ghost(y)', reason: 'stale fixture entry that deliberately matches nothing' }],
    STALE_FIXTURE
  )
  const result = runNode([join(root, 'scripts', 'check-fire-and-forget.mjs')], { cwd: root })
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`)
  assert.match(result.stderr, /stale whitelist entry/u)
})

test('CLI: the same entry, once it matches the statement, exempts it and exits 0', () => {
  const root = gateCopy(
    [{ file: 'lib/a.js', snippet: 'void this.ghost(x)', reason: 'matched fixture entry that excuses the fixture finding' }],
    STALE_FIXTURE
  )
  const result = runNode([join(root, 'scripts', 'check-fire-and-forget.mjs')], { cwd: root })
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`)
  assert.match(result.stdout, /1 reasoned exemption\(s\), 0 unhandled/u)
})

test('verify.mjs runs the gate after the style gate and before the timer audit', () => {
  const verify = readFileSync(join(repoRoot, 'scripts', 'verify.mjs'), 'utf8')
  const fireAt = verify.indexOf("run('fire-and-forget: every detached call handles its rejection'")
  const stylesAt = verify.indexOf("run('styles: every class the client builds has a rule'")
  const timersAt = verify.indexOf("run('timers: every timer/observer/listener has a disposer'")
  assert.ok(fireAt > 0, 'the fire-and-forget gate is not wired into scripts/verify.mjs')
  assert.ok(stylesAt > 0 && stylesAt < fireAt, 'fire-and-forget must run after the style gate')
  assert.ok(timersAt > fireAt, 'fire-and-forget must run before the timer audit')
})

// ── 5. behavior: the handler is what keeps the process alive ─────────────
// Two child processes, identical but for `.catch`. This is the user-visible
// claim of the whole task: "保证后续正常使用不会出现跑着跑着就报错".

test('behavior: a detached call WITH .catch keeps the process alive (exit 0)', () => {
  const result = runProbe([
    'const boom = () => Promise.reject("boom")',
    'void boom().catch((error) => console.log("caught", error))',
    'setTimeout(() => {}, 80)'
  ].join('\n'))
  assert.equal(result.status, 0, `stderr: ${result.stderr}`)
  assert.match(result.stdout, /caught boom/u)
  assert.doesNotMatch(result.stderr, /boom|ERR_UNHANDLED_REJECTION/u)
})

test('behavior: the same call WITHOUT .catch is fatal (exit 1, ERR_UNHANDLED_REJECTION)', () => {
  const result = runProbe([
    'const boom = () => Promise.reject("boom")',
    'void boom()',
    'setTimeout(() => {}, 80)'
  ].join('\n'))
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`)
  assert.match(result.stderr, /ERR_UNHANDLED_REJECTION/u)
  assert.doesNotMatch(result.stdout, /caught/u)
})

test('behavior: a real async throw with no handler is fatal too', () => {
  // The actual crash shape: `void this.asyncCall()` where the async body throws
  // (an Error reason is reported as a fatal uncaught throw, not with the
  // ERR_UNHANDLED_REJECTION code, but the process still dies with status 1).
  const result = runProbe([
    'async function asyncCall() { throw new Error("boom") }',
    'void asyncCall()',
    'setTimeout(() => {}, 80)'
  ].join('\n'))
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`)
  assert.match(result.stderr, /Error: boom/u)
})

// ── 6. the second rule: detached `.then()` chains (W9-4) ─────────────────
// `void` was only one way to discard a promise. These five cases pin the new
// rule: what it must report, the three shapes it must stay quiet about, and the
// one behaviour claim that makes the rule worth having.

test('a bare `.then(ok)` expression statement is a `.then` finding, with the fix', () => {
  const { thenFindings, thenCovered } = scan([
    'export function tick(state) {',
    '  this.poll(state).then((value) => use(value))',
    '}'
  ])
  assert.deepEqual(thenFindings.map((item) => [item.file, item.line]), [[FIXTURE_FILE, 2]], JSON.stringify(thenFindings))
  assert.equal(thenFindings[0].kind, 'then')
  assert.deepEqual(thenCovered, [])
  const text = formatFindings(thenFindings)
  assert.match(text, /lib\/fixture\.js:2/u)
  assert.match(text, /detached \.then\(\) chain without a rejection handler/u)
  // Actionable: name a handler, or await the chain.
  assert.match(text, /\.catch\(/u)
  assert.match(text, /await/u)
})

test('`await`, `return` and assignment keep a chain out of the rule; a discarded local promise does not', () => {
  const { thenFindings, thenCovered } = scan([
    'async function f(x) {',
    '  await x.then(use)',
    '  return x.then(use)',
    '  const once = x.then(use)',
    '  const pending = start(x)',
    '  pending.then(use)',
    '}'
  ])
  // Lines 2-4 are awaited / returned / assigned, so the caller owns the rejection
  // (or the variable does). Line 6 is the hazard the task calls out by name:
  // `const p = foo(); p.then(x)` throws its promise away just like a bare `void`.
  assert.deepEqual(thenFindings.map((item) => item.line), [6], JSON.stringify(thenFindings))
  assert.deepEqual(thenCovered, [])
})

test('`.then(ok, onRejected)` -- a second argument -- is handled, not a finding', () => {
  const { thenFindings, thenCovered } = scan([
    'x.then(use, (error) => log(error))',
    'y.then(use, (error) => log(error)).then(() => undefined, () => undefined)'
  ])
  assert.deepEqual(thenFindings, [])
  assert.deepEqual(thenCovered.map((item) => item.line), [1, 2])
})

test('a `.catch` at the chain end counts, `.finally` does not, and the gate reports both rules', () => {
  const { thenFindings, thenCovered } = scan([
    'x.then(use).catch((error) => log(error))',
    'x.then(use).finally(cleanup).catch((error) => log(error))',
    'y?.then?.(use)?.catch?.(error => log(error))'
  ])
  assert.deepEqual(thenFindings, [])
  assert.deepEqual(thenCovered.map((item) => item.line), [1, 2, 3])
  // `.finally` passes the rejection on, so it is not a rejection handler.
  const onlyFinally = scan(['x.then(use).finally(cleanup)'])
  assert.deepEqual(onlyFinally.thenFindings.map((item) => item.line), [1])

  // The escapes bucket is separate from the `void` one but rots the same way.
  const entries = [{ file: FIXTURE_FILE, snippet: 'x.then(use)', reason: 'fixture escape for the second rule, long enough' }]
  const fixture = scan(['x.then(use)'])
  assert.equal(whitelistedFor(fixture.thenFindings[0], entries)?.snippet, 'x.then(use)')
  assert.deepEqual(checkWhitelistFreshness(fixture.thenFindings, entries, 'detached `.then()` chain'), [])
  const stale = checkWhitelistFreshness([], entries, 'detached `.then()` chain')
  assert.equal(stale.length, 1)
  assert.match(stale[0], /matches no detached `\.then\(\)` chain any more/u)

  // The real CLI still exits 0 and its ledger now names both rules.
  const result = runNode([GATE], { cwd: repoRoot })
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`)
  assert.match(
    result.stdout,
    /\d+ file\(s\) scanned, \d+ void handled, 0 void unhandled, \d+ then-chains handled, 0 then unhandled, \d+ reasoned exemption\(s\), 0 unhandled/u,
    result.stdout
  )
})

test('behavior: a detached `.then` chain WITHOUT a catch is fatal (exit 1), with one it survives (exit 0)', () => {
  const without = runProbe([
    'Promise.reject(new Error("boom")).then(() => console.log("ran"))',
    'setTimeout(() => {}, 80)'
  ].join('\n'))
  assert.equal(without.status, 1, `stdout: ${without.stdout}\nstderr: ${without.stderr}`)
  assert.match(without.stderr, /boom|ERR_UNHANDLED_REJECTION/u)
  assert.doesNotMatch(without.stdout, /ran/u)

  const withCatch = runProbe([
    'Promise.reject(new Error("boom")).then(() => console.log("ran")).catch((error) => console.log("caught", error.message))',
    'setTimeout(() => {}, 80)'
  ].join('\n'))
  assert.equal(withCatch.status, 0, `stdout: ${withCatch.stdout}\nstderr: ${withCatch.stderr}`)
  assert.match(withCatch.stdout, /caught boom/u)
  assert.doesNotMatch(withCatch.stdout, /ran/u)
})
