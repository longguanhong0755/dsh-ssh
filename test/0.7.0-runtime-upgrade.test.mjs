import assert from 'node:assert/strict'
import test from 'node:test'
import { RemoteManager } from '../lib/remote.js'
import { publicHost } from '../lib/routes/support.js'

const host = { id: 'h', name: 'fake', serviceState: 'running' }
const version = '0.7.0'
const root = '/home/fake/.dsh-remote/runtime'

test('force preparation failure never deletes or installs into the current deployment', async () => {
  const commands = []
  const pool = {
    async run(_, command) {
      commands.push(command)
      return { code: 0, stdout: '' }
    },
    async exec(_, command) {
      commands.push(command)
      if (command.startsWith('command -v node')) return { code: 0, stdout: '/usr/bin/node\nv24.22.3\nlinux' }
      if (command.includes('grep -m1')) throw new Error('preparation failed')
      return { code: 0, stdout: '' }
    }
  }
  const manager = new RemoteManager({ pool, store: { settings: {}, workspaces: [] } })
  manager.hostHome = async () => '/home/fake'
  manager.acquireInstallLock = async () => ({ release() {} })
  await assert.rejects(manager.ensureRuntime(host, { version, force: true }), /preparation failed/u)
  assert.ok(!commands.some(command => command.includes(`rm -rf '${root}/dsh-${version}'`)))
  assert.ok(commands.some(command => command.includes('grep -m1') && command.includes(`${root}/.stage-`)))
})

// ---------------------------------------------------------------------------
// Transactional switch harness
// ---------------------------------------------------------------------------

const HOME = '/home/fake'

