// Host half of @looooong/dsh-ssh. It owns the SSH pool, the remote dsh runtime
// lifecycle, the local status cache, the native workspace projection, and the
// JSON API used by the client half.

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { RemoteStore } from './store.js'
import { SSHPool } from './ssh.js'
import { TargetPool } from './targets.js'
import { RemoteManager } from './remote.js'
import { JobManager } from './jobs.js'
import { TerminalManager } from './terminal.js'
import { ForwarderPool } from './forwards.js'
import { EditorManager } from './editor.js'
import { TransferManager } from './transfer.js'
import { createRoutes, registerTransports } from './routes.js'
import { reconcileNativeWorkspaces } from './native.js'
import { SessionBridge } from './bridge.js'
import { createVisibilityPoll } from './bridge/runtime-poll.js'
import { readBody, sendJson } from './routes/support.js'
import { clampPollInterval, errorText } from './util.js'

const name = '@looooong/dsh-ssh'
const inject = []

function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME?.trim()
  if (fromEnv) return fromEnv
  return join(homedir(), '.dsh')
}

function apply(ctx) {
  const dshHome = resolveDshHome()
  const log = (level, message) => {
    const line = `[ssh-remote] ${message}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
  }
  log('info', `starting (dsh home: ${dshHome})`)

  const store = new RemoteStore({ dshHome, log })
  const ready = store.load()
  ready
    .then(() => log('info', `loaded ${store.hosts.length} host(s), ${store.workspaces.length} workspace(s)`))
    .catch((error) => log('error', `store load failed: ${errorText(error)}`))

  // The pool mutates host.routes[*] health counters in place (lastOkAt,
  // lastErrorAt, failCount) and host.activeRouteId on every connect attempt.
  // Persisting each event would rewrite state.json several times per probe, so
  // changed host ids are coalesced into one patch per window. Only the fields
  // the pool owns are written; everything else in the host record is untouched.
  const routePersist = { ids: new Set(), timer: null }
  let disposed = false
  const ownedTimers = new Set()
  const scheduleOwned = (fn, delay) => {
    const timer = setTimeout(() => {
      ownedTimers.delete(timer)
      if (disposed) return
      fn()
    }, delay)
    ownedTimers.add(timer)
    if (typeof timer.unref === 'function') timer.unref()
    return timer
  }
  const cancelOwnedTimers = () => {
    for (const timer of ownedTimers) clearTimeout(timer)
    ownedTimers.clear()
  }
  const flushRoutePersist = async () => {
    if (routePersist.timer) {
      clearTimeout(routePersist.timer)
      routePersist.timer = null
    }
    const ids = [...routePersist.ids]
    routePersist.ids.clear()
    if (!ids.length) return
    try {
      await ready
    } catch {
      return // state load failed: never write over the file we could not read
    }
    for (const id of ids) {
      const host = store.host(id)
      if (!host) continue
      try {
        await store.patchHost(id, {
          activeRouteId: String(host.activeRouteId || ''),
          routes: Array.isArray(host.routes) ? host.routes.map((row) => ({ ...row })) : []
        })
      } catch (error) {
        log('warn', `[ssh] route persist failed for ${id}: ${errorText(error)}`)
      }
    }
  }
  const onRouteChanged = (host) => {
    if (!host?.id || disposed) return
    routePersist.ids.add(String(host.id))
    if (routePersist.timer) return
    // The flush runs detached on a timer, and only its `await ready` is inside a
    // try: a throw from `store.host()` would otherwise become an unhandled
    // rejection and exit the whole DSH process.
    routePersist.timer = scheduleOwned(() => {
      routePersist.timer = null
      void flushRoutePersist().catch((error) => log('warn', `[ssh] route persist failed: ${errorText(error)}`))
    }, 750)
  }

  const knownHostsPath = join(store.root, 'known_hosts.json')
  const sshPool = new SSHPool({
    knownHostsPath,
    secrets: store.secretStore,
    log,
    onRouteChanged,
    // 0.6.0 (B-02): the one door from the store into the transport. A line that
    // names `route.via` resolves its jump device here, at connect time, so a
    // deleted or non-SSH jump is `proxy-jump-missing` instead of a silent hang.
    resolveDevice: (id) => store.host(id),
    saveKnownHosts: async (value) => {
      await mkdir(dirname(knownHostsPath), { recursive: true })
      await writeFile(knownHostsPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    }
  })
  const pool = new TargetPool({ sshPool, log })
  const manager = new RemoteManager({ dshHome, pool, store, log })
  const jobs = new JobManager({ log })
  const bridge = new SessionBridge({ pool, store, manager, log, ctx })
  // 0.5.0 services: interactive PTY sessions (D), port forwards (F) and the
  // local-editor sync loop (E.3). They live above the transport facade, so the
  // terminal/forwards layers keep talking to the SSHPool primitives the spec
  // names while the editor gets both the facade and the raw pool.
  const terminal = new TerminalManager({ pool: sshPool, store, log })
  const forwards = new ForwarderPool({ store, pool: sshPool, log })
  const editor = new EditorManager({ store, targets: pool, ssh: sshPool, log })
  // 0.6.0 (B-01/B-04): the transfer queue. It rides the same two seams the editor
  // already uses — SFTP through `sshPool`, the shell-side atomic move through
  // `pool` — and keeps its own FIFO queue, so a 2 GB upload never queues behind
  // an npm install or a service restart.
  const transfer = new TransferManager({ ssh: sshPool, targets: pool, log })

  // Spec F.5: deleting a device releases its running port forwards (the rules
  // go away with the record, the tunnels are owned by this process) and closes
  // its terminal sessions. The delete route lives in a core-owned module and is
  // deliberately frozen, so the hook is attached to the store method every
  // delete path (`hosts/delete`, ssh-config sync removal) already goes through.
  const removeHostRecord = store.removeHost.bind(store)
  store.removeHost = async (id, options) => {
    const host = store.host(String(id || ''))
    const sessionIds = []
    if (host) {
      try {
        for (const row of terminal.list(host.id) || []) sessionIds.push(row.id)
      } catch {
        // a device whose terminals cannot be listed has none to close
      }
    }
    const result = await removeHostRecord(id, options)
    if (host) {
      for (const sessionId of sessionIds) {
        try {
          terminal.close(sessionId)
        } catch {
          // the session may already be reaped; deletion must not fail for it
        }
      }
      forwards.stopAll(host).catch((error) => log('warn', `[forward] stopAll after device delete failed: ${errorText(error)}`))
    }
    return result
  }

  // If a bridged chat ever falls back to the stock local compaction (closed
  // runtime, no remote history), that summarize call must use a route this
  // machine can reach; local chats keep their own model. `/compact` itself is
  // shadowed per bridged agent on attach, so nothing is needed here for it.
  // The llm service can mount after this plugin, so retry once the profile has
  // composed.
  const installRouting = (label) => {
    let ready = true
    try {
      if (!bridge.installLlmRouting()) {
        ready = false
        log('warn', `llm service not ready for compaction routing (${label})`)
      }
    } catch (error) {
      ready = false
      log('warn', `compaction routing failed (${label}): ${errorText(error)}`)
    }
    return ready
  }
  installRouting('apply')
  const routingTimer = scheduleOwned(() => installRouting('deferred'), 5000)

  // The projection also re-attaches anchor sessions the registry dropped from a
  // row. Persistence listings can still be warming up right after startup, so
  // repeat the pass a couple of times instead of trusting the first one.
  const syncNative = async (label) => {
    if (disposed) return
    try {
      const result = await reconcileNativeWorkspaces({ ctx, store, log })
      if (result.available) {
        log('info', `native projection (${label}): ${result.rows.length} workspace row(s), ${result.attached || 0} session(s) re-attached`)
      }
    } catch (error) {
      log('warn', `native projection failed (${label}): ${errorText(error)}`)
    }
  }

  // Installed bundles drift silently: the desktop profile gains a plugin while
  // the remote profile keeps the old set, and nothing fails until the remote
  // misses a route the client calls. `pluginSync` decides what a start does —
  // `off`, `check` (default: report the drift in the log) or `apply` (install it
  // too). The panel drives the same code through /ssh-remote/plugins/sync.
  const syncPlugins = async (label) => {
    if (disposed) return
    const mode = String(store.settings.pluginSync || 'check')
    if (mode === 'off') return
    try {
      const result = await manager.syncAllPlugins({ onLog: log, dryRun: mode !== 'apply' })
      if (!result.available) {
        log('warn', `plugin sync (${label}): local profile unreadable (${result.error || 'unknown'})`)
        return
      }
      const drifted = result.rows.filter((row) => row.changed || row.error)
      for (const row of drifted) {
        const detail = row.error || row.summary || ''
        log(mode === 'apply' && row.applied ? 'info' : 'warn', `plugin sync (${label}): ${row.name || row.workspaceId} ${detail}`.trim())
      }
      if (!drifted.length) log('info', `plugin sync (${label}): ${result.rows.length} workspace(s) in sync`)
    } catch (error) {
      log('warn', `plugin sync failed (${label}): ${errorText(error)}`)
    }
  }

  void ready.then(async () => {
    if (disposed) return
    await syncNative('startup')
    if (disposed) return
    // Let the remote service settle first: an install is slow and must never
    // delay the first projection pass.
    // syncPlugins reads `store.settings` before its try block, so a detached
    // reject here would exit the process instead of just skipping the sync.
    const pluginTimer = scheduleOwned(() => {
      void syncPlugins('startup').catch((error) => log('warn', `plugin sync failed (startup): ${errorText(error)}`))
    }, 15000)
    for (const delay of [8000, 30000]) {
      scheduleOwned(() => {
        void syncNative(`+${delay}ms`).catch((error) => log('warn', `native projection failed (+${delay}ms): ${errorText(error)}`))
      }, delay)
    }
    try {
      const agents = ctx.get?.('agents')
      for (const agent of agents?.list?.() || []) {
        if (disposed) return
        void bridge.handleAgentCreated({ agent }).catch((error) => log('warn', `bridge attach failed: ${errorText(error)}`))
      }
    } catch (error) {
      log('warn', `bridge attach scan failed: ${errorText(error)}`)
    }
  }).catch((error) => log('warn', `startup projection skipped: ${errorText(error)}`))

  const disposeAgentCreated = (() => {
    try {
      return ctx.on('agent/created', (payload) => {
        void bridge.handleAgentCreated(payload).catch((error) => log('warn', `bridge attach failed: ${errorText(error)}`))
      })
    } catch (error) {
      log('warn', `agent/created listener unavailable: ${errorText(error)}`)
      return () => {}
    }
  })()

  const routes = createRoutes({ ctx, store, pool, manager, jobs, bridge, terminal, forwards, editor, transfer, log, ready })
  let visibilityPoller = null
  // V: the browser reports whether any SSH surface is mounted and visible. The
  // host only polls on that evidence, so a closed/hidden panel costs zero SSH
  // round trips instead of one probe per device every few seconds.
  routes.push({
    kind: 'exact',
    path: '/ssh-remote/runtime/visibility',
    methods: ['POST'],
    handler: async (req, res) => {
      let body = {}
      try {
        body = await readBody(req)
      } catch (error) {
        log('warn', `visibility report rejected: ${errorText(error)}`)
      }
      const mounted = body?.mounted !== false
      const visible = body?.visible !== false
      const result = visibilityPoller?.setVisibility({ mounted, visible }) || { running: false, mounted, visible }
      sendJson(res, 200, { ok: true, ...result })
    }
  })
  const disposeRoutes = registerTransports(ctx, routes, log)

  let polling = false
  let loadWarned = false
  let startupReset = false
  const poll = async () => {
    if (polling || disposed) return
    polling = true
    try {
      await ready
      if (!startupReset) {
        startupReset = true
        // After a plugin/app restart the persisted reachability is stale: show
        // 连接中 until this cycle actually probes each device.
        for (const host of store.hosts) {
          if (host.disconnectedAt || host.serviceState === 'stopped') continue
          host.connState = 'connecting'
          host.connCheckedAt = ''
        }
      }
      // A long turn only makes its own workspace slow to probe; other devices
      // should keep refreshing. Devices are probed on every cycle even when
      // they have no projects, so the sidebar shows 已连接 / 无连接 live.
      const hosts = store.hosts.filter((host) => !host.disconnectedAt && host.serviceState !== 'stopped')
      // Group by device: one tagged exec reports every project on that device,
      // which is cheaper than opening one shell channel per project.
      const byHost = new Map()
      for (const workspace of store.workspaces) {
        if (bridge.busyWorkspace?.(workspace.id)) continue
        const list = byHost.get(workspace.hostId) || []
        list.push(workspace)
        byHost.set(workspace.hostId, list)
      }
      const tasks = hosts.map((host) => async () => {
        const list = byHost.get(host.id) || []
        const wasConnected = host.connState === 'connected'
        const settleStage = () => {
          // T: after a previously connected probe fails, "unreachable" is a
          // reconnecting transport, not a device the user disconnected.
          if (wasConnected && host.connState === 'unreachable') host.connState = 'reconnecting'
        }
        if (list.length === 0) {
          try {
            await manager.probeConnection(host)
          } catch (error) {
            log('warn', `connection probe failed for ${host.name}: ${errorText(error)}`)
          } finally {
            settleStage()
          }
          return
        }
        // statusMany marks the device connected or unreachable itself, so a
        // device with projects costs one round trip per cycle.
        try {
          await manager.statusMany(host, list, { fresh: true, skipLog: true })
        } catch (error) {
          log('warn', `status probe failed for ${host.name}: ${errorText(error)}`)
        } finally {
          settleStage()
        }
      })
      if (tasks.length === 0) return
      let cursor = 0
      const worker = async () => {
        while (!disposed) {
          const task = tasks[cursor]
          cursor += 1
          if (!task) return
          await task()
        }
      }
      // Bound the fan-out: a large device list must not open one shell
      // channel per host at the same instant.
      const concurrency = Math.min(2, tasks.length)
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
    } catch (error) {
      // A rejected `ready` means state.json could not be loaded safely. Do not
      // overwrite it; surface the cause once and keep the timer idle.
      if (!disposed && !loadWarned) {
        log('warn', `status poll paused: ${errorText(error)}`)
        loadWarned = true
      }
    } finally {
      polling = false
    }
  }

  visibilityPoller = createVisibilityPoll({
    poll,
    // Re-read the setting every cycle so a change takes effect without a
    // plugin restart; the same clamp is used by the settings route.
    delay: () => clampPollInterval(store.settings?.pollIntervalMs, 5000),
    hiddenPolling: () => store.settings?.pollWhenHidden === true,
    log
  })

  void ready.then(() => {
    if (!disposed) return visibilityPoller.start()
  }).catch(() => {
    // store load failure is already logged; do not start polling or writes.
  })

  ctx.effect(() => () => {
    if (disposed) return
    disposed = true
    cancelOwnedTimers()
    routePersist.timer = null
    visibilityPoller?.dispose()
    try {
      disposeAgentCreated()
    } catch {
      // ignore
    }
    try {
      disposeRoutes()
    } catch (error) {
      log('warn', `route disposal failed: ${errorText(error)}`)
    }
    const cleanup = async () => {
      try {
        await flushRoutePersist()
      } catch (error) {
        log('warn', `[ssh] route persist failed during disposal: ${errorText(error)}`)
      }
      // Channels held by the 0.5.0 services are closed before the transport they
      // ride on: PTY sessions first, then port forwards, then the editor sync.
      try {
        terminal.dispose()
      } catch (error) {
        log('warn', `terminal disposal failed: ${errorText(error)}`)
      }
      void forwards.dispose().catch((error) => log('warn', `forward disposal failed: ${errorText(error)}`))
      void editor.dispose().catch((error) => log('warn', `editor disposal failed: ${errorText(error)}`))
      // Transfer tasks hold SFTP channels on the same pool: settle and abort them
      // before the transport goes away, so a half-written `.part` never outlives
      // the process that owns the queue.
      try {
        transfer.dispose()
      } catch (error) {
        log('warn', `transfer disposal failed: ${errorText(error)}`)
      }
      bridge.dispose()
      jobs.dispose()
      manager.dispose()
      pool.dispose()
    }
    return cleanup()
  }, 'dsh-ssh-remote.dispose')
}

const plugin = { name, inject, apply }
export { name, inject, apply }
export default plugin
