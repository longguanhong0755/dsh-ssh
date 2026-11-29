// The version string reaches the remote runtime as a directory name:
// `<home>/.dsh-remote/runtime/dsh-<version>`. The reinstall action
// (`POST /ssh-remote/hosts/action` with `op: 'reinstall'`) hands `body.version`
// straight to `ensureRuntime(..., { force: true })`, and a force install deletes
// that directory before reinstalling. So a version containing `..` or a path
// separator is not a formatting nit: it decides which remote directory a
// `rm -rf` targets.
//
// These tests pin the gate that must run before any of that. They use a pool
// that records every call and refuses to answer one, so "rejected early" means
// literally zero remote commands -- not "rejected before the interesting ones".
import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteManager } from '../lib/remote.js'

const HOST = { id: 'version-guard-host', name: 'fixture-host' }
const VALID_VERSION = '0.2.2-rc.5'

const ok = (stdout = '') => ({ stdout, stderr: '', code: 0 })

/** Records every remote call; any call before the version gate is a failure. */
function recordingPool({ stopAt } = {}) {
  const calls = []
  const push = (kind, command) => {
    calls.push({ kind, command })
    if (stopAt && kind === 'run' && command === 'printf %s "$HOME"') return false
    throw new Error(`fake pool reached by an unvalidated version: ${kind} ${command}`)
  }
  const pool = {
    calls,
    async run(_host, command) {
      if (push('run', command) === false) return ok('/home/fixture')
      return ok()
    },
    async exec(_host, command) {
      if (push('exec', command) === false) return ok()
      return ok()
    },
    async upload(_host, source, target) {
      if (push('upload', `${source} -> ${target}`) === false) return ok()
      return ok()
    },
    async writeFile(_host, path) {
      if (push('writeFile', path) === false) return ok()
      return ok()
    }
  }
  return pool
}

function manager(pool, version = VALID_VERSION) {
  return new RemoteManager({ dshHome: '/tmp/dsh-version-guard', pool, store: { settings: { dshVersion: version } } })
}

const BAD_VERSIONS = [
  ['parent traversal', '../../../tmp/evil'],
  ['traversal embedded after the dsh- prefix', '1.2.3/../../../tmp/evil'],
  ['single parent segment', '..'],
  ['forward slash', '1.2.3/other'],
  ['backslash', '1.2.3\\..\\..\\evil'],
  ['incomplete version', '1.2'],
  ['four numeric parts', '1.2.3.4'],
  ['tag instead of a version', 'latest'],
  ['empty prerelease tail', '1.2.3-'],
  ['trailing newline', '1.2.3\n'],
  ['trailing CRLF', '1.2.3\r\n'],
  ['whitespace padded', ' 1.2.3'],
  ['absolute path', '/tmp/dsh'],
  ['shell fragment', '1.2.3; rm -rf /']
]

for (const [label, version] of BAD_VERSIONS) {
  test(`ensureRuntime refuses ${label} before any remote call`, async () => {
    const pool = recordingPool()
    await assert.rejects(
      manager(pool).ensureRuntime(HOST, { version, force: true }),
      (error) => {
        assert.equal(error.code, 'runtime-version-invalid', 'request validation has its own code, not the npm-install one')
        assert.equal(pool.calls.length, 0, `no remote command may run for ${label}: ${JSON.stringify(pool.calls)}`)
        return true
      }
    )
  })

  test(`the refusal for ${label} does not echo the attacker-supplied string`, async () => {
    const pool = recordingPool()
    const error = await manager(pool).ensureRuntime(HOST, { version, force: true }).then(
      () => null,
      (failure) => failure
    )
    assert.ok(error, 'the bad version must reject')
    const text = `${error.message} ${error.reason || ''}`
    assert.doesNotMatch(text, /\.\./u, 'the error must not repeat a traversal fragment')
    assert.equal(text.includes(version), false, 'the error must not repeat the rejected version verbatim')
    assert.equal(text.includes('/tmp'), false, 'the error must not repeat a path from the rejected version')
  })
}

test('the version gate runs before the home probe, not just before the first write', async () => {
  // A remote call of any kind -- even the $HOME probe -- would mean the gate ran
  // after the point where the version had already influenced work.
  const pool = recordingPool()
  await assert.rejects(manager(pool).ensureRuntime(HOST, { version: '../evil', force: true }), {
    code: 'runtime-version-invalid'
  })
  assert.deepEqual(pool.calls, [], 'nothing, including printf %s "$HOME", may be sent')
})

test('a settings-pinned bad version is neutralised upstream, not by this gate', async () => {
  // `ensureRuntime` falls back to `resolveRuntimeTarget(settings)` when no
  // version argument is given, and that resolver already refuses to pass a
  // non-version through: `../evil` resolves to the local build instead. This is
  // why the request body, not the settings field, is the dangerous input.
  const pool = recordingPool({ stopAt: 'home' })
  await manager(pool, '../evil').ensureRuntime(HOST, { force: true }).catch(() => {})
  assert.ok(pool.calls.length > 0, 'the substituted local version proceeds normally')
  for (const call of pool.calls) {
    assert.equal(call.command.includes('evil'), false, `no settings fragment may reach the host: ${call.command}`)
    assert.equal(call.command.includes('..'), false, `no traversal fragment may reach the host: ${call.command}`)
  }
})

test('repeated refusals do not leave a pending runtime promise behind', async () => {
  const pool = recordingPool()
  const remote = manager(pool)
  await assert.rejects(remote.ensureRuntime(HOST, { version: '../evil', force: true }), {
    code: 'runtime-version-invalid'
  })
  assert.equal(remote.runtimePromises.size, 0, 'a refused version must not cache a promise')
  assert.equal(remote.installing.size, 0, 'a refused version must not hold an install entry')
})

test('a valid prerelease version passes the gate and reaches path construction', async () => {
  // The gate must not reject what the rest of the product treats as valid:
  // `0.2.2-rc.5` is the fallback version shipped in lib/dsh-version.js.
  const pool = recordingPool({ stopAt: 'home' })
  const remote = manager(pool)
  const error = await remote.ensureRuntime(HOST, { version: VALID_VERSION }).then(
    () => null,
    (failure) => failure
  )
  assert.ok(error, 'the fake pool stops the install after the home probe')
  assert.notEqual(error.code, 'runtime-version-invalid', 'a prerelease must not be refused as malformed')
  assert.equal(pool.calls[0].command, 'printf %s "$HOME"', 'the home probe is the first remote command')
  assert.match(
    String(error.message),
    /^fake pool reached by an unvalidated version/u,
    'the failure comes from the fake pool, i.e. the gate let the version through'
  )
})

test('prepareLocalDshBundle shares the same rule and refuses the same strings', async () => {
  const remote = manager(recordingPool())
  for (const [, version] of BAD_VERSIONS) {
    await assert.rejects(remote.prepareLocalDshBundle({ version, onLog: () => {} }), (error) => {
      assert.equal(error.code, 'runtime-version-invalid')
      assert.equal(`${error.message}`.includes(version), false, 'no echo of the rejected version')
      return true
    })
  }
})