function runtimeLayout(home, dshVersion) {
  const runtimeRoot = `${home}/.dsh-remote/runtime`
  const dshRoot = `${runtimeRoot}/dsh-${dshVersion}`
  return {
    runtimeRoot,
    dshRoot,
    dshBin: `${dshRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
    dshPkg: `${dshRoot}/node_modules/@deepseek-ai/dsh/package.json`
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function addAncestors(set, filePath) {
  const parts = String(filePath).split('/').filter(Boolean)
  let current = ''
  for (const part of parts) {
    current += `/${part}`
    set.add(current)
  }
  if (!parts.length) set.add('/')
}

function runningStatus() {
  return { state: 'running', active: true, subState: 'running', httpStatus: '200' }
}

function stoppedStatus() {
  return { state: 'stopped', active: false, subState: 'dead' }
}

function makeRemote({ dirs = [], files = {}, controls = {} } = {}) {
  const dirsSet = new Set()
  const filesMap = new Map()
  for (const dir of dirs) addAncestors(dirsSet, dir)
  for (const [filePath, content] of Object.entries(files)) {
    addAncestors(dirsSet, filePath)
    filesMap.set(filePath, typeof content === 'string' ? { content, mode: 0o600 } : content)
  }
  const state = {
    dirs: dirsSet,
    files: filesMap,
    commands: [],
    runs: [],
    execs: [],
    writes: [],
    acquired: 0,
    released: 0,
    installedDirs: new Set(),
    cleanedStages: []
  }

  const exists = (target) => dirsSet.has(target) || [...filesMap.keys()].some((filePath) => filePath === target || filePath.startsWith(`${target}/`))
  const movePrefix = (from, to) => {
    if (!exists(from)) return false
    for (const dir of [...dirsSet]) {
      if (dir === from || dir.startsWith(`${from}/`)) {
        dirsSet.delete(dir)
        dirsSet.add(to + dir.slice(from.length))
      }
    }
    addAncestors(dirsSet, to)
    for (const [filePath, data] of [...filesMap]) {
      if (filePath === from || filePath.startsWith(`${from}/`)) {
        filesMap.delete(filePath)
        filesMap.set(to + filePath.slice(from.length), data)
      }
    }
    return true
  }
  const quoted = (text) => [...String(text).matchAll(/'([^']*)'/g)].map((match) => match[1])

  const pool = {
    async run(_host, command) {
      state.commands.push(command)
      state.runs.push(command)

      if (command.includes('@@OLD-MOVED@@')) {
        const match = command.match(/^if \[ -e '([^']+)' \]; then mv '([^']+)' '([^']+)' 2>\/dev\/null && printf '@@OLD-MOVED@@'/)
        assert.ok(match, `unexpected old-move command: ${command}`)
        const target = match[2]
        const backup = match[3]
        if (controls.failOld === 'transport') throw new Error('old move transport lost')
        if (controls.failOld === 'marker') return { code: 0, stdout: '@@OLD-FAILED@@\n' }
        if (!exists(target)) return { code: 0, stdout: '@@OLD-ABSENT@@\n' }
        movePrefix(target, backup)
        return { code: 0, stdout: '@@OLD-MOVED@@\n' }
      }
      if (command.includes('@@STAGE-MOVED@@')) {
        const match = command.match(/^if \[ -e '([^']+)' \]; then mv '([^']+)' '([^']+)' 2>\/dev\/null && printf '@@STAGE-MOVED@@'/)
        assert.ok(match, `unexpected stage-move command: ${command}`)
        const stage = match[2]
        const target = match[3]
        if (controls.failStage === 'transport') throw new Error('stage move transport lost')
        if (controls.failStage === 'marker') return { code: 0, stdout: '@@STAGE-FAILED@@\n' }
        if (!exists(stage)) return { code: 0, stdout: '@@STAGE-MISSING@@\n' }
        movePrefix(stage, target)
        if (controls.failStage === 'marker-after-move') return { code: 0, stdout: '@@STAGE-FAILED@@\n' }
        return { code: 0, stdout: '@@STAGE-MOVED@@\n' }
      }
      if (command.includes('@@RESTORED@@')) {
        for (const line of command.split('\n')) {
          const match = line.match(/^if \[ (\d) = 1 \] && \[ -e '([^']+)' \] && \[ ! -e '([^']+)' \]; then mv '([^']+)' '([^']+)'; fi$/)
          if (!match || match[1] !== '1') continue
          const from = match[4]
          const to = match[5]
          if (exists(from) && !exists(to)) movePrefix(from, to)
        }
        return { code: 0, stdout: '@@RESTORED@@\n' }
      }
      if (command.includes('install.pid') && command.includes('rm -rf ')) {
        const match = command.match(/rm -rf '([^']+)'/)
        assert.ok(match && match[1].includes('/.stage-'), `cleanup must only target a staging directory: ${command}`)
        const stageDir = match[1]
        for (const dir of [...dirsSet]) {
          if (dir === stageDir || dir.startsWith(`${stageDir}/`)) dirsSet.delete(dir)
        }
        for (const [filePath] of [...filesMap]) {
          if (filePath === stageDir || filePath.startsWith(`${stageDir}/`)) filesMap.delete(filePath)
        }
        state.cleanedStages.push(stageDir)
        return { code: 0, stdout: '' }
      }
      if (command.includes('mkdir -p')) {
        const dir = quoted(command)[0]
        if (dir) addAncestors(dirsSet, dir)
        return { code: 0, stdout: '' }
      }
      if (command === 'printf %s "$HOME"') return { code: 0, stdout: `${HOME}\n` }
      if (command === 'uname -m') return { code: 0, stdout: 'x86_64\n' }
      return { code: 0, stdout: '' }
    },
    async exec(_host, command) {
      state.commands.push(command)
      state.execs.push(command)

      if (command.startsWith('command -v node')) return { code: 0, stdout: '/usr/bin/node\nv24.22.3\nlinux\n' }
      if (command.includes('@@HEARTBEAT-OK@@')) return { code: 0, stdout: '@@HEARTBEAT-OK@@\n' }
      if (command.includes('status=@@RELEASED@@')) {
        state.released += 1
        return { code: 0, stdout: '@@RELEASED@@\n' }
      }
      if (command.includes('status=@@LOCK-MALFORMED@@') && command.includes('@@ACQUIRED@@')) {
        state.acquired += 1
        return { code: 0, stdout: '@@ACQUIRED@@\n' }
      }
      if (command.includes('@@CLEANED@@')) return { code: 0, stdout: '@@CLEANED@@\n' }
      if (command.includes("printf 'T'") && command.includes("printf 'B'") && command.includes("printf 'S'")) {
        if (controls.probeThrows) throw new Error('probe transport lost')
        const paths = [...command.matchAll(/\[ -e '([^']+)' \]/g)].map((match) => match[1])
        let flags = ''
        if (exists(paths[0])) flags += 'T'
        if (exists(paths[1])) flags += 'B'
        if (exists(paths[2])) flags += 'S'
        return { code: 0, stdout: `${flags}\n` }
      }
      if (command.includes('grep -m1')) {
        if (controls.grepThrows) throw new Error('preparation failed')
        const pkgPath = quoted(command)[0]
        const content = filesMap.get(pkgPath)?.content || ''
        const found = content.match(/"version"\s*:\s*"([^"]+)"/)
        return { code: 0, stdout: found ? `  "version": "${found[1]}",\n` : '' }
      }
      if (command.startsWith('cat ') && command.includes('/install.exit')) {
        const exitPath = quoted(command)[0]
        const dshRoot = exitPath.replace(/\/install\.exit$/u, '')
        const installState = controls.install || {}
        if (!state.installedDirs.has(dshRoot)) {
          state.installedDirs.add(dshRoot)
          addAncestors(dirsSet, dshRoot)
          const manifest = {
            name: '@deepseek-ai/dsh',
            version: installState.version || controls.installVersion || version,
            engines: { node: installState.engines || controls.installEngines || '>=20' }
          }
          filesMap.set(`${dshRoot}/node_modules/@deepseek-ai/dsh/package.json`, { content: JSON.stringify(manifest), mode: 0o600 })
          filesMap.set(`${dshRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`, { content: '// bin\n', mode: 0o600 })
        }
        return { code: 0, stdout: '0\n' }
      }
      if (command.startsWith('cat ')) {
        const target = quoted(command)[0]
        const file = filesMap.get(target)
        if (file) return { code: 0, stdout: file.content }
        return { code: 0, stdout: '' }
      }
      if (command.startsWith('test -s ') && command.includes('printf yes')) {
        const target = quoted(command)[0]
        const file = filesMap.get(target)
        return { code: 0, stdout: file && file.content.length > 0 ? 'yes' : '' }
      }
      if (command.startsWith("NODE_OPTIONS='' ") && command.endsWith(' -v')) {
        return { code: 0, stdout: `${controls.nodeVersion || 'v24.22.3'}\n` }
      }
      if (command.startsWith("NODE_OPTIONS='' ") && command.includes(' --check ')) {
        return { code: 0, stdout: '' }
      }
      if (command.includes('setsid nohup sh -c')) return { code: 0, stdout: 'ok\n' }
      return { code: 0, stdout: '' }
    },
    async writeFile(_host, filePath, content, mode) {
      state.commands.push(`writeFile ${filePath}`)
      addAncestors(dirsSet, filePath)
      filesMap.set(filePath, { content: String(content), mode })
      state.writes.push({ path: filePath, content: String(content), mode })
    }
  }
  return { pool, state, exists, movePrefix, filesMap, dirsSet }
}

function makeWorkspace(id, overrides = {}) {
  const oldVersion = overrides.dshVersion || '0.6.0'
  const layout = runtimeLayout(HOME, oldVersion)
  return {
    id,
    hostId: 'h',
    name: `ws-${id}`,
    remotePath: `/srv/${id}`,
    home: HOME,
    dshHome: '',
    username: 'dev',
    nodeBin: '/usr/bin/node',
    nodeDir: '/usr/bin',
    dshBin: layout.dshBin,
    dshVersion: oldVersion,
    serviceKind: 'none',
    unit: '',
    unitPath: '',
    startPath: `/srv/${id}/start.sh`,
    stopPath: `/srv/${id}/stop.sh`,
    pidFile: `/srv/${id}/dsh.pid`,
    logPath: `/srv/${id}/service.log`,
    wsRoot: `/srv/${id}`,
    port: 34400,
    desiredState: 'running',
    ...overrides
  }
}

function makeHarness({ settings = { dshVersion: '0.7.0' }, workspaces = [], dirs = [], files = {}, statuses = {}, controls = {}, hostOverrides = {} } = {}) {
  const targetHost = {
    id: 'h',
    name: 'fake',
    host: 'fake.example.com',
    serviceState: 'running',
    logs: [],
    ...hostOverrides
  }
  const saves = []
  const env = {
    calls: [],
    probes: [],
    logs: [],
    statuses: { ...statuses },
    stopHook: null,
    startHook: null
  }
  const store = {
    settings,
    workspaces,
    host: (id) => (id === targetHost.id ? targetHost : null),
    exclusiveDepth: 0,
    failNextSave: false,
    failSaveWhen: null,
    saveAttempts: 0,
    async runExclusive(fn) {
      this.exclusiveDepth += 1
      try {
        return await fn()
      } finally {
        this.exclusiveDepth -= 1
      }
    },
    async save() {
      this.saveAttempts += 1
      const targetedFailure = typeof this.failSaveWhen === 'function'
        && this.failSaveWhen(clone(targetHost.runtimeUpgrade), this)
      if (this.failNextSave || targetedFailure) {
        this.failNextSave = false
        saves.push({ failed: true, inExclusive: this.exclusiveDepth > 0, record: clone(targetHost.runtimeUpgrade) })
        throw new Error('disk full')
      }
      saves.push({ failed: false, inExclusive: this.exclusiveDepth > 0, record: clone(targetHost.runtimeUpgrade) })
    },
    async patchWorkspace(id, patch) {
      const workspace = this.workspaces.find((row) => row.id === id)
      if (workspace) Object.assign(workspace, patch)
    }
  }
  const remote = makeRemote({ dirs, files, controls })
  const manager = new RemoteManager({ pool: remote.pool, store })
  manager.statusUncached = async (_host, workspace) => {
    env.probes.push(workspace.id)
    return env.statuses[workspace.id] || { state: 'unreachable' }
  }
  manager.stopWorkspace = async (_host, workspace) => {
    env.calls.push({ op: 'stop', id: workspace.id, dshVersion: workspace.dshVersion, dshBin: workspace.dshBin, desiredState: workspace.desiredState })
    if (env.stopHook) return env.stopHook(workspace, env)
    workspace.desiredState = 'stopped'
    await store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    env.statuses[workspace.id] = stoppedStatus()
  }
  manager.startWorkspace = async (_host, workspace, options) => {
    env.calls.push({ op: 'start', id: workspace.id, dshVersion: workspace.dshVersion, dshBin: workspace.dshBin, refresh: options?.refresh })
    if (env.startHook) return env.startHook(workspace, env)
    workspace.desiredState = 'running'
    env.statuses[workspace.id] = runningStatus()
    return env.statuses[workspace.id]
  }
  manager.resolveNpm = async () => '/usr/bin/npm'
  const onLog = (line) => env.logs.push(line)
  return { manager, store, host: targetHost, remote, env, saves, onLog, controls }
}

function stageRuntime(stageId, dshVersion, home = HOME) {
  const layout = runtimeLayout(home, dshVersion)
  const stageRoot = `${layout.runtimeRoot}/.stage-${stageId}`
  return {
    nodeBin: '/usr/bin/node',
    nodeDir: '/usr/bin',
    dshBin: `${stageRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
    dshRoot: stageRoot,
    dshVersion,
    home,
    root: `${home}/.dsh-remote`
  }
}

// ---------------------------------------------------------------------------
// reinstallRuntime contract
// ---------------------------------------------------------------------------

test('reinstallRuntime validates the version first and delegates to the force install transaction', async () => {
  const harness = makeHarness({
    settings: { dshVersion: '0.7.0' },
    dirs: [root],
    controls: {}
  })
  const seen = []
  const delegate = harness.manager.ensureRuntime
  harness.manager.ensureRuntime = async (target, options) => {
    seen.push(options)
    return { ok: true }
  }
  const log = () => {}
  const bridge = { invalidateProfiles: () => {} }
  const signal = new AbortController().signal

  for (const bad of ['../x', '0.7.0\nrm', 'v0.7.0', ' ', 42]) {
    await assert.rejects(
      harness.manager.reinstallRuntime(harness.host, { version: bad, onLog: log, bridge, signal }),
      (error) => error.code === 'runtime-version-invalid' && error.message === 'dsh 版本格式无效'
    )
  }
  assert.equal(seen.length, 0, 'invalid versions never reach the install entry')

  const result = await harness.manager.reinstallRuntime(harness.host, { version: '0.7.0-beta.1', onLog: log, bridge, signal })
  assert.deepEqual(result, { ok: true })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].version, '0.7.0-beta.1')
  assert.equal(seen[0].force, true)
  assert.equal(seen[0].onLog, log)
  assert.equal(seen[0].bridge, bridge)
  assert.equal(seen[0].signal, signal)

  await harness.manager.reinstallRuntime(harness.host, { onLog: log })
  assert.equal(seen.length, 2)
  assert.equal(seen[1].version, '0.7.0', 'an omitted version resolves from settings')

  harness.manager.ensureRuntime = delegate
})

// ---------------------------------------------------------------------------
// Successful switches
// ---------------------------------------------------------------------------

