// `runtimeCheck` feeds the wizard's "already installed / needs update" preview.
// It used to answer `installedVersion: <requested>` from `test -f <entry binary>`
// alone, so a `dsh-0.6.0` directory holding another package, an empty or
// syntax-invalid entrypoint, or nothing but that one file still reported 0.6.0
// as installed and not outdated. Every assertion below asks what the host can
// actually prove, using only fake-pool commands — no npm install, registry, or
// network. Preview checks never download portable Node.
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

function fakePool({ packages = {}, dirs = [], binaries = [], emptyBinaries = [], syntaxInvalid = [], syntaxTransport = [], failCats = [], failLs = false, systemNodeVersion = 'v999.0.0', systemNodePlatform = 'linux', systemNodePresent = true, portableVersion = '' } = {}) {
  const commands = []
  const result = (stdout = '', code = 0) => ({ stdout, stderr: '', code })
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
      if (command.includes('node_path=$(command -v node')) {
        return result(systemNodePresent ? `${NODE_BIN}\n${systemNodeVersion}\n${systemNodePlatform}\n` : '')
      }
      if (command.includes('portable_node_path=') || command.includes(`${RUNTIME_ROOT}/node/bin/node`)) {
        return result(portableVersion ? `${RUNTIME_ROOT}/node/bin/node\n${portableVersion}\nlinux\n` : '')
      }
      if (command.startsWith('test -s ')) {
        const path = unquote(command.slice('test -s '.length).replace(/ && printf yes$/u, ''))
        const nonempty = binaries.includes(path) && !emptyBinaries.includes(path)
        return result(nonempty ? 'yes' : '', nonempty ? 0 : 1)
      }
      if (command.includes('--check')) {
        const path = command.slice(command.indexOf('--check') + '--check'.length).trim().replace(/^'|'$/gu, '')
        if (syntaxTransport.includes(path)) throw transportFailure()
        return result('', syntaxInvalid.includes(path) ? 1 : 0)
      }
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
        if (command.includes('tail -n 8')) {
          const candidates = names.slice(-8)
          return result(candidates.length ? `${candidates.join('\n')}\n` : '')
        }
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

test('an exact version with a wrong root package name is not present', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@other/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '', 'a different package identity is not DSH version evidence')
})

test('an exact package with an empty entrypoint is not present', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')],
    emptyBinaries: [binFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '0.6.0')
})

test('an exact package with syntax-invalid entrypoint is not present', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')],
    syntaxInvalid: [binFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '0.6.0')
})

test('runtimeCheck fails closed without a compatible system or portable Node and does not install one', async () => {
  const { pool, report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')],
    systemNodeVersion: 'v10.0.0'
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(pool.commands.some((command) => command.includes('--check')), false)
  assert.equal(pool.commands.some((command) => /curl|wget|tar -xzf|npm install/u.test(command)), false)
})

test('a compatible already-installed portable Node can syntax-check the runtime without downloading', async () => {
  const { pool, report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')],
    systemNodeVersion: 'v10.0.0',
    portableVersion: 'v999.0.0'
  })
  const state = await report
  assert.equal(state.present, true)
  const syntaxCommands = pool.commands.filter((command) => command.includes('--check'))
  assert.equal(syntaxCommands.length, 1)
  assert.ok(syntaxCommands[0].startsWith("NODE_OPTIONS='' "))
  assert.ok(syntaxCommands[0].includes(`${RUNTIME_ROOT}/node/bin/node`))
  assert.ok(pool.commands.some((command) => command.startsWith('test -s ')))
  assert.ok(pool.commands.some((command) => command.includes('node_path=$(command -v node') && command.includes("NODE_OPTIONS=''")))
  assert.equal(pool.commands.some((command) => /curl|wget|tar -xzf|npm install/u.test(command)), false)
})

test('a syntax-check transport failure propagates instead of reporting the runtime absent', async () => {
  const { pool, report } = check('0.6.0', {
    packages: { [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }) },
    dirs: [dshRootFor('0.6.0')],
    syntaxTransport: [binFor('0.6.0')]
  })
  await assert.rejects(report, (error) => {
    assert.equal(error.code, 'remote-connection-timeout')
    return true
  })
  assert.equal(pool.commands.some((command) => command.includes('dist.unpackedSize')), false)
})


