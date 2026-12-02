// Release/CI contract tests for 0.5.0 stabilization (no network).
//
// These pin the shape of the release plumbing so a later edit cannot silently
// drop the Windows/macOS coverage, the tag↔package.json check, the tarball
// audit, or the e2e safety guards. Everything is file/spawn based: no host is
// contacted and the fake-SSH harness runs only on loopback.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path) => readFileSync(join(repo, path), 'utf8')

test('ci.yml covers Ubuntu and Windows on Node 22+24 with fail-fast off', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.match(ci, /^\s*pull_request:\s*$/mu)
  assert.match(ci, /^\s*schedule:\s*$/mu)
  assert.match(ci, /cron:\s*'17 3 \* \* \*'/u)

  assert.match(ci, /os:\s*\[ubuntu-latest\]/u)
  assert.match(ci, /os:\s*\[windows-latest\]/u)
  // Both matrix jobs must keep the full 22/24 pair and keep all legs running.
  assert.equal((ci.match(/node:\s*\[22, 24\]/gu) || []).length, 2)
  assert.equal((ci.match(/fail-fast:\s*false/gu) || []).length, 2)

  // Every job installs from the lockfile and runs the full gate
  // (ubuntu, windows, macos-nightly).
  assert.equal((ci.match(/npm ci/gu) || []).length, 3)
  assert.equal((ci.match(/npm run verify/gu) || []).length, 3)
})

test('ci.yml runs macOS on Node 22 from the nightly schedule only', () => {
  const ci = read('.github/workflows/ci.yml')
  const mac = ci.slice(ci.indexOf('macos-nightly:'))
  assert.match(mac, /runs-on:\s*macos-latest/u)
  assert.match(mac, /node-version:\s*22/u)
  assert.match(mac, /if:\s*github\.event_name == 'schedule'/u)
  assert.match(mac, /npm ci/u)
  assert.match(mac, /npm run verify/u)
})

test('publish.yml keeps the tag/OIDC checks and adds pack:check before publish', () => {
  const publish = read('.github/workflows/publish.yml')
  assert.match(publish, /tags:\s*\['v\*'\]/u)
  assert.match(publish, /id-token:\s*write/u)
  // Tag must equal package.json version before anything is published.
  assert.match(publish, /pkg\.version/u)
  assert.match(publish, /npm run verify/u)
  assert.match(publish, /npm run pack:check/u)
  const packAt = publish.indexOf('npm run pack:check')
  const publishAt = publish.indexOf('npm publish')
  assert.ok(packAt > 0 && publishAt > packAt, 'pack:check must run before npm publish')
  assert.match(publish, /npm publish --access public/u)
  assert.doesNotMatch(publish, /NODE_AUTH_TOKEN|NPM_TOKEN|npm logout/u)
})

test('package.json keeps e2e scripts and excludes analysis/test from the tarball', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.scripts['pack:check'], 'pack:check script must exist')
  assert.ok(pkg.scripts['e2e:live'] && pkg.scripts['e2e:bridge'] && pkg.scripts['e2e:lock'])
  // Only the read-only recovery tools a user is told to run from the installed
  // package ship (`npm run scan` / `doctor` / `repack`, see README's
  // troubleshooting section). The build, gate and e2e harnesses are dev-only:
  // nothing under `lib/`, `bin/` or the client imports them, and the whole
  // `scripts/` tree was ~500 KB of the tarball.
  const shipped = pkg.files.filter((entry) => entry.startsWith('scripts/'))
  for (const script of ['scripts/session-scan.mjs', 'scripts/anchor-doctor.mjs', 'scripts/anchor-repack.mjs']) {
    assert.ok(shipped.includes(script), `${script} must ship: the README tells users to run it`)
  }
  // A shipped script must carry its relative imports, or the tarball copy is
  // unloadable the moment a user runs it.
  for (const script of shipped) {
    for (const [, target] of read(script).matchAll(/from\s+['"]\.\/([A-Za-z0-9._-]+\.mjs)['"]/gu)) {
      assert.ok(shipped.includes(`scripts/${target}`), `${script} imports ./${target}, which must ship too`)
    }
  }
  // No dev-only tooling, and no blanket `scripts` entry that would let one back in.
  assert.ok(!pkg.files.some((entry) => entry === 'scripts'), 'dev-only scripts/ must not ship wholesale')
  for (const devOnly of ['scripts/build-client.mjs', 'scripts/verify.mjs', 'scripts/sandbox.mjs', 'scripts/e2e-fake-ssh.mjs']) {
    assert.ok(!shipped.includes(devOnly), `${devOnly} is dev-only and must not ship`)
  }
  assert.ok(pkg.files.includes('!lib/client'), 'client parts must never ship')
  assert.ok(!pkg.files.some((entry) => entry.startsWith('analysis')), 'analysis/ must not ship')
  assert.ok(!pkg.files.some((entry) => entry.startsWith('test')), 'test/ must not ship')
})

