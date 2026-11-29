// `ensureRuntimeInner` decides "already deployed" from the remote package.json.
// Two rounds of defects lived in that decision:
//
//   1. it compared the grep line with `String.includes(version)`, so an installed
//      `0.6.0-dev.0` satisfied a request for `0.6.0` (and `0.6.0-rc.10` satisfied
//      `0.6.0-rc.1`);
//   2. the first fix parsed a `"version": "…"` pair out of that grep line, which
//      can select a *nested* `version` key — `metadata.version` in a compact
//      package.json, or a deeper-indented field in a pretty-printed one.
//
// These tests pin the decision to the root `version` field of the full object.
// The fake pool emulates `grep -m1 '"version"'` on the fixture text, so the
// fixtures exercise the same evidence the real host returns.
//
// No npm, no registry, no network: the first install step throws a sentinel, so
// "install started" is observable.
import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteManager } from '../lib/remote.js'

const HOST = { id: 'version-match-host', name: 'fixture-host' }
const HOME = '/home/fixture'
const RUNTIME_ROOT = `${HOME}/.dsh-remote/runtime`
const INSTALL_STARTED = 'fake pool: install started'

const dshRootFor = (version) => `${RUNTIME_ROOT}/dsh-${version}`
const pkgFor = (version) => `${dshRootFor(version)}/node_modules/@deepseek-ai/dsh/package.json`
const binFor = (version) => `${dshRootFor(version)}/node_modules/@deepseek-ai/dsh/lib/bin.js`

/** What `grep -m1 '"version"'` prints for this package.json: its first line that
 * contains the key, or '' when no line does. */
function grepFirstVersionLine(fileText) {
  const line = String(fileText || '')
    .split(/\r?\n/u)
    .find((candidate) => candidate.includes('"version"'))
  return line === undefined ? '' : `${line}\n`
}

/** A pretty-printed package.json as `npm` writes it. */
const prettyPkg = (fields) => `${JSON.stringify(fields, null, 2)}\n`

/** A `cat` that completed remotely with a failure status, the shape the pool
 * returns for a missing or unreadable file (`2>/dev/null` hides the message). */
const nonzero = () => ({ stdout: '', stderr: '', code: 1 })

/** A pool rejection, not a remote exit: the SSH transport or the command
 * timeout failed, so the host never answered. */
const transportFailure = () => Object.assign(new Error('远程命令超时（20s）'), { code: 'remote-connection-timeout' })

