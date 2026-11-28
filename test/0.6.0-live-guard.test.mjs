// Offline tests for the real-host safety shell (`scripts/realhost-guard.mjs`).
//
// These tests never open a connection: everything is a pure function or a
// temporary directory. The one subprocess case runs `e2e-live.mjs --dry-run`,
// which by design prints a plan and exits without touching the network.
//
// The incident these guard against: `exec 7>/etc/passwd` truncated a live host's
// `/etc/passwd` during an earlier isolation probe. The blacklist below is the
// direct regression cover for that class.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertLiveCommand,
  assertLocalIdentityIsolated,
  assertRealhostAllowed,
  assertRealhostPrerequisites,
  assertTargetAllowed,
  checkRemoteWrite,
  createRunTag,
  deriveRemoteHome,
  guardLivePool,
  inspectLiveCommand,
  readHostWhitelist,
  resolveAllowedRoots,
  writeLivePlan,
  writeLiveResult
} from '../scripts/realhost-guard.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const ROOTS = ['/root/dsh-ssh-e2e', '/tmp/dsh-ssh-live-test']

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-realhost-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeWhitelist(dir, data) {
  const path = join(dir, 'live-host.json')
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return path
}

function sandboxEnv(dir, realHome) {
  const dshHome = join(dir, 'dsh-home')
  const sandboxHome = join(dir, 'sandbox-home')
  // Both must exist for the identity check.
  const seed = [dshHome, sandboxHome]
  for (const path of seed) {
    if (!existsSync(path)) writeFileSync(path, '', { flag: 'w' }) // files are enough for existsSync
  }
  return {
    env: { DSH_HOME: dshHome, HOME: sandboxHome, USERPROFILE: sandboxHome, DSH_ALLOW_REALHOST: '1' },
    realHome,
    dshHome,
    sandboxHome
  }
}

/* ------------------------------------------------------------- whitelist */

test('missing whitelist file is a permanent refusal', (t) => {
  const dir = tempDir(t)
  const path = join(dir, 'does-not-exist.json')
  assert.throws(() => readHostWhitelist(path), (error) => {
    assert.equal(error.code, 'realhost-whitelist-missing')
    assert.match(error.message, /does not exist/u)
    assert.match(error.message, /one-off test server/u)
    return true
  })
})

test('invalid whitelist JSON and shape are rejected', (t) => {
  const dir = tempDir(t)
  const bad = join(dir, 'bad.json')
  writeFileSync(bad, '{ not json', 'utf8')
  assert.throws(() => readHostWhitelist(bad), { code: 'realhost-invalid-whitelist' })
  const noHost = writeWhitelist(dir, { port: 22 })
  assert.throws(() => readHostWhitelist(noHost), { code: 'realhost-invalid-whitelist' })
  const wildcard = writeWhitelist(dir, { host: '*.example.com', port: 22 })
  assert.throws(() => readHostWhitelist(wildcard), { code: 'realhost-invalid-whitelist' })
  const badRoot = writeWhitelist(dir, { host: '203.0.113.10', port: 22, allowedRoots: ['relative'] })
  assert.throws(() => readHostWhitelist(badRoot), { code: 'realhost-invalid-whitelist' })
})

test('valid whitelist normalizes port and allowed roots', (t) => {
  const dir = tempDir(t)
  const path = writeWhitelist(dir, {
    host: '203.0.113.10',
    port: '2222',
    user: 'ops',
    allowedRoots: ['/srv/scratch'],
    note: 'one-off'
  })
  const wl = readHostWhitelist(path)
  assert.equal(wl.host, '203.0.113.10')
  assert.equal(wl.port, 2222)
  assert.deepEqual(wl.allowedRoots, ['/srv/scratch'])
  assert.equal(deriveRemoteHome(wl), '/home/ops')
})

/* ---------------------------------------------------------------- target */

test('target host must match the whitelist byte-for-byte', () => {
  const wl = { host: '203.0.113.10', port: 22 }
  assert.deepEqual(assertTargetAllowed(wl, { host: '203.0.113.10', port: 22 }), { host: '203.0.113.10', port: 22 })
  for (const host of ['localhost', '203.0.113.11', '203.0.113.10 ', '203.0.113.10\n', '0.0.0.0', '']) {
    assert.throws(() => assertTargetAllowed(wl, { host, port: 22 }), { code: 'realhost-host-mismatch' }, `expected mismatch for ${JSON.stringify(host)}`)
  }
})