test('switching to a new version keeps the old runtime, rewrites every workspace of the host and restarts only running ones', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const newLayout = runtimeLayout(HOME, '0.7.0')
  const stageId = 's1'
  const stage = stageRuntime(stageId, '0.7.0')
  const backupRoot = `${root}/.old-${stageId}`

  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running', serviceKind: 'none' })
  const w2 = makeWorkspace('w2', {
    name: 'web',
    dshBin: oldLayout.dshBin,
    dshVersion: '0.6.0',
    desiredState: 'stopped',
    serviceKind: 'systemd',
    unit: 'dsh-ssh-web',
    unitPath: `${HOME}/custom/web.service`,
    startPath: '',
    stopPath: ''
  })
  const otherHostWs = makeWorkspace('w3', { hostId: 'h-other', name: 'other', dshBin: oldLayout.dshBin, dshVersion: '0.6.0' })
  const w3Before = clone(otherHostWs)
  const harness = makeHarness({
    workspaces: [w1, w2, otherHostWs],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    files: {
      [oldLayout.dshBin]: '// old',
      [stage.dshBin]: '// new'
    },
    statuses: { w1: runningStatus(), w2: stoppedStatus() }
  })

  const runtime = stage
  const result = await harness.manager.switchRuntime(harness.host, runtime, { stageId, onLog: harness.onLog })
  const target = newLayout

  // Workspace records and service files
  assert.equal(w1.dshBin, target.dshBin)
  assert.equal(w1.dshVersion, '0.7.0')
  assert.equal(w1.desiredState, 'running')
  assert.equal(w2.dshBin, target.dshBin)
  assert.equal(w2.dshVersion, '0.7.0')
  assert.equal(w2.desiredState, 'stopped')
  assert.deepEqual(w2.serviceKind, 'systemd')
  assert.deepEqual(otherHostWs, w3Before, 'a workspace of another host is never touched')

  const scriptWrite = (filePath) => [...harness.remote.state.writes].reverse().find((entry) => entry.path === filePath)
  assert.ok(scriptWrite(w1.startPath)?.content.includes(target.dshBin), 'start script regenerated with the new entrypoint')
  assert.equal(scriptWrite(w1.startPath)?.mode, 0o700)
  assert.ok(scriptWrite(w1.stopPath)?.content.length > 0)
  assert.ok(scriptWrite(w2.unitPath)?.content.includes(target.dshBin), 'systemd unit regenerated at its recorded path')
  assert.equal(scriptWrite(w2.unitPath)?.mode, 0o644)
  assert.ok(harness.remote.state.execs.some((command) => command === 'systemctl daemon-reload'))

  // Runtime directories: new version placed at dsh-0.7.0, staging gone, old version kept
  assert.equal(harness.remote.exists(newLayout.dshRoot), true)
  assert.equal(harness.remote.exists(stage.dshRoot), false)
  assert.equal(harness.remote.exists(oldLayout.dshRoot), true, 'the previous dsh-0.6.0 directory is not deleted')
  assert.equal(harness.remote.exists(backupRoot), false)
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// new')

  // Only running workspaces were stopped and started, in order, without a runtime refresh.
  // Probes: the initial snapshot of both workspaces, then an independent confirmation
  // probe of the running workspace after stopWorkspace resolved.
  assert.deepEqual(harness.env.probes, ['w1', 'w2', 'w1'])
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1'])
  assert.equal(harness.env.calls[0].dshBin, oldLayout.dshBin)
  assert.equal(harness.env.calls[1].dshBin, target.dshBin)
  assert.equal(harness.env.calls[1].refresh, false)
  assert.equal(harness.env.calls.some((call) => call.id === 'w3'), false)
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.equal(harness.env.statuses.w2.state, 'stopped')

  // Result and committed record
  assert.equal(result.dshRoot, target.dshRoot)
  assert.equal(result.dshBin, target.dshBin)
  assert.deepEqual(result.started, ['w1'])
  assert.deepEqual(result.stopped, ['w1'])
  assert.deepEqual(result.keptStopped, ['w2'])
  const record = harness.host.runtimeUpgrade
  assert.equal(record.committed, true)
  assert.equal(record.phase, 'committed')
  assert.equal(record.pending, null)
  assert.equal(record.id, stageId)
  assert.equal(record.version, '0.7.0')
  assert.ok(record.oldOnlyRoots.includes(oldLayout.dshRoot), 'old-only runtime roots are recorded')
  assert.deepEqual(record.started, ['w1'])
  assert.equal(record.workspaces.length, 2)
  assert.equal(record.workspaces[0].name, 'ws-w1', 'snapshots keep original workspace names')

  // Every save went through the store's exclusive section; the first had committed:false
  assert.ok(harness.saves.length >= 4)
  assert.ok(harness.saves.every((entry) => entry.inExclusive), 'record writes stay inside runExclusive')
  assert.equal(harness.saves[0].record.committed, false)
  assert.equal(harness.saves[0].record.phase, 'switching')
  assert.equal(harness.saves.at(-1).record.committed, true)
  assert.equal(harness.saves.at(-1).record.phase, 'committed')

  // The public device DTO never exposes the transaction record
  const publicView = JSON.stringify(publicHost(harness.host))
  assert.equal(publicView.includes('runtimeUpgrade'), false)
  assert.equal(publicView.includes('.stage-'), false)
  assert.equal(publicView.includes('previousRuntime'), false)

  assert.ok(harness.env.logs.some((line) => line.startsWith('[ssh-remote:install]') && line.includes('0.7.0')))
  assert.ok(harness.env.logs.some((line) => line.startsWith('[ssh-remote:daemon]')))
})

test('reinstalling the same version moves the old directory to .old-<stage> and keeps it after commit', async () => {
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's2'
  const stage = stageRuntime(stageId, '0.7.0')
  const backupRoot = `${root}/.old-${stageId}`

  const w1 = makeWorkspace('w1', {
    dshVersion: '0.7.0',
    dshBin: target.dshBin,
    desiredState: 'running',
    serviceKind: 'systemd-user',
    unit: 'dsh-ssh-api',
    startPath: '',
    stopPath: ''
  })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [target.dshRoot, stage.dshRoot],
    files: {
      [target.dshBin]: '// old deployed build',
      [target.dshPkg]: '{"name":"@deepseek-ai/dsh","version":"0.7.0"}',
      [stage.dshBin]: '// staged new build'
    },
    statuses: { w1: runningStatus() }
  })

  const result = await harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog })

  assert.equal(harness.remote.exists(target.dshRoot), true)
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// staged new build')
  assert.equal(harness.remote.exists(backupRoot), true, 'the previous deployment is kept as a rollback backup')
  assert.equal(harness.remote.state.files.get(`${backupRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`).content, '// old deployed build')
  assert.equal(harness.remote.exists(stage.dshRoot), false)
  assert.equal(result.dshRoot, target.dshRoot)
  assert.equal(result.committed, undefined)
  assert.equal(harness.host.runtimeUpgrade.committed, true)
  assert.equal(harness.host.runtimeUpgrade.backupMoved, true)
  assert.equal(harness.host.runtimeUpgrade.stageMoved, true)
  const unitWrite = [...harness.remote.state.writes].reverse().find((entry) => entry.path === `${HOME}/.config/systemd/user/dsh-ssh-api.service`)
  assert.ok(unitWrite?.content.includes(target.dshBin))
  assert.ok(harness.remote.state.execs.some((command) => command.includes('systemctl --user daemon-reload')))
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1'])
})

// ---------------------------------------------------------------------------
// End-to-end force install through ensureRuntime / reinstallRuntime
// ---------------------------------------------------------------------------