function fakePool({ version, pkgFile = '', binPresent = true, binContent = 'console.log("fixture")\n', binSyntax = 'valid', pkgRead = 'ok', completeInstall = false, postInstall = {} }) {
  const commands = []
  const result = (stdout = '', code = 0) => ({ stdout, stderr: '', code })
  const dshRootMkdir = `mkdir -p '${dshRootFor(version)}'`
  const grepLine = grepFirstVersionLine(pkgFile)
  let installed = false
  const installedPkgFile = postInstall.pkgFile ?? prettyPkg({ name: '@deepseek-ai/dsh', version })
  const installedBinPresent = postInstall.binPresent ?? true
  const installedBinContent = postInstall.binContent ?? 'console.log("fixture")\n'
  const installedBinSyntax = postInstall.binSyntax ?? 'valid'
  const pool = {
    commands,
    async run(_host, command) {
      commands.push(command)
      if (command === 'printf %s "$HOME"') return result(HOME)
      if (command.startsWith(dshRootMkdir) && !completeInstall) throw new Error(INSTALL_STARTED)
      if (command.startsWith(dshRootMkdir)) return result()
      if (command.startsWith(`mkdir -p '${RUNTIME_ROOT}'`)) return result()
      throw new Error(`unexpected fake run: ${command}`)
    },
    async exec(_host, command) {
      commands.push(command)
      if (command.startsWith('command -v node 2>/dev/null; node -v')) return result('/usr/bin/node\nv999.0.0\nlinux\n')
      if (command.includes(`grep -m1 '"version"'`)) return result(grepLine)
      // The authoritative read of the whole package.json, used to prove the root
      // `version` and `name` rather than take the grep line on trust.
      if (command.includes(`'${pkgFor(version)}'`) && command.trimStart().startsWith('cat ')) {
        if (installed) return result(installedPkgFile)
        if (pkgRead === 'throws') throw new Error('fake pool: package.json unreadable')
        if (pkgRead === 'transport') throw transportFailure()
        if (pkgRead === 'garbage') return result('not json at all\n')
        if (pkgRead === 'nonzero') return nonzero()
        // A `cat` of a file that is not there still completes remotely: the
        // command resolves with a non-zero code and, thanks to `2>/dev/null`,
        // no stderr the caller can see.
        if (!pkgFile) return nonzero()
        return result(pkgFile)
      }
      if (command.startsWith('test -s ')) {
        const content = installed ? installedBinContent : binContent
        const present = installed ? installedBinPresent : binPresent
        const nonempty = present && content.length > 0
        return result(nonempty ? 'yes' : '', nonempty ? 0 : 1)
      }
      if (command.startsWith('test -f ')) return result(binPresent ? 'yes' : '')
      if (command.includes('--check')) {
        const syntax = installed ? installedBinSyntax : binSyntax
        if (syntax === 'transport') throw transportFailure()
        return result('', syntax === 'valid' ? 0 : 1)
      }
      if (command.includes('if mkdir "$lock" 2>/dev/null; then')) return result('@@ACQUIRED@@\n')
      if (command.includes('attempt=0') && command.includes('install.lock.guard')) return result('@@RELEASED@@\n')
      if (command.startsWith('command -v ')) return result('/usr/bin/npm\n')
      if (command.includes('setsid nohup sh -c')) {
        if (completeInstall) installed = true
        return result('ok\n')
      }
      if (command.includes('/install.exit')) return result('0\n')
      if (command.startsWith('tail ')) return result('')
      throw new Error(`unexpected fake exec: ${command}`)
    },
    async upload() {
      throw new Error('this fixture must never reach an upload')
    },
    async writeFile() {
      if (!completeInstall) throw new Error('this fixture must never reach a remote write')
      return undefined
    }
  }
  return pool
}

function managerFor(pool, version) {
  return new RemoteManager({ dshHome: '/tmp/dsh-version-match', pool, store: { settings: { dshVersion: version } } })
}

/** Asserts the install path was entered, i.e. the deployed package did not satisfy the request. */
async function assertInstallStarts(version, fixture) {
  const pool = fakePool({ version, ...fixture })
  await assert.rejects(managerFor(pool, version).ensureRuntime(HOST, { version }), new RegExp(INSTALL_STARTED, 'u'))
  assert.ok(
    pool.commands.some((command) => command.startsWith(`mkdir -p '${dshRootFor(version)}'`)),
    'the install must prepare the requested version directory'
  )
  return pool
}

/** Asserts the whole package.json was read, i.e. the `grep -m1` line was not trusted. */
function assertPackageRead(pool, version) {
  assert.ok(
    pool.commands.some((command) => command.trimStart().startsWith('cat ') && command.includes(`'${pkgFor(version)}'`)),
    'the full package.json must be read before the root version decides'
  )
}

/** Asserts the deployed package satisfied the request, i.e. no install was started. */
async function assertSatisfied(version, fixture) {
  const pool = fakePool({ version, ...fixture })
  const resolved = await managerFor(pool, version).ensureRuntime(HOST, { version })
  assert.equal(resolved.dshVersion, version)
  assert.equal(resolved.dshRoot, dshRootFor(version))
  assert.ok(pool.commands.some((command) => command.startsWith('test -s ')), 'a reused entrypoint must be nonempty')
  const syntaxChecks = pool.commands.filter((command) => command.includes('--check'))
  assert.equal(syntaxChecks.length, 1, 'a reused entrypoint must pass exactly one syntax check')
  assert.ok(syntaxChecks[0].startsWith("NODE_OPTIONS='' "), 'syntax checks must not inherit NODE_OPTIONS preloads')
  assert.equal(
    pool.commands.some((command) => command.startsWith(`mkdir -p '${dshRootFor(version)}'`)),
    false,
    'a satisfied runtime must not prepare the version directory again'
  )
  assert.equal(
    pool.commands.some((command) => command.includes('if mkdir "$lock" 2>/dev/null; then')),
    false,
    'a satisfied runtime must not take the install lock'
  )
}