test('target host comparison is case-sensitive (no case folding)', () => {
  const wl = { host: 'TestHost', port: 22 }
  assert.throws(() => assertTargetAllowed(wl, { host: 'testhost', port: 22 }), { code: 'realhost-host-mismatch' })
  assert.throws(() => assertTargetAllowed(wl, { host: 'TESTHOST', port: 22 }), { code: 'realhost-host-mismatch' })
  assert.equal(assertTargetAllowed(wl, { host: 'TestHost', port: 22 }).host, 'TestHost')
})

test('target port must match', () => {
  const wl = { host: '203.0.113.10', port: 2222 }
  assert.throws(() => assertTargetAllowed(wl, { host: '203.0.113.10', port: 22 }), { code: 'realhost-host-mismatch' })
  assert.equal(assertTargetAllowed(wl, { host: '203.0.113.10', port: 2222 }).port, 2222)
})

/* ------------------------------------------------------------- switches */

test('DSH_ALLOW_REALHOST must be exactly "1"', (t) => {
  const dir = tempDir(t)
  const env = sandboxEnv(dir, join(dir, 'realhome'))
  const path = writeWhitelist(dir, { host: '203.0.113.10', port: 22 })
  assert.throws(
    () => assertRealhostPrerequisites({ whitelistPath: path, env: { ...env.env, DSH_ALLOW_REALHOST: '' }, realHome: env.realHome }),
    { code: 'realhost-switch-off' }
  )
  assert.throws(
    () => assertRealhostPrerequisites({ whitelistPath: path, env: { ...env.env, DSH_ALLOW_REALHOST: 'true' }, realHome: env.realHome }),
    { code: 'realhost-switch-off' }
  )
  const ok = assertRealhostPrerequisites({ whitelistPath: path, env: env.env, realHome: env.realHome, tag: 'dsh-ssh-live-test' })
  assert.equal(ok.whitelist.host, '203.0.113.10')
  assert.ok(ok.allowedRoots.includes('/root/dsh-ssh-e2e'))
  assert.ok(ok.allowedRoots.includes('/tmp/dsh-ssh-live-test'))
})

test('a missing whitelist is rejected even before the switch matters', (t) => {
  const dir = tempDir(t)
  assert.throws(
    () => assertRealhostPrerequisites({
      whitelistPath: join(dir, 'absent.json'),
      env: { DSH_ALLOW_REALHOST: '1' },
      realHome: join(dir, 'realhome')
    }),
    { code: 'realhost-whitelist-missing' }
  )
})

/* ------------------------------------------------------------- identity */

test('DSH_HOME pointing at the real ~/.dsh is rejected', (t) => {
  const dir = tempDir(t)
  const realHome = join(dir, 'realhome')
  const realDsh = join(realHome, '.dsh')
  mkdirSync(realHome, { recursive: true })
  writeFileSync(realDsh, '', { flag: 'w' })
  assert.throws(
    () => assertLocalIdentityIsolated({ env: { DSH_HOME: realDsh }, realHome }),
    (error) => {
      assert.equal(error.code, 'realhost-identity-not-isolated')
      assert.match(error.message, /real ~\/\.dsh/u)
      return true
    }
  )
})

test('HOME or os.homedir() pointing at the real home is rejected', (t) => {
  const dir = tempDir(t)
  const realHome = join(dir, 'realhome')
  const dshHome = join(dir, 'dsh-home')
  writeFileSync(dshHome, '', { flag: 'w' })
  assert.throws(
    () => assertLocalIdentityIsolated({ env: { DSH_HOME: dshHome, HOME: realHome }, realHome }),
    /HOME still points at the real home/u
  )
  assert.throws(
    () => assertLocalIdentityIsolated({ env: { DSH_HOME: dshHome, USERPROFILE: realHome }, realHome }),
    /USERPROFILE still points at the real home/u
  )
  assert.throws(
    () => assertLocalIdentityIsolated({ env: { DSH_HOME: dshHome }, realHome, homedir: () => realHome }),
    /os\.homedir\(\) still points at the real home/u
  )
})

test('DSH_HOME must exist and live under a temp directory', (t) => {
  const dir = tempDir(t)
  const realHome = join(dir, 'realhome')
  assert.throws(
    () => assertLocalIdentityIsolated({ env: { DSH_HOME: join(dir, 'nope') }, realHome }),
    /DSH_HOME must exist/u
  )
  assert.throws(
    () => assertLocalIdentityIsolated({ env: { DSH_HOME: join(realHome, 'somewhere') }, realHome, existsSync: () => true, tmpRoot: join(dir, 'only-tmp') }),
    /must live under a temporary directory/u
  )
})

