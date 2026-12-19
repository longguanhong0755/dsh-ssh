// Host inventory, default host, save/delete/info/action/test routes.
import { assertSingleLine, errorText, nowIso, redactText } from '../util.js'
import { validateTarget } from '../targets.js'
import { resolveRuntimeTarget } from '../dsh-version.js'
import { anchorPath, canonicalLocalPath, forgetNativeWorkspace, normalizeLocal, workspaceDisplayFields } from '../native.js'
import {
  publicHost,
  publicHostList,
  publicSettings,
  publicWorkspace,
  readBody,
  sendJson
} from './support.js'

// H-1: snapshot a record before an in-place edit; restore it when the write is refused.
function copyRecord(value) {
  if (Array.isArray(value)) return value.map((item) => copyRecord(item))
  if (value && typeof value === 'object') {
    const copy = {}
    for (const [key, item] of Object.entries(value)) copy[key] = copyRecord(item)
    return copy
  }
  return value
}

function restoreRecord(target, snapshot) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(snapshot, key)) delete target[key]
  }
  for (const [key, value] of Object.entries(snapshot)) target[key] = copyRecord(value)
  return target
}

/** Persist one in-place host change; on failure restore the record and rethrow. */
async function saveHostOrRollback(store, host, snapshot) {
  try {
    await store.save()
  } catch (error) {
    restoreRecord(host, snapshot)
    throw error
  }
}

// W7C/F1: run a direct record edit + save inside the store's mutation queue, so a rollback cannot restore away a concurrently committed change. Falls back for fake stores.
function exclusive(store, fn) {
  if (typeof store?.runExclusive === 'function') return store.runExclusive(fn)
  return Promise.resolve().then(fn)
}

// SEC-03: failure bodies are user-visible; mask local paths (plus request-scoped `paths`), keep code/hint.
function failureMessage(store, error, paths = []) {
  return redactText(errorText(error), { store, paths })
}

// ST-01: read the stored credential before a connect.
async function hydrateSecrets(store, host) {
  if (!host || typeof store?.ensureSecrets !== 'function') return host
  try {
    await store.ensureSecrets(host)
  } catch {
    // A failed hydration must not turn a route into a 500; connect reports the missing credential itself.
  }
  return host
}

// A runtime switch stops/rewrites/starts every workspace of a host. Device
// connect/restart/stop share its per-host lock and are refused while its count
// is non-zero; relay-only connect touches no workspace and stays free. Busy is
// a plain uncoded Error (transient "try again", no catalog entry).
const RUNTIME_SWITCHING_MESSAGE = '运行时正在切换，请稍后再试。'

/** Fakes used by older route tests do not implement the manager helpers. */
function assertRuntimeIdle(manager, hostId) {
  if (typeof manager?.isRuntimeSwitching === 'function' && manager.isRuntimeSwitching(hostId)) {
    throw new Error(RUNTIME_SWITCHING_MESSAGE)
  }
}

// Busy check + host-lock queue entry are one synchronous step: a later force waits behind us; an already-counted switch makes us throw before touching anything.
function withLifecycleLock(manager, hostId, fn) {
  assertRuntimeIdle(manager, hostId)
  if (typeof manager?.withHostLock !== 'function') return fn()
  return manager.withHostLock(`create:${hostId}`, fn)
}

// Reinstall jobs for one host run one at a time end-to-end: the force
// transaction releases the host lock before the route commits device state.
// This queue is separate from that lock (so no deadlock) and the waiter's
// switching count is already held, so nothing can slip in while it waits.
const reinstallQueues = new Map()
function enqueueReinstall(hostId, run) {
  const key = String(hostId)
  const previous = reinstallQueues.get(key) || Promise.resolve()
  const current = previous.then(run)
  const tail = current.then(() => {}, () => {})
  reinstallQueues.set(key, tail)
  tail.then(() => {
    if (reinstallQueues.get(key) === tail) reinstallQueues.delete(key)
  }).catch(() => {
    // tail never rejects (both outcomes swallowed above); keeps the detached chain rejection-safe.
  })
  return current
}