// --- a nested `version` key must never decide the outcome -------------------

test('an inline object inside a metadata array on the first grep line does not count as the root version', async () => {
  // `grep -m1 '"version"'` prints exactly this line:
  //   `    {"version":"0.6.0"}`
  // Apart from indentation it *is* a complete JSON object, so a hint that trusts
  // "the trimmed first line parses as JSON" takes the array item's version as the
  // root one — while the real root is 0.4.0 and the request is 0.6.0. That claims
  // a runtime the host does not have, and the install is skipped.
  const pkgFile = [
    '{',
    '  "name": "@deepseek-ai/dsh",',
    '  "metadata": [',
    '    {"version":"0.6.0"}',
    '  ],',
    '  "version": "0.4.0"',
    '}',
    ''
  ].join('\n')
  assert.equal(
    grepFirstVersionLine(pkgFile),
    '    {"version":"0.6.0"}\n',
    'the fixture must reproduce the exact first grep line this defect depends on'
  )
  const pool = await assertInstallStarts('0.6.0', { pkgFile })
  assertPackageRead(pool, '0.6.0')
})

test('a later exact root version wins over an inline array object on the first grep line', async () => {
  // Mirror image: the first grep line is still a self-contained object carrying
  // 0.4.0, but the root object says 0.6.0 — exactly what was requested. Reading
  // only the hint reinstalls a runtime that is already the right version.
  const pkgFile = [
    '{',
    '  "name": "@deepseek-ai/dsh",',
    '  "metadata": [',
    '    {"version":"0.4.0"}',
    '  ],',
    '  "version": "0.6.0"',
    '}',
    ''
  ].join('\n')
  assert.equal(
    grepFirstVersionLine(pkgFile),
    '    {"version":"0.4.0"}\n',
    'the fixture must reproduce the exact first grep line this defect depends on'
  )
  const pool = fakePool({ version: '0.6.0', pkgFile })
  const resolved = await managerFor(pool, '0.6.0').ensureRuntime(HOST, { version: '0.6.0' })
  assert.equal(resolved.dshVersion, '0.6.0')
  assert.equal(
    pool.commands.some((command) => command.startsWith(`mkdir -p '${dshRootFor('0.6.0')}'`)),
    false,
    'an exact root version must be reused even when the grep line shows another version'
  )
  assertPackageRead(pool, '0.6.0')
})

test('a compact package.json with metadata.version ahead of the root version is not satisfied by it', async () => {
  // grep -m1 returns the whole object here; the nested key comes first.
  await assertInstallStarts('0.6.0', {
    pkgFile: '{"name":"@deepseek-ai/dsh","metadata":{"version":"0.6.0"},"version":"0.4.0"}\n'
  })
})

test('a pretty package.json with a one-line nested object is not satisfied by its version', async () => {
  await assertInstallStarts('0.6.0', {
    pkgFile: [
      '{',
      '  "name": "@deepseek-ai/dsh",',
      '  "metadata": { "version": "0.6.0" },',
      '  "version": "0.4.0"',
      '}',
      ''
    ].join('\n')
  })
})

test('a pretty package.json with a deeper-indented nested version is not satisfied by it', async () => {
  // Same key, same shape, only the indentation differs from a root field; the
  // grep line alone cannot tell them apart, so the root object has to decide.
  await assertInstallStarts('0.6.0', {
    pkgFile: [
      '{',
      '  "name": "@deepseek-ai/dsh",',
      '  "metadata": {',
      '    "version": "0.6.0"',
      '  },',
      '  "version": "0.4.0"',
      '}',
      ''
    ].join('\n')
  })
})