test('a properly isolated identity passes', (t) => {
  const dir = tempDir(t)
  const realHome = join(dir, 'realhome')
  const env = sandboxEnv(dir, realHome)
  const result = assertLocalIdentityIsolated({ env: env.env, realHome: env.realHome })
  assert.equal(result.ok, true)
})

test('real home must be provided, otherwise identity fails closed', (t) => {
  const dir = tempDir(t)
  const env = sandboxEnv(dir, join(dir, 'realhome'))
  assert.throws(() => assertLocalIdentityIsolated({ env: env.env }), { code: 'realhost-identity-not-isolated' })
})

/* ------------------------------------------------------ dangerous commands */

test('system-path truncation from the incident is blocked', () => {
  for (const command of [
    'exec 7>/etc/passwd',
    'exec 7>>/etc/passwd',
    'echo x > /etc/hostname',
    'printf x >> /boot/grub2/grub.cfg',
    'truncate -s0 /etc/passwd',
    'tee /etc/shadow',
    ': > /etc/motd'
  ]) {
    const result = inspectLiveCommand(command, { allowedRoots: ROOTS })
    assert.equal(result.ok, false, `expected block: ${command}`)
    assert.ok(result.problems.some((problem) => problem.kind === 'system-path' || problem.kind === 'dangerous-command'), command)
  }
})

test('destructive and privilege commands are blocked', () => {
  for (const command of [
    'rm -rf /',
    'rm -rf /*',
    'dd of=/dev/sda',
    'dd if=/dev/zero of=/dev/sda bs=1M',
    'mkfs.ext4 /dev/sda1',
    'mkfs /dev/sdb',
    'useradd bob',
    'usermod -aG wheel bob',
    'passwd root',
    'systemctl restart ssh',
    'systemctl --no-pager restart sshd',
    'chmod 777 /etc/passwd',
    'chown root:root /etc/passwd',
    'cp /tmp/a /etc/passwd',
    'mv /tmp/a /usr/bin/x',
    'sed -i s/a/b/ /etc/hosts'
  ]) {
    const result = inspectLiveCommand(command, { allowedRoots: ROOTS })
    assert.equal(result.ok, false, `expected block: ${command} -> ${JSON.stringify(result.problems)}`)
  }
})

test('writing to "/" itself is blocked', () => {
  const result = inspectLiveCommand('> /', { allowedRoots: ROOTS })
  assert.equal(result.ok, false)
})

test('read-only probes of system paths are allowed', () => {
  for (const command of [
    'cat /etc/os-release',
    'test -e /etc/passwd && echo yes',
    'ls -l /etc',
    'grep -q root /etc/passwd',
    'df -Pk "$HOME" 2>/dev/null | tail -1 || true',
    'systemctl status ssh',
    'systemctl get-properties ssh'
  ]) {
    const result = inspectLiveCommand(command, { allowedRoots: ROOTS })
    assert.equal(result.ok, true, `expected allow: ${command} -> ${JSON.stringify(result.problems)}`)
  }
})

test('writes under the whitelisted roots are structurally allowed', () => {
  for (const command of [
    'mkdir -p /tmp/dsh-ssh-live-test/x',
    'printf hi > /tmp/dsh-ssh-live-test/a',
    'mkdir -p /root/dsh-ssh-e2e/projects',
    'chmod 700 /tmp/dsh-ssh-live-test/x',
    'rm -rf /tmp/dsh-ssh-live-test/workspaces/ws-1'
  ]) {
    const result = inspectLiveCommand(command, { allowedRoots: ROOTS })
    assert.equal(result.ok, true, `expected allow: ${command} -> ${JSON.stringify(result.problems)}`)
  }
})

test('writes outside the whitelisted roots are rejected', () => {
  for (const command of [
    'mkdir -p /home/other/x',
    'touch /var/tmp/x',
    'echo x > /root/somewhere-else'
  ]) {
    const result = inspectLiveCommand(command, { allowedRoots: ROOTS })
    assert.equal(result.ok, false, `expected block: ${command}`)
  }
})

/* ---------------------------------------------- allow-remote-write cannot waive */

test('--allow-remote-write never waives a system path', () => {
  for (const command of ['exec 7>/etc/passwd', 'echo x > /etc/hostname', 'rm -rf /', 'dd of=/dev/sda', 'systemctl restart ssh']) {
    assert.throws(
      () => assertLiveCommand(command, { allowedRoots: ROOTS, allowRemoteWrite: true }),
      { code: 'realhost-dangerous-command' },
      `expected non-waivable block: ${command}`
    )
  }
})

