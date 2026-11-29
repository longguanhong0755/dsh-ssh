import test from 'node:test'
import assert from 'node:assert/strict'
import { ERROR_CATALOG, classifyMessage, describeError, enrichFailure, stageForCode } from '../lib/errors.js'

test('every catalog entry carries a next step in both languages', () => {
  for (const [code, entry] of Object.entries(ERROR_CATALOG)) {
    assert.ok(entry.hint, `${code} has no hint`)
    assert.ok(entry.hintEn, `${code} has no English hint`)
    assert.equal(typeof entry.retryable, 'boolean', `${code} has no retryable flag`)
  }
})

test('a thrown code keeps its message and gains the hint', () => {
  const error = Object.assign(new Error('认证失败'), { code: 'remote-authentication-failed' })
  const described = describeError(error)
  assert.equal(described.message, '认证失败')
  assert.equal(described.retryable, false)
  assert.match(described.hint, /私钥|密码/u)
})

test('an uncoded failure is classified by its message', () => {
  assert.equal(classifyMessage('npm ERR! network timeout'), 'runtime-install-failed')
  assert.equal(classifyMessage('EACCES: permission denied'), 'runtime-permission')
  assert.equal(classifyMessage('connect ETIMEDOUT 10.0.0.1:22'), 'remote-connection-timeout')
  assert.equal(classifyMessage('something odd happened'), '')
})

test('an invalid runtime version is request validation, not an npm install failure', () => {
  assert.equal(classifyMessage('dsh 版本格式无效'), 'runtime-version-invalid')
  const entry = ERROR_CATALOG['runtime-version-invalid']
  assert.equal(entry.retryable, false, 'resending the same malformed version cannot help')
  assert.match(entry.hint, /版本号/u)
  assert.match(entry.hintEn, /version/u)
  assert.equal(stageForCode('runtime-version-invalid'), '', 'request validation names no connection stage')
  // The npm path keeps its own code and registry/disk hint; the narrow rule
  // above must not steal npm failures.
  assert.equal(classifyMessage('npm ERR! network timeout'), 'runtime-install-failed')
  assert.equal(ERROR_CATALOG['runtime-install-failed'].retryable, true)
  assert.match(ERROR_CATALOG['runtime-install-failed'].hint, /npm/u)
})

test('enrichFailure adds code and hint to a plain failed payload', () => {
  const payload = enrichFailure({ ok: false, error: 'ENOSPC: no space left on device' })
  assert.equal(payload.code, 'runtime-disk-low')
  assert.match(payload.hint, /300 MB/u)
  assert.equal(payload.retryable, true)
  // Success payloads are untouched.
  const ok = { ok: true, hosts: [] }
  assert.equal(enrichFailure(ok), ok)
  assert.equal(ok.code, undefined)
})

test('an explicit code is never overwritten and unknown failures stay bare', () => {
  const explicit = enrichFailure({ ok: false, error: 'x', code: 'runtime-port-in-use' })
  assert.equal(explicit.code, 'runtime-port-in-use')
  assert.match(explicit.hint, /端口/u)
  const unknown = enrichFailure({ ok: false, error: 'weird' })
  assert.equal(unknown.code, undefined)
  assert.equal(unknown.hint, undefined)
})

test('a vanished known-hosts record carries its own actionable code', () => {
  const entry = ERROR_CATALOG['known-host-not-found']
  assert.ok(entry, 'known-host-not-found is in the catalog')
  assert.equal(entry.retryable, false)
  assert.match(entry.hint, /刷新/u)
  assert.match(entry.hintEn, /Refresh/u)
  // The route answers 404 with this explicit code; the hint must follow it.
  const payload = enrichFailure({
    ok: false,
    error: '没有找到这条已知主机记录（git.example.com:22）',
    code: 'known-host-not-found'
  })
  assert.equal(payload.code, 'known-host-not-found')
  assert.equal(payload.hint, entry.hint)
  assert.equal(payload.retryable, false)
})