test('reinstallRuntime installs into staging, switches once verified, keeps the old deployment and releases the lock', async () => {
  const target = runtimeLayout(HOME, '0.7.0')
  const w1 = makeWorkspace('w1', { dshVersion: '0.7.0', dshBin: target.dshBin, desiredState: 'running', serviceKind: 'none' })
  const w2 = makeWorkspace('w2', { name: 'web', dshVersion: '0.7.0', dshBin: target.dshBin, desiredState: 'stopped', serviceKind: 'systemd', unit: 'dsh-ssh-web', unitPath: '' })
  const harness = makeHarness({
    workspaces: [w1, w2],
    hostOverrides: { assetInstallMode: 'remote-download' },
    dirs: [target.dshRoot],
    files: {
      [target.dshBin]: '// old deployed build',
      [target.dshPkg]: '{"name":"@deepseek-ai/dsh","version":"0.7.0"}'
    },
    statuses: { w1: runningStatus(), w2: stoppedStatus() },
    controls: {
      install: { version: '0.7.0', engines: '>=20' }
    }
  })
  const invalidated = []
  const bridge = { invalidateProfiles: (id) => invalidated.push(id) }

  const result = await harness.manager.reinstallRuntime(harness.host, {
    version: '0.7.0',
    onLog: harness.onLog,
    bridge
  })

  const record = harness.host.runtimeUpgrade
  const backupRoot = `${root}/.old-${record.id}`
  assert.equal(result.dshRoot, target.dshRoot)
  assert.equal(result.dshBin, target.dshBin)
  assert.equal(result.dshVersion, '0.7.0')
  assert.deepEqual(result.started, ['w1'])
  assert.deepEqual(result.keptStopped, ['w2'])
  assert.equal(record.committed, true)
  assert.equal(record.phase, 'committed')
  assert.equal(record.version, '0.7.0')
  assert.equal(harness.remote.exists(target.dshRoot), true)
  assert.ok(harness.remote.state.files.has(`${target.dshRoot}/node_modules/@deepseek-ai/dsh/package.json`), 'the verified staging package is now the deployment')
  assert.equal(harness.remote.exists(backupRoot), true, 'the old deployment is preserved for rollback')
  assert.equal(harness.remote.state.files.get(`${backupRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`).content, '// old deployed build')
  assert.equal(harness.remote.exists(`${root}/.stage-${record.id}`), false)

  assert.equal(harness.remote.state.acquired, 1)
  assert.equal(harness.remote.state.released, 1)
  assert.equal(harness.manager.installing.size, 0)
  assert.deepEqual(invalidated, ['h'])
  assert.ok(harness.remote.state.commands.some((command) => command.includes(`grep -m1`) && command.includes(`${root}/.stage-`)), 'package verification ran in the staging directory')
  assert.equal(harness.remote.state.commands.some((command) => command.includes(`rm -rf '${target.dshRoot}'`)), false)
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1'])
  assert.ok(harness.env.logs.some((line) => line.includes('已通过安装检查')))
  assert.ok(harness.env.logs.some((line) => line.includes('已切换完成')))
  assert.ok(harness.saves.every((entry) => entry.inExclusive))
})

test('a staged package whose engines reject the actual Node aborts before any service is stopped or directory switched', async () => {
  const target = runtimeLayout(HOME, '0.7.0')
  const w1 = makeWorkspace('w1', { dshVersion: '0.7.0', dshBin: target.dshBin, desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    hostOverrides: { assetInstallMode: 'remote-download' },
    dirs: [target.dshRoot],
    files: {
      [target.dshBin]: '// old deployed build',
      [target.dshPkg]: '{"name":"@deepseek-ai/dsh","version":"0.7.0"}'
    },
    statuses: { w1: runningStatus() },
    controls: {
      install: { version: '0.7.0', engines: '>=99' }
    }
  })

  await assert.rejects(
    harness.manager.reinstallRuntime(harness.host, { version: '0.7.0', onLog: harness.onLog }),
    /需要 Node >=99/u
  )

  assert.deepEqual(harness.env.probes, [], 'the switch phase is never entered')
  assert.deepEqual(harness.env.calls, [], 'no workspace is stopped or started')
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// old deployed build', 'the existing deployment is untouched')
  assert.equal([...harness.remote.state.dirs].some((dir) => dir.includes('/.old-')), false, 'no backup is created')
  assert.equal(harness.host.runtimeUpgrade, undefined, 'no switch record was written')
  assert.equal(harness.remote.state.acquired, 1)
  assert.equal(harness.remote.state.released, 1)
  assert.equal(harness.manager.installing.size, 0)
  assert.ok(harness.remote.state.commands.some((command) => command.includes(`${root}/.stage-`)), 'preparation happened inside staging')
  const stageDir = [...harness.remote.state.installedDirs].find((dir) => dir.includes('/.stage-'))
  assert.ok(stageDir?.includes('/.stage-'), 'the install target was a unique staging directory')
  assert.equal(harness.remote.exists(stageDir), false, 'the failed staging directory is cleaned up')
  assert.deepEqual(harness.remote.state.cleanedStages, [stageDir], 'only the staging directory is removed')
  assert.equal(
    harness.remote.state.commands.some((command) => command.includes(`rm -rf '${target.dshRoot}'`)),
    false,
    'cleanup never removes the deployed version directory'
  )
})

test('cancelling a running remote install removes its staging directory and keeps the old deployment', async () => {
  const target = runtimeLayout(HOME, '0.7.0')
  const w1 = makeWorkspace('w1', { dshVersion: '0.7.0', dshBin: target.dshBin, desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    hostOverrides: { assetInstallMode: 'remote-download' },
    dirs: [target.dshRoot],
    files: {
      [target.dshBin]: '// old deployed build',
      [target.dshPkg]: '{"name":"@deepseek-ai/dsh","version":"0.7.0"}'
    },
    statuses: { w1: runningStatus() },
    controls: { install: { version: '0.7.0', engines: '>=20' } }
  })
  const controller = new AbortController()
  const onLog = (line) => {
    harness.env.logs.push(line)
    if (!controller.signal.aborted && line.includes('安装 @deepseek-ai/dsh@0.7.0')) controller.abort()
  }

  await assert.rejects(
    harness.manager.reinstallRuntime(harness.host, { version: '0.7.0', onLog, signal: controller.signal }),
    (error) => error?.name === 'AbortError'
  )

  const stageDir = harness.remote.state.cleanedStages[0]
  assert.ok(stageDir?.includes('/.stage-'), 'the cancelled install ran in a unique staging directory')
  assert.equal(harness.remote.exists(stageDir), false, 'the cancelled staging directory is cleaned up')
  assert.equal(
    harness.remote.state.commands.some((command) => command.includes(`mkdir -p '${stageDir}'`)),
    true,
    'the staging directory existed before it was removed'
  )
  assert.equal([...harness.remote.state.dirs].some((dir) => dir.includes('/.stage-')), false)
  assert.equal([...harness.remote.state.files.keys()].some((filePath) => filePath.includes('/.stage-')), false)
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// old deployed build', 'the old deployment is untouched')
  assert.equal(harness.remote.exists(target.dshRoot), true)
  assert.equal([...harness.remote.state.dirs].some((dir) => dir.includes('/.old-')), false, 'no backup is created')
  assert.equal(harness.host.runtimeUpgrade, undefined, 'no switch record was written')
  assert.deepEqual(harness.env.calls, [], 'no workspace was stopped or started')
  assert.deepEqual(harness.env.probes, [])
  assert.equal(harness.remote.state.acquired, 1)
  assert.equal(harness.remote.state.released, 1)
  assert.equal(harness.manager.installing.size, 0)
  assert.ok(
    harness.remote.state.commands.some((command) => command.includes('install.pid')),
    'the detached installer receives a pid marker for targeted cleanup'
  )
  assert.equal(harness.remote.state.commands.some((command) => command.includes(`rm -rf '${target.dshRoot}'`)), false)
})

// ---------------------------------------------------------------------------
// Failure, cancellation and rollback
// ---------------------------------------------------------------------------

test('a stop that fails while the service still runs triggers rollback without directory or config changes', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 's3'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const w2 = makeWorkspace('w2', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'stopped' })
  const harness = makeHarness({
    workspaces: [w1, w2],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    files: { [oldLayout.dshBin]: '// old' },
    statuses: { w1: runningStatus(), w2: stoppedStatus() }
  })
  harness.env.stopHook = async (workspace, env) => {
    workspace.desiredState = 'stopped'
    await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    env.statuses[workspace.id] = runningStatus()
    throw new Error('stop exploded')
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    /stop exploded/u
  )

  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(w1.dshVersion, '0.6.0')
  assert.equal(w1.desiredState, 'running', 'the desired state observed before the stop is restored')
  assert.equal(w2.dshBin, oldLayout.dshBin)
  assert.equal(harness.remote.exists(stage.dshRoot), true)
  assert.equal(harness.remote.exists(runtimeLayout(HOME, '0.7.0').dshRoot), false)
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1'], 'a still-running service is not stopped again or started')
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.equal(harness.saves.some((entry) => entry.record?.pending?.op === 'stop'), true)
})

test('a stop that resolves normally while the service still runs is rejected and rolled back', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's3a'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const w2 = makeWorkspace('w2', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'stopped' })
  const harness = makeHarness({
    workspaces: [w1, w2],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    files: { [oldLayout.dshBin]: '// old' },
    statuses: { w1: runningStatus(), w2: stoppedStatus() }
  })
  // Mimic the production stopWorkspace: it swallows the stop failure, patches
  // the record to "stopped" and resolves, while the process is still up.
  harness.env.stopHook = async (workspace, env) => {
    workspace.desiredState = 'stopped'
    await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    env.statuses[workspace.id] = runningStatus()
  }

  let caught = null
  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    (error) => {
      caught = error
      return error instanceof Error
    }
  )
  assert.ok(caught instanceof Error, 'the rejection is a real Error, not null/undefined')
  assert.match(caught.message, /停止工作区 ws-w1 未生效，进程仍在运行/u)

  // Nothing was switched: no mv ran, the staged runtime and old runtime stay put.
  assert.equal(harness.remote.state.runs.some((command) => command.includes('@@OLD-MOVED@@') || command.includes('@@STAGE-MOVED@@')), false)
  assert.equal(harness.remote.exists(stage.dshRoot), true)
  assert.equal(harness.remote.exists(target.dshRoot), false)
  assert.equal(harness.remote.exists(oldLayout.dshRoot), true)
  assert.equal(harness.remote.state.files.get(oldLayout.dshBin).content, '// old')
  assert.equal(harness.env.calls.some((call) => call.op === 'start'), false, 'no new service is started')

  // Rollback restored the workspace record and its service scripts.
  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(w1.dshVersion, '0.6.0')
  assert.equal(w1.desiredState, 'running')
  assert.equal(w2.dshBin, oldLayout.dshBin)
  assert.equal(w2.desiredState, 'stopped')
  const latestStart = [...harness.remote.state.writes].reverse().find((entry) => entry.path === w1.startPath)
  assert.ok(latestStart?.content.includes(oldLayout.dshBin), 'the original start script is regenerated')
  assert.equal(latestStart?.content.includes(stage.dshRoot), false)

  // The old service is still running and was neither stopped again nor started.
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1'])
  // The record is cleared only after the rollback was confirmed.
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.equal(harness.saves.some((entry) => entry.record?.pending?.op === 'stop'), true)
})