test('a compact package.json whose root version differs from a nested one is installed', async () => {
  await assertInstallStarts('0.6.0', {
    pkgFile: '{"name":"@deepseek-ai/dsh","version":"0.4.0","metadata":{"version":"0.6.0"}}\n'
  })
})

// --- the same rule in the reusing direction --------------------------------
// A nested `version` ahead of an exact root `version` must not cause a needless
// reinstall either: gating the authoritative read on the first hint let the
// nested value decide in both directions.

test('a pretty package.json with a later exact root version is reused despite an earlier nested one', async () => {
  await assertSatisfied('0.6.0', {
    pkgFile: [
      '{',
      '  "name": "@deepseek-ai/dsh",',
      '  "metadata": { "version": "0.4.0" },',
      '  "version": "0.6.0"',
      '}',
      ''
    ].join('\n')
  })
})

test('a pretty package.json with a deeper-indented nested version is still reused', async () => {
  await assertSatisfied('0.6.0', {
    pkgFile: [
      '{',
      '  "name": "@deepseek-ai/dsh",',
      '  "metadata": {',
      '    "version": "0.4.0"',
      '  },',
      '  "version": "0.6.0"',
      '}',
      ''
    ].join('\n')
  })
})

test('a compact package.json with a later exact root version is reused despite an earlier nested one', async () => {
  await assertSatisfied('0.6.0', {
    pkgFile: '{"name":"@deepseek-ai/dsh","metadata":{"version":"0.4.0"},"version":"0.6.0"}\n'
  })
})

test('an exact root version still requires the entry binary when a nested key came first', async () => {
  await assertInstallStarts('0.6.0', {
    pkgFile: [
      '{',
      '  "name": "@deepseek-ai/dsh",',
      '  "metadata": { "version": "0.4.0" },',
      '  "version": "0.6.0"',
      '}',
      ''
    ].join('\n'),
    binPresent: false
  })
})

// --- substring bugs from the first round -----------------------------------

test('an installed dev build does not satisfy the plain release version', async () => {
  await assertInstallStarts('0.6.0', { pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0-dev.0' }) })
})

test('an installed rc.10 build does not satisfy a request for rc.1', async () => {
  await assertInstallStarts('0.6.0-rc.1', { pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0-rc.10' }) })
})

test('a version mentioned elsewhere in the grep output does not satisfy the request', async () => {
  await assertInstallStarts('0.6.0', {
    pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0-dev.0', description: 'pin 0.6.0' })
  })
})

// --- behaviour that must keep working --------------------------------------

test('an exactly deployed release version is still reused without reinstalling', async () => {
  await assertSatisfied('0.6.0', { pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) })
})

test('an exactly deployed prerelease version is still reused', async () => {
  await assertSatisfied('0.2.2-rc.5', { pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }) })
})

test('a compact package.json with an exact root version is reused', async () => {
  await assertSatisfied('0.6.0', { pkgFile: '{"name":"@deepseek-ai/dsh","version":"0.6.0"}\n' })
})

test('a compact package.json whose root version matches ignores a differing nested version', async () => {
  await assertSatisfied('0.6.0', {
    pkgFile: '{"name":"@deepseek-ai/dsh","version":"0.6.0","metadata":{"version":"9.9.9"}}\n'
  })
})

test('a missing package.json falls through to an install', async () => {
  await assertInstallStarts('0.6.0', { pkgFile: '' })
})

test('a truncated or unparseable version line falls through to an install', async () => {
  await assertInstallStarts('0.6.0', { pkgFile: '{\n  "version":  \n}\n' })
  await assertInstallStarts('0.6.0', { pkgFile: prettyPkg({ version: '0.6.0' }), pkgRead: 'garbage' })
})

test('a package.json the remote cannot read falls through to an install', async () => {
  // `cat` completes with a non-zero code: no evidence, so the install proceeds.
  await assertInstallStarts('0.6.0', { pkgFile: prettyPkg({ version: '0.6.0' }), pkgRead: 'nonzero' })
})

test('a transport failure while reading the package aborts instead of installing', async () => {
  // A rejected `exec` is not "no evidence": the host never answered, so starting
  // an install would replace a runtime this desktop never managed to inspect.
  const pool = fakePool({ version: '0.6.0', pkgFile: prettyPkg({ version: '0.6.0' }), pkgRead: 'transport' })
  await assert.rejects(
    managerFor(pool, '0.6.0').ensureRuntime(HOST, { version: '0.6.0' }),
    (error) => {
      assert.equal(error.code, 'remote-connection-timeout')
      assert.notEqual(error.message, INSTALL_STARTED)
      return true
    }
  )
  assert.equal(
    pool.commands.some((command) => command.startsWith(`mkdir -p '${dshRootFor('0.6.0')}'`)),
    false,
    'the version directory must not be prepared after a failed read'
  )
})

test('an unrecognised throw while reading the package also aborts', async () => {
  const pool = fakePool({ version: '0.6.0', pkgFile: prettyPkg({ version: '0.6.0' }), pkgRead: 'throws' })
  await assert.rejects(managerFor(pool, '0.6.0').ensureRuntime(HOST, { version: '0.6.0' }), /package\.json unreadable/u)
  assert.equal(
    pool.commands.some((command) => command.startsWith(`mkdir -p '${dshRootFor('0.6.0')}'`)),
    false,
    'any pool rejection aborts before the install'
  )
})

test('an exact version without the entry binary still falls through to an install', async () => {
  await assertInstallStarts('0.6.0', { pkgFile: prettyPkg({ version: '0.6.0' }), binPresent: false })
})

// W13d-204: installed package identity and entrypoint integrity are required.
test('an exact version with a wrong root package name is not reused', async () => {
  await assertInstallStarts('0.6.0', { pkgFile: prettyPkg({ name: '@other/dsh', version: '0.6.0' }) })
})

test('an exact package with an empty entrypoint is not reused', async () => {
  await assertInstallStarts('0.6.0', {
    pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }),
    binContent: ''
  })
})