test('known-hosts "no record" text is classified without stealing host-key mismatches', () => {
  assert.equal(classifyMessage('没有找到这条已知主机记录（git.example.com:22）'), 'known-host-not-found')
  assert.equal(classifyMessage('no known host entry for git.example.com:22'), 'known-host-not-found')
  assert.equal(classifyMessage('known_hosts: key not found'), 'known-host-not-found')
  assert.equal(classifyMessage('unknown host key for git.example.com:22'), 'known-host-not-found')
  // A changed/mismatched key keeps its own code from normalizeSshError; the
  // new fallback must not claim those messages.
  assert.equal(classifyMessage('host key changed for git.example.com:22: expected sha256:a, got sha256:b'), '')
  assert.equal(classifyMessage('SSH 主机密钥校验失败（git.example.com:22）：Host key verification failed'), '')
})

test('install-lock failures carry typed codes with actionable, non-retry hints', () => {
  const cases = [
    ['source-server-lock-recovery-required', /确认.*安装进程/u, /[Cc]onfirm.*install process/u],
    ['source-server-lock-operation-failed', /创建|删除|权限/u, /creat|remov|permission/iu],
    ['source-server-lock-release-failed', /释放/u, /releas/iu]
  ]
  for (const [code, zh, en] of cases) {
    const entry = ERROR_CATALOG[code]
    assert.ok(entry, `${code} is in the catalog`)
    assert.equal(entry.retryable, false, `${code} must not offer a blind retry`)
    assert.match(entry.hint, zh)
    assert.match(entry.hintEn, en)
    assert.equal(stageForCode(code), 'remote/deploy', `${code} belongs to the remote deploy stage`)
  }
  // Recovery is a manual check, not a retry loop: say so before anything else.
  assert.match(ERROR_CATALOG['source-server-lock-recovery-required'].hint, /先确认远端没有安装进程/u)
  // Release failure must not read like the install itself failed.
  assert.doesNotMatch(ERROR_CATALOG['source-server-lock-release-failed'].hint, /安装失败|安装未完成/u)
})

test('install-lock messages classify into their own codes', () => {
  const samples = [
    ['远端安装锁信息缺失或损坏，不能自动接管。请先确认远端没有安装进程，再人工检查。', 'source-server-lock-recovery-required'],
    ['旧的远端安装锁没有所有者标识，不能自动接管，需要人工检查。', 'source-server-lock-recovery-required'],
    ['安装锁保护目录持续繁忙，等待超时。', 'source-server-lock-recovery-required'],
    ['install lock is malformed and needs manual recovery', 'source-server-lock-recovery-required'],
    ['无法在 /home/u/.dsh-remote/runtime 创建安装锁，请检查远程目录权限', 'source-server-lock-operation-failed'],
    ['无法获取远程安装锁：主机没有返回有效锁状态', 'source-server-lock-operation-failed'],
    ['install lock directory could not be removed', 'source-server-lock-operation-failed'],
    ['dsh 已安装，但安装锁释放未确认，请确认没有安装进程后手动检查。', 'source-server-lock-release-failed'],
    ['install completed but the install lock release failed', 'source-server-lock-release-failed']
  ]
  for (const [message, code] of samples) assert.equal(classifyMessage(message), code, message)
  // A credible live owner keeps the existing in-progress code and its retry.
  assert.equal(ERROR_CATALOG['source-server-update-in-progress'].retryable, true)
})

test('typed install-lock failures gain their catalog hint, stage and retryable', () => {
  const payload = enrichFailure({ ok: false, error: '安装锁状态无法确认', code: 'source-server-lock-recovery-required' })
  assert.equal(payload.code, 'source-server-lock-recovery-required')
  assert.equal(payload.hint, ERROR_CATALOG['source-server-lock-recovery-required'].hint)
  assert.equal(payload.hintEn, ERROR_CATALOG['source-server-lock-recovery-required'].hintEn)
  assert.equal(payload.retryable, false)
  assert.equal(payload.stage, 'remote/deploy')
})

