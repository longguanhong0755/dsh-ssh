// Guards that keep the real-host e2e harnesses inside /tmp.
//
// A stabilization host is not disposable: `scripts/e2e-live.mjs`,
// `e2e-bridge.mjs` and `e2e-lock.mjs` must never write `~/.dsh-remote`,
// `/etc/systemd` or a crontab entry unless the operator explicitly passes
// `--allow-remote-write`. These tests exercise the shared guard and the
// `--dry-run` entry points; no host is contacted and no network is used.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertSafeRemotePaths,
  guardRemotePool,
  inspectRemoteCommand,
  isUnderTmp,
  parseArgs,
  validateRemotePath
} from '../scripts/e2e-safe-root.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function fakePool() {
  const calls = []
  return {
    calls,
    async exec(host, command) {
      calls.push({ method: 'exec', host, command })
      return { stdout: 'ok', stderr: '', code: 0 }
    },
    async run(host, command) {
      calls.push({ method: 'run', host, command })
      return { stdout: 'ok', stderr: '', code: 0 }
    },
    async execStream(host, command) {
      calls.push({ method: 'execStream', host, command })
      return { stdout: 'ok', stderr: '', code: 0 }
    },
    async writeFile(host, remotePath) {
      calls.push({ method: 'writeFile', host, remotePath })
    },
    async upload(host, localPath, remotePath) {
      calls.push({ method: 'upload', host, localPath, remotePath })
    }
  }
}

test('isUnderTmp accepts /tmp subtrees only', () => {
  assert.equal(isUnderTmp('/tmp'), true)
  assert.equal(isUnderTmp('/tmp/dsh-ssh-e2e-2026'), true)
  assert.equal(isUnderTmp('/tmp/a/b'), true)
  assert.equal(isUnderTmp('/root/x'), false)
  assert.equal(isUnderTmp('/etc/systemd/system/x.service'), false)
  assert.equal(isUnderTmp('/tmp/../etc/passwd'), false)
  assert.equal(isUnderTmp('tmp/x'), false)
  assert.equal(isUnderTmp(''), false)
})

test('validateRemotePath rejects relative paths, .. and shell metacharacters', () => {
  assert.equal(validateRemotePath('root', '/tmp/x'), '/tmp/x')
  assert.throws(() => validateRemotePath('root', 'relative/x'), { code: 'e2e-invalid-remote-path' })
  assert.throws(() => validateRemotePath('root', '/tmp/../root/x'), { code: 'e2e-invalid-remote-path' })
  assert.throws(() => validateRemotePath('root', '/tmp/x; rm -rf /'), { code: 'e2e-invalid-remote-path' })
  assert.throws(() => validateRemotePath('root', '/tmp/$HOME'), { code: 'e2e-invalid-remote-path' })
  assert.throws(() => validateRemotePath('root', ''), { code: 'e2e-invalid-remote-path' })
})

test('assertSafeRemotePaths refuses paths outside /tmp', () => {
  assert.deepEqual(assertSafeRemotePaths([{ label: 'root', path: '/tmp/run' }]), { ok: true, violations: [] })
  assert.throws(
    () => assertSafeRemotePaths([
      { label: 'root', path: '/tmp/run' },
      { label: 'home', path: '/root/.dsh-remote' },
      { label: 'unit', path: '/etc/systemd/system/x.service' }
    ]),
    (error) => {
      assert.equal(error.code, 'e2e-unsafe-remote-path')
      assert.match(error.message, /outside \/tmp/u)
      assert.match(error.message, /\/root\/\.dsh-remote/u)
      assert.match(error.message, /--allow-remote-write/u)
      return true
    }
  )
})

test('assertSafeRemotePaths approves an explicit override with a warning', () => {
  const warnings = []
  const result = assertSafeRemotePaths(
    [{ label: 'root', path: '/root/dsh-e2e' }],
    { allowRemoteWrite: true, log: (line) => warnings.push(line) }
  )
  assert.equal(result.ok, false)
  assert.equal(result.violations.length, 1)
  assert.match(warnings.join('\n'), /WARNING --allow-remote-write/u)
})