test('--allow-remote-write still refuses paths outside the whitelisted roots', () => {
  assert.throws(
    () => assertLiveCommand('mkdir -p /home/other/x', { allowedRoots: ROOTS, allowRemoteWrite: true }),
    { code: 'realhost-dangerous-command' }
  )
})

test('a whitelist that names a system path does not override the blacklist', () => {
  const badRoots = ['/etc', '/tmp/dsh-ssh-live-test']
  assert.throws(
    () => assertLiveCommand('printf x > /etc/passwd', { allowedRoots: badRoots, allowRemoteWrite: true }),
    { code: 'realhost-dangerous-command' }
  )
})

test('read-only mode blocks writes inside allowed roots; --allow-remote-write permits them', () => {
  assert.throws(
    () => assertLiveCommand('mkdir -p /tmp/dsh-ssh-live-test/x', { allowedRoots: ROOTS }),
    { code: 'realhost-write-disabled' }
  )
  const allowed = assertLiveCommand('mkdir -p /tmp/dsh-ssh-live-test/x', { allowedRoots: ROOTS, allowRemoteWrite: true })
  assert.deepEqual(allowed.writes, ['/tmp/dsh-ssh-live-test/x'])
})

test('realpath escaping a symlink into /etc is blocked', () => {
  const problem = checkRemoteWrite('/tmp/dsh-ssh-live-test/link', {
    allowedRoots: ROOTS,
    realpath: (path) => (path === '/tmp/dsh-ssh-live-test/link' ? '/etc/passwd' : path)
  })
  assert.equal(problem.kind, 'system-path')
})

/* --------------------------------------------------------------- audit */

test('plan.json carries tag, host, timestamp and command list', async (t) => {
  const runsRoot = tempDir(t)
  const tag = 'dsh-ssh-live-2026-01-02-03-04-05-abcdef'
  const { dir, path, plan } = await writeLivePlan({
    runsRoot,
    tag,
    host: '203.0.113.10',
    port: 2222,
    user: 'ops',
    commands: ['uname -s', 'mkdir -p /tmp/dsh-ssh-live-test/x'],
    allowedRoots: ROOTS,
    note: 'unit test'
  })
  assert.equal(dir, join(runsRoot, tag))
  assert.equal(existsSync(path), true)
  const onDisk = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(onDisk.tag, tag)
  assert.equal(onDisk.host, '203.0.113.10')
  assert.equal(onDisk.port, 2222)
  assert.ok(onDisk.at)
  assert.ok(Number.isFinite(Date.parse(onDisk.at)))
  assert.deepEqual(onDisk.commands, ['uname -s', 'mkdir -p /tmp/dsh-ssh-live-test/x'])
  assert.deepEqual(onDisk.allowedRoots, ROOTS)
  assert.equal(onDisk.kind, 'dsh-ssh-realhost-plan')
  assert.deepEqual(onDisk, plan)
})

test('result.json records exit code, elapsed time and written paths', async (t) => {
  const runsRoot = tempDir(t)
  const tag = 'dsh-ssh-live-2026-01-02-03-04-05-abcdef'
  const startedAt = Date.now() - 1234
  const { path } = await writeLiveResult({
    runsRoot,
    tag,
    host: '203.0.113.10',
    port: 2222,
    startedAt,
    elapsedMs: 1234,
    exitCode: 1,
    stdoutTail: 'boom',
    wrotePaths: ['/tmp/dsh-ssh-live-test/a', '/tmp/dsh-ssh-live-test/a'],
    error: 'step failed'
  })
  const onDisk = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(onDisk.exitCode, 1)
  assert.equal(onDisk.elapsedMs, 1234)
  assert.deepEqual(onDisk.wrotePaths, ['/tmp/dsh-ssh-live-test/a'])
  assert.equal(onDisk.error, 'step failed')
  assert.equal(onDisk.kind, 'dsh-ssh-realhost-result')
})

test('run tags are filesystem-safe and unique enough', () => {
  const a = createRunTag('dsh-ssh-live', new Date('2026-01-02T03:04:05Z'))
  const b = createRunTag('dsh-ssh-live', new Date('2026-01-02T03:04:06Z'))
  assert.match(a, /^[a-z0-9][a-z0-9-]{0,63}$/u)
  assert.notEqual(a, b)
})

/* --------------------------------------------------------------- pool guard */

