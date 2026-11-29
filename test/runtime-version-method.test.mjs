// Two entry points take a version that a caller can influence: the reinstall
// action (route layer) and `runtimeCheck` (device status/diagnostics). Both build
// `<home>/.dsh-remote/runtime/dsh-<version>` and, in the route's case, stop
// services before the installer even runs. They need the installer's rule
// available without duplicating it and without touching a host.
//
// These tests call the manager directly: `assertRuntimeVersion` must validate
// synchronously and issue zero pool calls, and `runtimeCheck` must refuse before
// its `hostHome` probe.
import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteManager } from '../lib/remote.js'

const HOST = { id: 'version-method-host', name: 'fixture-host' }
const VALID_VERSION = '0.2.2-rc.5'

/** A pool that records every call and fails the test by throwing if one happens. */
function forbiddenPool() {
  const calls = []
  const refuse = (kind) => (_host, command) => {
    calls.push({ kind, command })
    throw new Error(`fake pool must not be reached: ${kind} ${command}`)
  }
  return {
    calls,
    run: refuse('run'),
    exec: refuse('exec'),
    upload: refuse('upload'),
    writeFile: refuse('writeFile')
  }
}

function manager(pool) {
  return new RemoteManager({ dshHome: '/tmp/dsh-version-method', pool, store: { settings: { dshVersion: VALID_VERSION } } })
}

const BAD_VERSIONS = [
  ['parent traversal', '../../../tmp/evil'],
  ['traversal after a valid prefix', '1.2.3/../../../tmp/evil'],
  ['forward slash', '1.2.3/other'],
  ['backslash', '1.2.3\\..\\..\\evil'],
  ['trailing newline', '1.2.3\n'],
  ['trailing CRLF', '1.2.3\r\n'],
  ['incomplete version', '1.2'],
  ['empty string', '']
]

for (const [label, version] of BAD_VERSIONS) {
  test(`assertRuntimeVersion rejects ${label} without touching the host`, () => {
    const pool = forbiddenPool()
    const remote = manager(pool)
    assert.throws(
      () => remote.assertRuntimeVersion(version),
      (error) => {
        assert.equal(error.code, 'runtime-version-invalid')
        if (version) assert.equal(`${error.message}`.includes(version), false, 'the refusal must not echo the input')
        assert.doesNotMatch(`${error.message} ${error.reason || ''}`, /\.\./u, 'no traversal fragment in the message')
        return true
      }
    )
    assert.deepEqual(pool.calls, [], 'validation must not reach the host')
  })
}

test('assertRuntimeVersion accepts a valid prerelease without touching the host', () => {
  const pool = forbiddenPool()
  const remote = manager(pool)
  assert.doesNotThrow(() => remote.assertRuntimeVersion(VALID_VERSION))
  assert.deepEqual(pool.calls, [], 'validation must not reach the host')
})

test('assertRuntimeVersion is synchronous, so a route can gate on it before stopping services', () => {
  const remote = manager(forbiddenPool())
  const returned = remote.assertRuntimeVersion(VALID_VERSION)
  assert.equal(typeof returned?.then, 'undefined', 'a thenable would force callers into an await before gating')
})

for (const [label, version] of BAD_VERSIONS) {
  test(`runtimeCheck rejects ${label} before its host probe`, async () => {
    const pool = forbiddenPool()
    const remote = manager(pool)
    await assert.rejects(remote.runtimeCheck(HOST, { version, settings: {} }), (error) => {
      assert.equal(error.code, 'runtime-version-invalid')
      if (version) assert.equal(`${error.message}`.includes(version), false, 'the refusal must not echo the input')
      return true
    })
    assert.deepEqual(pool.calls, [], 'runtimeCheck must validate before any remote path is built')
  })
}

test('runtimeCheck proceeds past the guard for a valid prerelease', async () => {
  const pool = {
    async exec(_host, command) {
      throw new Error(`fake pool stop: ${command}`)
    },
    async run(_host, command) {
      throw new Error(`fake pool stop: ${command}`)
    }
  }
  const remote = new RemoteManager({ dshHome: '/tmp/dsh-version-method', pool, store: { settings: {} } })
  await assert.rejects(remote.runtimeCheck(HOST, { version: VALID_VERSION, settings: {} }), (error) => {
    assert.notEqual(error.code, 'runtime-version-invalid', 'a valid prerelease must not be refused as malformed')
    assert.match(String(error.message), /^fake pool stop: printf %s "\$HOME"$/u, 'the home probe is the first remote call')
    return true
  })
})