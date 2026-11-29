// W12-1: old ssh2 events must not evict a newer connection or its credential.
import assert from 'node:assert/strict'
import test from 'node:test'
import { SSHPool } from '../lib/ssh.js'

const host = {
  id: 'stale-device', host: 'example.invalid', port: 22, username: 'tester',
  auth: { kind: 'password', password: 'test-only-password' }, hostKeyMode: 'off'
}

function fixture(t) {
  const copies = new Map()
  const calls = { remember: 0, forget: 0 }
  const pool = new SSHPool({
    knownHostsPath: 'unused-known-hosts.json', saveKnownHosts: async () => {},
    secrets: {
      remember(id, auth) { calls.remember++; copies.set(id, auth) },
      forget(id) { calls.forget++; copies.delete(id) },
      forgetAll() { copies.clear() }
    }
  })
  pool.knownHosts = {}
  t.after(() => pool.dispose())
  return { pool, copies, calls }
}

function start(pool, target = host) {
  const promise = pool.connectOnce(target, target.id, `${target.username}@${target.host}:${target.port}`, { timeoutMs: 5000 })
  promise.catch(() => {})
  const entry = pool.entries.get(target.id)
  assert.ok(entry)
  // Replace ssh2 transport methods before the connectConfig microtask runs.
  entry.client.connect = () => {}
  entry.client.end = () => {}
  entry.client.destroy = () => {}
  entry.client._sock = { destroyed: false, readable: true, writable: true }
  return { promise, entry }
}

async function ready(attempt) {
  await Promise.resolve()
  await Promise.resolve()
  attempt.entry.client.emit('ready')
  assert.equal(await attempt.promise, attempt.entry.client)
}

test('old ready client error and close do not evict a newer ready client or its one credential copy', async (t) => {
  const { pool, copies, calls } = fixture(t)
  const old = start(pool)
  await ready(old)
  old.entry.client._sock.destroyed = true
  const current = start(pool)
  await ready(current)
  assert.equal(copies.size, 1)
  const before = calls.forget

  old.entry.client.emit('error', new Error('late old socket error'))
  old.entry.client.emit('close')
  assert.equal(pool.entries.get(host.id), current.entry)
  assert.equal(copies.size, 1)
  assert.equal(calls.forget, before)
  assert.equal(await pool.client(host, { attempts: 1 }), current.entry.client,
    'another tab must share the live replacement instead of opening a third client')
  assert.equal(calls.remember, 2)

  current.entry.client.emit('close')
  assert.equal(pool.entries.has(host.id), false)
  assert.equal(copies.size, 0, 'the actual owner still cleans up on disconnect')
})

test('late failed handshake cannot forget replacement credentials or discard its pending known-host key', async (t) => {
  const { pool, copies, calls } = fixture(t)
  let rejectOld
  let attemptNumber = 0
  pool.connectConfig = async (target) => {
    attemptNumber++
    if (attemptNumber === 1) await new Promise((_, reject) => { rejectOld = reject })
    pool.rememberSecret(target.id, { password: target.auth.password })
    return { host: target.host, username: target.username }
  }
  const old = start(pool)
  await Promise.resolve()
  assert.equal(typeof rejectOld, 'function')
  // Simulate closing the old attempt before its async config read finishes.
  pool.entries.delete(host.id)
  const current = start(pool)
  await ready(current)
  const pending = { algo: '', fingerprint: 'SHA256:current' }
  pool.knownHosts['example.invalid:22'] = pending
  pool.pendingKnownHosts.set('example.invalid:22', pending)
  const before = calls.forget

  rejectOld(new Error('old config read failed'))
  await assert.rejects(old.promise)
  assert.equal(pool.entries.get(host.id), current.entry)
  assert.equal(copies.size, 1)
  assert.equal(calls.forget, before)
  assert.equal(pool.pendingKnownHosts.get('example.invalid:22'), pending)
  assert.equal(pool.knownHosts['example.invalid:22'], pending)
})

test('current handshake error discards newly accepted pending host key and credential', async (t) => {
  const { pool, copies } = fixture(t)
  const target = { ...host, hostKeyMode: 'accept-new' }
  const pending = start(pool, target)
  pending.entry.client.connect = (config) => {
    assert.equal(config.hostVerifier('SHA256:new-host-key'), true)
  }
  await Promise.resolve()
  await Promise.resolve()
  const knownHostKey = 'example.invalid:22'
  assert.equal(copies.size, 1)
  assert.equal(pool.pendingKnownHosts.get(knownHostKey), pool.knownHosts[knownHostKey])
  assert.equal(pool.knownHosts[knownHostKey].algo, '')

  pending.entry.client.emit('error', new Error('handshake failed after hostVerifier'))
  await assert.rejects(pending.promise)
  assert.equal(pool.entries.has(target.id), false)
  assert.equal(copies.size, 0)
  assert.equal(pool.pendingKnownHosts.has(knownHostKey), false)
  assert.equal(Object.hasOwn(pool.knownHosts, knownHostKey), false)
})

test('ready client error retires only its current entry and credential without a close event', async (t) => {
  const { pool, copies } = fixture(t)
  const current = start(pool)
  await ready(current)
  assert.equal(copies.size, 1)

  current.entry.client.emit('error', new Error('ready socket error'))
  assert.equal(pool.entries.has(host.id), false)
  assert.equal(copies.size, 0)
})

test('a non-timeout pending handshake error force-destroys the client exactly once', async (t) => {
  // `end()` is a graceful disconnect: it waits for the peer. A handshake that
  // failed on a half-open tunnel never hears back, so the client can outlive the
  // failure it already reported. The cleanup that must not depend on the peer is
  // a single forced destroy.
  const { pool } = fixture(t)
  const pending = start(pool)
  let destroyed = 0
  pending.entry.client.destroy = () => { destroyed++ }
  await Promise.resolve()
  await Promise.resolve()
  pending.entry.client.emit('error', new Error('handshake failed'))
  await assert.rejects(pending.promise)
  assert.equal(destroyed, 1, 'a failed handshake must force-destroy its client exactly once')
})

test('current handshake close rejects pending callers and clears its credential', async (t) => {
  const { pool, copies } = fixture(t)
  const pending = start(pool)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(copies.size, 1)
  const otherTab = pool.connectOnce(host, host.id, 'tester@example.invalid:22')
  pending.entry.client.emit('close')
  await assert.rejects(pending.promise, (error) => error.code === 'remote-connection-closed')
  await assert.rejects(otherTab, (error) => error.code === 'remote-connection-closed')
  assert.equal(pool.entries.has(host.id), false)
  assert.equal(copies.size, 0)
})
