// The installer asks for a forced disk flush (fs.writeFileSync `flush: true`)
// so that package.next and the transaction journal survive a power loss.
// Node's permission model disables fsync outright, so the installer must keep
// that guarantee in normal mode and refuse, before writing anything, while
// the model is active. Only an explicit --allow-weak-durability opt-in may
// continue, with one warning on stderr. These tests run the real CLI in an
// isolated profile with and without the model; nothing touches the real DSH
// home.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const bin = fileURLToPath(new URL('../bin/', import.meta.url))
const id = '@looooong/dsh-ssh'
const legacy = 'dsh-ssh-remote'
const permissionFlags = ['--permission', '--allow-fs-read=*', '--allow-fs-write=*']
const link = (dir) => `link:${dir.replaceAll('\\', '/')}`
const base = { dependencies: { other: '1' }, dsh: { profile: { bundles: ['other'], keep: true } }, custom: { keep: 3 } }
const warningStart = 'Warning: the Node permission model'
const allowWeak = '--allow-weak-durability'

function symlink(target, path) {
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
}

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-ssh-permission-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profiles', 'desktop')
  const file = join(profile, 'package.json')
  const modules = join(profile, 'node_modules')
  const current = join(modules, id)
  const old = join(modules, legacy)
  const lock = join(profile, '.dsh-ssh-setup')
  fs.mkdirSync(profile, { recursive: true })
  fs.writeFileSync(file, JSON.stringify(base))
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const save = (json) => fs.writeFileSync(file, JSON.stringify(json))
  const pkg = (version, name = id) => {
    const dir = join(root, `plugin ${version}${name === id ? '' : ' legacy'}`)
    fs.mkdirSync(join(dir, 'lib'), { recursive: true })
    fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, main: 'lib/index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    fs.writeFileSync(join(dir, 'lib', 'index.js'), '// fixture')
    fs.writeFileSync(join(dir, 'lib', 'client.js'), '// inline terminal')
    fs.writeFileSync(join(dir, 'cordis.patch.yml'), `- insert:\n    - id: '${name}'\n      name: '${name}'\n`)
    return dir
  }
  let injections = 0
  const run = (command, { args = [], permission = false, preload, env = {} } = {}) => {
    const flags = permission ? [...permissionFlags] : []
    if (preload) {
      const script = join(root, `inject-${++injections}.mjs`)
      fs.writeFileSync(script, preload)
      flags.push('--import', pathToFileURL(script).href)
    }
    const result = spawnSync(process.execPath, [...flags, join(bin, `${command}.mjs`), ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000,
      env: { DSH_HOME: root, DSH_PROFILE_DIR: profile, HOME: root, USERPROFILE: root, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }), ...env },
    })
    assert.ifError(result.error)
    return result
  }
  return { root, profile, file, modules, current, old, lock, read, save, pkg, run }
}

function success(result) {
  assert.equal(result.status, 0, result.stderr)
}

function warnings(result) {
  return result.stderr.split(warningStart).length - 1
}

function expectedWarning(result) {
  assert.equal(warnings(result), 1, result.stderr)
  assert.match(result.stderr, /Warning: the Node permission model is active, and it disables fsync \(forced disk flush\)\./)
  assert.match(result.stderr, /durability against power loss is weaker/i)
  assert.match(result.stderr, /Run without --permission for the full durability guarantee\./)
  assert.match(result.stderr, /--allow-weak-durability was given/)
}

function refused(result) {
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stdout, '', result.stdout)
  assert.equal(warnings(result), 0, result.stderr)
  assert.match(result.stderr, /^SSH setup failed\. The Node permission model is active, and it disables fsync \(forced disk flush\)\. Refusing to write because the installation record may be lost on power loss\./i)
  assert.match(result.stderr, /Run without --permission for the full durability guarantee, or pass --allow-weak-durability to accept the weaker guarantee\./)
  assert.doesNotMatch(result.stderr, /unexpected fs\./)
}

// Names, types, targets, bytes and modification times for a whole directory.
// A refusal must leave every one of them exactly as it was.
function snapshot(root) {
  const entries = {}
  const visit = (path) => {
    const info = fs.lstatSync(path)
    const key = relative(root, path).replaceAll('\\', '/') || '.'
    if (info.isSymbolicLink()) {
      entries[key] = ['link', fs.readlinkSync(path), info.mtimeMs]
    } else if (info.isDirectory()) {
      entries[key] = ['directory', info.mtimeMs]
      for (const name of fs.readdirSync(path).sort()) visit(join(path, name))
    } else {
      entries[key] = ['file', info.mtimeMs, fs.readFileSync(path).toString('base64')]
    }
  }
  visit(root)
  return entries
}