test('package.json exposes e2e:fake and the script it points at exists', () => {
  const pkg = JSON.parse(read('package.json'))
  const fake = pkg.scripts['e2e:fake']
  assert.equal(fake, 'node scripts/e2e-fake-ssh.mjs', 'e2e:fake must run the fake SSH harness')
  const target = fake.replace(/^node\s+/u, '').trim()
  assert.ok(existsSync(join(repo, target)), `e2e:fake target ${target} must exist`)
  const order = Object.keys(pkg.scripts)
  assert.ok(
    order.indexOf('e2e:fake') > order.indexOf('e2e:bridge') && order.indexOf('e2e:fake') < order.indexOf('reload'),
    'e2e:fake belongs with the other e2e scripts, before reload'
  )
})

test('the test runner is scoped to test/, never a bare node --test glob', () => {
  // `analysis/` is gitignored local scratch (analysis notes, GUI probes, real
  // host e2e output). A bare `node --test` globs the whole cwd, so one
  // `*-test.mjs` probe dropped in there — e.g. a deliberately failing fixture
  // check — turns `npm test` and `npm run verify` red for every agent on the
  // machine, with no repository change to blame.
  //
  // Node 24 does not accept a bare directory argument: `node --test test/`
  // tries to load `test` as a module and exits 1, so the working form is a
  // glob scoped under `test/`. Assert the semantics instead of one literal
  // spelling, and do not pin the extension set — adding an extension must not
  // require editing this test. What must never come back is a bare
  // `node --test`, which drags the whole cwd (including gitignored `analysis/`)
  // into discovery.
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.scripts.test, /(^|\s|["'])test\//u, 'test script must scope node --test to test/')
  assert.doesNotMatch(pkg.scripts.test, /^node\s+--test\s*$/u, 'test script must never be a bare node --test')

  // scripts/verify.mjs runs the same suite; it must stay scoped too, or
  // `npm run verify` remains vulnerable to the same analysis/ scratch file.
  const verify = read('scripts/verify.mjs')
  assert.match(verify, /'--test',\s*'test\//u, 'verify must scope node --test to test/')
  assert.doesNotMatch(verify, /'--test'\s*\]/u, 'verify must not run a bare node --test')
})

test('the fake SSH harness is loopback-only and lists its scenarios', () => {
  const source = read('scripts/e2e-fake-ssh.mjs')
  assert.match(source, /ssh2\.Server/u)
  assert.match(source, /127\.0\.0\.1/u)
  assert.doesNotMatch(source, /0\.0\.0\.0/u)
  assert.doesNotMatch(source, /\/root\//u)
  assert.match(source, /SKIPPED/u)

  const run = spawnSync(process.execPath, ['scripts/e2e-fake-ssh.mjs', '--list'], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 60000
  })
  assert.equal(run.status, 0, run.stderr)
  for (const name of [
    'server-basics',
    'terminal-echo',
    'file-preview-save',
    'forward-local',
    'forward-remote',
    'bridge-feed-order',
    'bridge-gap-reconnect',
    'bridge-force-kill',
    'bridge-transport-blip'
  ]) {
    assert.match(run.stdout, new RegExp(`^${name}$`, 'mu'), `${name} missing from --list`)
  }
  assert.equal((run.stdout.match(/^SKIP /gmu) || []).length, 3, 'documented skips must be printed')
})

test('real-host harnesses default to /tmp and keep an explicit escape hatch', () => {
  for (const script of ['scripts/e2e-live.mjs', 'scripts/e2e-bridge.mjs', 'scripts/e2e-lock.mjs']) {
    const source = read(script)
    assert.match(source, /e2e-safe-root\.mjs/u, `${script} must use the shared guard`)
    assert.match(source, /allow-remote-write/u, `${script} must document the escape hatch`)
    assert.match(source, /dry-run/u, `${script} must support --dry-run`)
    assert.match(source, /assertSafeRemotePaths/u, `${script} must validate remote paths up front`)
    assert.doesNotMatch(source, /\/root\/dsh-/u, `${script} must not hardcode a /root deploy path`)
  }
  const bridge = read('scripts/e2e-bridge.mjs')
  assert.match(bridge, /--llm/u)
  assert.match(bridge, /credentials-file/u)
  assert.match(bridge, /syncCredentials/u)
})

test('acceptance runner exposes all twelve W rows', () => {
  const runner = join(repo, 'analysis', '0.5.0-acceptance', 'run-acceptance.mjs')
  if (!existsSync(runner)) {
    // analysis/ is gitignored: a fresh CI checkout legitimately lacks it.
    return
  }
  const run = spawnSync(process.execPath, [runner, '--list'], { cwd: repo, encoding: 'utf8', timeout: 60000 })
  assert.equal(run.status, 0, run.stderr)
  for (let index = 1; index <= 12; index += 1) {
    assert.match(run.stdout, new RegExp(`^W\\.${index}\\b`, 'mu'), `W.${index} missing`)
  }
})