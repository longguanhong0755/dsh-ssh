// 0.6.0 W1 / B-33: ssh-agent authentication.
//
// Guards the whole chain for `auth.kind === 'agent'`: the store keeps the kind
// without inventing a credential, the transport hands SSH_AUTH_SOCK to ssh2,
// a missing socket fails with a coded, non-retryable error instead of silently
// degrading, and the password/key paths keep their old behaviour.

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SSHPool } from '../lib/ssh.js'
import { RemoteStore } from '../lib/store.js'
import { ERROR_CATALOG, actionForCode, classifyMessage, stageForCode } from '../lib/errors.js'

async function makeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-agent-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'ssh-remote'), { recursive: true })
  return home
}

function makePool(tag) {
  return new SSHPool({
    knownHostsPath: join(tmpdir(), `dsh-ssh-agent-${tag}-${process.pid}.json`),
    saveKnownHosts: async () => {},
    log: () => {}
  })
}

function sshHost(auth) {
  return { id: 'h1', host: 'example.com', port: 22, username: 'root', auth, hostKeyMode: 'off' }
}

/** Run `fn` with SSH_AUTH_SOCK set to `value` (undefined removes it). */
async function withAgentSock(value, fn) {
  const saved = process.env.SSH_AUTH_SOCK
  if (value === undefined) delete process.env.SSH_AUTH_SOCK
  else process.env.SSH_AUTH_SOCK = value
  try {
    return await fn()
  } finally {
    if (saved === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = saved
  }
}

function fakeSecretStore() {
  const writes = new Map()
  const removed = []
  return {
    backend: async () => 'fake-backend',
    write: async (id, value) => {
      writes.set(id, value)
      return true
    },
    read: async (id) => writes.get(id) || null,
    readMany: async (ids) => new Map(ids.filter((id) => writes.has(id)).map((id) => [id, writes.get(id)])),
    remove: async (id) => {
      removed.push(id)
      writes.delete(id)
      return true
    },
    _writes: writes,
    _removed: removed
  }
}

test('the store keeps auth.kind=agent through upsert and reload, storing no secret', async (t) => {
  const home = await makeHome(t)
  const store = new RemoteStore({ dshHome: home, secrets: false })
  await store.load()

  const saved = await store.upsertHost({
    host: 'example.com',
    username: 'root',
    name: 'agent host',
    auth: { kind: 'agent' }
  })
  assert.equal(saved.auth.kind, 'agent')
  assert.deepEqual(saved.auth, { kind: 'agent' })

  // hasSecret judgement: an agent device owns no keychain entry and no plaintext.
  const status = store.secretStatus()
  assert.equal(status.keychain, 0)
  assert.equal(status.plaintext, 0)

  const reopened = new RemoteStore({ dshHome: home, secrets: false })
  await reopened.load()
  assert.deepEqual(reopened.host(saved.id).auth, { kind: 'agent' })
})

test('switching a password device to agent clears the stored secret', async (t) => {
  const home = await makeHome(t)
  const secrets = fakeSecretStore()
  const store = new RemoteStore({ dshHome: home, secrets })
  await store.load()

  const pw = await store.upsertHost({
    host: 'example.com',
    username: 'root',
    name: 'box',
    auth: { kind: 'password', password: 'p@ss' }
  })
  assert.equal(pw.auth.secretBackend, 'fake-backend')
  assert.ok(secrets._writes.has(pw.id))

  const agent = await store.upsertHost({
    id: pw.id,
    host: 'example.com',
    username: 'root',
    name: 'box',
    auth: { kind: 'agent' }
  })
  assert.deepEqual(agent.auth, { kind: 'agent' })
  assert.ok(secrets._removed.includes(pw.id), 'the old password entry is removed from the OS store')

  const status = store.secretStatus()
  assert.equal(status.keychain, 0)
  assert.equal(status.plaintext, 0)

  const onDisk = store.stateForDisk().hosts.find((host) => host.id === pw.id)
  assert.deepEqual(onDisk.auth, { kind: 'agent' })
})

test('agent auth hands SSH_AUTH_SOCK to ssh2', async (t) => {
  const pool = makePool('cfg')
  try {
    const config = await withAgentSock('/tmp/dsh-agent.sock', () => pool.connectConfig(sshHost({ kind: 'agent' })))
    assert.equal(config.agent, '/tmp/dsh-agent.sock')
    assert.equal(config.password, undefined)
    assert.equal(config.privateKey, undefined)
    assert.equal(config.passphrase, undefined)
    assert.equal(config.tryKeyboard, false)
  } finally {
    pool.dispose()
  }
})

test('agent auth without SSH_AUTH_SOCK fails coded and never degrades', async (t) => {
  const pool = makePool('missing')
  try {
    await withAgentSock(undefined, async () => {
      await assert.rejects(pool.connectConfig(sshHost({ kind: 'agent' })), (error) => {
        assert.equal(error.code, 'ssh-agent-unavailable')
        assert.equal(error.retryable, false)
        return true
      })
    })

    const entry = ERROR_CATALOG['ssh-agent-unavailable']
    assert.ok(entry, 'the catalog carries ssh-agent-unavailable')
    assert.equal(entry.retryable, false)
    assert.match(entry.hint, /ssh-agent/u)
    assert.match(entry.hintEn, /ssh-agent/u)
    assert.equal(classifyMessage('SSH_AUTH_SOCK is not set'), 'ssh-agent-unavailable')
    assert.equal(stageForCode('ssh-agent-unavailable'), 'ssh/auth')
    assert.equal(actionForCode('ssh-agent-unavailable'), 'edit-credentials')
  } finally {
    pool.dispose()
  }
})

test('password and key auth keep their existing connect config', async (t) => {
  const pool = makePool('legacy')
  try {
    // A stray agent socket must not hijack a password login.
    await withAgentSock('/tmp/should-be-ignored.sock', async () => {
      const pw = await pool.connectConfig(sshHost({ kind: 'password', password: 'secret' }))
      assert.equal(pw.password, 'secret')
      assert.equal(pw.agent, undefined)
      assert.equal(pw.tryKeyboard, true)
    })

    const dir = await mkdtemp(join(tmpdir(), 'dsh-ssh-key-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const keyPath = join(dir, 'id_test')
    await writeFile(keyPath, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n')
    await withAgentSock(undefined, async () => {
      const key = await pool.connectConfig(sshHost({ kind: 'key', privateKeyPath: keyPath, passphrase: 'pp' }))
      assert.ok(Buffer.isBuffer(key.privateKey))
      assert.equal(key.password, undefined)
      assert.equal(key.agent, undefined)
      assert.equal(key.passphrase, 'pp')
    })

    // Untyped legacy hosts still get the implicit agent fallback they relied on.
    await withAgentSock('/tmp/legacy.sock', async () => {
      const legacy = await pool.connectConfig(sshHost({}))
      assert.equal(legacy.agent, '/tmp/legacy.sock')
    })
  } finally {
    pool.dispose()
  }
})