// If the durability gate ever reaches a mutating filesystem call, fail with a
// distinct message instead of creating anything in the isolated profile.
function forbidWrites() {
  const names = ['writeFileSync', 'appendFileSync', 'renameSync', 'mkdirSync', 'mkdtempSync', 'symlinkSync', 'unlinkSync', 'rmdirSync', 'rmSync', 'copyFileSync']
  return [
    "import fs from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    `for (const name of ${JSON.stringify(names)}) {`,
    '  fs[name] = () => { throw new Error(`unexpected fs.${name} before durability refusal`) }',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
}

// Records the options of the two journal writes. The installer must still ask
// for `flush: true` in normal mode and omit only that flag in permission mode.
function recording(log) {
  return [
    "import fs from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    `const log = ${JSON.stringify(log)}`,
    'const write = fs.writeFileSync',
    'fs.writeFileSync = (file, data, options) => {',
    "  const name = String(file).replaceAll('\\\\', '/').split('/').at(-1)",
    "  if (name === 'package.next' || name === 'transaction.json') fs.appendFileSync(log, JSON.stringify({ name, flush: options?.flush, flag: options?.flag, mode: options?.mode }) + '\\n')",
    '  return write(file, data, options)',
    '}',
    'syncBuiltinESMExports()',
  ].join('\n')
}

function readWrites(log) {
  return fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
}

// Fail (or exit) at the real manifest rename, before or after it happens.
function atManifest(action) {
  return `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
const file = join(process.env.DSH_PROFILE_DIR, 'package.json')
const rename = fs.renameSync
fs.renameSync = (from, to) => {
  if (to === file) { ${action} }
  return rename(from, to)
}
syncBuiltinESMExports()`
}

test('normal mode still forces both journal writes to disk and never warns', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.7.0')
  const log = join(f.root, 'writes.log')
  const result = f.run('install', { args: ['--package', a], preload: recording(log) })
  success(result)
  assert.doesNotMatch(result.stderr, /permission model/i)
  const writes = readWrites(log)
  assert.deepEqual(writes.map((w) => w.name), ['package.next', 'transaction.json'])
  assert.deepEqual(writes.map((w) => w.flush), [true, true])
  assert.deepEqual(writes.map((w) => w.flag), ['wx', 'wx'])
  assert.equal(f.read().dependencies[id], link(a))
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.lock), false)
})

test('a process.permission object that does not enforce fsync still keeps the forced flush', (t) => {
  // Older Node releases may expose process.permission and answer has() with
  // true even while the model is off (Node 24 leaves it undefined). Detection
  // must ask what fsync does, not whether the object exists, or a normal
  // install on such a runtime would lose the flush.
  const f = fixture(t)
  const a = f.pkg('0.7.0')
  const log = join(f.root, 'writes.log')
  const stub = "if (process.permission === undefined) Object.defineProperty(process, 'permission', { value: { has: () => true, drop() {} }, configurable: true })"
  const result = f.run('install', { args: ['--package', a], preload: `${stub}\n${recording(log)}` })
  success(result)
  assert.doesNotMatch(result.stderr, /permission model/i)
  assert.deepEqual(readWrites(log).map((w) => w.flush), [true, true])
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
})

test('explicit --allow-weak-durability lets the permission mode omit only the forced flush, writes both journal files and warns once', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.7.0')
  const log = join(f.root, 'writes.log')
  const result = f.run('install', { args: ['--package', a, allowWeak], permission: true, preload: recording(log) })
  success(result)
  expectedWarning(result)
  const writes = readWrites(log)
  assert.deepEqual(writes.map((w) => w.name), ['package.next', 'transaction.json'])
  assert.deepEqual(writes.map((w) => w.flush), [undefined, undefined])
  assert.deepEqual(writes.map((w) => w.flag), ['wx', 'wx'])
  assert.equal(fs.existsSync(f.lock), false)
})

