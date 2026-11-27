// 0.6.0 W2 / B-24 production wiring: the SSHPool must be handed the store's
// secret store at construction time, otherwise the in-memory credential-copy
// lifecycle added in task-79 is never exercised in production (`memoryCopies`
// stays 0 forever and B-24 is not closed).
//
// Two layers of proof:
//   1. behaviour — an injected SecretStore-like object actually drives the
//      copy lifecycle SSHPool exposes (`secrets`, rememberSecret/forgetSecret/
//      forgetAllSecrets + the real connectConfig/closeHost/dispose paths);
//   2. wiring (source-level, same pattern as 0.5.0-lifecycle-visibility) —
//      lib/index.js constructs SSHPool exactly once and passes
//      `secrets: store.secretStore`.
//
// Everything runs on a Map-backed fake: no credential store, no socket.

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { SSHPool } from '../lib/ssh.js'

const here = dirname(fileURLToPath(import.meta.url))
const INDEX = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8')

/**
 * A SecretStore-lookalike with exactly the surface SSHPool drives:
 * `remember(id, value)`, `forget(id)`, `forgetAll()`. `memoryCopies()` and
 * `calls` are test conveniences mirroring lib/secrets.js.
 */
function fakeSecretStore() {
  const memory = new Map()
  const calls = { remember: [], forget: [], forgetAll: 0 }
  return {
    calls,
    remember(id, value) {
      calls.remember.push(String(id))
      if (!value || (!value.password && !value.passphrase)) {
        memory.delete(String(id))
        return null
      }
      const copy = { password: String(value.password || ''), passphrase: String(value.passphrase || '') }
      memory.set(String(id), copy)
      return copy
    },
    forget(id) {
      calls.forget.push(String(id))
      return memory.delete(String(id))
    },
    forgetAll() {
      calls.forgetAll += 1
      const released = memory.size
      memory.clear()
      return released
    },
    memoryCopies() {
      return memory.size
    }
  }
}

function makePool(secrets) {
  return new SSHPool({
    knownHostsPath: join(tmpdir(), `dsh-ssh-wiring-${process.pid}-${Math.random().toString(36).slice(2)}.json`),
    saveKnownHosts: async () => {},
    log: () => {},
    ...(secrets === undefined ? {} : { secrets })
  })
}

function passwordHost(id, password) {
  return { id, host: 'example.com', port: 22, username: 'root', auth: { kind: 'password', password }, hostKeyMode: 'off' }
}

// ---------------------------------------------------------------------------
// behaviour: an injected store is kept and actually drives the lifecycle
// ---------------------------------------------------------------------------

test('an injected secrets store is kept on the pool and drives remember/forget', () => {
  const fake = fakeSecretStore()
  const pool = makePool(fake)

  // SSHPool exposes the injected store as `pool.secrets`; when absent it is null.
  assert.equal(pool.secrets, fake)

  pool.rememberSecret('h1', { password: 'pw-1' })
  assert.equal(fake.memoryCopies(), 1)
  assert.deepEqual(fake.calls.remember, ['h1'])

  // An empty value is not a copy worth keeping.
  pool.rememberSecret('h2', {})
  assert.equal(fake.memoryCopies(), 1)

  pool.forgetSecret('h1')
  assert.equal(fake.memoryCopies(), 0)
  assert.deepEqual(fake.calls.forget, ['h1'])

  pool.rememberSecret('h3', { passphrase: 'kp-3' })
  assert.equal(fake.memoryCopies(), 1)
  pool.forgetAllSecrets()
  assert.equal(fake.memoryCopies(), 0)
  assert.equal(fake.calls.forgetAll, 1)

  pool.dispose()
})

test('without a secrets store nothing is tracked and nothing throws', () => {
  for (const secrets of [undefined, null, 'not-an-object', 42]) {
    const pool = makePool(secrets)
    // The constructor only keeps a plain object; anything else becomes null.
    assert.equal(pool.secrets, null, `secrets=${String(secrets)} must degrade to null`)
    assert.doesNotThrow(() => pool.rememberSecret('h1', { password: 'pw-1' }))
    assert.doesNotThrow(() => pool.forgetSecret('h1'))
    assert.doesNotThrow(() => pool.forgetAllSecrets())
    pool.dispose()
  }
})

test('an object without the lifecycle methods is tolerated as a no-op', () => {
  // A partially-ready store (e.g. a stub) must never make the transport throw.
  const pool = makePool({})
  assert.deepEqual(pool.secrets, {})
  assert.doesNotThrow(() => pool.rememberSecret('h1', { password: 'pw-1' }))
  assert.doesNotThrow(() => pool.forgetSecret('h1'))
  assert.doesNotThrow(() => pool.forgetAllSecrets())
  pool.dispose()
})

