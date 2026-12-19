import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeMinimumFromEngines, nodeSatisfiesEngines, portableNodeVersion } from '../lib/dsh-version.js'
import { runPreflight } from '../lib/preflight.js'
import { runtimeMethods } from '../lib/remote/runtime.js'

const engines = '^24.22.3 || >=26.13.1'

async function useManifest(t, range = engines) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-node-versions-'))
  const old = process.env.DSH_INSTALL_DIR
  t.after(async () => {
    if (old == null) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = old
    await rm(dir, { recursive: true, force: true })
  })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.7.0', engines: { node: range } }))
  process.env.DSH_INSTALL_DIR = dir
}

test('current dsh range admits both branches while excluding the gap, prereleases and malformed probes', () => {
  for (const v of ['v24.22.3', '24.23.0', '26.13.1', 'v27.0.0\r\n']) assert.ok(nodeSatisfiesEngines(v, engines), v)
  for (const v of ['24.22.2', 'v25.0.0', '25.99.99', '26.13.0', '26.13.1-rc.1', '27.0.0-nightly', '27', '27.0', 'garbage25', 'v26.13.1 extra', '', null]) {
    assert.equal(nodeSatisfiesEngines(v, engines), false, v)
  }
  assert.equal(nodeMinimumFromEngines('>=26.13.1 || ^24.22.3'), '24.22.3')
  for (const range of ['>=24.9.0', '>=24', '^25', '25.x', '>=24 <26', '> 24.9.0 <= 25.2', '24 - 25', '25.0.0']) {
    assert.equal(nodeSatisfiesEngines('25.0.0', range), true, range)
  }
  for (const range of ['^24.9.0', '~24.9.0', '24.x', '24.9.0', '<25', '>25', '>=25 <25', '', 'latest', '>=24 ||', '>=24 || bad', 'bad25', '>=25.0.0-dev']) {
    assert.equal(nodeSatisfiesEngines('25.0.0', range), false, range)
  }
})

async function preflight(values, settings = {}) {
  const fields = { OS: 'Linux', ARCH: 'x86_64', HOME: '/home/test', WRITE: 'yes', NODE: '/bin/node', NODEV: 'v25.0.0', NODEPLATFORM: 'linux', ...values }
  const pool = { async exec(_host, command) {
    assert.match(command, /@@PORTABLEV@@/u)
    assert.match(command, /@@NODEPLATFORM@@/u)
    return { stdout: Object.entries(fields).map(([key, value]) => `@@${key}@@${value}`).join('\n') }
  } }
  const result = await runPreflight({ pool }, {}, { settings })
  return { ...result, node: result.checks.find((row) => row.id === 'node') }
}

test('preflight reports system, cached portable, and download plans from the same range', async (t) => {
  await useManifest(t)
  const system = await preflight({ NODEV: 'v24.22.3' })
  assert.equal(system.node.state, 'ok')
  assert.equal(system.target.engines, engines)
  assert.equal(system.target.nodeMinimum, '24.22.3')
  for (const detail of [system.node.detail, system.node.detailEn]) assert.ok(detail.includes(engines))
  const portable = await preflight({ PORTABLEV: 'v26.13.1', PORTABLEPLATFORM: 'linux' })
  assert.equal(portable.node.state, 'ok')
  assert.match(portable.node.detail, /26\.13\.1/u)
  for (const values of [{}, { PORTABLEV: 'v26.13.0', PORTABLEPLATFORM: 'linux' }, { NODEV: 'v26.13.1', NODEPLATFORM: 'win32' }, { NODEV: 'v26.13.1', NODE: '/mnt/c/node' }]) {
    const report = await preflight(values)
    assert.equal(report.node.state, 'warn')
    assert.equal(report.target.portableNode, '24.22.3')
    for (const detail of [report.node.detail, report.node.detailEn]) assert.ok(detail.includes(engines))
  }
  const disabled = await preflight({}, { nodeVersion: '25.0.0' })
  assert.equal(disabled.node.state, 'error')
  assert.equal(disabled.ok, false)
})

