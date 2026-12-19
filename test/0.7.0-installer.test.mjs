import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const bin = fileURLToPath(new URL('../bin/', import.meta.url))
const id = '@looooong/dsh-ssh'
const legacy = 'dsh-ssh-remote'
const link = (dir) => `link:${dir.replaceAll('\\', '/')}`
const base = { dependencies: { other: '1' }, dsh: { profile: { bundles: ['other'], keep: true } }, custom: { keep: 3 } }
function symlink(target, path) {
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
}

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-ssh-setup-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profiles', 'desktop')
  const file = join(profile, 'package.json')
  const modules = join(profile, 'node_modules')
  const current = join(modules, id)
  const old = join(modules, legacy)
  fs.mkdirSync(profile, { recursive: true })
  const save = (json) => fs.writeFileSync(file, JSON.stringify(json))
  const text = () => fs.readFileSync(file, 'utf8')
  const read = () => JSON.parse(text())
  save(base)
  const pkg = (version, name = id) => {
    const dir = join(root, `plugin ${version}`)
    fs.mkdirSync(join(dir, 'lib'), { recursive: true })
    fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, main: 'lib/index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    fs.writeFileSync(join(dir, 'lib', 'index.js'), '// fixture')
    fs.writeFileSync(join(dir, 'lib', 'client.js'), '// inline terminal')
    fs.writeFileSync(join(dir, 'cordis.patch.yml'), `- insert:\n    - id: '${name}'\n      name: '${name}'\n`)
    return dir
  }
  const run = (command, args = [], preload) => {
    const flags = []
    if (preload) {
      const script = join(root, 'inject.mjs')
      fs.writeFileSync(script, preload)
      flags.push('--import', pathToFileURL(script).href)
    }
    const result = spawnSync(process.execPath, [...flags, join(bin, `${command}.mjs`), ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000,
      env: { DSH_HOME: root, DSH_PROFILE_DIR: profile, HOME: root, USERPROFILE: root, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) },
    })
    assert.ifError(result.error)
    return result
  }
  const install = (dir, inject) => run('install', ['--package', dir], inject)
  return { root, profile, file, modules, current, old, save, read, text, run, pkg, install }
}

function success(result) { assert.equal(result.status, 0, result.stderr) }
function rejected(result, reason = /./) {
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, reason)
}

test('install, repeat, upgrade, downgrade and uninstall preserve unrelated settings and packages', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  symlink(a, join(f.modules, 'other'))
  for (const dir of [a, a, b, a]) {
    success(f.install(dir))
    assert.equal(fs.realpathSync(f.current), fs.realpathSync(dir))
    const json = f.read()
    assert.equal(json.dependencies[id], link(dir))
    assert.deepEqual(json.dsh.profile.bundles, ['other', id])
  }
  success(f.run('uninstall'))
  success(f.run('uninstall'))
  assert.deepEqual(f.read(), base)
  assert.equal(fs.lstatSync(f.current, { throwIfNoEntry: false }), undefined)
  assert.equal(fs.realpathSync(join(f.modules, 'other')), fs.realpathSync(a))
  assert.ok(fs.existsSync(join(b, 'package.json')))
})

test('refuse a wrong package and malformed profile before writing', (t) => {
  const f = fixture(t)
  const good = f.pkg('0.7.0')
  rejected(f.install(f.pkg('1.0.0', 'other')))
  assert.equal(f.text(), JSON.stringify(base))
  fs.unlinkSync(join(good, 'cordis.patch.yml'))
  rejected(f.install(good))
  assert.equal(f.text(), JSON.stringify(base))
  f.save({ dsh: { profile: { bundles: 'other' } } })
  const before = f.text()
  rejected(f.run('uninstall'))
  assert.equal(f.text(), before)
})

for (const kind of ['directory', 'file', 'legacy directory', 'foreign link', 'wrong target', 'wrong name', 'managed', 'linked scope']) {
  test(`${kind}: conflicts leave both install and uninstall unchanged`, (t) => {
    const f = fixture(t)
    const a = f.pkg('0.6.0', kind === 'wrong name' ? 'other' : id)
    const b = f.pkg('0.7.0')
    const path = kind === 'legacy directory' ? f.old : kind === 'linked scope' ? dirname(f.current) : f.current
    fs.mkdirSync(dirname(path), { recursive: true })
    if (kind.endsWith('directory')) fs.mkdirSync(path)
    else if (kind === 'file') fs.writeFileSync(path, 'unrelated')
    else {
      symlink(a, path)
      if (['wrong target', 'wrong name', 'managed'].includes(kind)) {
        const json = f.read()
        json.dependencies[id] = kind === 'managed' ? '^0.6.0' : link(kind === 'wrong target' ? b : a)
        json.dsh.profile.bundles.push(id)
        f.save(json)
      }
    }
    const before = f.text()
    const original = fs.realpathSync(path)
    for (const command of ['install', 'uninstall']) {
      rejected(command === 'install' ? f.install(b) : f.run(command))
      assert.equal(f.text(), before)
      assert.equal(fs.realpathSync(path), original)
      if (kind === 'file') assert.equal(fs.readFileSync(path, 'utf8'), 'unrelated')
      assert.equal(fs.existsSync(join(a, 'dsh-ssh')), false)
    }
  })
}