test('a stop that resolves normally while the process is only active becomes recovery-required', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 's3b'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    files: { [oldLayout.dshBin]: '// old' },
    statuses: { w1: runningStatus() }
  })
  harness.env.stopHook = async (workspace, env) => {
    workspace.desiredState = 'stopped'
    await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    // Process is up but not confirmed healthy: a stop that did not take effect.
    env.statuses[workspace.id] = { state: 'starting', active: true, subState: 'activating' }
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
      && String(error.reason || '').includes('回滚时工作区 ws-w1 状态未确认')
  )

  // stopForSwitch threw a real Error after clearing the pending intent, which
  // sent switchRuntime into the controlled rollback; the rollback then refused
  // to count the active process as the restored old service.
  const rollbackIndex = harness.saves.findIndex((entry) => entry.record?.phase === 'rolling-back')
  assert.ok(rollbackIndex > 0, 'the rollback phase was persisted')
  assert.equal(harness.saves[rollbackIndex - 1].record.pending, null, 'the pending stop intent is cleared before the rollback starts')
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
  assert.equal(harness.host.runtimeUpgrade?.pending, null)
  assert.equal(harness.env.statuses.w1.active, true, 'the process is still up and must be inspected')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1'])
  assert.equal(harness.remote.state.runs.some((command) => command.includes('@@OLD-MOVED@@') || command.includes('@@STAGE-MOVED@@')), false)
  assert.equal(harness.remote.exists(stage.dshRoot), true)

  const commandsBefore = harness.remote.state.commands.length
  const probesBefore = harness.env.probes.length
  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
  )
  assert.equal(harness.remote.state.commands.length, commandsBefore, 'an active process is not replayed automatically')
  assert.equal(harness.env.probes.length, probesBefore)
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
})

test('a stop that resolves normally with an unconfirmable state becomes recovery-required and is never replayed', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's3c'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    files: { [oldLayout.dshBin]: '// old' },
    statuses: { w1: runningStatus() }
  })
  harness.env.stopHook = async (workspace, env) => {
    workspace.desiredState = 'stopped'
    await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    env.statuses[workspace.id] = { state: 'unreachable' }
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    (error) => {
      assert.equal(error.code, 'source-server-lock-recovery-required')
      assert.ok(String(error.reason || '').includes('ws-w1'), 'the reason names the workspace')
      assert.ok(String(error.reason || '').includes('调用返回后状态无法确认'), 'the reason says the returned call could not be confirmed')
      return true
    }
  )

  // Kept for manual inspection: record, pending intent and the old runtime stay.
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
  assert.equal(harness.host.runtimeUpgrade?.pending?.op, 'stop')
  assert.equal(harness.host.runtimeUpgrade?.pending?.workspaceId, 'w1')
  assert.ok(String(harness.host.runtimeUpgrade?.reason || '').includes('调用返回后状态无法确认'))
  assert.equal(harness.remote.exists(stage.dshRoot), true)
  assert.equal(harness.remote.exists(target.dshRoot), false)
  assert.equal(harness.remote.exists(oldLayout.dshRoot), true)
  assert.equal(harness.remote.state.runs.some((command) => command.includes('@@OLD-MOVED@@') || command.includes('@@STAGE-MOVED@@')), false)
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1'], 'nothing was rolled back or restarted')

  // No automatic retry: recovery refuses without a single remote call or probe.
  const commandsBefore = harness.remote.state.commands.length
  const probesBefore = harness.env.probes.length
  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
  )
  assert.equal(harness.remote.state.commands.length, commandsBefore)
  assert.equal(harness.env.probes.length, probesBefore)
  assert.equal(harness.env.calls.length, 1)
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
  assert.equal(harness.env.statuses.w1.state, 'unreachable', 'the unconfirmed service state is left untouched for inspection')
})

test('a start failure rolls back runtime directory, workspace configuration and run state', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's4'
  const stage = stageRuntime(stageId, '0.7.0')
  const backupRoot = `${root}/.old-${stageId}`
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, target.dshRoot, stage.dshRoot],
    files: {
      [oldLayout.dshBin]: '// old workspace runtime',
      [target.dshBin]: '// previous target build',
      [stage.dshBin]: '// new staged build'
    },
    statuses: { w1: runningStatus() }
  })
  let startCalls = 0
  harness.env.startHook = async (workspace, env) => {
    startCalls += 1
    if (startCalls === 1) {
      env.statuses[workspace.id] = stoppedStatus()
      throw new Error('start exploded')
    }
    workspace.desiredState = 'running'
    env.statuses[workspace.id] = runningStatus()
    return env.statuses[workspace.id]
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    /start exploded/u
  )

  // The original error wins and the record is cleared after a clean rollback
  assert.equal(harness.host.runtimeUpgrade, undefined)
  // Directory restore: new runtime back to staging, old target back from backup
  assert.equal(harness.remote.exists(stage.dshRoot), true, 'the staged directory is restored')
  assert.equal(harness.remote.state.files.get(stage.dshBin).content, '// new staged build')
  assert.equal(harness.remote.exists(target.dshRoot), true, 'the previous dsh-0.7.0 directory is back in place')
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// previous target build')
  assert.equal(harness.remote.exists(backupRoot), false, 'the backup directory is moved back, not left as a stray copy')
  assert.equal(harness.remote.exists(oldLayout.dshRoot), true)
  // Workspace record, scripts and run state restored
  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(w1.dshVersion, '0.6.0')
  assert.equal(w1.desiredState, 'running')
  const latestScript = [...harness.remote.state.writes].reverse().find((entry) => entry.path === w1.startPath)
  assert.ok(latestScript?.content.includes(oldLayout.dshBin), 'the original start script is regenerated')
  assert.equal(latestScript?.content.includes(target.dshBin), false)
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1', 'start:w1'])
  assert.equal(harness.env.calls[2].dshBin, oldLayout.dshBin, 'the rollback start uses the old runtime')
})

test('a transformer whose outcome is unknown becomes recovery-required and later recovery refuses to touch the host', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 's5'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    files: { [oldLayout.dshBin]: '// old' },
    statuses: { w1: runningStatus() },
    controls: { failStage: 'transport', probeThrows: true }
  })

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
      && String(error.reason || '').includes('无法确认新运行时目录是否已切换')
  )

  const record = harness.host.runtimeUpgrade
  assert.ok(record, 'the record is kept for manual recovery')
  assert.equal(record.phase, 'recovery-required')
  assert.equal(record.committed, false)
  assert.equal(w1.dshBin, oldLayout.dshBin, 'no configuration was rewritten after the uncertain step')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1'], 'nothing was restarted blindly')
  const commandsBefore = harness.remote.state.commands.length
  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
  )
  assert.equal(harness.remote.state.commands.length, commandsBefore, 'a recovery-required record causes zero remote calls')
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
})

test('a failed rollback restart marks the record recovery-required instead of reporting success', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's6'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, target.dshRoot, stage.dshRoot],
    files: {
      [oldLayout.dshBin]: '// old workspace runtime',
      [stage.dshBin]: '// new staged build'
    },
    statuses: { w1: runningStatus() }
  })
  harness.env.startHook = async (workspace, env) => {
    env.statuses[workspace.id] = stoppedStatus()
    throw new Error('start always fails')
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required' && String(error.reason || '').includes('回滚时启动工作区')
  )

  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
  assert.equal(w1.dshBin, oldLayout.dshBin, 'configuration was restored before the restart failed')
  const commandsBefore = harness.remote.state.commands.length
  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
  )
  assert.equal(harness.remote.state.commands.length, commandsBefore, 'an uncertain record is not replayed or cleaned up automatically')
})