test('with the explicit opt-in, permission-mode install, repeat, upgrade and uninstall succeed with correct manifest, link and package contents', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')

  const first = f.run('install', { args: ['--package', a, allowWeak], permission: true })
  success(first)
  expectedWarning(first)
  assert.equal(f.read().dependencies[id], link(a))
  assert.deepEqual(f.read().dsh.profile.bundles, ['other', id])
  assert.equal(fs.lstatSync(f.current).isSymbolicLink(), true)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(JSON.parse(fs.readFileSync(join(f.current, 'package.json'), 'utf8')).version, '0.6.0')
  assert.equal(fs.readFileSync(join(f.current, 'lib', 'index.js'), 'utf8'), '// fixture')
  assert.deepEqual(fs.readdirSync(f.profile).sort(), ['node_modules', 'package.json'])
  const installed = fs.readFileSync(f.file, 'utf8')

  const repeat = f.run('install', { args: ['--package', a, allowWeak], permission: true })
  success(repeat)
  expectedWarning(repeat)
  assert.equal(fs.readFileSync(f.file, 'utf8'), installed)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))

  const upgrade = f.run('install', { args: ['--package', b, allowWeak], permission: true })
  success(upgrade)
  expectedWarning(upgrade)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(b))
  assert.equal(JSON.parse(fs.readFileSync(join(f.current, 'package.json'), 'utf8')).version, '0.7.0')
  assert.equal(f.read().dependencies[id], link(b))
  assert.deepEqual(f.read().dsh.profile.bundles, ['other', id])

  const removed = f.run('uninstall', { args: [allowWeak], permission: true })
  success(removed)
  expectedWarning(removed)
  assert.deepEqual(f.read(), base)
  assert.equal(fs.lstatSync(f.current, { throwIfNoEntry: false }), undefined)
  assert.equal(fs.existsSync(f.lock), false)

  const again = f.run('uninstall', { args: [allowWeak], permission: true })
  success(again)
  expectedWarning(again)
  assert.deepEqual(f.read(), base)
  assert.equal(fs.existsSync(f.lock), false)
  assert.ok(fs.existsSync(join(a, 'package.json')))
})

test('with the explicit opt-in, a failed commit under the permission model rolls back links and manifest bytes like normal mode', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.run('install', { args: ['--package', a, allowWeak], permission: true }))
  const before = fs.readFileSync(f.file, 'utf8')
  const result = f.run('install', { args: ['--package', b, allowWeak], permission: true, preload: atManifest('throw new Error("injected commit failure")') })
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /injected commit failure/)
  expectedWarning(result)
  assert.equal(fs.readFileSync(f.file, 'utf8'), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.lock), false)
})

test('with the explicit opt-in, a failed journal write under the permission model is a failure, never a success', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.run('install', { args: ['--package', a, allowWeak], permission: true }))
  const before = fs.readFileSync(f.file, 'utf8')
  const partial = `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const write = fs.writeFileSync
fs.writeFileSync = (file, data, options) => {
  if (String(file).endsWith('transaction.json')) {
    write(file, String(data).slice(0, 12), options)
    throw new Error('injected journal write failure')
  }
  return write(file, data, options)
}
syncBuiltinESMExports()`
  const result = f.run('install', { args: ['--package', b, allowWeak], permission: true, preload: partial })
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /injected journal write failure/)
  expectedWarning(result)
  assert.equal(fs.readFileSync(f.file, 'utf8'), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.lock), false)
  assert.equal(fs.existsSync(join(f.profile, 'node_modules', '@looooong', 'old-0')), false)
})

test('with the explicit opt-in, an interrupted permission-mode install keeps a complete journal and --recover restores the previous install', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.run('install', { args: ['--package', a, allowWeak], permission: true }))
  const before = fs.readFileSync(f.file, 'utf8')
  const interrupted = f.run('install', { args: ['--package', b, allowWeak], permission: true, preload: atManifest('process.exit(73)') })
  assert.equal(interrupted.status, 73, interrupted.stderr)
  expectedWarning(interrupted)
  assert.equal(fs.readFileSync(f.file, 'utf8'), before)
  // The old link is parked in old-0, the new link is already live, and the
  // flushed-or-not journal is complete enough to drive recovery.
  assert.deepEqual(fs.readdirSync(f.lock).sort(), ['old-0', 'package.next', 'transaction.json'])
  const journal = JSON.parse(fs.readFileSync(join(f.lock, 'transaction.json'), 'utf8'))
  assert.equal(journal.version, 1)
  assert.equal(journal.pid, interrupted.pid)
  assert.equal(journal.before.length, 64)
  assert.equal(journal.after.length, 64)

  const plain = f.run('uninstall', { args: [allowWeak], permission: true })
  assert.equal(plain.status, 1)
  assert.match(plain.stderr, /--recover/)
  expectedWarning(plain)

  const recovered = f.run('uninstall', { args: ['--recover', allowWeak], permission: true })
  success(recovered)
  expectedWarning(recovered)
  assert.equal(fs.readFileSync(f.file, 'utf8'), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.lock), false)
})

test('with the explicit opt-in, a permission-mode post-commit interruption is recovered as committed', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.run('install', { args: ['--package', a, allowWeak], permission: true }))
  const interrupted = f.run('install', { args: ['--package', b, allowWeak], permission: true, preload: atManifest('rename(from, to); process.exit(72)') })
  assert.equal(interrupted.status, 72, interrupted.stderr)
  expectedWarning(interrupted)
  assert.equal(f.read().dependencies[id], link(b))

  const recovered = f.run('install', { args: ['--recover', allowWeak], permission: true })
  success(recovered)
  expectedWarning(recovered)
  assert.equal(f.read().dependencies[id], link(b))
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(b))
  assert.deepEqual(fs.readdirSync(f.profile).sort(), ['node_modules', 'package.json'])
})