test('an exact package with a syntax-invalid entrypoint is not reused', async () => {
  await assertInstallStarts('0.6.0', {
    pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }),
    binSyntax: 'invalid'
  })
})

test('syntax verification transport failure propagates instead of reinstalling', async () => {
  const pool = fakePool({
    version: '0.6.0',
    pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }),
    binSyntax: 'transport'
  })
  await assert.rejects(managerFor(pool, '0.6.0').ensureRuntime(HOST, { version: '0.6.0' }), (error) => {
    assert.equal(error.code, 'remote-connection-timeout')
    assert.notEqual(error.message, INSTALL_STARTED)
    return true
  })
  assert.equal(pool.commands.some((command) => command.startsWith(`mkdir -p '${dshRootFor('0.6.0')}'`)), false)
})

async function installWithPostconditionFixture(postInstall) {
  const version = '0.6.0'
  const pool = fakePool({ version, completeInstall: true, postInstall })
  const host = { ...HOST, assetInstallMode: 'remote-download' }
  const result = await managerFor(pool, version).ensureRuntime(host, { version })
  return { pool, result }
}

test('install postcondition rejects a wrong root package name', async () => {
  await assert.rejects(installWithPostconditionFixture({ pkgFile: prettyPkg({ name: '@other/dsh', version: '0.6.0' }) }))
})

test('install postcondition rejects a wrong root package version', async () => {
  await assert.rejects(installWithPostconditionFixture({ pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.5.9' }) }))
})

test('install postcondition rejects an empty entrypoint', async () => {
  await assert.rejects(installWithPostconditionFixture({
    pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }),
    binContent: ''
  }))
})

test('install postcondition rejects a syntax-invalid entrypoint', async () => {
  await assert.rejects(installWithPostconditionFixture({
    pkgFile: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }),
    binSyntax: 'invalid'
  }))
})

test('install postcondition accepts exact package identity and a nonempty syntax-valid entrypoint', async () => {
  const { pool, result } = await installWithPostconditionFixture({})
  assert.equal(result.dshVersion, '0.6.0')
  assert.ok(pool.commands.some((command) => command.startsWith('NODE_OPTIONS=') && command.includes('--check')))
})