test('a missing staged directory fails the start phase and rolls back a previous backup', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's7'
  const stage = stageRuntime(stageId, '0.7.0')
  const backupRoot = `${root}/.old-${stageId}`
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, target.dshRoot, stage.dshRoot],
    files: { [stage.dshBin]: '// new', [target.dshBin]: '// previous target' },
    statuses: { w1: runningStatus() },
    controls: { failStage: 'marker' }
  })

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    /切换运行时目录失败/u
  )

  assert.equal(harness.remote.exists(stage.dshRoot), true)
  assert.equal(harness.remote.exists(target.dshRoot), true, 'the previous target is restored from the backup')
  assert.equal(harness.remote.exists(backupRoot), false)
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// previous target')
  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(harness.env.statuses.w1.state, 'running', 'a rollback restarts the workspace that was stopped')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1'])
  assert.equal(harness.host.runtimeUpgrade, undefined)
})

test('an unknown workspace state aborts before saving a record or stopping anything', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 's8'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    statuses: { w1: { state: 'unreachable' } }
  })

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    /无法确认工作区 ws-w1 的运行状态/u
  )

  assert.equal(harness.saves.length, 0, 'nothing is recorded')
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.deepEqual(harness.env.calls, [], 'no service was stopped')
  assert.equal(harness.remote.exists(stage.dshRoot), true)
  assert.equal(harness.remote.exists(runtimeLayout(HOME, '0.7.0').dshRoot), false)
})

test('cancellation after a stop runs the controlled rollback and restores the running state', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 's9'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    statuses: { w1: runningStatus() }
  })
  const controller = new AbortController()
  const onLog = (line) => {
    harness.env.logs.push(line)
    if (line.includes('已停止工作区') && line.includes('ws-w1')) controller.abort()
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog, signal: controller.signal }),
    (error) => error?.name === 'AbortError'
  )

  assert.equal(harness.remote.exists(stage.dshRoot), true, 'the staging directory was never moved')
  assert.equal(harness.remote.exists(runtimeLayout(HOME, '0.7.0').dshRoot), false)
  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(w1.desiredState, 'running')
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1'])
  assert.equal(harness.host.runtimeUpgrade, undefined, 'the rolled-back record is dropped')
})

test('a refused record save aborts with zero remote mutations', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 's10'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    statuses: { w1: runningStatus() }
  })
  harness.store.failNextSave = true

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    /保存运行时切换记录失败.*disk full/u
  )

  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.deepEqual(harness.env.calls, [])
  assert.equal(harness.remote.state.commands.length, 0, 'no remote command ran before the record was durable')
})

// ---------------------------------------------------------------------------
// Recovery of interrupted records
// ---------------------------------------------------------------------------

function interruptedRecord(stageId, dshVersion, oldLayout, workspaces, extra = {}) {
  const layout = runtimeLayout(HOME, dshVersion)
  const stageRoot = `${layout.runtimeRoot}/.stage-${stageId}`
  return {
    id: stageId,
    phase: 'switching',
    committed: false,
    version: dshVersion,
    previousRuntime: oldLayout.dshRoot,
    stageRoot,
    targetRoot: layout.dshRoot,
    backupRoot: `${layout.runtimeRoot}/.old-${stageId}`,
    stageMoved: false,
    backupMoved: false,
    oldOnlyRoots: [oldLayout.dshRoot],
    workspaces: workspaces.map((ws) => ({
      id: ws.id,
      name: ws.name,
      nodeBin: ws.nodeBin,
      nodeDir: ws.nodeDir,
      dshBin: oldLayout.dshBin,
      dshVersion: oldLayout === layout ? dshVersion : '0.6.0',
      desiredState: 'running',
      observed: 'running',
      running: true
    })),
    stopped: [],
    configured: [],
    started: [],
    pending: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra
  }
}

test('recoverRuntime rolls back a switching record with no pending operation and restores the old runtime', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 'r1'
  const stageRoot = `${root}/.stage-${stageId}`
  const w1 = makeWorkspace('w1', {
    dshVersion: '0.7.0',
    dshBin: target.dshBin,
    desiredState: 'stopped'
  })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, target.dshRoot],
    files: {
      [target.dshBin]: '// new runtime in target',
      [oldLayout.dshBin]: '// old runtime'
    },
    statuses: { w1: stoppedStatus() }
  })
  // Simulate a crash after the directories were swapped and config rewritten
  const record = interruptedRecord(stageId, '0.7.0', oldLayout, [w1], {
    stageMoved: true,
    configured: ['w1'],
    stopped: ['w1']
  })
  harness.host.runtimeUpgrade = clone(record)
  const log = (line) => harness.env.logs.push(line)

  const recovered = await harness.manager.recoverRuntime(harness.host, root, { onLog: log })
  assert.equal(recovered, true)

  assert.equal(harness.remote.exists(target.dshRoot), false, 'the new runtime is moved back to its staging directory')
  assert.equal(harness.remote.exists(stageRoot), true)
  assert.equal(harness.remote.state.files.get(`${stageRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`)?.content, '// new runtime in target')
  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(w1.dshVersion, '0.6.0')
  assert.equal(w1.desiredState, 'running')
  const latestScript = [...harness.remote.state.writes].reverse().find((entry) => entry.path === w1.startPath)
  assert.ok(latestScript?.content.includes(oldLayout.dshBin), 'original scripts are written back')
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['start:w1'])
})

test('recoverRuntime refuses a pending operation without any remote call and keeps the record', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 'r2'
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({ workspaces: [w1], dirs: [oldLayout.dshRoot], statuses: { w1: runningStatus() } })
  const record = interruptedRecord(stageId, '0.7.0', oldLayout, [w1], {
    pending: { op: 'start', workspaceId: 'w1', at: '2026-01-01T00:00:00.000Z' },
    stopped: ['w1']
  })
  harness.host.runtimeUpgrade = clone(record)

  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required' && String(error.reason || '').includes('结果无法确认')
  )

  assert.equal(harness.remote.state.commands.length, 0, 'no stop, start or move is replayed')
  assert.deepEqual(harness.env.calls, [])
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
  assert.equal(harness.host.runtimeUpgrade?.pending?.workspaceId, 'w1', 'the in-flight marker is kept for the operator')

  // A second recovery attempt refuses immediately without touching anything
  const savesBefore = harness.saves.length
  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
  )
  assert.equal(harness.remote.state.commands.length, 0)
  assert.equal(harness.saves.length, savesBefore)
})

test('recoverRuntime clears a committed record locally without touching the remote host', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const harness = makeHarness({ workspaces: [], dirs: [oldLayout.dshRoot] })
  harness.host.runtimeUpgrade = {
    id: 'c1',
    phase: 'committed',
    committed: true,
    version: '0.7.0',
    workspaces: [],
    pending: null
  }

  const recovered = await harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog })
  assert.equal(recovered, true)
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.equal(harness.remote.state.commands.length, 0, 'a committed switch is not replayed or rolled back')
  assert.equal(harness.env.calls.length, 0)
})

test('a normal install refuses an unfinished switch record but proceeds past a committed one', async () => {
  const harness = makeHarness({ workspaces: [], dirs: [root] })
  const realInstall = harness.manager.installRuntime
  const installs = []
  harness.manager.installRuntime = async (target, options) => {
    installs.push(options)
    return { ok: true }
  }

  harness.host.runtimeUpgrade = { phase: 'switching', committed: false, pending: null }
  await assert.rejects(
    harness.manager.ensureRuntime(harness.host, { version: '0.7.0' }),
    (error) => error.code === 'source-server-lock-recovery-required'
      && error.message === '远端服务上次切换未完成，请重新安装以恢复。'
  )
  assert.equal(installs.length, 0, 'no install started while the record is unfinished')

  harness.host.runtimeUpgrade = { phase: 'committed', committed: true, pending: null }
  const result = await harness.manager.ensureRuntime(harness.host, { version: '0.7.0' })
  assert.deepEqual(result, { ok: true })
  assert.equal(installs.length, 1, 'a committed record is an audit snapshot, not a blocker')
  assert.equal(harness.remote.state.commands.length, 0)
  harness.manager.installRuntime = realInstall
})