test('a store that throws is caught and does not break the pool', () => {
  const boom = {
    remember() { throw new Error('vault locked') },
    forget() { throw new Error('vault locked') },
    forgetAll() { throw new Error('vault locked') }
  }
  const pool = makePool(boom)
  assert.doesNotThrow(() => pool.rememberSecret('h1', { password: 'pw-1' }))
  assert.doesNotThrow(() => pool.forgetSecret('h1'))
  assert.doesNotThrow(() => pool.forgetAllSecrets())
  pool.dispose()
})

test('a password device tracks a copy through connectConfig and drops it on close', async () => {
  const fake = fakeSecretStore()
  const pool = makePool(fake)

  // Building the connection config is the first place a live connection asks
  // for a copy; this path opens no socket for a password host.
  const config = await pool.connectConfig(passwordHost('h1', 'pw-1'))
  assert.equal(config.password, 'pw-1')
  assert.equal(fake.memoryCopies(), 1)
  assert.deepEqual(fake.calls.remember, ['h1'])

  // closeHost is the disconnect path: the copy goes.
  pool.closeHost('h1')
  assert.equal(fake.memoryCopies(), 0)

  // A reconnect simply takes a fresh copy again (the record is the source).
  await pool.connectConfig(passwordHost('h1', 'pw-1'))
  assert.equal(fake.memoryCopies(), 1)

  // Pool dispose hands back every remaining copy.
  pool.rememberSecret('h2', { password: 'pw-2' })
  assert.equal(fake.memoryCopies(), 2)
  pool.dispose()
  assert.equal(fake.memoryCopies(), 0)
})

// ---------------------------------------------------------------------------
// wiring: lib/index.js must pass the store's secret store to the one SSHPool
// ---------------------------------------------------------------------------

/**
 * Return the source text of every `new <Name>({ ... })` object-literal
 * argument in `source`, brace-balanced and string/comment aware.
 */
function constructorArgs(source, name) {
  const blocks = []
  const needle = `new ${name}(`
  let from = 0
  while (true) {
    const start = source.indexOf(needle, from)
    if (start === -1) break
    let i = source.indexOf('{', start)
    assert.notEqual(i, -1, `${needle} must take an object literal`)
    let depth = 0
    let quote = ''
    for (; i < source.length; i += 1) {
      const ch = source[i]
      if (quote) {
        if (ch === '\\') i += 1
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '/' && source[i + 1] === '/') {
        const nl = source.indexOf('\n', i)
        i = nl === -1 ? source.length : nl
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) { i += 1; break }
      }
    }
    blocks.push(source.slice(start, i))
    from = start + needle.length
  }
  return blocks
}

test('lib/index.js constructs SSHPool exactly once', () => {
  const occurrences = INDEX.match(/new SSHPool\(/gu) || []
  assert.equal(occurrences.length, 1, 'expected exactly one `new SSHPool(` in lib/index.js')
  const blocks = constructorArgs(INDEX, 'SSHPool')
  assert.equal(blocks.length, 1, 'expected exactly one SSHPool object-literal argument')
})

test('lib/index.js passes secrets: store.secretStore to the SSHPool', () => {
  const [block] = constructorArgs(INDEX, 'SSHPool')
  assert.ok(block, 'lib/index.js must construct an SSHPool')
  assert.match(
    block,
    /\bsecrets:\s*store\.secretStore\b/u,
    'SSHPool must be constructed with `secrets: store.secretStore` so B-24 runs in production'
  )
  // Guard against a second, unwired construction sneaking in later: every
  // SSHPool constructor block must carry the secrets wiring.
  for (const candidate of constructorArgs(INDEX, 'SSHPool')) {
    assert.match(candidate, /\bsecrets:\s*store\.secretStore\b/u, 'every SSHPool construction must pass secrets')
  }
})

test('the existing SSHPool constructor arguments are preserved', () => {
  const [block] = constructorArgs(INDEX, 'SSHPool')
  for (const expected of ['knownHostsPath', 'log', 'onRouteChanged']) {
    assert.match(block, new RegExp(`\\b${expected}\\b`, 'u'), `existing argument \`${expected}\` must stay`)
  }
  assert.match(block, /saveKnownHosts:\s*async \(value\) =>/u, 'the saveKnownHosts callback must stay')
})
