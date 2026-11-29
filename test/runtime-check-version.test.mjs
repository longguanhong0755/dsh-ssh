// `runtimeCheck` feeds the wizard's "already installed / needs update" preview.
// It used to answer `installedVersion: <requested>` from `test -f <entry binary>`
// alone, so a `dsh-0.6.0` directory that held another version, a corrupt
// package.json, or nothing but that one file still reported 0.6.0 as installed
// and not outdated. Every assertion below therefore asks what the host can
// actually prove, and the fake pool emulates exactly the commands the real one
// would run — no npm, no registry, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteManager } from '../lib/remote.js'

const HOST = { id: 'runtime-check-host', name: 'fixture-host' }
const HOME = '/home/fixture'
const RUNTIME_ROOT = `${HOME}/.dsh-remote/runtime`
const NODE_BIN = '/opt/node/bin/node'
const NPM_BIN = '/opt/node/bin/npm'
const SIZE = '1234567'

const dshRootFor = (version) => `${RUNTIME_ROOT}/dsh-${version}`
const pkgFor = (version) => `${dshRootFor(version)}/node_modules/@deepseek-ai/dsh/package.json`
const binFor = (version) => `${dshRootFor(version)}/node_modules/@deepseek-ai/dsh/lib/bin.js`

/** A package.json as `npm` writes it. */
const prettyPkg = (fields) => `${JSON.stringify(fields, null, 2)}\n`

/** A `cat` that completed remotely with a failure status: the file is missing or
 * unreadable, and `2>/dev/null` hides why. */
const nonzero = () => ({ stdout: '', stderr: '', code: 1 })

/** A pool rejection (SSH transport / command timeout), not a remote exit. */
const transportFailure = () => Object.assign(new Error('远程命令超时（20s）'), { code: 'remote-connection-timeout' })

function fakePool({ packages = {}, dirs = [], binaries = [], failCats = [], failLs = false } = {}) {
  const commands = []
  const result = (stdout = '') => ({ stdout, stderr: '', code: 0 })
  const unquote = (token) => token.replace(/^'([\s\S]*)'$/u, '$1')
  const pool = {
    commands,
    async run(_host, command) {
      commands.push(command)
      if (command === 'printf %s "$HOME"') return result(HOME)
      throw new Error(`unexpected fake run: ${command}`)
    },
    async exec(_host, command) {
      commands.push(command)
      if (command.startsWith('cat ')) {
        // `cat` of a file that is not there still completes remotely: with
        // `2>/dev/null` the caller sees an empty stdout and a non-zero code.
        const path = unquote(command.slice('cat '.length).replace(/ 2>\/dev\/null$/u, ''))
        if (failCats.includes(path)) throw transportFailure()
        if (!Object.hasOwn(packages, path)) return nonzero()
        return result(packages[path])
      }
      if (command.startsWith('test -f ')) {
        const path = unquote(command.slice('test -f '.length).replace(/ && printf yes$/u, ''))
        return result(binaries.includes(path) ? 'yes' : '')
      }
      if (command.startsWith('ls -1d ')) {
        if (failLs) throw transportFailure()
        // Emulate `… | sed 's#^.*/dsh-##' | sort -V | tail -1`: the caller sees
        // directory *names*, not paths.
        const names = dirs
          .map((dir) => dir.slice(dir.lastIndexOf('/dsh-') + '/dsh-'.length))
          .sort((left, right) => new Intl.Collator(undefined, { numeric: true }).compare(left, right))
        return result(names.length ? `${names[names.length - 1]}\n` : '')
      }
      if (command === 'command -v node 2>/dev/null || true') return result(`${NODE_BIN}\n`)
      if (command.startsWith('command -v ')) return result(`${NPM_BIN}\n`)
      if (command.includes('dist.unpackedSize')) return result(`${SIZE}\n`)
      throw new Error(`unexpected fake exec: ${command}`)
    }
  }
  return pool
}

function check(version, fixture) {
  const pool = fakePool({ binaries: [binFor(version)], ...fixture })
  const manager = new RemoteManager({ dshHome: '/tmp/dsh-runtime-check', pool, store: { settings: { dshVersion: version } } })
  return { pool, report: manager.runtimeCheck(HOST, { version, settings: {} }) }
}

test('an exact package with its entry binary is present and size is not probed', async () => {
  const { pool, report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.present, true)
  assert.equal(state.installedVersion, '0.6.0')
  assert.equal(state.outdated, false)
  assert.equal(state.sizeBytes, null)
  assert.equal(state.installPath, dshRootFor('0.6.0'))
  assert.equal(pool.commands.some((command) => command.includes('npm view')), false, 'a present runtime needs no size estimate')
})

test('a package whose root version differs is not present and reports the version it really has', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.4.0' }) },
    dirs: [dshRootFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.present, false, 'the directory name is not evidence of the version it contains')
  assert.equal(state.installedVersion, '0.4.0')
  assert.equal(state.outdated, true)
})

test('a nested metadata.version never becomes the installed version', async () => {
  const { report } = check('0.6.0', {
    packages: {
      [pkgFor('0.6.0')]: '{"name":"@deepseek-ai/dsh","metadata":{"version":"0.6.0"},"version":"0.4.0"}\n'
    },
    dirs: [dshRootFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '0.4.0', 'the root version decides, even when a nested decoy matches the request')
  assert.equal(state.outdated, true)
})

test('a directory with no package.json is not present and claims no version', async () => {
  const { report } = check('0.6.0', { dirs: [dshRootFor('0.6.0')] })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '', 'no readable package means no version evidence at all')
  assert.equal(state.outdated, false)
})

test('a corrupt package.json is not present and claims no version', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: 'not json at all\n' },
    dirs: [dshRootFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '')
  assert.equal(state.outdated, false)
})