test('a failed start whose process is still active is stopped by rollback before the old runtime starts', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's11'
  const stage = stageRuntime(stageId, '0.7.0')
  const backupRoot = `${root}/.old-${stageId}`
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, target.dshRoot, stage.dshRoot],
    files: {
      [oldLayout.dshBin]: '// old workspace runtime',
      [target.dshBin]: '// previous target build',
      [stage.dshBin]: '// new staged build'
    },
    statuses: { w1: runningStatus() }
  })
  let startCalls = 0
  harness.env.startHook = async (workspace, env) => {
    startCalls += 1
    if (startCalls === 1) {
      env.statuses[workspace.id] = { state: 'starting', active: true, subState: 'activating' }
      throw new Error('start health check timed out')
    }
    workspace.desiredState = 'running'
    env.statuses[workspace.id] = runningStatus()
    return env.statuses[workspace.id]
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    /start health check timed out/u
  )

  assert.deepEqual(
    harness.env.calls.map((call) => `${call.op}:${call.id}`),
    ['stop:w1', 'start:w1', 'stop:w1', 'start:w1'],
    'the active new process is stopped before the old service is started'
  )
  assert.equal(harness.env.calls[1].dshBin, target.dshBin)
  assert.equal(harness.env.calls[3].dshBin, oldLayout.dshBin)
  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(w1.dshVersion, '0.6.0')
  assert.equal(w1.desiredState, 'running')
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.equal(harness.remote.exists(stage.dshRoot), true)
  assert.equal(harness.remote.state.files.get(stage.dshBin).content, '// new staged build')
  assert.equal(harness.remote.exists(target.dshRoot), true)
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// previous target build')
  assert.equal(harness.remote.exists(backupRoot), false)
  assert.equal(harness.host.runtimeUpgrade, undefined, 'a clean rollback drops the record')
})

test('a started process that stays active after the rollback stop keeps a recovery-required record', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's12'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, target.dshRoot, stage.dshRoot],
    files: {
      [oldLayout.dshBin]: '// old workspace runtime',
      [target.dshBin]: '// previous target build',
      [stage.dshBin]: '// new staged build'
    },
    statuses: { w1: runningStatus() }
  })
  let stopCalls = 0
  harness.env.stopHook = async (workspace, env) => {
    stopCalls += 1
    workspace.desiredState = 'stopped'
    await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    if (stopCalls === 1) {
      env.statuses[workspace.id] = stoppedStatus()
      return
    }
    throw new Error('stop of the active new process failed')
  }
  harness.env.startHook = async (workspace, env) => {
    env.statuses[workspace.id] = { state: 'starting', active: true, subState: 'activating' }
    throw new Error('start health check timed out')
  }

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
      && String(error.reason || '').includes('回滚时停止工作区')
  )

  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
  assert.equal(harness.env.statuses.w1.active, true, 'the new process is still up and must be inspected')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1', 'stop:w1'])
  const commandsBefore = harness.remote.state.commands.length
  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
  )
  assert.equal(harness.remote.state.commands.length, commandsBefore, 'an unclear active process is not replayed automatically')
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
})

test('a failed save of the recovery marker keeps the record recovery-required and blocks every automatic replay', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const stageId = 's13'
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, stage.dshRoot],
    files: { [oldLayout.dshBin]: '// old' },
    statuses: { w1: runningStatus() },
    controls: { failStage: 'transport', probeThrows: true }
  })
  harness.store.failSaveWhen = (record) => record?.phase === 'recovery-required'

  await assert.rejects(
    harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required'
      && String(error.reason || '').includes('无法确认新运行时目录是否已切换')
  )

  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required', 'the in-memory marker survives a refused save')
  assert.equal(harness.host.runtimeUpgrade?.committed, false)
  assert.equal(harness.saves.some((entry) => entry.failed && entry.record?.phase === 'recovery-required'), true)
  const commandsBefore = harness.remote.state.commands.length
  const callsBefore = harness.env.calls.length

  await assert.rejects(
    harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required' && error.uncertain === true
  )
  await assert.rejects(
    harness.manager.ensureRuntime(harness.host, { version: '0.7.0', force: true }),
    (error) => error.code === 'source-server-lock-recovery-required' && error.uncertain === true
  )
  await assert.rejects(
    harness.manager.reinstallRuntime(harness.host, { version: '0.7.0', onLog: harness.onLog }),
    (error) => error.code === 'source-server-lock-recovery-required' && error.uncertain === true
  )
  await assert.rejects(
    harness.manager.ensureRuntime(harness.host, { version: '0.7.0' }),
    (error) => error.code === 'source-server-lock-recovery-required' && error.uncertain === true
  )

  assert.equal(harness.remote.state.commands.length, commandsBefore, 'no later entrance runs a remote command')
  assert.equal(harness.env.calls.length, callsBefore, 'no service is restarted or stopped')
  assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
})