test('profile path traversal and missing arguments cannot silently select a profile', (t) => {
  const f = fixture(t)
  for (const args of [['--profile', '../profiles/desktop'], ['--profile'], ['--profil', 'desktop']]) {
    rejected(f.run('uninstall', args))
    assert.equal(f.text(), JSON.stringify(base))
  }
})

// Execute failures at the real commit boundary, without a production fault switch.
function atManifest(action) {
  return `import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { join } from 'node:path'
    import { spawnSync } from 'node:child_process'
    const file = join(process.env.DSH_PROFILE_DIR, 'package.json')
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      if (to === file) { ${action} }
      return rename(from, to)
    }
    syncBuiltinESMExports()`
}

test('legacy migration and uninstall roll back both links and exact manifest bytes on write failure', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.4.0', legacy)
  const b = f.pkg('0.7.0')
  symlink(a, f.old)
  const json = f.read()
  json.dependencies[legacy] = link(a)
  json.dsh.profile.bundles.push(legacy, legacy)
  f.save(json)
  const before = f.text()
  const fail = atManifest('throw new Error("injected commit failure")')
  rejected(f.install(b, fail), /injected commit failure/)
  assert.equal(f.text(), before)
  assert.equal(fs.realpathSync(f.old), fs.realpathSync(a))
  assert.equal(fs.existsSync(f.current), false)
  success(f.install(b))
  assert.equal(fs.existsSync(f.old), false)
  assert.deepEqual(f.read().dsh.profile.bundles, ['other', id])
  const installed = f.text()
  rejected(f.run('uninstall', [], fail), /injected commit failure/)
  assert.equal(f.text(), installed)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(b))
})

test('interrupted upgrade can be recovered, a live concurrent writer cannot be displaced', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.install(a))
  const before = f.text()
  const interrupted = f.install(b, atManifest(`
    for (const args of [[], ['--recover']]) {
      const other = spawnSync(process.execPath, [${JSON.stringify(join(bin, 'uninstall.mjs'))}, ...args], { encoding: 'utf8' })
      if (other.status !== 1 || !/busy|running|正在/i.test(other.stderr)) throw new Error('not locked: ' + other.stderr)
    }
    process.exit(71)`))
  assert.equal(interrupted.status, 71, interrupted.stderr)
  assert.equal(f.text(), before)
  rejected(f.run('uninstall'), /--recover/)
  f.save({ ...f.read(), otherNewSetting: true })
  const external = f.text()
  rejected(f.run('install', ['--recover']))
  assert.equal(f.text(), external)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(b))
  fs.writeFileSync(f.file, before)
  success(f.run('uninstall', ['--recover']))
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
  assert.equal(f.text(), before)
  success(f.install(b))
})

test('an installed link cannot be selected as its own replacement', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.7.0')
  success(f.install(a))
  const before = f.text()
  rejected(f.install(f.current))
  assert.equal(f.text(), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
})

test('post-commit recovery keeps the new install, and neither recovery command starts a new operation', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.install(a))
  const interrupted = f.install(b, atManifest('rename(from, to); process.exit(72)'))
  assert.equal(interrupted.status, 72, interrupted.stderr)
  assert.equal(f.read().dependencies[id], link(b))
  success(f.run('install', ['--recover']))
  success(f.run('uninstall', ['--recover']))
  assert.equal(f.read().dependencies[id], link(b))
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(b))
  assert.deepEqual(fs.readdirSync(f.profile).sort(), ['node_modules', 'package.json'])
})

test('a replaced link after interruption cannot be deleted by recovery', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  const c = f.pkg('0.8.0')
  success(f.install(a))
  const before = f.text()
  assert.equal(f.install(b, atManifest('process.exit(73)')).status, 73)
  fs.unlinkSync(f.current)
  symlink(c, f.current)
  rejected(f.run('install', ['--recover']))
  assert.equal(f.text(), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(c))
})

test('reject packages with missing client files and accept both chunked and inline clients', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.install(a))
  const before = f.text()
  const client = join(b, 'lib', 'client.js')
  fs.unlinkSync(client)
  rejected(f.install(b))
  assert.equal(f.text(), before)
  fs.writeFileSync(client, "require.async('./client.xterm.js')")
  rejected(f.install(b))
  assert.equal(f.text(), before)
  fs.writeFileSync(join(b, 'lib', 'client.xterm.js'), '// terminal chunk')
  success(f.install(b))
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(b))
})

test('a recovery interrupted after unlinking the new version can itself be resumed', (t) => {
  const f = fixture(t)
  const a = f.pkg('0.6.0')
  const b = f.pkg('0.7.0')
  success(f.install(a))
  const before = f.text()
  assert.equal(f.install(b, atManifest('process.exit(74)')).status, 74)
  const result = f.run('install', ['--recover'], `
    import fs from 'node:fs'
    const unlink = fs.unlinkSync
    fs.unlinkSync = path => {
      unlink(path)
      if (path === ${JSON.stringify(f.current)}) process.exit(75)
    }`)
  assert.equal(result.status, 75, result.stderr)
  assert.equal(fs.existsSync(f.current), false)
  success(f.run('uninstall', ['--recover']))
  assert.equal(f.text(), before)
  assert.equal(fs.realpathSync(f.current), fs.realpathSync(a))
})
