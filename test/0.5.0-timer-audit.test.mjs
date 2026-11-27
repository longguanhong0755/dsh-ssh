// Gate: the client/host timer, observer and listener disposer audit actually works.
//
// `scripts/audit-timers.mjs` is the mechanical form of the 0.5.x rule in
// AGENTS.md §11 ("客户端新增 timer/observer/listener/retry 必须有 disposer；禁止裸
// setInterval 无清理"). A static audit that always returns "clean" is worse than no
// gate at all, so the first tests here build a *deliberately leaking* fixture and
// assert the audit reports it with file, line and snippet. Only then do we assert
// the real repository is clean.
//
// The whitelist is checked from both sides: every entry must carry a real reason,
// must point at a line that still produces a finding (no rot), and must name a
// file that exists. A whole-file exemption is only accepted for build artifacts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  auditTimers,
  checkWhitelistFreshness,
  checkWhitelistShape,
  repoRoot,
  scanSource,
  WHOLE_FILE_WHITELIST,
  WHITELIST
} from '../scripts/audit-timers.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * Build a throw-away `lib/client` + `lib` tree so the audit sees a fixture repo.
 * The fixture uses the real part naming (`NN-name.js`) so it exercises the same
 * discovery path as the repository.
 */
async function fixture(parts = {}, host = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-timers-'))
  await mkdir(join(root, 'lib', 'client'), { recursive: true })
  for (const [name, source] of Object.entries(parts)) {
    await writeFile(join(root, 'lib', 'client', name), source, 'utf8')
  }
  for (const [name, source] of Object.entries(host)) {
    const target = join(root, 'lib', name)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, source, 'utf8')
  }
  const result = auditTimers({ root })
  return { ...result, violations: result.violations.map((item) => ({ ...item, file: item.file.replace(/^.*lib\//u, 'lib/') })) }
}

test('a naked setInterval with no cleanup is reported with file, line and snippet', async () => {
  const { violations } = await fixture({
    '60-leaky.js': [
      '// part: 60-leaky -- fixture',
      'function install() {',
      '  setInterval(() => { void refresh() }, 1000)',
      '}'
    ].join('\n')
  })
  assert.equal(violations.length, 1, `expected one violation, got ${JSON.stringify(violations)}`)
  const [violation] = violations
  assert.equal(violation.file, 'lib/client/60-leaky.js')
  assert.equal(violation.line, 3)
  assert.equal(violation.kind, 'timer')
  assert.equal(violation.name, 'setInterval')
  assert.match(violation.snippet, /setInterval\(/u)
  assert.match(violation.detail, /discarded|never be cleared/u)
})

test('the same timer passes once the handle is kept and cleared', async () => {
  const { violations } = await fixture({
    '60-clean.js': [
      '// part: 60-clean -- fixture',
      'let timer = null',
      'function install() {',
      '  timer = setInterval(() => { void refresh() }, 1000)',
      '}',
      'function dispose() { clearInterval(timer) }'
    ].join('\n')
  })
  assert.deepEqual(violations, [])
})

test('a kept-but-never-cleared timer is reported too, not just the bare form', async () => {
  const { violations } = await fixture({
    '60-half.js': [
      '// part: 60-half -- fixture',
      'let timer = null',
      'function install() {',
      '  timer = setTimeout(() => { void refresh() }, 500)',
      '}'
    ].join('\n')
  })
  assert.equal(violations.length, 1)
  assert.match(violations[0].detail, /never calls clearTimeout/u)
})

test('a newly added timer is caught even when the file already clears an older one', async () => {
  // The dangerous shape for this gate: a file that legitimately owns one timer
  // (handle kept + cleared) gets a second, fire-and-forget timer bolted on later.
  // The detector has a cheap "this file clears something" fast path, so the new
  // leak must still be reported on its own line rather than hiding behind the
  // older, correctly disposed timer. A green gate must mean every call site was
  // considered, not that the first `clear*` silenced the file.
  const { violations } = await fixture({
    '60-added.js': [
      '// part: 60-added -- fixture',
      'let polling = null',
      'function install() {',
      '  polling = setInterval(() => { void refresh() }, 1000)',
      '}',
      'function dispose() { clearInterval(polling) }',
      'function nudge() {',
      '  setTimeout(() => { void flush() }, 50)',
      '}'
    ].join('\n')
  })
  assert.deepEqual(
    violations.map((item) => [item.file, item.line, item.kind, item.name]),
    [['lib/client/60-added.js', 8, 'timer', 'setTimeout']],
    `expected the newly added timer to be caught, got ${JSON.stringify(violations)}`
  )
  assert.match(violations[0].detail, /discarded|never be cleared/u)
  assert.match(violations[0].snippet, /setTimeout\(/u)
})

test('an observer without .disconnect() is reported', async () => {
  const { violations } = await fixture({
    '60-observer.js': [
      '// part: 60-observer -- fixture',
      'const observer = new MutationObserver(() => {})',
      'observer.observe(document.body, { childList: true })'
    ].join('\n')
  })
  assert.deepEqual(violations.map((item) => [item.kind, item.name, item.line]), [['observer', 'MutationObserver', 2]])
})

test('a listener without removeEventListener is reported, matched by event name', async () => {
  const { violations } = await fixture({
    '60-listener.js': [
      '// part: 60-listener -- fixture',
      "window.addEventListener('resize', onResize)",
      "window.addEventListener('scroll', onScroll)",
      "window.removeEventListener('scroll', onScroll)"
    ].join('\n')
  })
  // resize has no remover; scroll does, so only resize is a violation.
  assert.deepEqual(violations.map((item) => [item.name, item.line]), [['resize', 2]])
})

test('the audit reaches the host half, not only the browser parts', async () => {
  const { violations } = await fixture({}, {
    'jobs.js': 'export function boot() { setInterval(() => {}, 1000) }\n'
  })
  assert.deepEqual(violations.map((item) => [item.file, item.kind]), [['lib/jobs.js', 'timer']])
})

test('files with no timers, observers or listeners are reported clean', async () => {
  const { violations, files } = await fixture({
    '60-plain.js': '// part: 60-plain -- fixture\nexport const value = 1\n'
  })
  assert.deepEqual(violations, [])
  assert.ok(files.includes('lib/client/60-plain.js'))
})

test('shapes that cannot leak are never violations', async () => {
  const { violations, exempt } = await fixture({
    '60-shapes.js': [
      '// part: 60-shapes -- fixture',
      'export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))',
      "signal.addEventListener('abort', onAbort, { once: true })"
    ].join('\n')
  })
  assert.deepEqual(violations, [])
  assert.deepEqual(exempt.map((item) => item.shape).sort(), ['once', 'sleep'])
})

test('the generated bundle and vendored parts are skipped as build artifacts', () => {
  const artifacts = WHOLE_FILE_WHITELIST.map((entry) => entry.file)
  assert.ok(artifacts.includes('lib/client.js'), 'the concatenated bundle must be skipped')
  for (const file of artifacts) {
    assert.ok(existsSync(join(repoRoot, file)), `whole-file exemption ${file} does not exist`)
  }
})

test('the real repository is clean', () => {
  const { files, violations, exempt } = auditTimers()
  assert.ok(files.length > 100, `only ${files.length} files scanned — did lib/ move?`)
  assert.deepEqual(
    violations.map((item) => `${item.file}:${item.line} ${item.kind} ${item.name ?? ''} — ${item.detail}`),
    [],
    'uncleaned timer/observer/listener found; add a disposer or a reasoned whitelist entry'
  )
  // The audit must be able to see timers at all, otherwise "clean" is meaningless.
  assert.ok(exempt.length > 0, 'no exemptions recorded — the audit may no longer be matching anything')
})

test('every whitelist entry carries a reason and names an existing file', () => {
  assert.deepEqual(checkWhitelistShape(), [])
  for (const entry of WHITELIST) {
    assert.ok(entry.reason.length > 20, `${entry.file}:${entry.line} needs a real reason`)
    assert.ok(existsSync(join(repoRoot, entry.file)), `whitelist entry ${entry.file} does not exist`)
  }
})

test('the whitelist has not rotted: every entry still matches a finding', () => {
  assert.deepEqual(
    checkWhitelistFreshness(),
    [],
    'a stale whitelist entry hides a future violation at that line — remove or relocate it'
  )
})

test('a whitelist entry is line-precise, so the exemption cannot leak down the file', () => {
  // Two identical calls in one file: only the whitelisted line is excused.
  const source = [
    '// part: 60-two -- fixture',
    'let a = null',
    'a = setTimeout(() => {}, 10)',
    'a = setTimeout(() => {}, 10)'
  ].join('\n')
  const { violations } = scanSource('lib/client/60-two.js', source)
  assert.deepEqual(violations.map((item) => item.line), [3, 4])
  assert.deepEqual(WHITELIST.filter((entry) => entry.file === 'lib/client/60-two.js'), [])
})

test('comments and remote-code strings do not read as call sites', () => {
  const source = [
    '// part: 60-prose -- fixture',
    '// This part used to call setInterval() and addEventListener("x", fn).',
    '/* new MutationObserver(fn) is described here */',
    "export const remote = `const r = require('https'); r.setTimeout(8000, () => r.destroy())`"
  ].join('\n')
  const { violations } = scanSource('lib/client/60-prose.js', source)
  assert.deepEqual(violations, [])
})