test('inspectRemoteCommand blocks service managers and writes outside /tmp', () => {
  for (const command of [
    'systemctl enable dsh-ssh-remote-x',
    'systemctl --user daemon-reload',
    '(crontab -l; echo "@reboot /tmp/start.sh") | crontab -',
    'mkdir -p /etc/systemd/system',
    'rm -rf /root/dsh-e2e',
    'chmod 700 /root/x',
    'cd /root && rm -rf x',
    'printf x > "$HOME/.dsh-remote/state.json"',
    'rm -rf ~/.dsh-remote'
  ]) {
    const inspected = inspectRemoteCommand(command)
    assert.equal(inspected.ok, false, `expected block: ${command}`)
    assert.ok(inspected.problems.length > 0)
  }
})

test('inspectRemoteCommand allows read-only probes and /tmp mutations', () => {
  for (const command of [
    'printf ok',
    'printf %s "$HOME"',
    'df -Pk "$HOME" 2>/dev/null | tail -1 || true',
    'test -f "$HOME/.dsh-remote/runtime/dsh-1.0.0/bin.js" && printf yes',
    'mkdir -p /tmp/dsh-ssh-e2e/runtime',
    'rm -rf /tmp/dsh-ssh-e2e/workspaces/ws-1',
    'chmod 700 /tmp/a /tmp/b',
    'cd /tmp/dsh-ssh-e2e && tar -xzf /tmp/a.tgz && rm -f /tmp/a.tgz',
    'setsid nohup sh -c "cd /tmp/x && npm install pkg" </dev/null >/dev/null 2>&1 &',
    'tail -20 /tmp/x.log',
    'cp /tmp/a /tmp/b'
  ]) {
    const inspected = inspectRemoteCommand(command)
    assert.equal(inspected.ok, true, `expected allow: ${command} -> ${inspected.problems.join('; ')}`)
  }
})

test('guardRemotePool blocks a write outside /tmp before it reaches the pool', async () => {
  const pool = fakePool()
  const guard = guardRemotePool(pool, { label: 'test' })
  await assert.rejects(
    () => pool.writeFile({ id: 'h' }, '/etc/systemd/system/dsh.service', 'x'),
    { code: 'e2e-unsafe-remote-path' }
  )
  await assert.rejects(
    () => pool.upload({ id: 'h' }, '/tmp/local', '/root/.credentials.yaml'),
    { code: 'e2e-unsafe-remote-path' }
  )
  await assert.rejects(
    () => pool.exec({ id: 'h' }, 'systemctl enable dsh-ssh-remote-x'),
    { code: 'e2e-unsafe-remote-path' }
  )
  await assert.rejects(
    () => pool.run({ id: 'h' }, 'rm -rf /root/dsh-e2e'),
    { code: 'e2e-unsafe-remote-path' }
  )
  assert.equal(pool.calls.length, 0, 'blocked operations must not reach the pool')
  assert.equal(guard.violations.length, 4)
  guard.dispose()
  assert.equal(pool.__e2eSafeGuard, undefined)
})

test('guardRemotePool lets /tmp writes and read-only probes through', async () => {
  const pool = fakePool()
  const guard = guardRemotePool(pool, { label: 'test' })
  await pool.writeFile({ id: 'h' }, '/tmp/dsh-ssh-e2e/run/start.sh', 'x')
  await pool.upload({ id: 'h' }, '/tmp/local.tgz', '/tmp/dsh-ssh-e2e/runtime/runtime.tgz')
  await pool.exec({ id: 'h' }, 'printf %s "$HOME"')
  await pool.run({ id: 'h' }, 'mkdir -p /tmp/dsh-ssh-e2e/workspaces/ws-1')
  assert.equal(guard.violations.length, 0)
  assert.deepEqual(pool.calls.map((call) => call.method), ['writeFile', 'upload', 'exec', 'run'])
  guard.dispose()
})