test('recoverRuntime restores an old runtime moved before its backup flag was saved', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 'r3'
  const stageRoot = `${root}/.stage-${stageId}`
  const stageBin = `${stageRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`
  const backupRoot = `${root}/.old-${stageId}`
  const backupBin = `${backupRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, backupRoot, stageRoot],
    files: {
      [oldLayout.dshBin]: '// old',
      [backupBin]: '// previous target build',
      [stageBin]: '// new staged build'
    },
    statuses: { w1: runningStatus() }
  })
  const record = interruptedRecord(stageId, '0.7.0', oldLayout, [w1], {
    oldMoveStarted: true,
    backupMoved: false,
    stageMoveStarted: false,
    stageMoved: false
  })
  harness.host.runtimeUpgrade = clone(record)

  const recovered = await harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog })
  assert.equal(recovered, true)

  assert.equal(harness.remote.exists(target.dshRoot), true, 'the old dsh-0.7.0 directory is moved back into place')
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// previous target build')
  assert.equal(harness.remote.exists(backupRoot), false)
  assert.equal(harness.remote.exists(stageRoot), true, 'the staged build stays untouched')
  assert.equal(harness.remote.state.files.get(stageBin).content, '// new staged build')
  assert.equal(harness.host.runtimeUpgrade, undefined)
  assert.deepEqual(harness.env.calls, [], 'the still-running old service is not restarted')
})

test('recoverRuntime sends a staged runtime back when the mv finished before its flag was saved', async () => {
  const oldLayout = runtimeLayout(HOME, '0.6.0')
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 'r4'
  const stageRoot = `${root}/.stage-${stageId}`
  const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'stopped' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [oldLayout.dshRoot, target.dshRoot],
    files: {
      [oldLayout.dshBin]: '// old',
      [target.dshBin]: '// new runtime in target'
    },
    statuses: { w1: stoppedStatus() }
  })
  const record = interruptedRecord(stageId, '0.7.0', oldLayout, [w1], {
    oldMoveStarted: true,
    stageMoveStarted: true,
    backupMoved: false,
    stageMoved: false,
    stopped: ['w1']
  })
  harness.host.runtimeUpgrade = clone(record)

  const recovered = await harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog })
  assert.equal(recovered, true)

  assert.equal(harness.remote.exists(target.dshRoot), false, 'the new runtime is moved back to its staging name')
  assert.equal(harness.remote.exists(stageRoot), true)
  assert.equal(
    harness.remote.state.files.get(`${stageRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`)?.content,
    '// new runtime in target'
  )
  assert.equal([...harness.remote.state.dirs].some((dir) => dir.includes('/.old-')), false)
  assert.equal(w1.dshBin, oldLayout.dshBin)
  assert.equal(w1.dshVersion, '0.6.0')
  assert.equal(w1.desiredState, 'running')
  assert.equal(harness.env.statuses.w1.state, 'running')
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['start:w1'])
  assert.equal(harness.env.calls[0].dshBin, oldLayout.dshBin)
  assert.equal(harness.host.runtimeUpgrade, undefined)
})

// ---------------------------------------------------------------------------
// Stop confirmation must also rule out a process that still answers HTTP
// ---------------------------------------------------------------------------

for (const subState of ['dead', 'inactive']) {
  test(`a stop that resolves normally while a leftover process still serves HTTP (subState ${subState}) is never treated as stopped`, async () => {
    const oldLayout = runtimeLayout(HOME, '0.6.0')
    const target = runtimeLayout(HOME, '0.7.0')
    const stageId = `s-http-${subState}`
    const stage = stageRuntime(stageId, '0.7.0')
    const backupRoot = `${root}/.old-${stageId}`
    const w1 = makeWorkspace('w1', { dshBin: oldLayout.dshBin, dshVersion: '0.6.0', desiredState: 'running' })
    const harness = makeHarness({
      workspaces: [w1],
      dirs: [oldLayout.dshRoot, stage.dshRoot],
      files: { [oldLayout.dshBin]: '// old' },
      statuses: { w1: runningStatus() }
    })
    // Mimic the production stopWorkspace: it swallows the stop failure, patches
    // the record to "stopped" and resolves — while a leftover process still
    // answers HTTP and the unit only looks dead/inactive.
    harness.env.stopHook = async (workspace, env) => {
      workspace.desiredState = 'stopped'
      await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
      env.statuses[workspace.id] = { state: 'stopped', active: false, subState, httpStatus: '200' }
    }

    let caught = null
    await assert.rejects(
      harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
      (error) => {
        caught = error
        return error?.code === 'source-server-lock-recovery-required' && error.uncertain === true
      }
    )
    assert.ok(caught instanceof Error, 'the switch ends with an explicit recovery-required error')

    // The switch stopped at the confirmation step: nothing was moved or rewritten.
    assert.equal(
      harness.remote.state.runs.some((command) => command.includes('@@OLD-MOVED@@') || command.includes('@@STAGE-MOVED@@')),
      false,
      'no runtime directory is moved'
    )
    assert.equal(harness.remote.exists(stage.dshRoot), true, 'the staged runtime stays in place')
    assert.equal(harness.remote.exists(target.dshRoot), false, 'no new runtime is installed')
    assert.equal(harness.remote.exists(oldLayout.dshRoot), true, 'the old runtime stays in place')
    assert.equal(harness.remote.exists(backupRoot), false, 'no backup directory is created')
    assert.equal(harness.remote.state.files.get(oldLayout.dshBin).content, '// old')
    assert.equal(w1.dshBin, oldLayout.dshBin, 'the workspace still points at the old runtime')
    assert.equal(w1.dshVersion, '0.6.0')
    assert.deepEqual(harness.remote.state.writes, [], 'no start/stop script or unit is rewritten')
    assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1'], 'no service is started')
    assert.equal(harness.env.statuses.w1.httpStatus, '200', 'the HTTP server is still answering and must be inspected')

    // The record is kept for a person: recovery refuses to replay anything.
    const record = harness.host.runtimeUpgrade
    assert.ok(record, 'the record is kept for manual recovery')
    assert.equal(record.phase, 'recovery-required')
    assert.equal(record.committed, false)
    assert.equal(record.pending?.op, 'stop')
    assert.equal(record.pending?.workspaceId, 'w1')
    assert.equal(record.stopped.includes('w1'), false, 'the workspace is not recorded as stopped')
    const commandsBefore = harness.remote.state.commands.length
    const probesBefore = harness.env.probes.length
    await assert.rejects(
      harness.manager.recoverRuntime(harness.host, root, { onLog: harness.onLog }),
      (error) => error.code === 'source-server-lock-recovery-required'
    )
    assert.equal(harness.remote.state.commands.length, commandsBefore, 'recovery does not replay remote commands')
    assert.equal(harness.env.probes.length, probesBefore)
    assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required')
  })
}

test('a stop confirmed by active:false, httpStatus "000" and subState dead still counts as stopped', async () => {
  const target = runtimeLayout(HOME, '0.7.0')
  const stageId = 's-http-000'
  const stage = stageRuntime(stageId, '0.7.0')
  const backupRoot = `${root}/.old-${stageId}`
  const w1 = makeWorkspace('w1', { dshBin: target.dshBin, dshVersion: '0.7.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [target.dshRoot, stage.dshRoot],
    files: { [target.dshBin]: '// old deployed build', [stage.dshBin]: '// new staged build' },
    statuses: { w1: runningStatus() }
  })
  harness.env.stopHook = async (workspace, env) => {
    workspace.desiredState = 'stopped'
    await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    env.statuses[workspace.id] = { state: 'stopped', active: false, subState: 'dead', httpStatus: '000' }
  }

  const result = await harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog })

  assert.equal(result.dshRoot, target.dshRoot)
  assert.equal(result.dshVersion, '0.7.0')
  assert.equal(w1.dshBin, target.dshBin)
  assert.equal(w1.dshVersion, '0.7.0')
  assert.equal(harness.remote.exists(target.dshRoot), true)
  assert.equal(harness.remote.state.files.get(target.dshBin).content, '// new staged build')
  assert.equal(harness.remote.exists(stage.dshRoot), false)
  assert.equal(harness.remote.exists(backupRoot), true, 'the old runtime is kept as a rollback backup')
  assert.equal(harness.remote.state.files.get(`${backupRoot}/node_modules/@deepseek-ai/dsh/lib/bin.js`).content, '// old deployed build')
  assert.equal(harness.host.runtimeUpgrade?.phase, 'committed')
  assert.equal(harness.host.runtimeUpgrade?.committed, true)
  assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1'])
  assert.equal(harness.env.statuses.w1.state, 'running')
})

function stopWithReportedStatus(status, stageId) {
  const target = runtimeLayout(HOME, '0.7.0')
  const stage = stageRuntime(stageId, '0.7.0')
  const w1 = makeWorkspace('w1', { dshBin: target.dshBin, dshVersion: '0.7.0', desiredState: 'running' })
  const harness = makeHarness({
    workspaces: [w1],
    dirs: [target.dshRoot, stage.dshRoot],
    files: { [target.dshBin]: '// old deployed build', [stage.dshBin]: '// new staged build' },
    statuses: { w1: runningStatus() }
  })
  harness.env.stopHook = async (workspace, env) => {
    workspace.desiredState = 'stopped'
    await harness.store.patchWorkspace(workspace.id, { desiredState: 'stopped' })
    env.statuses[workspace.id] = { ...status }
  }
  return { harness, w1, target, stage, backupRoot: `${root}/.old-${stageId}` }
}

test('stop confirmation accepts only an inactive unit with no HTTP answer across empty-status spellings', async () => {
  const accepted = [
    ['missing httpStatus', { state: 'stopped', active: false, subState: 'dead' }],
    ['null httpStatus', { state: 'stopped', active: false, subState: 'dead', httpStatus: null }],
    ['empty httpStatus', { state: 'stopped', active: false, subState: 'dead', httpStatus: '' }],
    ['stopped state with null subState', { state: 'stopped', active: false, subState: null, httpStatus: '000' }],
    ['empty subState', { state: 'stopped', active: false, subState: '', httpStatus: '000' }],
    ['failed subState', { state: 'failed', active: false, subState: 'failed', httpStatus: '000' }],
    ['inactive subState', { state: 'inactive', active: false, subState: 'inactive', httpStatus: '000' }]
  ]
  for (const [index, [label, status]] of accepted.entries()) {
    const { harness, w1, target, stage, backupRoot } = stopWithReportedStatus(status, `s-http-ok-${index}`)
    const result = await harness.manager.switchRuntime(harness.host, stage, { stageId: `s-http-ok-${index}`, onLog: harness.onLog })
    assert.equal(result.dshRoot, target.dshRoot, `${label}: the switch commits`)
    assert.equal(harness.host.runtimeUpgrade?.phase, 'committed', `${label}: the record is committed`)
    assert.equal(w1.dshBin, target.dshBin, `${label}: the workspace points at the new runtime`)
    assert.equal(harness.remote.state.files.get(target.dshBin).content, '// new staged build', `${label}: the new runtime is in place`)
    assert.equal(harness.remote.exists(stage.dshRoot), false, `${label}: the staged directory moved in`)
    assert.equal(harness.remote.exists(backupRoot), true, `${label}: the old runtime is kept as a backup`)
    assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1', 'start:w1'], `${label}: the workspace is restarted`)
  }
})

test('stop confirmation stays unknown for every other status shape', async () => {
  const rejected = [
    ['httpStatus 503', { state: 'stopped', active: false, subState: 'dead', httpStatus: '503' }],
    ['httpStatus 302', { state: 'stopped', active: false, subState: 'dead', httpStatus: '302' }],
    ['active missing', { state: 'stopped', subState: 'dead', httpStatus: '000' }],
    ['subState still running', { state: 'stopped', active: false, subState: 'running', httpStatus: '000' }]
  ]
  for (const [index, [label, status]] of rejected.entries()) {
    const stageId = `s-http-unknown-${index}`
    const { harness, w1, target, stage, backupRoot } = stopWithReportedStatus(status, stageId)
    await assert.rejects(
      harness.manager.switchRuntime(harness.host, stage, { stageId, onLog: harness.onLog }),
      (error) => error?.code === 'source-server-lock-recovery-required' && error.uncertain === true,
      `${label}: the switch must fail closed`
    )
    assert.equal(harness.host.runtimeUpgrade?.phase, 'recovery-required', `${label}: the record asks for manual recovery`)
    assert.equal(
      harness.remote.state.runs.some((command) => command.includes('@@OLD-MOVED@@') || command.includes('@@STAGE-MOVED@@')),
      false,
      `${label}: no runtime directory is moved`
    )
    assert.equal(harness.remote.exists(stage.dshRoot), true, `${label}: the staged runtime stays in place`)
    assert.equal(harness.remote.exists(target.dshRoot), true, `${label}: the deployed runtime stays untouched`)
    assert.equal(harness.remote.state.files.get(target.dshBin).content, '// old deployed build', `${label}: the deployed build is unchanged`)
    assert.equal(harness.remote.exists(backupRoot), false, `${label}: no backup directory is created`)
    assert.equal(w1.dshBin, target.dshBin, `${label}: the workspace keeps its old runtime path`)
    assert.deepEqual(harness.remote.state.writes, [], `${label}: no service configuration is rewritten`)
    assert.deepEqual(harness.env.calls.map((call) => `${call.op}:${call.id}`), ['stop:w1'], `${label}: no service is started`)
  }
})