// The release step is the one that sighs instead of failing: it says the state
// could not be confirmed or verified. Those messages must still read as release,
// not as a lock that could not be created or read.
test('install-lock release phrasing that hedges still reads as release', () => {
  const samples = [
    ['install lock release could not be confirmed', 'source-server-lock-release-failed'],
    ['install lock release could not be verified', 'source-server-lock-release-failed'],
    ['install lock could not be released', 'source-server-lock-release-failed'],
    ['无法确认远端安装锁释放状态', 'source-server-lock-release-failed'],
    ['无法释放安装锁', 'source-server-lock-release-failed'],
    ['install lock release did not complete', 'source-server-lock-release-failed'],
    ['cannot confirm the install lock was released', 'source-server-lock-release-failed']
  ]
  for (const [message, code] of samples) assert.equal(classifyMessage(message), code, message)
})

// An install lock is a specific thing. "lock" on its own is not a word we own:
// unlock, flock, lockfile, package-lock, clock and deadlock all contain it and
// none of them is our lock.
test('ordinary locks are never read as install locks', () => {
  const samples = [
    'unlock failed',
    'flock failed',
    'lockfile parse failed',
    'failed to read package-lock.json',
    'clock skew detected, sync failed',
    'deadlock detected, operation failed'
  ]
  for (const message of samples) assert.equal(classifyMessage(message), '', message)

  // These name another lock or another problem entirely. They may keep whatever
  // generic verdict fits (npm, dpkg, disk, permission), but they must not claim an
  // install-lock code, because the fix is not our lock.
  for (const message of [
    'unable to acquire lock on /var/lib/dpkg/lock',
    'npm ERR! code ELOCKVERIFY package-lock.json',
    'Could not write lock state: No space left on device',
    'permission denied while reading the lock file'
  ]) {
    assert.doesNotMatch(classifyMessage(message), /^source-server-lock-/u, message)
  }
})

// A hint is the most likely thing a user pastes back into a report, so each one
// has to classify as its own code rather than a neighbour or a generic code.
test('each install-lock catalog hint classifies to its own code', () => {
  for (const code of [
    'source-server-lock-recovery-required',
    'source-server-lock-operation-failed',
    'source-server-lock-release-failed'
  ]) {
    const entry = ERROR_CATALOG[code]
    assert.equal(classifyMessage(entry.hint), code, `${code} zh hint`)
    assert.equal(classifyMessage(entry.hintEn), code, `${code} en hint`)
  }
})

// A package manager keeps its own lock directories ("/run/lock", "/var/lib/rpm",
// "/var/lib/apt/lists/lock"). Those messages mention a "lock directory" but not
// our install lock, so they must keep their generic verdict instead of pointing
// the user at the remote install lock.
test('a package manager lock directory is not our install lock', () => {
  for (const message of [
    'dpkg frontend lock directory is missing',
    'Failed to create lock directory /run/lock',
    'rpm: cannot create lock directory /var/lib/rpm',
    'apt: unable to remove lock directory /var/lib/apt/lists/lock'
  ]) {
    assert.doesNotMatch(classifyMessage(message), /^source-server-lock-/u, message)
  }
})

// The runtime recovers by asking the user to check the lock by hand. Its own
// wording confirms the state *before* it names the lock, so the fallback must
// read that order as recovery rather than as a failed create/remove.
test('the runtime recovery wording reads as recovery, not an operation failure', () => {
  for (const message of [
    '无法确认 buildhost 的安装锁状态，请检查远端安装锁与保护目录',
    'install lock state cannot be confirmed, inspect the lock directory on the host by hand'
  ]) {
    assert.equal(classifyMessage(message), 'source-server-lock-recovery-required', message)
  }
  // A release that was not confirmed still belongs to release, not recovery:
  // the install is done and the only open question is the lock cleanup.
  for (const message of [
    '远端服务已安装，但 buildhost 的安装锁释放未确认',
    'install completed, but the release of the install lock was not confirmed'
  ]) {
    assert.equal(classifyMessage(message), 'source-server-lock-release-failed', message)
  }
})

// The verb may precede the lock ("release of the install lock failed") or read
// as "failed to release the install lock"; both are release failures and must
// not fall through to the generic create/remove rule.
test('release wording keeps both word orders as release failures', () => {
  for (const message of [
    'release of the install lock failed',
    'failed to release the install lock',
    'release of the 安装锁 failed'
  ]) {
    assert.equal(classifyMessage(message), 'source-server-lock-release-failed', message)
  }
})