test('malformed explicit portable versions cannot silently select a different download', async () => {
  for (const nodeVersion of ['garbage25', '>=25.0.0', 'v25.0', '24.22.3-rc.0', '27.0.0 extra', ' ', '24.22.3\n', 24]) {
    assert.throws(() => portableNodeVersion({ nodeVersion }), { code: 'runtime-version-invalid' })
    const report = await preflight({}, { nodeVersion })
    assert.equal(report.node.state, 'error')
    assert.equal(report.ok, false)
    assert.ok(report.node.hint && report.node.hintEn)
  }
})

test('unrecognized engines fail closed for system and cached portable Node', async (t) => {
  await useManifest(t, 'future >=24')
  const report = await preflight({ PORTABLEV: 'v26.13.1', PORTABLEPLATFORM: 'linux' })
  assert.equal(report.node.state, 'error')
  assert.equal(report.ok, false)
})

test('preview checks both installed Nodes without downloading; the installer rejects an incompatible cache', async (t) => {
  await useManifest(t)
  const runtimeRoot = '/runtime'
  const path = `${runtimeRoot}/node/bin/node`
  let cached = 'v26.13.0'
  const manager = {
    pool: {
      async exec(_host, command) {
        if (command.includes('command -v node')) return { stdout: '/usr/bin/node\nv25.0.0\nlinux\n' }
        assert.ok(command.includes(path))
        return { stdout: `${command.includes('node_path=') ? `${path}\n` : ''}${cached}\nlinux\n` }
      },
      async run(_host, command) {
        assert.equal(command, 'uname -m')
        return { stdout: 'x86_64' }
      }
    },
    async relabelExecutable() {},
    async ensureRemoteDir() { throw new Error('download needed') }
  }
  const preview = () => runtimeMethods.resolveCompatibleRuntimeNode.call(manager, {}, { settings: {}, runtimeRoot })
  const install = () => runtimeMethods.installPortableNode.call(manager, {}, { version: '24.22.3', runtimeRoot, engines })
  assert.equal(await preview(), '')
  await assert.rejects(install(), /download needed/u)
  cached = 'v26.13.1'
  assert.equal(await preview(), path)
  assert.equal(await install(), path)
})

test('ensureRuntimeInner rechecks the actual portable Node before touching dsh', async (t) => {
  await useManifest(t)
  const manager = {
    async hostHome() { return '/home/test' }, async ensureRemoteDir() {},
    async installPortableNode(_host, options) {
      assert.equal(options.version, '24.22.3')
      assert.equal(options.engines, engines)
      return '/runtime/node/bin/node'
    },
    pool: {
      async exec(_host, command) {
        assert.ok(command.includes('command -v node'))
        return { stdout: '/usr/bin/node\nv25.0.0\nlinux\n' }
      },
      async run(_host, command) {
        assert.ok(command.includes('/runtime/node/bin/node'))
        return { stdout: 'v26.13.0\nlinux\n' }
      }
    }
  }
  await assert.rejects(runtimeMethods.ensureRuntimeInner.call(manager, {}, { settings: {}, version: '0.7.0' }), /26\.13\.0/u)
})

for (const [probe, expected] of [['v25.0.0', false], ['v26.13.0', false], ['v26.13.1', true], ['v24.22.3', true]]) {
  test(`pinned dsh package requires its own engines.node before syntax check: ${probe}`, async () => {
    const commands = []
    const pool = { async exec(_host, command) {
      commands.push(command)
      if (command.startsWith('test -s ')) return { stdout: 'yes', code: 0 }
      if (command.includes('--check')) return { stdout: '', code: 0 }
      if (command.includes('-v')) return { stdout: `${probe}\n`, code: 0 }
      throw new Error(`unexpected command: ${command}`)
    } }
    const result = await runtimeMethods.verifyInstalledDsh.call({ pool }, {}, {
      version: '0.8.0', manifestLoaded: true, binPath: '/runtime/bin.js', nodeBin: '/opt/node',
      manifest: { name: '@deepseek-ai/dsh', version: '0.8.0', engines: { node: engines } }
    })
    assert.equal(result.valid, expected)
    assert.equal(commands.some((command) => command.includes('--check')), expected)
    assert.ok(commands.some((command) => command.includes('/opt/node') && command.includes('-v')))
  })
}
