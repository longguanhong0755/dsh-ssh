// 0.6.0 W2 / B-24: credential copies in memory have an explicit lifetime.
//
// The OS store keeps the credential; a connection may hold one in-memory copy
// while it needs it, and every leaving path (close, dropped connection, failed
// handshake, line switch, pool dispose) must drop that copy. `/health` reports
// how many copies are held — a count, never the content.
//
// Everything here runs on injected fakes: a Map-backed `secret-tool` runner and
// deliberately unreachable hosts, so no real credential store and no socket is
// involved.

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SecretStore } from '../lib/secrets.js'
import { SSHPool } from '../lib/ssh.js'
import { buildHealth } from '../lib/health.js'

function missing(message = '', exitCode = 1) {
  return Object.assign(new Error(message), { exitCode })
}

/** libsecret stand-in: entries live in a Map and no process is spawned. */
function fakeVault(initial = new Map()) {
  const data = new Map(initial)
  const calls = []
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, input: options.input || '' })
    assert.equal(command, 'secret-tool')
    const account = args[args.indexOf('account') + 1]
    if (args[0] === 'lookup') {
      if (data.has(account)) return { stdout: data.get(account), stderr: '' }
      throw missing('')
    }
    if (args[0] === 'store') {
      data.set(account, options.input)
      return { stdout: '', stderr: '' }
    }
    if (args[0] === 'clear') {
      data.delete(account)
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected secret-tool mode ${args[0]}`)
  }
  return { run, data, calls }
}

function makeSecrets(vault = fakeVault()) {
  return { vault, secrets: new SecretStore({ platform: 'linux', run: vault.run }) }
}

function makePool(t, secrets) {
  const knownHostsPath = join(tmpdir(), `dsh-ssh-memory-${process.pid}-${Math.random().toString(36).slice(2)}.json`)
  const pool = new SSHPool({
    knownHostsPath,
    saveKnownHosts: async () => {},
    log: () => {},
    secrets
  })
  t.after(() => pool.dispose())
  return pool
}

function passwordHost(id, password) {
  return { id, host: 'example.com', port: 22, username: 'root', auth: { kind: 'password', password }, hostKeyMode: 'off' }
}

function check(report, id) {
  return report.checks.find((item) => item.id === id)
}

// ---------------------------------------------------------------------------
// (a) a written credential can be read back, and holding a copy is explicit
// ---------------------------------------------------------------------------

test('a written credential is readable and only remember() holds a copy', async () => {
  const { vault, secrets } = makeSecrets()

  assert.equal(await secrets.write('h1', { password: 'pw-1', passphrase: 'kp-1' }), true)
  assert.deepEqual(await secrets.read('h1'), { password: 'pw-1', passphrase: 'kp-1' })
  assert.equal(vault.data.has('h1'), true)
  // Reading hands the value to the caller and keeps nothing behind.
  assert.equal(secrets.memoryCopies(), 0)

  assert.deepEqual(secrets.remember('h1', { password: 'pw-1', passphrase: 'kp-1' }), { password: 'pw-1', passphrase: 'kp-1' })
  assert.equal(secrets.memoryCopies(), 1)
  assert.deepEqual(secrets.remembered('h1'), { password: 'pw-1', passphrase: 'kp-1' })

  // An empty value is not a copy worth keeping.
  assert.equal(secrets.remember('h2', {}), null)
  assert.equal(secrets.memoryCopies(), 1)

  // A new stored value or a deletion makes a held copy stale.
  assert.equal(await secrets.write('h1', { password: 'pw-2' }), true)
  assert.equal(secrets.memoryCopies(), 0)
  secrets.remember('h1', { password: 'pw-2' })
  assert.equal(await secrets.remove('h1'), true)
  assert.equal(secrets.memoryCopies(), 0)
  assert.equal(secrets.remembered('h1'), null)
  assert.deepEqual(await secrets.read('h1'), null)
})

// ---------------------------------------------------------------------------
// (b) disconnect: the copy is gone, the saved credential is not
// ---------------------------------------------------------------------------

test('closing a device drops its copy and keeps the saved credential', async (t) => {
  const { vault, secrets } = makeSecrets()
  await secrets.write('h1', { password: 'pw-1' })
  const pool = makePool(t, secrets)

  // Connecting takes one copy for this device.
  const config = await pool.connectConfig(passwordHost('h1', 'pw-1'))
  assert.equal(config.password, 'pw-1')
  assert.equal(secrets.memoryCopies(), 1)

  // closeHost is the disconnect path: the copy goes, the vault entry stays.
  pool.closeHost('h1')
  assert.equal(secrets.memoryCopies(), 0)
  assert.equal(secrets.remembered('h1'), null)
  assert.deepEqual(await secrets.read('h1'), { password: 'pw-1', passphrase: '' },
    'a disconnect must not delete the stored password')

  // A route connection is keyed `<hostId>#<routeId>`; the copy belongs to the
  // device, so closing one line still means the device holds a copy.
  secrets.remember('h1', { password: 'pw-1' })
  const entry = { client: { end() {}, destroy() {} } }
  assert.equal(pool.secretIdOf('h1#line-2'), 'h1')
  pool.closeEntry(entry, 'h1#line-2')
  assert.equal(secrets.memoryCopies(), 0)

  // A reconnect after the cleanup still works: the record is the source.
  assert.equal((await pool.connectConfig(passwordHost('h1', 'pw-1'))).password, 'pw-1')
  assert.equal(secrets.memoryCopies(), 1)
})

