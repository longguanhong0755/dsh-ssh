import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteManager } from '../lib/remote.js'

const HOST = { id: 'race-host', name: 'race-host', host: '192.0.2.1' }
const ROOT = '/home/u/.dsh-remote/runtime'
const result = (stdout = '') => ({ stdout, stderr: '', code: 0 })

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function manager(pool) {
  return new RemoteManager({ dshHome: '/tmp/dsh-e2e', pool, store: {} })
}

// This suite is a fake remote-filesystem state model; it does not validate real POSIX mkdir semantics.
// Stateful remote filesystem with an explicit pause after guard acquisition.
function statefulPool(initialHolder = { token: 'legacy-owner', started: 1, version: 'old', heartbeat: 1 }, { pauseFirst = false } = {}) {
  const state = { holder: initialHolder ? { ...initialHolder } : null, guardHeld: false, activeOwners: initialHolder?.token ? 1 : 0, maxLockOwners: initialHolder?.token ? 1 : 0, staleRemovals: 0 }
  const calls = []
  const firstGuarded = deferred()
  const continueFirst = deferred()
  let firstAcquire = true
  return {
    calls,
    state,
    firstGuarded,
    continueFirst,
    async exec(_host, command) {
      calls.push(command)
      if (command.includes('@@RELEASED@@')) {
        const token = (command.match(/if \[ "\$owner" = '([^']+)' \]/u) || [])[1]
        assert.ok(token, 'release checks a persisted owner token')
        if (state.guardHeld) return result('@@GUARD-BUSY@@\n')
        state.guardHeld = true
        if (state.holder?.token === token) {
          state.holder = null
          state.activeOwners = 0
        }
        state.guardHeld = false
        return result('@@RELEASED@@\n')
      }
      assert.match(command, /install\.lock\.guard/u)
      if (state.guardHeld) return result('@@GUARD-BUSY@@\n')
      state.guardHeld = true
      if (pauseFirst && firstAcquire) {
        firstAcquire = false
        firstGuarded.resolve()
        await continueFirst.promise
      }
      if (!state.holder || (state.holder.token && state.holder.heartbeat <= 1)) {
        if (state.holder) {
          state.staleRemovals += 1
          state.activeOwners = 0
        }
        const newOwner = (command.match(/cleanup_owner" = '([^']+)'/u) || [])[1]
        assert.ok(command.includes(`'${newOwner}' > "$lock/holder"`), 'the exact generated owner token is written into holder')
        state.holder = { token: newOwner, started: 9999999999, version: 'replacement', heartbeat: 9999999999 }
        state.activeOwners = 1
        state.maxLockOwners = Math.max(state.maxLockOwners, state.activeOwners)
        state.guardHeld = false
        return result('@@ACQUIRED@@\n')
      }
      const held = state.holder
      const status = held.token ? '@@LOCK-HELD@@' : '@@LOCK-LEGACY@@'
      const output = `started=${held.started}\nversion=${held.version}\n${held.token ? `owner=${held.token}\n` : ''}age=${held.heartbeat <= 1 ? 4000 : 1}\n${status}\n`
      state.guardHeld = false
      return result(output)
    }
  }
}

test('fake state model: contender during guarded stale takeover is refused and takeover stays exclusive', async () => {
  const pool = statefulPool({ token: 'old-owner', started: 1, version: 'old', heartbeat: 1 }, { pauseFirst: true })
  const remote = manager(pool)
  const firstPromise = remote.acquireInstallLock(HOST, ROOT, 'one')
  await pool.firstGuarded.promise
  assert.equal(pool.state.guardHeld, true, 'first contender is paused after acquiring the guard')
  await assert.rejects(remote.acquireInstallLock(HOST, ROOT, 'two'), (error) => {
    assert.equal(error.code, 'source-server-lock-recovery-required')
    assert.match(error.reason, /等待.*超时/u)
    return true
  })
  pool.continueFirst.resolve()
  const first = await firstPromise
  assert.match(pool.state.holder?.token || '', /^[0-9a-f-]{36}$/u)
  assert.notEqual(pool.state.holder?.token, 'old-owner')
  assert.equal(pool.state.maxLockOwners, 1, 'the state machine records at most one current lock owner')
  assert.equal(pool.state.staleRemovals, 1)
  assert.equal(pool.state.guardHeld, false)
  await first.release()
  assert.equal(pool.state.activeOwners, 0)
})

test('fake state model: former owner release preserves a replacement owner', async () => {
  const pool = statefulPool(null)
  const lock = await manager(pool).acquireInstallLock(HOST, ROOT, 'a')
  const original = pool.state.holder.token
  pool.state.holder = { token: 'owner-b', started: 9999999999, version: 'b', heartbeat: 9999999999 }
  await lock.release()
  assert.equal(pool.state.holder?.token, 'owner-b', 'former owner release cannot delete replacement')
  assert.equal(pool.state.guardHeld, false)
  assert.notEqual(original, pool.state.holder.token)
})
