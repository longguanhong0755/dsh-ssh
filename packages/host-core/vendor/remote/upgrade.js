// AUTO-GENERATED from lib/remote/upgrade.js by scripts/vendor-packages.mjs - do not edit by hand.
// RemoteManager methods: transactional runtime switch for a force reinstall.
//
// A force install prepares and verifies the new runtime inside an isolated
// `.stage-<id>` directory while the old services keep running. Only after that
// preparation passed does `switchRuntime` touch anything live:
//
//   1. record the old layout, run snapshot and `committed: false` on the host
//      (`host.runtimeUpgrade`, persisted through `store.runExclusive` + `save`)
//   2. stop only the workspaces that were actually observed running
//   3. move the existing `dsh-<version>` aside to `.old-<id>` (kept), then move
//      the staged directory into `dsh-<version>`
//   4. rewrite workspace records, start/stop scripts and systemd units
//   5. start only the workspaces recorded as running and mark the record
//      committed
//
// A failure or cancellation after step 1 runs one controlled rollback that
// restores the runtime directory, the original service configuration and the
// observed run state. A step whose outcome cannot be confirmed is never replayed
// or cleaned up automatically: the record becomes `recovery-required` and later
// operations refuse to continue until a person inspects the host.
//
// No new error code is introduced: lock/recovery failures reuse
// `source-server-lock-recovery-required`, which the catalog already maps to
// "inspect by hand, do not delete blindly".

import { errorText, joinRemote, nowIso, q } from '../util.js'
import { resolveRuntimeTarget } from '../dsh-version.js'
import { startScript, stopScript, unitContent } from './units.js'

const RECOVERY_CODE = 'source-server-lock-recovery-required'
// Same rule and message as runtime.js/assertRuntimeVersion; kept in lockstep
// so a version never becomes a remote path through this module either.
const DSH_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?![\s\S])/u

function assertDshVersion(version) {
  if (DSH_VERSION_PATTERN.test(String(version ?? ''))) return
  const error = new Error('dsh 版本格式无效')
  error.code = 'runtime-version-invalid'
  throw error
}

