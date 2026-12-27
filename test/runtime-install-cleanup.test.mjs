import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteManager } from '../lib/remote.js'

const HOST = { id: 'cleanup-host', name: 'fixture-host' }
const VERSION = '0.2.1'
const RUNTIME_ROOT = '/home/fixture/.dsh-remote/runtime'

test('failed upload and failed remote fallback remove the prepared local bundle and release the install lock', async (t) => {
  // This is the only real filesystem fixture: no remote command is executed.
  const bundleDir = await mkdtemp(join(tmpdir(), 'dsh-ssh-cleanup-test-'))
  t.after(async () => { await rm(bundleDir, { recursive: true, force: true }) })
  const tarPath = join(bundleDir, 'runtime.tgz')
  await writeFile(tarPath, 'fixture archive')

  const commands = []
  let uploaded = false
  let fallbackAttempted = false
  const result = (stdout = '') => ({ stdout, stderr: '', code: 0 })
  const pool = {
    async run(_host, command) {
      commands.push(command)
      if (command === 'printf %s "$HOME"') return result('/home/fixture')
      if (command.startsWith('mkdir -p ')) return result()
      throw new Error(`unexpected fake run: ${command}`)
    },
    async exec(_host, command) {
      commands.push(command)
      if (command.startsWith('command -v node 2>/dev/null; node -v')) return result('/usr/bin/node\nv999.0.0\nlinux\n')
      if (command.includes('if [ -f ') && command.includes('grep -m1')) return result()
      if (command.includes('if mkdir "$lock" 2>/dev/null; then')) return result('@@ACQUIRED@@\n')
      if (command.startsWith('uname -s 2>/dev/null;')) return result('Linux\nx86_64\nglibc')
      if (command.includes('attempt=0') && command.includes('install.lock.guard') && command.includes('if [ "$owner" = ')) return result('@@RELEASED@@\n')
      throw new Error(`unexpected fake exec: ${command}`)
    },
    async upload(_host, source) {
      assert.equal(source, tarPath)
      uploaded = true
      throw new Error('fake upload failed')
    },
    async writeFile() {
      fallbackAttempted = true
      throw new Error('fake remote fallback failed')
    }
  }
  const remote = new RemoteManager({ pool, store: { settings: { dshVersion: VERSION } } })
  remote.prepareLocalDshBundle = async () => ({ dir: bundleDir, tarPath })

  await assert.rejects(remote.ensureRuntime(HOST), /fake remote fallback failed/u)
  assert.equal(uploaded, true, 'the local bundle must reach the upload failure')
  assert.equal(fallbackAttempted, true, 'the remote fallback must also fail')
  const releases = commands.filter((command) => command.includes('attempt=0') && command.includes('install.lock.guard') && command.includes('if [ "$owner" = '))
  assert.equal(releases.length, 1, 'release must execute one guarded token-checked operation')
  assert.match(releases[0], /until mkdir "\$guard" 2>\/dev\/null; do/u, 'release must acquire the sibling guard before checking ownership')
  assert.match(releases[0], /if \[ "\$owner" = '[^']+' \]; then if rm -rf "\$lock"; then lock_status=@@RELEASED@@/u, 'release may delete only when the persisted owner token matches')
  assert.ok(releases[0].indexOf('until mkdir "$guard"') < releases[0].indexOf('owner=$(sed'), 'guard acquisition must precede the owner check')
  assert.ok(releases[0].indexOf('owner=$(sed') < releases[0].indexOf('rm -rf "$lock"'), 'owner check must precede lock deletion')
  assert.equal(remote.installing.has(HOST.id), false, 'the install lock must be released after rejection')
  assert.equal(remote.runtimePromises.size, 0, 'the rejected install must leave no pending runtime promise')
  await assert.rejects(stat(bundleDir), { code: 'ENOENT' }, 'the prepared local bundle must be removed on failed upload')
})