function fakePool() {
  const calls = []
  return {
    calls,
    async exec(host, command) { calls.push({ method: 'exec', command }); return { stdout: 'ok', stderr: '', code: 0 } },
    async run(host, command) { calls.push({ method: 'run', command }); return { stdout: 'ok', stderr: '', code: 0 } },
    async execStream(host, command) { calls.push({ method: 'execStream', command }); return { stdout: 'ok', stderr: '', code: 0 } },
    async writeFile(host, remotePath) { calls.push({ method: 'writeFile', remotePath }) },
    async upload(host, localPath, remotePath) { calls.push({ method: 'upload', remotePath }) }
  }
}

test('guardLivePool dry-run records commands without touching the pool', async () => {
  const pool = fakePool()
  const guard = guardLivePool(pool, { allowedRoots: ROOTS, dryRun: true })
  const result = await pool.exec({ id: 'h' }, 'mkdir -p /tmp/dsh-ssh-live-test/x')
  await pool.writeFile({ id: 'h' }, '/tmp/dsh-ssh-live-test/x/start.sh', 'x')
  assert.equal(result.dryRun, true)
  assert.equal(pool.calls.length, 0)
  assert.equal(guard.commands.length, 1)
  assert.deepEqual(guard.writes, ['/tmp/dsh-ssh-live-test/x', '/tmp/dsh-ssh-live-test/x/start.sh'])
  guard.dispose()
  assert.equal(pool.__realhostGuard, undefined)
})

test('guardLivePool blocks a system-path command before it reaches the pool', async () => {
  const pool = fakePool()
  const guard = guardLivePool(pool, { allowedRoots: ROOTS, allowRemoteWrite: true })
  await assert.rejects(() => pool.exec({ id: 'h' }, 'exec 7>/etc/passwd'), { code: 'realhost-dangerous-command' })
  await assert.rejects(() => pool.writeFile({ id: 'h' }, '/etc/passwd', 'x'), { code: 'realhost-dangerous-command' })
  assert.equal(pool.calls.length, 0)
  assert.equal(guard.violations.length, 2)
  guard.dispose()
})

test('guardLivePool lets allowed writes through only with --allow-remote-write', async () => {
  const pool = fakePool()
  const guard = guardLivePool(pool, { allowedRoots: ROOTS, allowRemoteWrite: true })
  await pool.exec({ id: 'h' }, 'mkdir -p /tmp/dsh-ssh-live-test/x')
  await pool.writeFile({ id: 'h' }, '/tmp/dsh-ssh-live-test/x/start.sh', 'x')
  assert.deepEqual(pool.calls.map((call) => call.method), ['exec', 'writeFile'])
  assert.equal(guard.violations.length, 0)
  guard.dispose()

  const readOnlyPool = fakePool()
  const readOnlyGuard = guardLivePool(readOnlyPool, { allowedRoots: ROOTS, allowRemoteWrite: false })
  await assert.rejects(() => readOnlyPool.exec({ id: 'h' }, 'mkdir -p /tmp/dsh-ssh-live-test/x'), { code: 'realhost-write-disabled' })
  assert.equal(readOnlyPool.calls.length, 0)
  readOnlyGuard.dispose()
})

/* ---------------------------------------------------- e2e-live integration */

function runLive(extra, env = {}) {
  return spawnSync(process.execPath, ['scripts/e2e-live.mjs', ...extra], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...env }
  })
}

test('e2e-live --dry-run stays offline and exits 0 without a whitelist', (t) => {
  const dir = tempDir(t)
  const run = runLive(['--dry-run', '--hosts', 'home130', '--live-host-file', join(dir, 'absent.json')])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /\[dry-run\]/u)
  assert.match(run.stdout, /no remote connection was opened/u)
  assert.doesNotMatch(run.stdout, /\[ssh:/u)
})

test('e2e-live real execution refuses when the whitelist file is missing', (t) => {
  const dir = tempDir(t)
  const run = runLive(['--hosts', 'home130', '--live-host-file', join(dir, 'absent.json')], {
    DSH_ALLOW_REALHOST: '1',
    DSH_REAL_HOME: join(dir, 'realhome')
  })
  assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`)
  assert.match(run.stderr, /real-host mode is disabled/u)
  assert.match(run.stderr, /absent\.json/u)
  assert.doesNotMatch(run.stdout, /\[ssh:/u)
})

test('e2e-live real execution refuses without DSH_ALLOW_REALHOST', () => {
  const env = { ...process.env }
  delete env.DSH_ALLOW_REALHOST
  const run = spawnSync(process.execPath, ['scripts/e2e-live.mjs', '--hosts', 'home130'], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30000,
    env
  })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /refusing to run/u)
  assert.doesNotMatch(run.stdout, /\[ssh:/u)
})
