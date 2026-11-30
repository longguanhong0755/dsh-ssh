// `npm run verify`: the checks CI runs, in one command.
//
// Nine gates, cheapest first:
//   1. every shipped module parses (`scripts/check.mjs`);
//   2. the unit/regression suite passes (`node --test "test/**/*.{cjs,mjs,js}"`,
//      scoped so the gitignored local-only `analysis/` scratch dir can never
//      fail the gate);
//   3. the error table in `docs/errors.md` matches the catalog;
//   4. every style class the client builds has a rule in the injected sheet;
//   5. every `void` fire-and-forget call carries a rejection handler
//      (`scripts/check-fire-and-forget.mjs`): Node 15+ turns an unhandled
//      rejection into a fatal error, so a detached call site that can reject
//      must own a `.catch` instead of exiting the whole DSH process;
//   6. every timer/observer/listener has a disposer (`scripts/audit-timers.mjs`),
//      the mechanical form of the 0.5.x rule in AGENTS.md §11: "客户端新增
//      timer/observer/listener/retry 必须有 disposer；禁止裸 setInterval 无清理";
//   7. `lib/client.js` is exactly what `scripts/build-client.mjs` produces —
//      a stale bundle is restored and the run fails, so a part edit can never
//      ship without its generated entry;
//   8. the npm tarball contains no local state, analysis notes or client parts;
//   9. `lib/client.js` stays under the hard size cap (spec appendix A#16).
//
// Kept dependency-free and cross-platform: Windows cannot `execFile` npm.cmd
// without a shell, so npm is invoked through a shell only there.
import { execSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePackManifest } from './verify-pack-manifest.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function run(label, command, args, options = {}) {
  process.stdout.write(`\n${label}\n`)
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error(`verify: ${label} failed (exit ${result.status})`)
    process.exit(result.status || 1)
  }
}

run('check: parsing every shipped module', process.execPath, ['scripts/check.mjs'])
// Anchored on a glob under `test/`, not a bare directory: Node 24 does not
// accept a directory argument to `--test` (it resolves it as a module path and
// dies with "Cannot find module .../test"). The glob also keeps `analysis/` out
// — that is gitignored local scratch, and a single stray `*-test.mjs` probe
// there would turn this gate red for everyone on the machine. Keep in sync with
// package.json's `test` script.
run('test: unit and regression suite', process.execPath, ['--test', 'test/**/*.{cjs,mjs,js}'])
run('docs: the error table matches lib/errors.js', process.execPath, ['scripts/errors-doc.mjs', '--check'])
run('styles: every class the client builds has a rule', process.execPath, ['scripts/classes.mjs'])
// Static audit, like the timer gate below: an unhandled rejection is a fatal
// error on Node 15+, so a bare `void f()` that can reject would take the whole
// DSH host process down. Run before the expensive bundle/tarball steps.
run('fire-and-forget: every detached call handles its rejection', process.execPath, ['scripts/check-fire-and-forget.mjs'])
// Static audit rather than a test run: it must hold even when the suite is
// filtered, and its output names every offending file:line so a failure is
// actionable. Skips `lib/client.js` (a build artifact) and scans the parts.
run('timers: every timer/observer/listener has a disposer', process.execPath, ['scripts/audit-timers.mjs'])

const bundle = path.join(root, 'lib', 'client.js')
const before = readFileSync(bundle, 'utf8')
run('build: regenerating the client bundle', process.execPath, ['scripts/build-client.mjs'])
const after = readFileSync(bundle, 'utf8')
if (before !== after) {
  writeFileSync(bundle, before, 'utf8')
  console.error('verify: lib/client.js was stale (the build changed it). Run `npm run build:client` and commit the bundle.')
  process.exit(1)
}
console.log('client bundle: up to date')

// Hard size gate (spec appendix A#16). The bundle ships in the tarball and is
// loaded by every DSH window, so growth needs a deliberate budget change; the
// cap must not be raised just to make this gate pass.
const BUNDLE_LIMIT = 1_258_291 // 1.2 MiB
const bundleBytes = Buffer.byteLength(after, 'utf8')
if (bundleBytes > BUNDLE_LIMIT) {
  console.error(`verify: lib/client.js is ${bundleBytes} B, over the ${BUNDLE_LIMIT} B cap by ${bundleBytes - BUNDLE_LIMIT} B`)
  process.exit(1)
}
console.log(`client bundle: ${bundleBytes} B (cap ${BUNDLE_LIMIT} B, headroom ${BUNDLE_LIMIT - bundleBytes} B)`)

// A tarball must never carry machine state or the reverse-engineering notes
// that `.gitignore` keeps out of the repository.
const packed = execSync('npm pack --dry-run --json', {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit']
})
const packageName = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).name
const manifest = parsePackManifest(packed, packageName)
const forbidden = [
  /(^|\/)analysis\//u,
  /(^|\/)lib\/client\//u,
  /(^|\/)state\.json/u,
  /(^|\/)known_hosts\.json/u,
  /(^|\/)bridge\.json/u,
  /\.credentials/u,
  /(^|\/)\.git\//u
]
const leaked = (manifest.files || []).map((file) => file.path).filter((file) => forbidden.some((rule) => rule.test(file)))
if (leaked.length) {
  console.error(`verify: the npm tarball would include local-only files:\n  ${leaked.join('\n  ')}`)
  process.exit(1)
}
console.log(`package: ${manifest.files.length} file(s), no local state or analysis notes`)

console.log('\nverify: all gates passed')