test('guardRemotePool dry-run records operations without touching the pool', async () => {
  const pool = fakePool()
  const guard = guardRemotePool(pool, { label: 'test', dryRun: true })
  const result = await pool.exec({ id: 'h' }, 'mkdir -p /tmp/dsh-ssh-e2e/x')
  await pool.writeFile({ id: 'h' }, '/tmp/dsh-ssh-e2e/x/start.sh', 'x')
  assert.equal(result.dryRun, true)
  assert.equal(pool.calls.length, 0)
  assert.equal(guard.commands.length, 1)
  assert.equal(guard.writes.length, 1)
  guard.dispose()
})

test('parseArgs keeps values and boolean flags', () => {
  const args = parseArgs(['--host', 'home130', '--dry-run', '--remote-root', '/tmp/x'])
  assert.equal(args.get('host'), 'home130')
  assert.equal(args.get('dry-run'), true)
  assert.equal(args.get('remote-root'), '/tmp/x')
})

function dryRun(script, extra = []) {
  return spawnSync(process.execPath, [script, '--dry-run', ...extra], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30000
  })
}

test('every real-host harness has a /tmp-only --dry-run that exits 0', () => {
  const cases = [
    ['scripts/e2e-live.mjs', ['--hosts', 'home130']],
    ['scripts/e2e-bridge.mjs', ['--host', 'home130']],
    ['scripts/e2e-lock.mjs', ['--hosts', 'home130']]
  ]
  for (const [script, extra] of cases) {
    const run = dryRun(script, extra)
    assert.equal(run.status, 0, `${script}: ${run.stderr}`)
    assert.match(run.stdout, /\[dry-run\]/u)
    assert.match(run.stdout, /\/tmp\//u)
    assert.doesNotMatch(run.stdout, /\/root\//u, `${script} must not plan a /root path`)
    assert.doesNotMatch(run.stdout, /\/etc\/systemd/u, `${script} must not plan a unit write`)
    assert.match(run.stdout, /no remote connection was opened/u)
  }
})

test('--dry-run still refuses an unsafe root without --allow-remote-write', () => {
  const run = dryRun('scripts/e2e-live.mjs', ['--hosts', 'home130', '--remote-root', '/root/evil'])
  assert.equal(run.status, 1)
  assert.match(`${run.stderr}${run.stdout}`, /refusing to run/u)
  assert.match(`${run.stderr}${run.stdout}`, /--allow-remote-write/u)
})

test('--allow-remote-write is the explicit warned escape hatch', () => {
  const run = dryRun('scripts/e2e-lock.mjs', ['--hosts', 'home130', '--runtime-root', '/root/evil-runtime', '--allow-remote-write'])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /WARNING --allow-remote-write/u)
  assert.match(run.stdout, /\/root\/evil-runtime/u)
})

test('bridge harness never syncs credentials unless --llm names a file', () => {
  const noLlm = dryRun('scripts/e2e-bridge.mjs', ['--host', 'home130', '--sync-credentials'])
  assert.equal(noLlm.status, 0, noLlm.stderr)
  assert.match(noLlm.stdout, /credentials: not synced/u)
  assert.match(noLlm.stdout, /no --llm/u)

  const llmWithoutFile = dryRun('scripts/e2e-bridge.mjs', ['--host', 'home130', '--llm'])
  assert.equal(llmWithoutFile.status, 1)
  assert.match(`${llmWithoutFile.stderr}${llmWithoutFile.stdout}`, /--credentials-file/u)

  const fileWithoutLlm = dryRun('scripts/e2e-bridge.mjs', ['--host', 'home130', '--credentials-file', '/tmp/creds.yaml'])
  assert.equal(fileWithoutLlm.status, 1)
  assert.match(`${fileWithoutLlm.stderr}${fileWithoutLlm.stdout}`, /only used with --llm/u)
})