import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SSHPool } from '../lib/ssh.js'

// hostVerifier fires during key exchange, before ssh2 emits `handshake` with
// the negotiated `serverHostKey`. A first-seen key is therefore parked with an
// empty algorithm and only finalized (and saved) when that event arrives; the
// old code wrote a hardcoded 'ssh-ed25519' and mislabelled every other host.

function poolWith(knownHosts = {}) {
  const saved = []
  const pool = new SSHPool({
    knownHostsPath: join(tmpdir(), 'dsh-ssh-remote-test', 'known_hosts.json'),
    saveKnownHosts: async (data) => { saved.push(JSON.parse(JSON.stringify(data))) }
  })
  pool.knownHosts = knownHosts
  return { pool, saved }
}

test('a first-seen key is saved with the algorithm the handshake negotiated', () => {
  const { pool, saved } = poolWith()
  const key = 'git.example.com:2222'
  const verify = pool.hostVerifier({ host: 'git.example.com', port: 2222, hostKeyMode: 'accept-new' })
  assert.equal(verify('SHA256:abc'), true)
  assert.equal(pool.knownHosts[key].fingerprint, 'SHA256:abc')
  assert.equal(pool.knownHosts[key].algo, '')
  assert.equal(saved.length, 0, 'nothing is persisted before the algorithm is known')

  assert.equal(pool.finalizeKnownHost(key, 'ecdsa-sha2-nistp256'), true)
  assert.equal(pool.knownHosts[key].algo, 'ecdsa-sha2-nistp256')
  assert.deepEqual(Object.keys(saved[0]), [key])
  assert.deepEqual(saved[0][key], {
    algo: 'ecdsa-sha2-nistp256',
    fingerprint: 'SHA256:abc',
    firstSeen: pool.knownHosts[key].firstSeen,
    lastSeen: pool.knownHosts[key].lastSeen
  })
  // A second handshake (rekey) must not rewrite the learned algorithm.
  assert.equal(pool.finalizeKnownHost(key, 'ssh-rsa'), false)
  assert.equal(pool.knownHosts[key].algo, 'ecdsa-sha2-nistp256')
  assert.equal(saved.length, 1)
})

test('a handshake that never completes drops the parked key instead of saving it', () => {
  const { pool, saved } = poolWith()
  const key = 'flaky.example.com:22'
  const verify = pool.hostVerifier({ host: 'flaky.example.com', port: 22, hostKeyMode: 'accept-new' })
  assert.equal(verify('SHA256:flaky'), true)
  pool.discardPendingKnownHost(key)
  assert.equal(pool.knownHosts[key], undefined)
  assert.equal(saved.length, 0)
})

test('records learned before the fix keep their stored algorithm verbatim', () => {
  const old = {
    algo: 'ssh-ed25519',
    fingerprint: 'SHA256:old',
    firstSeen: '2026-01-01T00:00:00.000Z',
    lastSeen: '2026-01-01T00:00:00.000Z'
  }
  const { pool, saved } = poolWith({ 'old.example.com:22': { ...old } })
  const key = 'old.example.com:22'
  const verify = pool.hostVerifier({ host: 'old.example.com', port: 22, hostKeyMode: 'verify' })
  assert.equal(verify('SHA256:old'), true)
  assert.equal(pool.finalizeKnownHost(key, 'rsa-sha2-512'), false, 'no pending record, no rewrite')
  assert.equal(pool.knownHosts[key].algo, 'ssh-ed25519')
  assert.equal(saved.length, 1, 'a trusted old key still refreshes lastSeen')
  assert.equal(saved[0][key].algo, 'ssh-ed25519')
})

test('the handshake event connectOnce listens to finalizes a parked record', () => {
  const { pool, saved } = poolWith()
  const key = 'win.example.com:22'
  pool.hostVerifier({ host: 'win.example.com', port: 22, hostKeyMode: 'accept-new' })('SHA256:win')
  const client = new EventEmitter()
  pool.watchHandshake(client, key)
  // A payload without an algorithm must not finalize an empty record.
  client.emit('handshake', { kex: 'curve25519-sha256' })
  assert.equal(pool.knownHosts[key].algo, '')
  assert.equal(saved.length, 0)
  client.emit('handshake', { kex: 'curve25519-sha256', serverHostKey: 'rsa-sha2-512' })
  assert.equal(pool.knownHosts[key].algo, 'ssh-rsa', 'the dialog shows key types, not the RSA signature algorithm')
  assert.deepEqual(Object.keys(saved[0]), [key])
})

test('RSA signature algorithms are stored as ssh-rsa while other algorithms stay verbatim', () => {
  const { pool } = poolWith()
  const cases = [
    ['rsa512.example.com:22', 'rsa-sha2-512', 'ssh-rsa'],
    ['rsa256.example.com:22', 'rsa-sha2-256', 'ssh-rsa'],
    ['ed25519.example.com:22', 'ssh-ed25519', 'ssh-ed25519'],
    ['ecdsa.example.com:22', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp256'],
    ['sk.example.com:22', 'sk-ssh-ed25519@openssh.com', 'sk-ssh-ed25519@openssh.com']
  ]
  for (const [key, negotiated, expected] of cases) {
    const [host, port] = key.split(':')
    pool.hostVerifier({ host, port: Number(port), hostKeyMode: 'accept-new' })(`SHA256:${key}`)
    assert.equal(pool.finalizeKnownHost(key, negotiated), true)
    assert.equal(pool.knownHosts[key].algo, expected)
    assert.equal(pool.knownHosts[key].fingerprint, `SHA256:${key}`, 'fingerprint format is untouched')
  }
  // Old records are never re-mapped: finalize only touches a pending record.
  pool.knownHosts['old-rsa.example.com:22'] = {
    algo: 'rsa-sha2-512',
    fingerprint: 'SHA256:old-rsa',
    firstSeen: '2026-01-01T00:00:00.000Z',
    lastSeen: '2026-01-01T00:00:00.000Z'
  }
  assert.equal(pool.finalizeKnownHost('old-rsa.example.com:22', 'rsa-sha2-512'), false)
  assert.equal(pool.knownHosts['old-rsa.example.com:22'].algo, 'rsa-sha2-512')
})