test('the preview falls back to the newest lower candidate that passes all runtime checks', async () => {
  const { pool, report } = check('0.6.0', {
    packages: {
      [pkgFor('0.9.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.9.5' }),
      [pkgFor('0.8.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.7.9' })
    },
    dirs: [dshRootFor('0.8.0'), dshRootFor('0.9.0')],
    binaries: [binFor('0.8.0'), binFor('0.9.0')],
    syntaxInvalid: [binFor('0.9.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '0.7.9', 'fallback reports the verified package root version, not the directory name')
  assert.equal(state.outdated, true)
  assert.equal(state.installPath, dshRootFor('0.6.0'), 'the preview continues targeting the requested install directory')
  assert.deepEqual(pool.commands.filter((command) => command.startsWith('cat ')), [
    `cat '${pkgFor('0.6.0')}' 2>/dev/null`,
    `cat '${pkgFor('0.9.0')}' 2>/dev/null`,
    `cat '${pkgFor('0.8.0')}' 2>/dev/null`
  ], 'candidate manifests are visited newest-to-oldest, without rereading the requested version')
  assert.deepEqual(
    pool.commands.filter((command) => command.includes('--check')).map((command) => command.slice(command.indexOf('--check') + '--check'.length).trim()),
    [`'${binFor('0.9.0')}'`, `'${binFor('0.8.0')}'`],
    'each identity-matching candidate receives a syntax check until one succeeds'
  )
})

test('fallback does not reread a requested candidate already checked for presence', async () => {
  const { pool, report } = check('0.6.0', {
    packages: {
      [pkgFor('0.6.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.6.0' }),
      [pkgFor('0.5.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.5.0' })
    },
    dirs: [dshRootFor('0.5.0'), dshRootFor('0.6.0')],
    binaries: [binFor('0.5.0'), binFor('0.6.0')],
    syntaxInvalid: [binFor('0.6.0')]
  })
  const state = await report
  assert.equal(state.installedVersion, '0.5.0')
  assert.deepEqual(pool.commands.filter((command) => command.startsWith('cat ')), [
    `cat '${pkgFor('0.6.0')}' 2>/dev/null`,
    `cat '${pkgFor('0.5.0')}' 2>/dev/null`
  ], 'the requested candidate is reused from the first read rather than read a second time')
})

test('fallback scans at most the eight newest directory candidates in descending order', async () => {
  const versions = Array.from({ length: 10 }, (_, index) => `0.7.${index + 1}`)
  const packages = Object.fromEntries(versions.map((candidate) => [
    pkgFor(candidate),
    prettyPkg({ name: '@other/dsh', version: candidate })
  ]))
  const { pool, report } = check('0.6.0', {
    packages,
    dirs: versions.map(dshRootFor),
    binaries: []
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '')
  assert.deepEqual(pool.commands.filter((command) => command.startsWith('cat ')), [
    `cat '${pkgFor('0.6.0')}' 2>/dev/null`,
    ...versions.slice(2).reverse().map((candidate) => `cat '${pkgFor(candidate)}' 2>/dev/null`)
  ], 'the highest eight directory names are read in descending order; older candidates stay unprobed')
  const listing = pool.commands.find((command) => command.startsWith('ls -1d '))
  assert.ok(listing?.includes('tail -n 8'), 'remote enumeration is bounded before it returns candidates')
})

test('fallback fails closed without a compatible already-installed Node', async () => {
  const { pool, report } = check('0.6.0', {
    packages: { [pkgFor('0.7.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.7.0' }) },
    dirs: [dshRootFor('0.7.0')],
    binaries: [binFor('0.7.0')],
    systemNodeVersion: 'v16.0.0'
  })
  const state = await report
  assert.equal(state.installedVersion, '')
  assert.equal(state.outdated, false)
  assert.equal(pool.commands.some((command) => command.includes('--check')), false)
  assert.equal(pool.commands.some((command) => /(?:npm install|curl |wget |tar -x)/u.test(command)), false)
})

test('syntax transport failure for a fallback candidate propagates', async () => {
  const { pool, report } = check('0.6.0', {
    packages: { [pkgFor('0.7.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.7.0' }) },
    dirs: [dshRootFor('0.7.0')],
    binaries: [binFor('0.7.0')],
    syntaxTransport: [binFor('0.7.0')]
  })
  await assert.rejects(report, (error) => {
    assert.equal(error.code, 'remote-connection-timeout')
    return true
  })
  assert.equal(pool.commands.some((command) => command.includes('dist.unpackedSize')), false)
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
    binaries: [binFor('0.4.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '0.4.0')
  assert.equal(state.outdated, true)
  assert.equal(state.sizeBytes, Number(SIZE), 'the install estimate is still offered for a first install here')
})

test('a deployed directory with a different root package name is not reported as an installed dsh version', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.7.0')]: prettyPkg({ name: '@other/dsh', version: '0.7.0' }) },
    dirs: [dshRootFor('0.7.0')]
  })
  const state = await report
  assert.equal(state.present, false)
  assert.equal(state.installedVersion, '')
  assert.equal(state.outdated, false)
})


test('a lying directory name is not trusted for another version either', async () => {
  const { report } = check('0.6.0', {
    packages: { [pkgFor('0.4.0')]: prettyPkg({ name: '@deepseek-ai/dsh', version: '0.3.0' }) },
    dirs: [dshRootFor('0.4.0')],
    binaries: [binFor('0.4.0')]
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
    binaries: [binFor('0.7.0')]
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