/** Mask local paths in the host fields the device page/sidebar render. */
function redactHostRow(store, row) {
  if (!row || typeof row !== 'object') return row
  const next = { ...row }
  if (typeof next.connError === 'string' && next.connError) next.connError = redactText(next.connError, { store })
  if (Array.isArray(next.logs)) {
    next.logs = next.logs.map((entry) => (entry && typeof entry.message === 'string'
      ? { ...entry, message: redactText(entry.message, { store }) }
      : entry))
  }
  return next
}

function publicHostsForUI(store, manager, options = {}) {
  return publicHostList(store, manager, options).map((row) => redactHostRow(store, row))
}

function publicHostForUI(store, host, extra) {
  return redactHostRow(store, publicHost(host, extra))
}

// PERF-07: 最近日志 is served on demand; messages are free text, so redact local paths.
function publicHostLogs(store, host, limit = 20) {
  const rows = Array.isArray(host?.serviceLogs) ? host.serviceLogs.slice(-limit) : []
  return rows.map((entry) => (entry && typeof entry === 'object' && typeof entry.message === 'string'
    ? { ...entry, message: redactText(entry.message, { store }) }
    : entry))
}

/** Identity fields a device probe may discover and cache in state.json. */
const PROBED_HOST_FIELDS = ['hostname', 'osUser', 'deviceId', 'runtimeVersion']

/** `?logs=1` restores the pre-PERF-07 shape for an older consumer. */
function wantsLogs(req) {
  try {
    return new URL(req.url, 'http://localhost').searchParams.get('logs') === '1'
  } catch {
    return false
  }
}