test('journals and recovery work across modes: a normal-mode journal recovers under the permission model and vice versa', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.run('install', { args: ['--package', a] }))
  const before = fs.readFileSync(f.file, 'utf8')

  const normalInterrupted = f.run('install', { args: ['--package', b], preload: atManifest('process.exit(76)') })
  assert.equal(normalInterrupted.status, 76, normalInterrupted.stderr)
  assert.equal(warnings(normalInterrupted), 0)
  const recoveredByPermission = f.run('uninstall', { args: ['--recover', allowWeak], permission: true })
  success(recoveredByPermission)
  expectedWarning(recoveredByPermission)
  assert.equal(fs.readFileSync(f.file, 'utf8'), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.lock), false)

  const permissionInterrupted = f.run('install', { args: ['--package', b, allowWeak], permission: true, preload: atManifest('process.exit(77)') })
  assert.equal(permissionInterrupted.status, 77, permissionInterrupted.stderr)
  expectedWarning(permissionInterrupted)
  const recoveredByNormal = f.run('uninstall', { args: ['--recover'] })
  success(recoveredByNormal)
  assert.equal(warnings(recoveredByNormal), 0)
  assert.equal(fs.readFileSync(f.file, 'utf8'), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.lock), false)
})

test('--allow-weak-durability does not weaken normal mode: both journal flushes stay forced and nothing warns', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.7.0')
  const log = join(f.root, 'writes.log')
  const result = f.run('install', { args: ['--package', a, allowWeak], preload: recording(log) })
  success(result)
  assert.equal(warnings(result), 0, result.stderr)
  assert.doesNotMatch(result.stderr, /permission model|durability/i)
  assert.deepEqual(readWrites(log).map((w) => w.flush), [true, true])
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
})

test('permission mode refuses install by default before any write and leaves the profile untouched', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.7.0')
  const before = snapshot(f.profile)
  const result = f.run('install', { args: ['--package', a], permission: true, preload: forbidWrites() })
  refused(result)
  assert.deepEqual(snapshot(f.profile), before)
  assert.equal(fs.lstatSync(f.modules, { throwIfNoEntry: false }), undefined)
  assert.equal(fs.existsSync(f.lock), false)
})

test('permission mode refuses uninstall by default and leaves the installed profile untouched', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const installed = f.run('install', { args: ['--package', a] })
  success(installed)
  assert.equal(warnings(installed), 0)
  const before = snapshot(f.profile)
  const result = f.run('uninstall', { permission: true, preload: forbidWrites() })
  refused(result)
  assert.deepEqual(snapshot(f.profile), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(f.read().dependencies[id], link(a))
})

test('permission mode refuses --recover by default for both commands and leaves the interrupted transaction untouched', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.run('install', { args: ['--package', a] }))
  const beforeText = fs.readFileSync(f.file, 'utf8')
  const interrupted = f.run('install', { args: ['--package', b], preload: atManifest('process.exit(73)') })
  assert.equal(interrupted.status, 73, interrupted.stderr)
  assert.equal(warnings(interrupted), 0)
  assert.equal(fs.readFileSync(f.file, 'utf8'), beforeText)
  assert.deepEqual(fs.readdirSync(f.lock).sort(), ['old-0', 'package.next', 'transaction.json'])
  const before = snapshot(f.profile)
  for (const command of ['install', 'uninstall']) {
    const result = f.run(command, { args: ['--recover'], permission: true, preload: forbidWrites() })
    refused(result)
    assert.deepEqual(snapshot(f.profile), before)
  }
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(b))
  assert.equal(fs.readFileSync(f.file, 'utf8'), beforeText)

  const recovered = f.run('uninstall', { args: ['--recover', allowWeak], permission: true })
  success(recovered)
  expectedWarning(recovered)
  assert.equal(fs.readFileSync(f.file, 'utf8'), beforeText)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.lock), false)
})

test('unknown options and malformed values for --allow-weak-durability are still rejected without writes', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.7.0')
  const before = snapshot(f.profile)
  for (const [args, pattern, permission] of [
    [['--package', a, '--allow-weak-durabilty'], /Unknown option '--allow-weak-durabilty'/, false],
    [['--package', a, '--allow-weak-durability=yes'], /does not take an argument/, true],
    [['--package', a, allowWeak, '--not-a-real-option'], /Unknown option '--not-a-real-option'/, true],
  ]) {
    const result = f.run('install', { args, permission })
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, pattern)
    assert.equal(warnings(result), 0, result.stderr)
    assert.deepEqual(snapshot(f.profile), before)
  }
})