export function recoveryRequired(reason) {
  const error = new Error('远端服务切换未完成且状态无法确认，已保留现场；请人工检查远端运行时与工作区配置后再重试。')
  error.code = RECOVERY_CODE
  if (reason) error.reason = reason
  error.uncertain = true
  return error
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function withStore(store, fn) {
  if (typeof store?.runExclusive === 'function') return store.runExclusive(fn)
  return Promise.resolve().then(fn)
}

/**
 * Persist the upgrade record on the host (or clear it with `record = null`)
 * inside one store critical section. `mutate` runs in the same section; its
 * returned undo function is used when the save is refused, so memory never
 * disagrees with disk after a failed write.
 */
async function persistUpgrade(manager, host, record, mutate) {
  const store = manager.store
  if (!store || typeof store.save !== 'function') throw new Error('store is not writable')
  return withStore(store, async () => {
    const had = Object.prototype.hasOwnProperty.call(host, 'runtimeUpgrade')
    const previous = had ? clone(host.runtimeUpgrade) : undefined
    let undo
    try {
      if (typeof mutate === 'function') undo = mutate()
      if (record == null) delete host.runtimeUpgrade
      else host.runtimeUpgrade = clone(record)
      await store.save()
    } catch (error) {
      if (typeof undo === 'function') {
        try { undo() } catch { /* the original save error wins */ }
      }
      if (had) host.runtimeUpgrade = previous
      else delete host.runtimeUpgrade
      throw error
    }
  })
}

async function markRecoveryRequired(manager, host, record, reason) {
  record.phase = 'recovery-required'
  record.reason = reason
  record.updatedAt = nowIso()
  try {
    await persistUpgrade(manager, host, record)
  } catch {
    // The durable marker could not be written. Keep the in-memory record
    // recovery-required anyway: later entrances must never fall back to the
    // older auto-recoverable snapshot that is still on disk.
    host.runtimeUpgrade = clone(record)
  }
  return recoveryRequired(reason)
}

function commandFailed(result) {
  return Boolean(result && result.code != null && Number(result.code) !== 0)
}

async function runMarker(manager, host, command, timeoutMs = 60000) {
  const result = await manager.pool.run(host, command, { timeoutMs })
  return { failed: commandFailed(result), stdout: String(result?.stdout || '') }
}

function dshRootOfBin(dshBin) {
  const text = String(dshBin || '')
  const marker = '/node_modules/@deepseek-ai/dsh/'
  const index = text.indexOf(marker)
  return index > 0 ? text.slice(0, index) : ''
}

function workspaceUnitPath(ws) {
  if (ws.unitPath) return ws.unitPath
  const userUnit = ws.serviceKind === 'systemd-user'
  return userUnit
    ? joinRemote(ws.home, `.config/systemd/user/${ws.unit}.service`)
    : `/etc/systemd/system/${ws.unit}.service`
}

/** Regenerate the remote start/stop scripts and the systemd unit from the
 * workspace record (the record holds every path the templates use). */
async function writeWorkspaceFiles(manager, host, ws) {
  if (ws.startPath && ws.stopPath) {
    await manager.pool.writeFile(host, ws.startPath, startScript(ws), 0o700)
    await manager.pool.writeFile(host, ws.stopPath, stopScript(ws), 0o700)
  }
  if (ws.serviceKind === 'systemd' || ws.serviceKind === 'systemd-user') {
    const userUnit = ws.serviceKind === 'systemd-user'
    await manager.pool.writeFile(host, workspaceUnitPath(ws), unitContent(ws, { userUnit }), 0o644)
    const reload = userUnit
      ? [
          `export XDG_RUNTIME_DIR=\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}`,
          `export DBUS_SESSION_BUS_ADDRESS=\${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}`,
          'systemctl --user daemon-reload'
        ].join(' && ')
      : 'systemctl daemon-reload'
    await manager.pool.exec(host, reload, { timeoutMs: 60000 }).catch(() => {})
  }
}

/**
 * Observe one workspace without trusting cached state. Returns one of
 * `running` (process up and serving), `active` (process up, not confirmed
 * healthy), `stopped` (definitely no process) or `unknown` (anything else —
 * callers must fail closed instead of guessing).
 *
 * `stopped` needs three independent facts: the unit is not active, no HTTP
 * answer was observed (`httpStatus` empty or `000`), and the unit substate
 * proves the process is gone. An inactive or failed unit can still have a
 * leftover process answering HTTP, so a non-empty HTTP status stays `unknown`.
 */
async function probeWorkspace(manager, host, workspace) {
  try {
    const probe = typeof manager.statusUncached === 'function' ? manager.statusUncached : manager.status
    if (typeof probe !== 'function') return { state: 'unknown', error: 'status probe unavailable' }
    const status = await probe.call(manager, host, workspace, { fresh: true, skipLog: true })
    if (!status || status.state === 'unreachable') return { state: 'unknown', status }
    if (status.active === true) return { state: status.state === 'running' ? 'running' : 'active', status }
    const http = status.httpStatus
    const noHttpAnswer = http == null || http === '' || http === '000'
    const sub = status.subState == null ? '' : String(status.subState)
    const stoppedSubState = sub === 'dead' || sub === 'failed' || sub === 'inactive' || sub === ''
      || (status.state === 'stopped' && status.subState == null)
    if (status.active === false && noHttpAnswer && stoppedSubState) {
      return { state: 'stopped', status }
    }
    return { state: 'unknown', status }
  } catch (error) {
    return { state: 'unknown', error: errorText(error) }
  }
}

async function probeSwapPaths(manager, host, record) {
  try {
    const command = [
      `if [ -e ${q(record.targetRoot)} ]; then printf 'T'; fi`,
      `if [ -e ${q(record.backupRoot)} ]; then printf 'B'; fi`,
      `if [ -e ${q(record.stageRoot)} ]; then printf 'S'; fi`
    ].join('; ')
    const result = await manager.pool.exec(host, command, { timeoutMs: 20000 })
    if (commandFailed(result)) return null
    const flags = String(result?.stdout || '').trim()
    return {
      target: flags.includes('T'),
      backup: flags.includes('B'),
      stage: flags.includes('S')
    }
  } catch {
    return null
  }
}

async function moveOldAside(manager, host, record) {
  // Persist the intent before the remote mv: a crash after mv succeeded and
  // before the completion flag is saved must still trigger a directory probe.
  record.oldMoveStarted = true
  record.updatedAt = nowIso()
  await persistUpgrade(manager, host, record)
  const command = `if [ -e ${q(record.targetRoot)} ]; then mv ${q(record.targetRoot)} ${q(record.backupRoot)} 2>/dev/null && printf '@@OLD-MOVED@@' || printf '@@OLD-FAILED@@'; else printf '@@OLD-ABSENT@@'; fi`
  let result = null
  let transportError = null
  try {
    result = await runMarker(manager, host, command)
  } catch (error) {
    transportError = error
  }
  if (result && !result.failed && result.stdout.includes('@@OLD-ABSENT@@')) {
    record.backupMoved = false
    record.updatedAt = nowIso()
    await persistUpgrade(manager, host, record)
    return
  }
  if (result && !result.failed && result.stdout.includes('@@OLD-MOVED@@')) {
    record.backupMoved = true
    record.updatedAt = nowIso()
    await persistUpgrade(manager, host, record)
    return
  }
  // Failure or lost reply: observe the directories instead of assuming.
  const probe = await probeSwapPaths(manager, host, record)
  if (!probe) throw await markRecoveryRequired(manager, host, record, `无法确认旧运行时目录是否已移走${transportError ? `：${errorText(transportError)}` : ''}`)
  if (probe.backup && !probe.target) {
    record.backupMoved = true
    record.updatedAt = nowIso()
    await persistUpgrade(manager, host, record)
    return
  }
  if (probe.target && !probe.backup) {
    record.backupMoved = false
    throw new Error(`移动旧运行时目录失败${transportError ? `：${errorText(transportError)}` : ''}`)
  }
  throw await markRecoveryRequired(manager, host, record, '旧运行时目录与备份目录同时存在或同时缺失，状态无法判定')
}

async function moveStageIn(manager, host, record) {
  record.stageMoveStarted = true
  record.updatedAt = nowIso()
  await persistUpgrade(manager, host, record)
  const command = `if [ -e ${q(record.stageRoot)} ]; then mv ${q(record.stageRoot)} ${q(record.targetRoot)} 2>/dev/null && printf '@@STAGE-MOVED@@' || printf '@@STAGE-FAILED@@'; else printf '@@STAGE-MISSING@@'; fi`
  let result = null
  let transportError = null
  try {
    result = await runMarker(manager, host, command)
  } catch (error) {
    transportError = error
  }
  if (result && !result.failed && result.stdout.includes('@@STAGE-MOVED@@')) {
    record.stageMoved = true
    record.updatedAt = nowIso()
    await persistUpgrade(manager, host, record)
    return
  }
  if (result && !result.failed && result.stdout.includes('@@STAGE-MISSING@@')) {
    record.stageMoved = false
    throw new Error('临时安装目录不存在，已取消切换。')
  }
  const probe = await probeSwapPaths(manager, host, record)
  if (!probe) throw await markRecoveryRequired(manager, host, record, `无法确认新运行时目录是否已切换${transportError ? `：${errorText(transportError)}` : ''}`)
  if (probe.target && !probe.stage) {
    record.stageMoved = true
    record.updatedAt = nowIso()
    await persistUpgrade(manager, host, record)
    return
  }
  if (probe.stage && !probe.target) {
    record.stageMoved = false
    throw new Error(`切换运行时目录失败${transportError ? `：${errorText(transportError)}` : ''}`)
  }
  throw await markRecoveryRequired(manager, host, record, '临时目录与目标目录同时存在或同时缺失，状态无法判定')
}

async function stopForSwitch(manager, host, record, ws, { tag }) {
  record.pending = { op: 'stop', workspaceId: ws.id, at: nowIso() }
  await persistUpgrade(manager, host, record)
  let stopError = null
  try {
    await manager.stopWorkspace(host, ws)
  } catch (error) {
    stopError = error
  }
  const recordStopped = async () => {
    record.pending = null
    if (!record.stopped.includes(ws.id)) record.stopped.push(ws.id)
    await persistUpgrade(manager, host, record)
  }
  // `stopWorkspace` resolving does not prove the process is gone: the real
  // implementation swallows `systemctl stop` failures and the non-systemd
  // `sh stopPath || true`, then returns normally. Always probe the workspace
  // itself, whether the call threw or returned.
  const probe = await probeWorkspace(manager, host, ws)
  if (probe.state === 'stopped') {
    await recordStopped()
    if (!stopError) tag('install', `已停止工作区 ${ws.name || ws.id}（旧配置保留，稍后恢复运行）`)
    return
  }
  if (probe.state === 'running' || probe.state === 'active') {
    // Still running on the old configuration: this stop did not take effect.
    record.pending = null
    await persistUpgrade(manager, host, record).catch(() => {})
    const label = ws.name || ws.id
    const error = new Error(stopError
      ? `停止工作区 ${label} 未生效，进程仍在运行：${errorText(stopError)}`
      : `停止工作区 ${label} 未生效，进程仍在运行。`)
    if (stopError) error.cause = stopError
    throw error
  }
  throw await markRecoveryRequired(manager, host, record, stopError
    ? `停止工作区 ${ws.name || ws.id} 后无法确认状态：${errorText(stopError)}`
    : `停止工作区 ${ws.name || ws.id} 调用返回后状态无法确认`)
}

async function startForSwitch(manager, host, record, ws, { onLog, tag }) {
  record.pending = { op: 'start', workspaceId: ws.id, at: nowIso() }
  await persistUpgrade(manager, host, record)
  let startError = null
  try {
    await manager.startWorkspace(host, ws, { onLog, refresh: false })
  } catch (error) {
    startError = error
  }
  const recordStarted = async () => {
    record.pending = null
    if (!record.started.includes(ws.id)) record.started.push(ws.id)
    await persistUpgrade(manager, host, record)
  }
  if (!startError) {
    await recordStarted()
    tag('daemon', `工作区 ${ws.name || ws.id} 已启动`)
    return
  }
  const probe = await probeWorkspace(manager, host, ws)
  if (probe.state === 'running') {
    // The service came up although the start call reported an error (for
    // example a health wait that had already been answered): keep the fact.
    await recordStarted()
    return
  }
  if (probe.state === 'active') {
    // The started process is up but not healthy. It belongs to this
    // transaction, so the rollback must stop it before restoring the old
    // service instead of counting it as already restored.
    await recordStarted()
    throw startError
  }
  if (probe.state === 'stopped') {
    record.pending = null
    await persistUpgrade(manager, host, record).catch(() => {})
    throw startError
  }
  throw await markRecoveryRequired(manager, host, record, `启动工作区 ${ws.name || ws.id} 后无法确认状态：${errorText(startError)}`)
}

async function switchTransaction(manager, host, record, ctx) {
  const { runtimeFinal, onLog, tag, signal } = ctx
  const store = manager.store
  const live = (id) => (store?.workspaces || []).find((ws) => ws?.id === id)

  // A. Stop only the workspaces observed running.
  for (const snap of record.workspaces) {
    signal?.throwIfAborted()
    if (!snap.running) continue
    const ws = live(snap.id)
    if (!ws) continue
    await stopForSwitch(manager, host, record, ws, { tag })
  }

  // B. Move the old runtime aside (never delete it), then move the verified
  //    staging directory into place.
  signal?.throwIfAborted()
  await moveOldAside(manager, host, record)
  signal?.throwIfAborted()
  await moveStageIn(manager, host, record)

  // C. Point every workspace at the new runtime (stopped ones stay stopped).
  for (const snap of record.workspaces) {
    signal?.throwIfAborted()
    const ws = live(snap.id)
    if (!ws) continue
    const patch = {
      nodeBin: runtimeFinal.nodeBin,
      nodeDir: runtimeFinal.nodeDir,
      dshBin: runtimeFinal.dshBin,
      dshVersion: runtimeFinal.dshVersion
    }
    const changed = ws.nodeBin !== patch.nodeBin || ws.nodeDir !== patch.nodeDir
      || ws.dshBin !== patch.dshBin || ws.dshVersion !== patch.dshVersion
    if (changed) {
      await persistUpgrade(manager, host, record, () => {
        const previous = { nodeBin: ws.nodeBin, nodeDir: ws.nodeDir, dshBin: ws.dshBin, dshVersion: ws.dshVersion }
        Object.assign(ws, patch)
        if (!record.configured.includes(ws.id)) record.configured.push(ws.id)
        return () => {
          Object.assign(ws, previous)
          record.configured = record.configured.filter((id) => id !== ws.id)
        }
      })
    }
    try {
      await writeWorkspaceFiles(manager, host, ws)
    } catch (error) {
      throw new Error(`写入工作区 ${ws.name || ws.id} 的服务配置失败：${errorText(error)}`)
    }
    tag('install', `工作区 ${ws.name || ws.id} 已指向 dsh ${runtimeFinal.dshVersion}`)
  }

  // D. Bring back only the workspaces recorded as running.
  for (const snap of record.workspaces) {
    signal?.throwIfAborted()
    if (!snap.running) continue
    const ws = live(snap.id)
    if (!ws) continue
    await startForSwitch(manager, host, record, ws, { onLog, tag })
  }

  // E. Commit marker: from here on a crash finalizes instead of rolling back.
  record.pending = null
  record.committed = true
  record.phase = 'committed'
  record.updatedAt = nowIso()
  await persistUpgrade(manager, host, record)
}

async function restoreRuntimeDirs(manager, host, record) {
  // Nothing moved when neither completion flag nor the pre-move intent was
  // recorded (the intent is persisted before every mv). Otherwise probe the
  // real directories: a crash may have finished an mv without saving its flag.
  const anyMove = record.stageMoved || record.backupMoved
    || record.oldMoveStarted === true || record.stageMoveStarted === true
  if (!anyMove) return
  const before = await probeSwapPaths(manager, host, record)
  if (!before) {
    throw await markRecoveryRequired(manager, host, record, '无法确认运行时目录状态')
  }
  const inferredBackup = Boolean(record.backupMoved || before.backup)
  const inferredStage = Boolean(record.stageMoved
    || (before.target && !before.stage && (record.stageMoveStarted === true || inferredBackup || before.backup)))
  if (inferredBackup !== Boolean(record.backupMoved) || inferredStage !== Boolean(record.stageMoved)) {
    record.backupMoved = inferredBackup
    record.stageMoved = inferredStage
    record.updatedAt = nowIso()
    // Best effort: a failed save must not stop the restore itself, and the
    // final probe below still verifies the real directory state.
    await persistUpgrade(manager, host, record).catch(() => {})
  }
  const lines = [
    `if [ ${record.stageMoved ? 1 : 0} = 1 ] && [ -e ${q(record.targetRoot)} ] && [ ! -e ${q(record.stageRoot)} ]; then mv ${q(record.targetRoot)} ${q(record.stageRoot)}; fi`,
    `if [ ${record.backupMoved ? 1 : 0} = 1 ] && [ -e ${q(record.backupRoot)} ] && [ ! -e ${q(record.targetRoot)} ]; then mv ${q(record.backupRoot)} ${q(record.targetRoot)}; fi`,
    "printf '@@RESTORED@@'"
  ]
  let transportError = null
  try {
    await runMarker(manager, host, lines.join('\n'))
  } catch (error) {
    transportError = error
  }
  const probe = await probeSwapPaths(manager, host, record)
  if (!probe) {
    throw await markRecoveryRequired(manager, host, record, `无法确认运行时目录是否已恢复${transportError ? `：${errorText(transportError)}` : ''}`)
  }
  const stageOk = !record.stageMoved || probe.stage
  // Old runtime back in place; when there was a previous dsh-<version> the
  // backup directory is gone again, and when there was none the target path
  // must be free after the new runtime moved back to its staging name.
  const targetOk = !record.backupMoved || (probe.target && !probe.backup)
  const targetClean = !record.stageMoved || record.backupMoved || !probe.target
  if (!stageOk || !targetOk || !targetClean) {
    throw await markRecoveryRequired(manager, host, record, `恢复运行时目录未完成${transportError ? `：${errorText(transportError)}` : ''}`)
  }
}

async function rollbackSteps(manager, host, record, { onLog, tag }) {
  const store = manager.store
  const live = (id) => (store?.workspaces || []).find((ws) => ws?.id === id)

  record.pending = null
  record.phase = 'rolling-back'
  record.updatedAt = nowIso()
  await persistUpgrade(manager, host, record).catch(() => {})

  // 1. Stop services this transaction started with the new runtime, but only
  //    when they are observed up; never issue a stop against a stopped unit.
  for (const id of [...record.started].reverse()) {
    const ws = live(id)
    if (!ws) continue
    const before = await probeWorkspace(manager, host, ws)
    if (before.state === 'stopped') continue
    if (before.state === 'unknown') throw await markRecoveryRequired(manager, host, record, `回滚时无法确认工作区 ${ws.name || ws.id} 的状态`)
    let stopError = null
    try {
      await manager.stopWorkspace(host, ws)
    } catch (error) {
      stopError = error
    }
    const after = await probeWorkspace(manager, host, ws)
    if (after.state === 'stopped') continue
    if (after.state === 'unknown') {
      throw await markRecoveryRequired(manager, host, record, `回滚时停止工作区 ${ws.name || ws.id} 后状态无法确认`)
    }
    if (stopError) {
      throw new Error(`回滚时停止工作区 ${ws.name || ws.id} 失败：${errorText(stopError)}`)
    }
    throw await markRecoveryRequired(manager, host, record, `回滚时停止工作区 ${ws.name || ws.id} 后进程仍在运行`)
  }

  // 2. Restore every workspace record field this transaction could have
  //    changed (runtime paths and desiredState), then regenerate its scripts.
  const restored = []
  await persistUpgrade(manager, host, record, () => {
    const undos = []
    for (const snap of record.workspaces) {
      const ws = live(snap.id)
      if (!ws) continue
      const previous = {
        nodeBin: ws.nodeBin, nodeDir: ws.nodeDir, dshBin: ws.dshBin,
        dshVersion: ws.dshVersion, desiredState: ws.desiredState
      }
      const needs = previous.nodeBin !== snap.nodeBin || previous.nodeDir !== snap.nodeDir
        || previous.dshBin !== snap.dshBin || previous.dshVersion !== snap.dshVersion
        || previous.desiredState !== snap.desiredState
      if (!needs) continue
      Object.assign(ws, {
        nodeBin: snap.nodeBin, nodeDir: snap.nodeDir, dshBin: snap.dshBin,
        dshVersion: snap.dshVersion, desiredState: snap.desiredState
      })
      restored.push(ws)
      undos.push(() => Object.assign(ws, previous))
    }
    record.configured = []
    record.started = []
    record.stopped = []
    return () => { for (const undo of undos) undo() }
  })
  for (const ws of restored) {
    try {
      await writeWorkspaceFiles(manager, host, ws)
    } catch (error) {
      throw new Error(`恢复工作区 ${ws.name || ws.id} 的服务配置失败：${errorText(error)}`)
    }
  }

  // 3. Put the original runtime directory back and move the staged one back
  //    to its staging name (kept, never deleted automatically).
  await restoreRuntimeDirs(manager, host, record)

  // 4. Restore the observed run state: only workspaces recorded as running
  //    are started, and a service already observed running is left alone.
  for (const snap of record.workspaces) {
    if (!snap.running) continue
    const ws = live(snap.id)
    if (!ws) continue
    const probe = await probeWorkspace(manager, host, ws)
    if (probe.state === 'running') continue
    if (probe.state === 'active') {
      // A process that is up but not confirmed healthy cannot be counted as
      // the restored old service.
      throw await markRecoveryRequired(manager, host, record, `回滚时工作区 ${ws.name || ws.id} 状态未确认`)
    }
    if (probe.state === 'unknown') throw await markRecoveryRequired(manager, host, record, `回滚时无法确认工作区 ${ws.name || ws.id} 的状态`)
    let startError = null
    try {
      await manager.startWorkspace(host, ws, { onLog, refresh: false })
    } catch (error) {
      startError = error
    }
    if (startError) {
      const after = await probeWorkspace(manager, host, ws)
      if (after.state === 'running') continue
      if (after.state === 'active') {
        throw await markRecoveryRequired(manager, host, record, `回滚时启动工作区 ${ws.name || ws.id} 后状态无法确认`)
      }
      if (after.state === 'unknown') throw await markRecoveryRequired(manager, host, record, `回滚时启动工作区 ${ws.name || ws.id} 后状态无法确认`)
      throw new Error(`回滚时启动工作区 ${ws.name || ws.id} 失败：${errorText(startError)}`)
    }
  }

  // 5. Drop the record only after every step above is confirmed.
  await persistUpgrade(manager, host, null)
  tag('install', '已恢复到原来的运行时与服务配置。')
}

async function rollbackUpgrade(manager, host, record, ctx) {
  try {
    await rollbackSteps(manager, host, record, ctx)
  } catch (error) {
    if (error?.uncertain || error?.code === RECOVERY_CODE) throw error
    const wrapped = await markRecoveryRequired(manager, host, record, errorText(error))
    wrapped.cause = error
    throw wrapped
  }
}

export const upgradeMethods = {
  /**
   * Reinstall the remote runtime as one transaction. The public entry used by
   * the hosts/action `reinstall` job; `ensureRuntime(..., { force: true })` is
   * the same transaction without the workspace-level naming.
   */
  async reinstallRuntime(host, { version, onLog = () => {}, bridge, signal } = {}) {
    const settings = this.store?.settings || {}
    const target = version === undefined || version === null || version === ''
      ? resolveRuntimeTarget(settings).version
      : version
    assertDshVersion(target)
    signal?.throwIfAborted()
    return this.ensureRuntime(host, { version: target, force: true, onLog, bridge, signal })
  },

  /**
   * Switch workspaces to the runtime that was prepared and verified in
   * `runtime.dshRoot` (the `.stage-<stageId>` directory).
   */
  async switchRuntime(host, runtime, { stageId, onLog = () => {}, bridge, signal } = {}) {
    const tag = (stage, line) => onLog(`[ssh-remote:${stage}] ${line}`)
    const version = runtime.dshVersion
    const stageRoot = runtime.dshRoot
    const runtimeRoot = joinRemote(runtime.home, '.dsh-remote/runtime')
    const targetRoot = joinRemote(runtimeRoot, `dsh-${version}`)
    const backupRoot = joinRemote(runtimeRoot, `.old-${stageId}`)
    const remap = (value) => {
      const text = String(value || '')
      return text.startsWith(`${stageRoot}/`) ? targetRoot + text.slice(stageRoot.length) : text
    }
    const runtimeFinal = {
      ...runtime,
      nodeBin: remap(runtime.nodeBin),
      nodeDir: remap(runtime.nodeDir),
      dshBin: remap(runtime.dshBin),
      dshRoot: targetRoot,
      dshVersion: version
    }
    const workspaces = (this.store?.workspaces || []).filter((ws) => ws?.hostId === host.id)

    tag('install', `正在切换到 dsh ${version}…`)

    // Running snapshot first: nothing is touched until every workspace state is
    // known. An unknown state aborts before any record or remote change.
    const snapshots = []
    for (const ws of workspaces) {
      const probe = await probeWorkspace(this, host, ws)
      if (probe.state === 'unknown') {
        throw new Error(`无法确认工作区 ${ws.name || ws.id} 的运行状态，已保持原状${probe.error ? `：${probe.error}` : ''}`)
      }
      snapshots.push({
        id: ws.id,
        name: ws.name,
        nodeBin: ws.nodeBin || '',
        nodeDir: ws.nodeDir || '',
        dshBin: ws.dshBin || '',
        dshVersion: ws.dshVersion || '',
        desiredState: ws.desiredState || 'stopped',
        observed: probe.state,
        running: probe.state === 'running' || probe.state === 'active'
      })
    }

    const oldOnlyRoots = new Set()
    for (const snap of snapshots) {
      const oldRoot = dshRootOfBin(snap.dshBin)
      if (oldRoot && oldRoot.startsWith(`${runtimeRoot}/`) && oldRoot !== targetRoot) oldOnlyRoots.add(oldRoot)
      const oldNode = String(snap.nodeBin || '')
      if (oldNode.startsWith(`${runtimeRoot}/`) && oldNode !== runtime.nodeBin && oldNode !== runtimeFinal.nodeBin) {
        const index = oldNode.indexOf('/bin/')
        if (index > 0) oldOnlyRoots.add(oldNode.slice(0, index))
      }
    }

    const record = {
      id: stageId,
      phase: 'switching',
      committed: false,
      version,
      previousRuntime: dshRootOfBin(snapshots[0]?.dshBin || ''),
      stageRoot,
      targetRoot,
      backupRoot,
      stageMoved: false,
      backupMoved: false,
      oldOnlyRoots: [...oldOnlyRoots],
      workspaces: snapshots,
      stopped: [],
      configured: [],
      started: [],
      pending: null,
      startedAt: nowIso(),
      updatedAt: nowIso()
    }

    try {
      await persistUpgrade(this, host, record)
    } catch (error) {
      // The record could not be saved: no service, config or directory was
      // touched yet, so the old runtime and services stay exactly as they are.
      throw new Error(`保存运行时切换记录失败，已保持原状：${errorText(error)}`)
    }

    try {
      await switchTransaction(this, host, record, { runtimeFinal, onLog, tag, signal })
    } catch (error) {
      if (error?.uncertain || record.phase === 'recovery-required') throw error
      // Controlled rollback: ignores the cancelled signal and restores the
      // original runtime, configuration and observed run state.
      await rollbackUpgrade(this, host, record, { onLog, tag })
      throw error
    }

    try {
      bridge?.invalidateProfiles?.(host.id)
    } catch { /* relay profile cache refresh is best effort */ }
    tag('install', `dsh ${version} 已切换完成。`)
    return {
      ...runtimeFinal,
      started: record.started.slice(),
      stopped: record.stopped.slice(),
      keptStopped: snapshots.filter((snap) => !snap.running).map((snap) => snap.id)
    }
  },

  /**
   * Finish or roll back a record left on the host by an interrupted switch.
   * Known phases with no in-flight operation are rolled back through the same
   * idempotent recovery; a pending operation or unknown phase is left exactly
   * as it is and reported as recovery-required.
   */
  async recoverRuntime(host, runtimeRoot, { bridge, onLog = () => {} } = {}) {
    const record = host.runtimeUpgrade
    if (!record) return false
    const tag = (stage, line) => onLog(`[ssh-remote:${stage}] ${line}`)
    if (record.committed === true && record.phase === 'committed') {
      // A committed switch does not block anything; start the next attempt
      // from a clean record (the old directory on disk is kept as `.old-*`).
      await persistUpgrade(this, host, null)
      return true
    }
    if (record.phase === 'recovery-required') {
      throw recoveryRequired(record.reason || '上次运行时切换状态不明，已保留现场。')
    }
    if (record.phase === 'switching' || record.phase === 'rolling-back') {
      if (record.pending) {
        const reason = `上次切换在${record.pending.op === 'start' ? '启动' : '停止'}工作区 ${record.pending.workspaceId || ''} 时中断，结果无法确认。`
        throw await markRecoveryRequired(this, host, record, reason)
      }
      await rollbackUpgrade(this, host, record, { onLog, tag })
      onLog('[ssh-remote:install] 上次未完成的切换已恢复到原来的运行时与服务配置。')
      return true
    }
    // Unknown phase or malformed record: keep it untouched, never clean up.
    throw recoveryRequired(`记录中的阶段 ${String(record.phase || '未知')} 无法识别，已保留现场。`)
  }
}