// I.2.6: one row per normalized anchor path (first record wins; the store is
// untouched). ST-02: compute the canonical spelling once and return it so
// /overview reuses it for both the dedupe key and the response.
function projectableWorkspaces(store) {
  const seen = new Set()
  const rows = []
  for (const workspace of store.workspaces) {
    const anchor = canonicalLocalPath(workspace.nativePath || anchorPath(store, workspace))
    // No anchor yet: keep records apart by id. Different spellings of one anchor (junction/symlink/8.3) share one row via normalizeLocal.
    const key = anchor ? normalizeLocal(anchor) : `id:${workspace.id}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({ workspace, anchor })
  }
  return rows
}

// A fresh check must not join a sidebar probe started before the command.
// Empty systemctl output can look inactive, so require evidence of a stop.
async function checkService(manager, host, workspace) {
  try {
    const probe = manager.statusUncached || manager.status
    const status = await probe.call(manager, host, workspace, { fresh: true, skipLog: true })
    if (!status || status.state === 'unreachable') return 'unknown'
    if (status.active === true) return status.state === 'running' ? 'running' : 'active'
    if (status.active === false && (!status.httpStatus || status.httpStatus === '000') &&
      (status.subState === 'dead' || (status.state === 'stopped' && status.subState == null))) return 'stopped'
  } catch {
    // A lost reply is not confirmation that a process was stopped.
  }
  return 'unknown'
}

async function operateService({ manager, store, host, workspace, op, retry, append }) {
  const name = redactText(workspace.name || '工作区', { store })
  const item = { workspaceId: workspace.id, name, state: 'succeeded', phase: retry?.phase || (op === 'connect' ? 'start' : 'stop'), error: '' }
  // Run on a copy: service methods set desiredState before the outcome is known.
  const target = { ...workspace }
  let desiredState = workspace.desiredState
  const observe = async () => {
    const state = await checkService(manager, host, target)
    if (state !== 'unknown') desiredState = state === 'stopped' ? 'stopped' : 'running'
    return state
  }
  const finish = (state, error = '') => ({ item: { ...item, state, error }, desiredState, status: target.lastStatus })
  const unconfirmed = () => finish('unconfirmed', '无法确认服务状态，请检查设备连接后重试。')
  let current = retry ? await observe() : null
  if (current === 'unknown') return unconfirmed()
  if (item.phase === 'stop') {
    if (current !== 'stopped') {
      let failure = ''
      try { await manager.stopWorkspace(host, target) } catch (error) { failure = failureMessage(store, error) }
      current = await observe()
      if (current === 'unknown') return unconfirmed()
      if (current !== 'stopped') return finish('failed', failure || '服务仍在运行，请检查后重试。')
    }
    if (op === 'stop') return finish('succeeded')
    item.phase = 'start'
  }
  if (current === 'running') return finish('succeeded')
  if (current === 'active') return finish('failed', '服务进程已存在，请等待就绪后再检查。')
  let failure = ''
  try {
    await manager.startWorkspace(host, target, { onLog: line => append(redactText(line, { store })) })
  } catch (error) {
    failure = failureMessage(store, error)
  }
  current = await observe()
  if (current === 'unknown') return unconfirmed()
  if (current !== 'running') return finish('failed', failure || '服务尚未就绪，请检查后重试。')
  return finish('succeeded')
}

export function registerHostRoutes({ route, ctx, store, pool, manager, jobs, bridge, log }) {
  // Only the last failed operation on this live device can be retried. Never
  // trust a client-provided list to select arbitrary workspaces or phases.
  const retries = new WeakMap()
  route('/ssh-remote/hosts', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    // PERF-07: no log ring by default; `?logs=1` is the compatibility escape.
    const body = { ok: true, hosts: publicHostsForUI(store, manager, { includeLogs: wantsLogs(req) }) }
    // ST-10: let a caller see that two DSH hosts shared this state file.
    if (typeof store.conflictStatus === 'function') body.stateFile = store.conflictStatus()
    return sendJson(res, 200, body)
  })

  // One request for the device page and the sidebar row decorator.
  route('/ssh-remote/overview', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    // ST-12: one id -> device map per request (avoids O(W*H) per poll).
    const hostsById = new Map()
    for (const host of Array.isArray(store.hosts) ? store.hosts : []) {
      if (host?.id) hostsById.set(String(host.id), host)
    }
    const hostFor = (id) => hostsById.get(String(id || '')) || store.host(id)
    return sendJson(res, 200, {
      ok: true,
      hosts: publicHostsForUI(store, manager, { includeLogs: wantsLogs(req) }),
      workspaces: projectableWorkspaces(store).map(({ workspace, anchor }) => {
        const display = workspaceDisplayFields(hostFor(workspace.hostId), workspace)
        return {
          ...publicWorkspace(workspace),
          // Local anchor directory; report DSH's realpath spelling (the hover patch matches the DOM's realpath, not an old saved spelling).
          anchorPath: anchor,
          // S.2 display identity: remote path (never the anchor), session cwd, device label.
          displayPath: display.remotePath,
          displayCwd: display.remotePath,
          deviceLabel: display.deviceName
        }
      }),
      settings: publicSettings(store.settings),
      generatedAt: nowIso()
    })
  })

  // Hovering a device row warms the pooled connection (idempotent, deduped by probeConnection).
  route('/ssh-remote/hosts/warm', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const host = store.host(String(body.id || ''))
      if (!host) throw new Error('host not found')
      await hydrateSecrets(store, host)
      await manager.probeConnection(host)
      return sendJson(res, 200, { ok: true, connState: host.connState || '' })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: failureMessage(store, error) })
    }
  })

  // 设备管理 → 设为默认连接.
  route('/ssh-remote/hosts/default', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const id = String(body.id || '')
      // H-1 + W7C: a failed write keeps the old value; snapshot inside the mutation queue.
      await exclusive(store, async () => {
        if (id && !store.host(id)) throw new Error('host not found')
        const previous = store.settings.defaultHostId
        store.settings.defaultHostId = id
        try {
          await store.save()
        } catch (error) {
          store.settings.defaultHostId = previous
          throw error
        }
      })
      return sendJson(res, 200, { ok: true, defaultHostId: id })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: failureMessage(store, error) })
    }
  })

  route('/ssh-remote/hosts/save', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      validateTarget(body.host || {})
      // SEC-02：显示名/默认远端目录/私钥路径/线路名会进 UI、日志或远端命令行；拒绝换行与控制字符。
      const incoming = body.host || {}
      assertSingleLine(incoming.name, { max: 120, label: '设备名称' })
      if (typeof incoming.defaultPath === 'string') {
        assertSingleLine(incoming.defaultPath, { max: 4096, label: '默认远端目录' })
      }
      if (typeof incoming.auth?.privateKeyPath === 'string') {
        assertSingleLine(incoming.auth.privateKeyPath, { max: 4096, label: '私钥路径' })
      }
      for (const route of Array.isArray(incoming.routes) ? incoming.routes : []) {
        if (route && typeof route === 'object') {
          assertSingleLine(route.name, { max: 120, label: '线路名称' })
          assertSingleLine(route.auth?.privateKeyPath, { max: 4096, label: '线路私钥路径' })
        }
      }
      // G9 (0.6.0-sandbox-harness): pass body.host as-is; rebuilding drops fields like disconnectedAt.
      const saved = await store.upsertHost(body.host || {})
      // H-1: the write committed; a failing cache invalidation must not turn a successful save into 400.
      try {
        pool?.closeHost?.(saved.id)
      } catch {
        // pool cache only
      }
      // PERF-12: host/port/username may have changed; drop the cached remote $HOME.
      try {
        manager?.invalidateHostHome?.(saved.id)
      } catch {
        // home cache only; degrades to one stale probe
      }
      // Saving means "probe this device next": show 连接中 until the poll reports.
  saved.connState = 'connecting'
  saved.connCheckedAt = ''
  saved.connError = ''
  saved.connErrorCode = ''
      // ST-03: one write; the probe state above is process-local (save() strips it).
      return sendJson(res, 200, { ok: true, host: publicHostForUI(store, saved) })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: failureMessage(store, error) })
    }
  })

  route('/ssh-remote/hosts/delete', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const id = String(body.id || '')
      const host = store.host(id)
      if (!host) throw new Error('host not found')
      const workspaces = store.workspaces.filter((row) => row.hostId === id)
      // Local-only removal: drop relay and local records; leave the remote service/data running.
      bridge?.forgetHost?.(id)
      for (const workspace of workspaces) {
        await forgetNativeWorkspace({ ctx, store, workspace, log }).catch(() => {})
      }
      const removed = await store.removeHost(id, { cascade: true })
      // H-1: removal committed; cache-only failures must not answer 400 for a host already gone.
      try {
        pool?.closeHost?.(id)
      } catch {
        // pool cache only
      }
      // PERF-12: a removed device must not keep its cached remote $HOME (a re-add with the same id would reuse it).
      try {
        manager?.invalidateHostHome?.(id)
      } catch {
        // home cache only
      }
      log('info', `removed device ${host.name} with ${removed.length} local project record(s); remote data kept`)
      return sendJson(res, 200, { ok: true, removedWorkspaces: removed.map((row) => row.id) })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: failureMessage(store, error) })
    }
  })

  // Device metadata: real values from the device, cached on the host record; a failed probe still answers 200 with cached values.
  route('/ssh-remote/hosts/info', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    const url = new URL(req.url, 'http://localhost')
    const host = store.host(url.searchParams.get('id') || '')
    if (!host) return sendJson(res, 404, { ok: false, error: 'host not found' })
    let probeError = ''
    try {
      await hydrateSecrets(store, host)
      const script = [
        "printf 'hostname='; (hostname 2>/dev/null || uname -n 2>/dev/null || true); printf '\\n'",
        "printf 'osUser='; (id -un 2>/dev/null || whoami 2>/dev/null || true); printf '\\n'",
        "printf 'deviceId='; (cat /etc/machine-id 2>/dev/null || cat /var/lib/dbus/machine-id 2>/dev/null || true) | tr -d '\\r\\n'; printf '\\n'"
      ].join('\n')
      const result = await pool.exec(host, script, { timeoutMs: 15000 })
      const values = {}
      for (const line of String(result.stdout || '').split(/\r?\n/u)) {
        const index = line.indexOf('=')
        if (index > 0) values[line.slice(0, index)] = line.slice(index + 1).trim()
      }
      const workspace = store.workspaces.find((row) => row.hostId === host.id)
      const probed = {
        hostname: values.hostname || host.hostname || host.host || '',
        osUser: values.osUser || host.osUser || host.username || '',
        deviceId: values.deviceId || host.deviceId || host.id,
        runtimeVersion: workspace?.dshVersion || host.runtimeVersion || resolveRuntimeTarget(store.settings).version
      }
      // ST-09: a GET. Only a genuinely new cached identity is written (whole-file); other timestamps stay in memory.
      const identityChanged = PROBED_HOST_FIELDS.some((key) => String(host[key] || '') !== String(probed[key] || ''))
      // H-1 + W7C: a refused write rolls back every field changed here (including timestamps); snapshot/edit/write run inside the mutation queue.
      await exclusive(store, async () => {
        const previous = copyRecord(host)
        Object.assign(host, probed)
        host.infoCheckedAt = nowIso()
        host.lastSuccessAt = nowIso()
        host.lastOnlineAt = nowIso()
        if (identityChanged) await saveHostOrRollback(store, host, previous)
      })
    } catch (error) {
      probeError = failureMessage(store, error)
    }
    return sendJson(res, 200, {
      ok: true,
      host: publicHostForUI(store, host, {
        projectCount: store.workspaces.filter((row) => row.hostId === host.id).length,
        updating: manager.installing?.get(host.id) || null
      }),
      // PERF-07: 最近日志 is read once when the detail page opens; pollers no longer inline it.
      logs: publicHostLogs(store, host),
      error: probeError
    })
  })

  // 设备菜单的生命周期：断开/重启/停止/重新安装远端服务；长操作与向导共用 job 类型。
  route('/ssh-remote/hosts/action', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const host = store.host(String(body.id || ''))
      if (!host) throw new Error('host not found')
      const op = String(body.op || '')
      const workspaces = store.workspaces.filter((row) => row.hostId === host.id)
      const record = (level, message) => store.appendHostLog(host, level, message)
      const retry = body.retryWorkspaceIds === undefined ? null : retries.get(host)
      if (body.retryWorkspaceIds !== undefined) {
        const ids = body.retryWorkspaceIds
        if (!retry || retry.op !== op || !Array.isArray(ids) || !ids.length ||
          ids.length !== retry.items.size || new Set(ids).size !== ids.length ||
          ids.some(id => !retry.items.has(id)) || workspaces.filter(row => retry.items.has(row.id)).length !== ids.length) {
          throw new Error('重试范围已失效，请刷新设备状态。')
        }
      }

      // Reinstall version is validated before any observable side effect (no job, stop or log) and never echoed; capture it once for the job.
      const reinstallVersion = op === 'reinstall'
        ? String(body.version || resolveRuntimeTarget(store.settings).version)
        : ''
      if (op === 'reinstall') manager.assertRuntimeVersion(reinstallVersion)
      // ST-01: read the stored credential only for operations that open a connection; 断开 needs none.
      if (['reconnect', 'connect', 'restart', 'stop', 'reinstall'].includes(op)) {
        await hydrateSecrets(store, host)
      }

      // Refuse a workspace-driving action while a switch owns this host, before any write or job id. relay-only connect stays available.
      if (op === 'connect' || op === 'restart' || op === 'stop') {
        const relayOnly = op === 'connect' && host.serviceState !== 'stopped' && !retry
        if (!relayOnly) assertRuntimeIdle(manager, host.id)
      }

      if (op === 'disconnect') {
        // H-1 + W7C: disconnectedAt + log commit only if the write succeeds; relay is told afterwards; snapshot/edit/write inside the mutation queue.
        await exclusive(store, async () => {
          const previous = copyRecord(host)
          host.disconnectedAt = nowIso()
          record('info', '已断开连接；远端任务继续运行。')
          await saveHostOrRollback(store, host, previous)
        })
        try {
          bridge?.disconnectHost?.(host.id)
        } catch (error) {
          log('warn', `本地中继断开通知失败: ${failureMessage(store, error)}`)
        }
        return sendJson(res, 200, { ok: true, host: publicHostForUI(store, host, { projectCount: workspaces.length }) })
      }

      if (op === 'reconnect') {
        // 启动时自动重连: reattach the local relay only; remote tasks keep running.
        await exclusive(store, async () => {
          const previous = copyRecord(host)
          host.disconnectedAt = ''
  host.connState = 'connecting'
  host.connCheckedAt = ''
  host.connError = ''
  host.connErrorCode = ''
          record('info', '已重新连接设备；远端任务继续运行。')
          await saveHostOrRollback(store, host, previous)
        })
        // Reattach in the background; a cold runner boot must not block the UI.
        void bridge?.bootHostServices?.(host.id)?.catch?.(() => {})
        return sendJson(res, 200, {
          ok: true,
          host: publicHostForUI(store, host, {
            projectCount: workspaces.length,
            lastOnlineAt: host.lastOnlineAt
          })
        })
      }

      if (op === 'connect' || op === 'restart' || op === 'stop') {
        const relayOnly = op === 'connect' && host.serviceState !== 'stopped' && !retry
        const targets = retry ? workspaces.filter(row => retry.items.has(row.id)) : workspaces
        // relay-only connect: no lifecycle lock, cannot fail busy -> attempt recorded
        // before the job. Other connect/restart/stop: attempt recorded inside the job
        // after withLifecycleLock passed the busy check and owns the host lock, so a
        // switch that started in between fails the job busy with logs/connState/
        // retries untouched. Never publish running before each workspace was checked.
        const persistAttempt = () => exclusive(store, async () => {
          if (retry && retries.get(host) !== retry) throw new Error('重试范围已失效，请刷新设备状态。')
          const previous = copyRecord(host)
          if (op === 'connect') {
            host.disconnectedAt = ''
    host.connState = 'connecting'
    host.connCheckedAt = ''
    host.connError = ''
    host.connErrorCode = ''
            record('info', relayOnly ? '正在连接设备…' : '正在启动远端服务…')
          }
          await saveHostOrRollback(store, host, previous)
          if (!relayOnly) retries.delete(host)
        })
        if (relayOnly) await persistAttempt()
        const job = jobs.start(`${op === 'connect' ? '连接' : op} ${redactText(host.name, { store })}`, async (append) => {
          if (relayOnly) {
            await bridge?.bootHostServices?.(host.id)
            append('已重新连接设备；远端任务继续运行。')
            return { connected: true }
          }
          // Busy re-check + host-lock queue entry are one synchronous step: either this
          // job owns the lock (the switch waits) or it fails before any service or
          // attempt write. The lock is held through the state commit and relay reconnect.
          return withLifecycleLock(manager, host.id, async () => {
            await persistAttempt()
            if (!retry && op !== 'connect') await bridge?.stopHostServices?.(host.id)
            const outcomes = []
            const pendingLogs = []
            for (const workspace of targets) {
              const outcome = await operateService({ manager, store, host, workspace, op, retry: retry?.items.get(workspace.id), append })
              outcomes.push(outcome)
              const { item } = outcome
              const phase = item.phase === 'stop' ? '停止' : '启动'
              // Not `message`: SEC-09 treats the first `message` binding in a scope as the one that must come from redaction.
              const itemMessage = item.error ? `${item.name} ${phase}：${item.error}` : `${item.name} 已${phase}`
              append(itemMessage)
              pendingLogs.push([item.error ? 'error' : 'info', itemMessage])
            }
            const items = outcomes.map(row => row.item)
            const failed = items.filter(row => row.state !== 'succeeded')
            const result = { op, items, retryWorkspaceIds: failed.map(row => row.workspaceId) }
            const summary = failed.length ? `${items.length} 个工作区中有 ${failed.length} 个失败或未确认，请查看分项结果。`
              : op === 'stop' ? '远端服务已停止；运行中的任务不会自动续跑。'
                : op === 'restart' ? '远端服务已重启。' : '远端服务已启动。'
            pendingLogs.push([failed.length ? 'error' : 'info', summary])
            // W7C/F9: observations, device state and logs commit under one mutation lock; a failed save rolls back this section.
            await exclusive(store, async () => {
              const previous = copyRecord(host)
              const snapshots = targets.map(copyRecord)
              try {
                outcomes.forEach(({ desiredState, status }, index) => {
                  const row = targets[index]
                  row.desiredState = desiredState
                  if (status) row.lastStatus = status
                  row.lastStatusAt = 0
                })
                for (const [level, message] of pendingLogs) record(level, message)
                host.serviceState = failed.length ? 'error' : op === 'stop' ? 'stopped' : 'running'
                host.stoppedAt = host.serviceState === 'stopped' ? nowIso() : ''
                if (op === 'restart') Object.assign(host, { disconnectedAt: '', connState: 'connecting', connCheckedAt: '' })
                await store.save()
              } catch (error) {
                restoreRecord(host, previous)
                targets.forEach((row, index) => restoreRecord(row, snapshots[index]))
                throw error
              }
              if (failed.length) retries.set(host, { op, items: new Map(failed.map(item => [item.workspaceId, item])) })
            })
            if (op !== 'stop' && (!failed.length || failed.length < items.length)) await bridge?.bootHostServices?.(host.id)
            if (failed.length) throw Object.assign(new Error(summary), { result, retryable: true })
            append(summary)
            return { ...result, [op === 'stop' ? 'stopped' : op === 'restart' ? 'restarted' : 'connected']: true }
          })
        })
        return sendJson(res, 202, { ok: true, jobId: job.id })
      }

      if (op === 'reinstall') {
        const job = jobs.start(`${op} ${host.name}`, async (append, { signal } = {}) => {
          // Hold the switching count for the whole job (transaction, device-state
          // commit, relay reconnect) so no workspace can start/stop between the
          // transaction's snapshot and the state recorded here. The manager's force
          // transaction takes its own count and the same host lock: do not wrap it.
          const run = async () => {
            // Attempt log only once this job really starts: it then holds the switching
            // count and its queue turn, so a queued or cancelled-before-start job leaves
            // no log line. The version was validated at the request.
            signal?.throwIfAborted()
            if (host.serviceState === 'running') {
              await exclusive(store, async () => {
                const previous = copyRecord(host)
                // The transaction verifies the new runtime first; running services stop only right before the directory switch.
                record('info', '正在准备重新安装远端服务，旧服务在准备好之前保持运行。')
                await saveHostOrRollback(store, host, previous)
              })
            }
            // W7C/F9: buffer every store change and commit it with the save under one mutation lock, so a failing request's rollback cannot restore over the job's logs/serviceState. append still streams live.
            const pendingLogs = []
            const commit = async (patch) => {
              await exclusive(store, async () => {
                const previous = copyRecord(host)
                for (const [level, message] of pendingLogs) store.appendHostLog(host, level, message)
                Object.assign(host, patch)
                await saveHostOrRollback(store, host, previous)
              })
              pendingLogs.length = 0
            }
            // All live work (stops, directory switch, config rewrite, starts) is the manager's single transaction; the route streams its log and commits state afterwards.
            append(`用本机版本重新安装 dsh ${reinstallVersion}（保留项目与任务）…`)
            let result
            try {
              result = await manager.reinstallRuntime(host, {
                version: reinstallVersion,
                onLog: append,
                bridge,
                signal
              })
            } catch (error) {
              const failure = `重新安装失败: ${failureMessage(store, error)}`
              append(failure)
              pendingLogs.push(['error', failure])
              try {
                await commit({})
              } catch (logError) {
                append(`记录失败日志时出错: ${failureMessage(store, logError)}`)
              }
              // A completed rollback restored the old services: reconnect the relay; an uncertain record (recovery-required) is left alone.
              const uncertain = error?.uncertain === true
                || (host.runtimeUpgrade && host.runtimeUpgrade.phase === 'recovery-required')
              if (!uncertain) {
                try {
                  await bridge?.bootHostServices?.(host.id)
                } catch {
                  // Reconnecting the relay after a restored reinstall is best effort.
                }
              }
              throw error
            }
            pendingLogs.push(['info', `dsh ${reinstallVersion} 已重新安装`])
            bridge?.invalidateProfiles?.(host.id)
            await bridge?.bootHostServices?.(host.id)
            const started = Array.isArray(result?.started) ? result.started : []
            pendingLogs.push(['info', started.length
              ? `重新安装完成，${started.length} 个工作区已恢复运行。`
              : '重新安装完成；此前未运行的工作区保持停止。'])
            const nextState = started.length ? 'running' : 'stopped'
            await commit({
              serviceState: nextState,
              stoppedAt: nextState === 'stopped' ? (host.stoppedAt || nowIso()) : '',
              disconnectedAt: '',
              connState: 'connecting',
              connCheckedAt: ''
            })
            append(nextState === 'running' ? '远端服务已启动。' : '没有工作区需要恢复运行，远端服务保持停止。')
            return { restarted: true, started: started.length }
          }
          // Hold the count from job start (also while queued) and serialize whole jobs per host so the second transaction cannot begin mid-commit of the first.
          const queued = () => enqueueReinstall(host.id, run)
          return typeof manager?.holdRuntimeSwitch === 'function'
            ? manager.holdRuntimeSwitch(host.id, queued)
            : queued()
        })
        return sendJson(res, 202, { ok: true, jobId: job.id })
      }

      throw new Error(`unknown op: ${op}`)
    } catch (error) {
      // A typed failure keeps its code so sendJson can attach the catalog hint/retryable; an uncoded failure keeps the old body shape.
      const code = error?.code || ''
      const message = failureMessage(store, error)
      return code
        ? sendJson(res, 400, { ok: false, error: message, code })
        : sendJson(res, 400, { ok: false, error: message })
    }
  })

  route('/ssh-remote/hosts/test', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    // A key path typed into the form is not in the store yet: pass it as extra redaction context.
    let requestPaths = []
    try {
      const body = await readBody(req)
      requestPaths = [body.host?.auth?.privateKeyPath, body.host?.defaultPath]
        .filter((path) => typeof path === 'string' && path)
      const savedId = String(body.host?.id || '')
      // ST-01: testing a saved device reads its stored credential on demand.
      if (savedId) await hydrateSecrets(store, store.host(savedId))
      let host = savedId ? store.host(savedId) : null
      if (body.host) {
        const base = host || {}
        const auth = { ...(base.auth || {}), ...(body.host.auth || {}) }
        // Blank password/passphrase in the form means "use the saved one".
        if (!auth.password && base.auth?.password) auth.password = base.auth.password
        if (!auth.passphrase && base.auth?.passphrase) auth.passphrase = base.auth.passphrase
        host = {
          ...base,
          ...body.host,
          id: base.id || `test-${Date.now()}`,
          createdAt: base.createdAt || new Date().toISOString(),
          auth
        }
      }
      if (!host) throw new Error('host is required')
      if (host.auth?.kind === 'key' && host.auth.privateKeyPath) {
        // keep the key path as entered
      }
      const probe = await pool.probe(host)
      const savedHost = savedId ? store.host(savedId) : null
      if (savedHost) {
        // H-1 + W7C: the cached success state is a write; a refused save rolls back the probe result, inside the mutation queue.
        await exclusive(store, async () => {
          const previous = copyRecord(savedHost)
          savedHost.lastSuccessAt = nowIso()
          savedHost.lastOnlineAt = nowIso()
    savedHost.connState = 'connected'
    savedHost.connCheckedAt = nowIso()
    savedHost.connError = ''
    savedHost.connErrorCode = ''
          await saveHostOrRollback(store, savedHost, previous)
        })
      }
      return sendJson(res, 200, { ok: true, probe })
    } catch (error) {
      return sendJson(res, 400, {
        ok: false,
        error: failureMessage(store, error, requestPaths),
        code: error?.code || ''
      })
    }
  })

}