test('a failed handshake and a dropped connection leave no copy behind', async (t) => {
  const { secrets } = makeSecrets()
  const pool = makePool(t, secrets)

  // Pre-seed the copy a previous connection would have left.
  secrets.remember('h1', { password: 'pw-1' })
  assert.equal(secrets.memoryCopies(), 1)

  // A key device whose private key path is a directory: connectConfig rejects
  // before ssh2 ever opens a socket, so this is a pure in-process failure.
  const keyPath = await mkdtemp(join(tmpdir(), 'dsh-ssh-memory-key-'))
  t.after(() => rm(keyPath, { recursive: true, force: true }))
  const host = { id: 'h1', host: 'example.com', port: 22, username: 'root', auth: { kind: 'key', privateKeyPath: keyPath }, hostKeyMode: 'off' }
  await assert.rejects(pool.client(host, { attempts: 1 }))
  assert.equal(secrets.memoryCopies(), 0, 'a failed handshake keeps no copy')

  // A connection that closes on its own (network drop, server restart) never
  // reaches closeHost(); the transport's own close listener must still clear it.
  secrets.remember('h1', { password: 'pw-1' })
  pool.knownHosts = {}
  const pending = pool.client(host, { attempts: 1 })
  pending.catch(() => {})
  await null
  const entry = pool.entries.get('h1')
  assert.ok(entry, 'the handshake registered a pooled entry')
  entry.client.emit('close')
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'remote-connection-closed')
    return true
  })
  assert.equal(secrets.memoryCopies(), 0)
  assert.equal(secrets.remembered('h1'), null)
})

// ---------------------------------------------------------------------------
// (c) two devices do not share copies
// ---------------------------------------------------------------------------

test('devices keep independent copies and dispose clears the rest', async (t) => {
  const { secrets } = makeSecrets()
  const pool = makePool(t, secrets)

  await pool.connectConfig(passwordHost('h1', 'pw-1'))
  await pool.connectConfig(passwordHost('h2', 'pw-2'))
  assert.equal(secrets.memoryCopies(), 2)

  pool.closeHost('h1')
  assert.equal(secrets.memoryCopies(), 1)
  assert.equal(secrets.remembered('h1'), null)
  assert.deepEqual(secrets.remembered('h2'), { password: 'pw-2', passphrase: '' })

  pool.closeHost('h2')
  assert.equal(secrets.memoryCopies(), 0)

  secrets.remember('h1', { password: 'pw-1' })
  secrets.remember('h3', { passphrase: 'kp-3' })
  assert.equal(secrets.memoryCopies(), 2)
  pool.dispose()
  assert.equal(secrets.memoryCopies(), 0, 'dispose hands every copy back')
  assert.equal(secrets.remembered('h3'), null)
})

// ---------------------------------------------------------------------------
// (d) health reports the count, never the credential
// ---------------------------------------------------------------------------

test('the health report counts memory copies without leaking the credential', async () => {
  const { secrets } = makeSecrets()
  const status = { enabled: true, backend: 'libsecret', keychain: 1, plaintext: 0, migrated: 1 }
  const store = {
    hosts: [{ id: 'h1', name: 'dev-1' }],
    workspaces: [],
    secretStore: secrets,
    secretStatusAsync: async () => ({ ...status })
  }

  let report = await buildHealth({ store })
  let row = check(report, 'secrets')
  assert.equal(row.state, 'ok')
  assert.equal(row.memoryCopies, 0)
  assert.equal(row.backend, 'libsecret')

  secrets.remember('h1', { password: 'hunter2' })
  report = await buildHealth({ store })
  row = check(report, 'secrets')
  assert.equal(row.memoryCopies, 1)
  assert.match(row.detail, /内存/u)
  assert.ok(!JSON.stringify(report).includes('hunter2'), 'the report never carries the secret')
  assert.ok(!JSON.stringify(report).includes('pw-1'), 'the report never carries the secret')

  secrets.forgetAll()
  report = await buildHealth({ store })
  assert.equal(check(report, 'secrets').memoryCopies, 0)

  // When the store's own status already answers, that answer wins.
  secrets.remember('h1', { password: 'hunter2' })
  const withStatus = {
    ...store,
    secretStatusAsync: async () => ({ ...status, memoryCopies: 0 })
  }
  report = await buildHealth({ store: withStatus })
  assert.equal(check(report, 'secrets').memoryCopies, 0)

  // A store without any secret store configured reports zero rather than omitting
  // the field: the self-check always has an answer.
  const bare = {
    hosts: [],
    workspaces: [],
    secretStatusAsync: async () => ({ ...status, keychain: 0 })
  }
  report = await buildHealth({ store: bare })
  assert.equal(check(report, 'secrets').memoryCopies, 0)
})