test('an exact package without its entry binary is not present but keeps the read version', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')],
    binaries: []
  })
  const state = await report
  assert.equal(state.present, false, 'an incomplete runtime still needs the install')
  assert.equal(state.installedVersion, '0.6.0', 'this is the version the package.json actually reads')
  assert.equal(state.outdated, false, 'an incomplete install is not an outdated one')
})

test('a valid prerelease is present when its package matches', async () => {
  const { report } = check('0.6.0-rc.1', {
    packages: { [pkgFor('0.6.0-rc.1')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0-rc.1' }) },
    dirs: [dshRootFor('0.6.0-rc.1')]
  })
  const state = await report
  assert.equal(state.present, true)
  assert.equal(state.installedVersion, '0.6.0-rc.1')
})

test('another deployed version is reported when the requested one is absent', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.4.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.4.0' }) },
    dirs: [dshRootFor('0.4.0')],
    binaries: []
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '0.4.0')
  assert.equal(state.outdated, true)
  assert.equal(state.sizeBytes, Number(SIZE), 'the install estimate is still offered for a first install here')
})

test('a lying directory name is not trusted for another version either', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.4.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.3.0' }) },
    dirs: [dshRootFor('0.4.0')],
    binaries: []
  })
  const state = await report
  assert.equal(state.installedVersion, '0.3.0', 'the package.json decides, not the directory it sits in')
  assert.equal(state.outdated, true)
})

test('an unreadable other version claims no installed version', async () => {
  const { report } = check('0.6.0', { dirs: [dshRootFor('0.4.0')], binaries: [] })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '', 'a bare directory name is not an authoritative version')
  assert.equal(state.outdated, false)
})

test('a host with no runtime at all is a plain install', async () => {
  const { report } = check('0.6.0', { binaries: [] })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '')
  assert.equal(state.outdated, false)
  assert.equal(state.sizeBytes, Number(SIZE))
})

test('a missing package.json with a non-zero exit is still "not installed"', async () => {
  const { pool, report } = check('0.6.0', { dirs: [dshRootFor('0.6.0')] })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '')
  assert.ok(
    pool.commands.some((command) => command.startsWith('cat ')),
    'the evidence comes from the package read, not from the entry binary'
  )
  assert.ok(
    pool.commands.some((command) => command.includes('dist.unpackedSize')),
    'an install preview may still estimate the download'
  )
})

test('a transport failure while reading the package propagates instead of reporting an install', async () => {
  // Answering "not installed" here was worse than an error: the wizard offered a
  // first install for a host that may already run a healthy runtime.
  const { pool, report } = check('0.6.0', {
    dirs: [dshRootFor('0.4.0')],
    binaries: [],
    failCats: [pkgFor('0.6.0')]
  })
  await assert.rejects(report, (error) => {
    assert.equal(error.code, 'remote-connection-timeout')
    return true
  })
  assert.equal(
    pool.commands.some((command) => command.includes('dist.unpackedSize')),
    false,
    'no size estimate may be requested after a failed read'
  )
})

test('a transport failure on the other version also propagates', async () => {
  const { pool, report } = check('0.6.0', {
    dirs: [dshRootFor('0.4.0')],
    binaries: [],
    failCats: [pkgFor('0.4.0')]
  })
  await assert.rejects(report, (error) => {
    assert.equal(error.code, 'remote-connection-timeout')
    return true
  })
  assert.equal(
    pool.commands.some((command) => command.includes('dist.unpackedSize')),
    false,
    'a failed read must not be retried as an install preview'
  )
})

test('a transport failure while listing deployed runtimes propagates too', async () => {
  // The listing resolves even when nothing is deployed; a rejection is the
  // transport dying, and answering '' would report an unreachable host as empty.
  const { pool, report } = check('0.6.0', { dirs: [], binaries: [], failLs: true })
  await assert.rejects(report, (error) => {
    assert.equal(error.code, 'remote-connection-timeout')
    return true
  })
  assert.equal(
    pool.commands.some((command) => command.includes('dist.unpackedSize')),
    false,
    'no install preview may follow a failed listing'
  )
})

test('the preview reports the newest deployed runtime, not the requested directory\'s stale package', async () => {
  // The requested directory is named after the version the wizard would install,
  // but its contents are whatever was last unpacked there. Reporting that package
  // (0.4.0) hides a newer runtime (0.7.0) that is genuinely deployed: the wizard
  // reads `installedVersion` as the "update from" version, so the people deciding
  // would be told the host runs a build it no longer runs.
  const { pool, report } = check('0.6.0', {
    packages: {
      [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.4.0' }),
      [pkgFor('0.7.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.7.0' })
    },
    dirs: [dshRootFor('0.6.0'), dshRootFor('0.7.0')],
    binaries: []
  })
  const state = await report
  assert.equal(state.present, false, 'the requested version is not deployed under its own name')
  assert.equal(state.installedVersion, '0.7.0', 'the newest authoritative deployment is the one the host runs')
  assert.equal(state.outdated, true)
  assert.equal(state.installPath, dshRootFor('0.6.0'), 'the install still targets the requested version directory')

  // Both reads must be real, and the newer one must be read rather than assumed
  // from its directory name.
  assert.deepEqual(
    pool.commands.filter((command) => command.startsWith('cat ')),
    [
      `cat '${pkgFor('0.6.0')}' 2>/dev/null`,
      `cat '${pkgFor('0.7.0')}' 2>/dev/null`
    ],
    'the requested package and the newest candidate must both be read from disk'
  )
})