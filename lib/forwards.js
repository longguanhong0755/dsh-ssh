// Port forwarding manager (spec F.1-F.5).
//
// `-L` (direction 'local') binds a loopback listener on this machine and
// tunnels every accepted socket through the pooled SSH connection
// (`direct-tcpip`, `pool.forwardOut`). `-R` (direction 'remote') asks the
// remote sshd to listen on its loopback (`pool.forwardIn`) and pipes each
// incoming channel into a local service.
//
// Rules are persisted by the route layer in `host.forwards`; this manager owns
// only runtime state (`state`/`boundPort`/`error`) plus the servers, channels
// and sockets. `list(host)` therefore merges the persisted rules with the
// runtime entries, and nothing runtime-shaped is ever written to disk.
//
// The one persisted piece of evidence is `rule.lastActive`: an ISO timestamp
// written only by a real successful start and cleared by a real stop (or a
// failed start). Reads, polling, discovery and a transport drop never touch it.
// `startAll({autoOnly})` therefore restores only rules that were genuinely
// running; a rule the user stopped stays stopped. Rules persisted before
// 0.5.0 have no `lastActive` field and are restored once, which is exactly the
// 0.4.1 behaviour; the start that follows writes the precise marker.
//
// `-R` listeners live inside the SSH client, so a transport upgrade/reconnect
// needs `reconcile(host)`: it re-registers the remote listener on the new
// client, closes the stale handle, repairs a registration that vanished on the
// same client, and turns a failed re-registration into a logged `error` row.
//
// Security: the local listener is bound to 127.0.0.1 only (never 0.0.0.0 or
// ::), -R always asks for the remote loopback, and log lines carry the device
// name plus ports only -- never credentials.
//
// States: stopped -> starting -> listening -> stopping -> stopped, and
// `error` from any running state. `start`/`stop` are idempotent: a repeated
// start returns the current row instead of opening a second listener, a
// repeated stop is a no-op.
import net from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { errorText } from './util.js'

const execFileAsync = promisify(execFile)

/** Auto-assigned local ports live here. */
export const LOCAL_PORT_RANGE = Object.freeze([39400, 39800])
/** How many ports to try inside the range before failing with forward-bind-failed. */
export const MAX_PORT_SHIFT = 100
/** An idle tunnel (no bytes in either direction) is dropped after this long. */
export const FORWARD_IDLE_TIMEOUT_MS = 10 * 60 * 1000
/** Remote/local listening-port discovery is cached per host+direction. */
export const DISCOVERY_TTL_MS = 5000
/** The message F.5 requires when the SSH connection goes away mid-forward. */
export const DISCONNECTED_MESSAGE = '设备连接已断开'

const LOOPBACK = '127.0.0.1'

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/u).find((line) => line.trim()) || ''
}

/** ISO timestamp for `lastActive`; the store keeps it as an opaque string. */
function nowIso() {
  return new Date().toISOString()
}

function portOf(value, fallback = 0) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.min(65535, Math.trunc(number)))
}

function hostIdOf(host) {
  return String(host?.id || '')
}

function ruleKey(hostId, ruleId) {
  return `${hostId}\u0000${ruleId}`
}

function hostLabel(host) {
  return String(host?.name || host?.id || '设备')
}

/**
 * F.5: `lastActive` is the "was genuinely running" evidence. A rule persisted
 * by 0.4.1 has no field at all: it is restored once (the old behaviour), and
 * the start that follows writes the precise marker.
 */
function restoreCandidate(rule) {
  const marker = rule?.lastActive
  if (marker === undefined || marker === null) return true
  return String(marker).trim().length > 0
}

function destroyQuietly(stream) {
  if (!stream) return
  try {
    if (typeof stream.destroy === 'function') {
      stream.destroy()
      return
    }
  } catch {
    // ignore
  }
  try {
    if (typeof stream.close === 'function') {
      stream.close()
      return
    }
  } catch {
    // ignore
  }
  try {
    if (typeof stream.end === 'function') stream.end()
  } catch {
    // ignore
  }
}

/** Open a one-shot loopback listener; resolves once it is accepting. */
function listenOn(server, port) {
  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => {
      server.removeListener('listening', onListening)
      rejectPromise(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolvePromise()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen({ host: LOOPBACK, port, exclusive: true })
  })
}

function closeQuietly(server) {
  return new Promise((resolvePromise) => {
    if (!server || typeof server.close !== 'function') {
      resolvePromise()
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolvePromise()
    }
    try {
      server.close(() => finish())
    } catch {
      finish()
    }
    // A server that was never listening throws above; one whose close callback
    // never fires (already closed) still must not hang a stop.
    const timer = setTimeout(finish, 2000)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/** True when `127.0.0.1:port` can be bound right now (temporary probe server). */
export async function canBindPort(port) {
  const candidate = portOf(port, 0)
  if (candidate <= 0) return false
  const probe = net.createServer()
  try {
    await listenOn(probe, candidate)
    return true
  } catch {
    return false
  } finally {
    await closeQuietly(probe)
  }
}

/** Settle a promise but never wait longer than `ms`; used for remote closes. */
function settleWithin(promise, ms) {
  return new Promise((resolvePromise) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolvePromise(false)
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
    Promise.resolve(promise)
      .catch(() => {})
      .then((value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolvePromise(value)
      })
  })
}

// ---------------------------------------------------------------------------
// Listening-port parsing (discovery). Exported so tests can feed sample text.
// ---------------------------------------------------------------------------

/** Normalize `*` / empty / `::` style wildcard addresses for display. */
function normalizeAddress(value) {
  const address = String(value || '').trim()
  if (!address || address === '*') return '0.0.0.0'
  return address
}

/**
 * Pull `{ port, address }` out of one listening address. Accepts
 * `127.0.0.1:5432`, `[::]:22`, `*:8080` and macOS' `127.0.0.1.5432` form.
 */
function splitLocalAddress(value) {
  const text = String(value || '').trim()
  if (!text) return null
  const bracket = text.match(/^\[([^\]]*)\]:(\d+)$/u)
  if (bracket) return { address: normalizeAddress(bracket[1]), port: Number(bracket[2]) }
  const colon = text.lastIndexOf(':')
  if (colon > 0) {
    const port = Number(text.slice(colon + 1))
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { address: normalizeAddress(text.slice(0, colon)), port }
    }
  }
  const dot = text.lastIndexOf('.')
  if (dot > 0) {
    const port = Number(text.slice(dot + 1))
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { address: normalizeAddress(text.slice(0, dot)), port }
    }
  }
  return null
}

function dedupePorts(rows) {
  const seen = new Set()
  const result = []
  for (const row of rows) {
    if (!row || !row.port) continue
    const key = `${row.address}:${row.port}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ port: row.port, address: row.address, ...(row.process ? { process: row.process } : {}) })
  }
  result.sort((left, right) => left.port - right.port || left.address.localeCompare(right.address))
  return result
}

/**
 * Parse `ss -ltn` output:
 *
 *     State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
 *     LISTEN 0      128    127.0.0.1:5432     0.0.0.0:*
 *
 * `ss -ltnp` adds the process column, which we keep when present.
 */
export function parseSsListen(output) {
  const rows = []
  for (const raw of String(output ?? '').split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || /^state\b/iu.test(line)) continue
    const parts = line.split(/\s+/u)
    if (parts.length < 4) continue
    if (!/^LISTEN/iu.test(parts[0])) continue
    const parsed = splitLocalAddress(parts[3])
    if (!parsed) continue
    const processMatch = line.match(/users:\(\("([^"]+)"/u)
    rows.push({ port: parsed.port, address: parsed.address, process: processMatch ? processMatch[1] : '' })
  }
  return dedupePorts(rows)
}

/**
 * Parse both netstat shapes we meet:
 *   macOS `netstat -an -p tcp`:  tcp4 0 0 127.0.0.1.5432 *.* LISTEN
 *   Windows `netstat -ano`:      TCP 127.0.0.1:5432 0.0.0.0:0 LISTENING 1234
 *
 * A wrong-line shape is skipped instead of failing the whole scan.
 */
export function parseNetstatListen(output) {
  const rows = []
  for (const raw of String(output ?? '').split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line) continue
    const parts = line.split(/\s+/u)
    if (parts.length < 4) continue
    const proto = parts[0]
    if (!/^(?:TCP|TCPv6|TCP6|tcp4|tcp6|tcp)$/iu.test(proto)) continue
    const windows = parts.some((part) => /^LISTENING$/iu.test(part))
    if (!windows && !parts.some((part) => /^LISTEN$/u.test(part))) continue
    const parsed = splitLocalAddress(windows ? parts[1] : parts[3])
    if (!parsed) continue
    rows.push({ port: parsed.port, address: parsed.address })
  }
  return dedupePorts(rows)
}

/** Resolve a method on the pool or one of its wrappers (TargetPool.ssh). */
function resolveMethod(pool, name) {
  for (const candidate of [pool, pool?.ssh, pool?.sshPool, pool?.pool]) {
    if (candidate && typeof candidate[name] === 'function') return candidate[name].bind(candidate)
  }
  return null
}

export class ForwarderPool {
  /**
   * @param {object} options
   * @param {object} options.pool       SSH pool (or the TargetPool façade): must
   *                                    expose forwardOut/forwardIn/client/exec.
   * @param {object} [options.store]    store used by onChanged to list rows.
   * @param {function} [options.log]    `log(level, message)`.
   * @param {function} [options.onChanged] `onChanged({hostId, forwards})`.
   * @param {function} [options.localScan] Test seam for the local port scan.
   */
  constructor({ store = null, pool = null, log = null, onChanged = null, localScan = null } = {}) {
    this.store = store
    this.pool = pool
    this.log = typeof log === 'function' ? log : () => {}
    this.onChanged = typeof onChanged === 'function' ? onChanged : null
    this.localScan = typeof localScan === 'function' ? localScan : null
    this.forwardOut = resolveMethod(pool, 'forwardOut')
    this.forwardIn = resolveMethod(pool, 'forwardIn')
    this.clientOf = resolveMethod(pool, 'client')
    this.execOf = resolveMethod(pool, 'exec')
    // Synchronous "which transport is serving this device right now" probe plus
    // the liveness check used to reject a stale entry in `pool.entries`.
    this.currentClientOf = resolveMethod(pool, 'currentClient')
    this.aliveOf = resolveMethod(pool, 'alive')
    if (!this.forwardOut) throw new Error('dsh-ssh-remote: ForwarderPool needs a pool with forwardOut()')
    /** ruleKey(hostId, ruleId) -> runtime entry */
    this.runtime = new Map()
    /** hostId -> {client, onClose} watching the SSH connection for drops. */
    this.watchers = new Map()
    /** hostId -> in-flight reconcile() promise (coalesces the 5s poll). */
    this.confirming = new Map()
    /** hostId -> serialises `lastActive` writes so two rules cannot clobber. */
    this.persistQueue = new Map()
    /** cacheKey -> {at, value} for discover(). */
    this.discovery = new Map()
    this.windowsByHost = new Map()
    this.disposed = false
  }

  // -- lifecycle -----------------------------------------------------------

  /** Persisted rules merged with live runtime state, one row per rule (F.3). */
  list(host) {
    const hostId = hostIdOf(host)
    const rules = Array.isArray(host?.forwards) ? host.forwards : []
    return rules.map((rule) => this.describe(hostId, rule))
  }

  /** A persisted rule plus its runtime fields; never leaks credentials. */
  describe(hostId, rule) {
    const id = String(rule?.id || '')
    const runtime = this.runtime.get(ruleKey(hostId, id))
    return {
      id,
      hostId: String(hostId || ''),
      direction: rule?.direction === 'remote' ? 'remote' : 'local',
      localPort: portOf(rule?.localPort, 0),
      remoteHost: String(rule?.remoteHost || LOOPBACK),
      remotePort: portOf(rule?.remotePort, 0),
      label: String(rule?.label || ''),
      autoStart: rule?.autoStart === true,
      createdAt: String(rule?.createdAt || ''),
      state: runtime?.state || 'stopped',
      boundPort: runtime?.boundPort ? runtime.boundPort : null,
      error: runtime?.error || '',
      errorCode: runtime?.errorCode || ''
    }
  }

  isRunning(hostId, ruleId) {
    const entry = this.runtime.get(ruleKey(String(hostId || ''), String(ruleId || '')))
    return entry?.state === 'listening' || entry?.state === 'starting'
  }

  /** F.2: start one rule; idempotent while it is starting/listening. */
  async start(host, rule) {
    if (this.disposed) throw new Error('端口转发已停止')
    const hostId = hostIdOf(host)
    const id = String(rule?.id || '')
    if (!hostId || !id) throw new Error('端口转发需要设备 id 与规则 id')
    const key = ruleKey(hostId, id)
    const current = this.runtime.get(key)
    if (current?.state === 'listening') return this.describe(hostId, rule)
    if (current?.state === 'starting' && current.startPromise) {
      try {
        await current.startPromise
      } catch {
        // fall through: the row now carries the error and a retry is allowed
      }
      const settled = this.runtime.get(key)
      if (settled?.state === 'listening') return this.describe(hostId, rule)
    }
    if (current) {
      await this.release(current)
      this.runtime.delete(key)
    }
    const entry = this.createEntry(host, rule)
    this.runtime.set(key, entry)
    entry.startPromise = this.startEntry(host, rule, entry)
    try {
      const row = await entry.startPromise
      // A real start is the only moment the "was running" evidence is written;
      // a failed start clears it so autostart never reopens a broken tunnel.
      await this.recordLastActive(host, id, nowIso())
      return row
    } catch (error) {
      await this.recordLastActive(host, id, '')
      throw error
    } finally {
      entry.startPromise = null
    }
  }

  /** F.2: stop one rule; a rule that is not running returns its row. */
  async stop(host, rule) {
    const hostId = hostIdOf(host)
    const id = String(rule?.id || '')
    const key = ruleKey(hostId, id)
    const entry = this.runtime.get(key)
    if (!entry) return this.describe(hostId, rule)
    entry.state = 'stopping'
    try {
      await this.release(entry)
    } catch (error) {
      this.log('warn', `[forward] 停止 ${hostLabel(host)} 的规则 ${id} 失败: ${errorText(error)}`)
    }
    entry.state = 'stopped'
    this.runtime.delete(key)
    // A real stop (user action, delete, host removal) is persisted evidence
    // that autostart must not reopen this tunnel. Dispose/close paths do not
    // come through here, so a plugin shutdown keeps the marker.
    await this.recordLastActive(host, id, '')
    this.notify(hostId)
    return this.describe(hostId, rule)
  }

  /** Start every rule of the device; `autoOnly` limits it to autoStart rules. */
  async startAll(host, { autoOnly = false } = {}) {
    const hostId = hostIdOf(host)
    // Snapshot: a start writes `lastActive` through the store and replaces
    // `host.forwards`, so iterating the live array would skip/duplicate rules.
    const rules = Array.isArray(host?.forwards) ? [...host.forwards] : []
    const rows = []
    for (const rule of rules) {
      if (autoOnly && rule?.autoStart !== true) continue
      if (autoOnly && !restoreCandidate(rule)) continue
      if (this.isRunning(hostId, rule.id)) {
        rows.push(this.describe(hostId, rule))
        continue
      }
      try {
        rows.push(await this.start(host, rule))
      } catch (error) {
        rows.push({
          ...this.describe(hostId, rule),
          state: 'error',
          error: String(error?.message || error),
          errorCode: String(error?.code || '')
        })
      }
    }
    return rows
  }

  /** Stop every running rule of the device (used by disconnect/remove/dispose). */
  async stopAll(host) {
    const hostId = hostIdOf(host)
    const rules = Array.isArray(host?.forwards) ? host.forwards : []
    const known = new Map(rules.map((rule) => [String(rule?.id || ''), rule]))
    const targets = [...this.runtime.values()].filter((entry) => entry.hostId === hostId)
    let stopped = 0
    for (const entry of targets) {
      const rule = known.get(entry.ruleId) || { id: entry.ruleId, direction: entry.direction }
      await this.stop(host, rule)
      stopped += 1
    }
    return stopped
  }

  /**
   * F.5: the device connection dropped, so every running rule becomes `error`
   * with the "设备连接已断开" message; rules stay configured and autoStart
   * rules are restarted by the caller once the device is reachable again.
   *
   * `client` scopes the drop to the transport that actually closed: during a
   * route failover the old client can emit `close` after the new one already
   * restored a tunnel, and that must not kill the fresh one. The local listener
   * is released before returning, so the port is free the moment the row turns
   * `error`. `lastActive` is deliberately untouched (an involuntary drop is not
   * a user stop).
   */
  async markDisconnected(hostId = '', client = null) {
    const target = String(hostId || '')
    const ids = target ? [target] : [...new Set([...this.runtime.values()].map((entry) => entry.hostId))]
    const changed = []
    const releases = []
    for (const id of ids) {
      for (const entry of this.runtime.values()) {
        if (entry.hostId !== id) continue
        if (!['starting', 'listening', 'stopping'].includes(entry.state)) continue
        if (client && entry.client && entry.client !== client) continue
        entry.state = 'error'
        entry.boundPort = 0
        entry.error = DISCONNECTED_MESSAGE
        entry.errorCode = 'terminal-offline'
        releases.push(this.release(entry).catch(() => {}))
        changed.push(id)
      }
      const watcher = this.watchers.get(id)
      if (!client || (watcher && watcher.client === client)) this.unwatchHost(id)
    }
    await Promise.all(releases)
    for (const id of new Set(changed)) this.notify(id)
    return changed.length
  }

  /**
   * F.5/F.2: re-confirm the runtime after a transport upgrade/reconnect.
   *
   * `-R` listeners live inside the SSH client, so a new client means the old
   * registration is stale: re-register the same remote port on the new client,
   * then close the stale handle (never the other way round, so the effective
   * listener is continuous). A registration that vanished on the *same* client
   * is repaired too. A failed re-registration turns the row into a logged
   * `error` instead of pretending the tunnel still listens.
   *
   * `-L` listeners are local and client-independent; only the drop-watcher is
   * moved to the new transport. Runs at most once per host at a time, so the
   * 5 s GET poll cannot stack registrations. Never writes `lastActive`.
   */
  async reconcile(host) {
    const hostId = hostIdOf(host)
    if (!hostId || this.disposed) return { checked: 0, restored: 0, failed: 0 }
    const entries = [...this.runtime.values()].filter((entry) => entry.hostId === hostId && entry.state === 'listening')
    if (!entries.length) return { checked: 0, restored: 0, failed: 0 }
    const pending = this.confirming.get(hostId)
    if (pending) return pending
    const run = this.confirmEntries(host, entries)
    this.confirming.set(hostId, run)
    try {
      return await run
    } finally {
      this.confirming.delete(hostId)
    }
  }

  async confirmEntries(host, entries) {
    const hostId = hostIdOf(host)
    const summary = { checked: entries.length, restored: 0, failed: 0 }
    let client = null
    try {
      client = this.currentClient(host)
    } catch {
      client = null
    }
    if (!client) return summary
    for (const entry of entries) {
      if (this.disposed || entry.state !== 'listening') continue
      const sameClient = entry.client === client
      if (sameClient && this.remoteRegistrationPresent(entry)) continue
      if (entry.direction === 'local') {
        entry.client = client
        this.watchHost(host, client)
        continue
      }
      const previous = entry.remote
      try {
        await this.openRemote(host, entry, entry.requestedRemotePort)
        entry.client = this.currentClient(host) || client
        this.watchHost(host, entry.client)
        if (previous && typeof previous.close === 'function') {
          try {
            await settleWithin(Promise.resolve(previous.close()), 3000)
          } catch {
            // the stale listener is dead anyway
          }
        }
        summary.restored += 1
        this.log('info', `[forward] ${hostLabel(host)} -R 设备连接已更新，重新确认远端监听 ${LOOPBACK}:${entry.boundPort}`)
        this.notify(hostId)
      } catch (error) {
        entry.state = 'error'
        entry.error = String(error?.message || error)
        entry.errorCode = String(error?.code || '')
        entry.boundPort = 0
        const port = entry.requestedRemotePort || portOf(entry.ruleSnapshot?.remotePort, 0)
        const code = entry.errorCode || 'forward-remote-denied'
        await this.release(entry)
        this.log('warn', `[forward] ${hostLabel(host)} -R 重新确认远端监听 ${LOOPBACK}:${port} 失败 (${code}): ${firstLine(errorText(error))}`)
        this.notify(hostId)
        summary.failed += 1
      }
    }
    return summary
  }

  /**
   * The transport currently serving this device. Prefers the pool's synchronous
   * probe and falls back to the ready client in `pool.entries` (the shape
   * lib/ssh.js keeps per host / host#route). Returns null when unknown, which
   * makes reconcile a no-op rather than a wrong re-registration.
   */
  currentClient(host) {
    if (this.currentClientOf) {
      try {
        const client = this.currentClientOf(host)
        if (client) return client
      } catch {
        // fall through to the entries scan
      }
    }
    const hostId = hostIdOf(host)
    if (!hostId) return null
    for (const candidate of [this.pool, this.pool?.ssh, this.pool?.sshPool, this.pool?.pool]) {
      const entries = candidate?.entries
      if (!entries || typeof entries.get !== 'function') continue
      const keys = []
      const active = String(host?.activeRouteId || '')
      if (active) keys.push(`${hostId}#${active}`)
      keys.push(hostId)
      for (const key of keys) {
        const client = entries.get(key)?.client
        if (client && this.isAlive(client)) return client
      }
      for (const [key, entry] of entries) {
        if (!String(key).startsWith(`${hostId}#`)) continue
        const client = entry?.client
        if (client && this.isAlive(client)) return client
      }
    }
    return null
  }

  isAlive(client) {
    if (!client) return false
    if (this.aliveOf) {
      try {
        return Boolean(this.aliveOf(client))
      } catch {
        return false
      }
    }
    return client.destroyed !== true
  }

  /**
   * Is the `-R` registration still present on the entry's client? The SSH pool
   * keeps `forwardRegistries` (WeakMap client -> {entries}) so this can be
   * verified positively; when the pool cannot answer, the recorded handle is
   * trusted and only a client change triggers a re-registration.
   */
  remoteRegistrationPresent(entry) {
    if (!entry?.remote) return false
    const address = String(entry.remoteAddress || LOOPBACK)
    const port = Number(entry.remote?.port) || portOf(entry.boundPort, 0)
    for (const candidate of [this.pool, this.pool?.ssh, this.pool?.sshPool, this.pool?.pool]) {
      const registries = candidate?.forwardRegistries
      if (!registries || typeof registries.get !== 'function') continue
      let registry = null
      try {
        registry = registries.get(entry.client)
      } catch {
        registry = null
      }
      if (!registry || !registry.entries) continue
      return registry.entries.has(`${address}:${port}`)
    }
    return true
  }

  /** Stop everything and drop all listeners; called from plugin dispose. */
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    const entries = [...this.runtime.values()]
    this.runtime.clear()
    for (const entry of entries) {
      entry.state = 'stopping'
      try {
        await this.release(entry)
      } catch {
        // dispose must never throw
      }
    }
    for (const hostId of [...this.watchers.keys()]) this.unwatchHost(hostId)
    this.confirming.clear()
    this.persistQueue.clear()
    this.discovery.clear()
  }

  // -- discovery (F.3 ports endpoint) -------------------------------------

  /**
   * Listening ports of the device and of this machine. Failures are not thrown:
   * the affected side comes back empty plus an `error` line, cached for 5s
   * just like a success so a broken scan cannot be retried in a tight loop.
   */
  async discover(host, { direction = 'both', fresh = false } = {}) {
    const hostId = hostIdOf(host)
    if (!hostId) throw new Error('端口扫描需要设备 id')
    const wanted = direction === 'local' || direction === 'remote' ? direction : 'both'
    const key = `${hostId}\u0000${wanted}`
    const cached = this.discovery.get(key)
    if (!fresh && cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.value
    const value = await this.scan(host, wanted)
    this.discovery.set(key, { at: Date.now(), value })
    return value
  }

  async scan(host, direction) {
    const result = { remote: [], local: [], scannedAt: new Date().toISOString(), error: '' }
    const failures = []
    if (direction !== 'local') {
      try {
        result.remote = dedupePorts(await this.scanRemotePorts(host))
      } catch (error) {
        failures.push(`远端扫描失败: ${firstLine(errorText(error))}`)
      }
    }
    if (direction !== 'remote') {
      try {
        result.local = dedupePorts(await this.scanLocalPorts())
      } catch (error) {
        failures.push(`本机扫描失败: ${firstLine(errorText(error))}`)
      }
    }
    if (failures.length) result.error = failures.join('；')
    return result
  }

  async scanLocalPorts() {
    if (this.localScan) return await this.localScan()
    const attempts = process.platform === 'win32'
      ? [['netstat', ['-ano', '-p', 'tcp'], parseNetstatListen]]
      : process.platform === 'darwin'
        ? [['netstat', ['-an', '-p', 'tcp'], parseNetstatListen]]
        : [['ss', ['-ltn'], parseSsListen], ['netstat', ['-ltn'], parseNetstatListen], ['netstat', ['-an'], parseNetstatListen]]
    let lastError = null
    for (const [file, args, parser] of attempts) {
      try {
        const { stdout } = await execFileAsync(file, args, { timeout: 5000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
        return parser(stdout)
      } catch (error) {
        lastError = error
      }
    }
    throw lastError || new Error('本机监听端口读取失败')
  }

  async scanRemotePorts(host) {
    if (!this.execOf) throw new Error('远端端口扫描不可用')
    const windows = await this.isRemoteWindows(host)
    if (windows) {
      const result = await this.execOf(host, 'netstat -ano', { timeoutMs: 8000 })
      if (Number(result?.code) !== 0) throw new Error(firstLine(result?.stderr || result?.stdout) || '远端 netstat 失败')
      return parseNetstatListen(result.stdout)
    }
    let firstError = null
    for (const command of ['ss -ltn', 'netstat -an -p tcp', 'netstat -an']) {
      try {
        const result = await this.execOf(host, command, { timeoutMs: 8000 })
        if (Number(result?.code) !== 0) {
          firstError = firstError || new Error(firstLine(result?.stderr || result?.stdout) || `${command} 失败`)
          continue
        }
        return command.startsWith('ss') ? parseSsListen(result.stdout) : parseNetstatListen(result.stdout)
      } catch (error) {
        firstError = firstError || error
      }
    }
    throw firstError || new Error('远端监听端口读取失败')
  }

  async isRemoteWindows(host) {
    const declared = String(host?.os || host?.info?.os || host?.platform || '').trim().toLowerCase()
    if (declared) return /windows|win32|win64|mingw|msys|cygwin/u.test(declared) && !/linux|darwin|bsd/u.test(declared)
    const hostId = hostIdOf(host)
    if (this.windowsByHost.has(hostId)) return this.windowsByHost.get(hostId)
    let windows = false
    try {
      const probe = resolveMethod(this.pool, 'remoteIsWindows')
      if (probe) {
        const client = this.clientOf ? await this.clientOf(host) : null
        windows = await probe(host, client)
      } else if (this.execOf) {
        const result = await this.execOf(host, 'uname -s 2>/dev/null || echo Windows', { timeoutMs: 8000 })
        const text = String(result?.stdout || '').trim().toLowerCase()
        windows = /windows|mingw|msys|cygwin/u.test(text) && !/linux|darwin|bsd/u.test(text)
      }
    } catch {
      windows = false
    }
    this.windowsByHost.set(hostId, windows)
    return windows
  }

  // -- internals -----------------------------------------------------------

  createEntry(host, rule) {
    const direction = rule?.direction === 'remote' ? 'remote' : 'local'
    return {
      hostId: hostIdOf(host),
      ruleId: String(rule?.id || ''),
      direction,
      state: 'starting',
      boundPort: 0,
      localPort: portOf(rule?.localPort, 0),
      remoteAddress: '',
      // The requested remote port and a self-contained snapshot are kept on the
      // entry so reconcile can re-register without having to re-read the store.
      requestedRemotePort: direction === 'remote' ? portOf(rule?.remotePort, 0) : 0,
      ruleSnapshot: {
        id: String(rule?.id || ''),
        direction,
        localPort: portOf(rule?.localPort, 0),
        remoteHost: String(rule?.remoteHost || LOOPBACK),
        remotePort: portOf(rule?.remotePort, 0)
      },
      error: '',
      errorCode: '',
      server: null,
      remote: null,
      client: null,
      sockets: new Set(),
      channels: new Set(),
      cleanups: new Set(),
      startPromise: null
    }
  }

  async startEntry(host, rule, entry) {
    try {
      // F.2: a transporter that cannot connect must surface its own code
      // (terminal-offline / route-all-failed), not a local bind error.
      await this.preflight(host, entry)
      if (entry.direction === 'remote') await this.startRemote(host, rule, entry)
      else await this.startLocal(host, rule, entry)
      if (this.disposed || entry.state !== 'starting') {
        await this.release(entry)
        throw new Error('端口转发在启动过程中被停止')
      }
      entry.state = 'listening'
      entry.error = ''
      entry.errorCode = ''
      this.log('info', `[forward] ${hostLabel(host)} ${entry.direction === 'remote' ? '-R' : '-L'} ${LOOPBACK}:${entry.boundPort} ${entry.direction === 'remote' ? `-> 本机:${portOf(rule.localPort, 0)}` : `-> ${String(rule.remoteHost || LOOPBACK)}:${portOf(rule.remotePort, 0)}`}`)
      this.notify(entry.hostId)
      return this.describe(entry.hostId, rule)
    } catch (error) {
      entry.state = 'error'
      entry.error = String(error?.message || error)
      entry.errorCode = String(error?.code || '')
      const code = entry.errorCode
      const target = entry.direction === 'remote'
        ? `${LOOPBACK}:${portOf(entry.requestedRemotePort || rule?.remotePort, 0)}`
        : `${LOOPBACK}:${portOf(rule?.localPort, 0) || '自动端口'}`
      await this.release(entry)
      this.log('warn', `[forward] ${hostLabel(host)} ${entry.direction === 'remote' ? '-R' : '-L'} ${target} 启动失败${code ? ` (${code})` : ''}: ${firstLine(errorText(error))}`)
      this.notify(entry.hostId)
      throw error
    }
  }

  async preflight(host, entry) {
    // The first reachable client is what a drop must be observed on.
    if (!this.clientOf) return
    const client = await this.clientOf(host)
    entry.client = client
    this.watchHost(host, client)
  }

  async startLocal(host, rule, entry) {
    const requested = portOf(rule.localPort, 0)
    const { server, port } = await this.openLocalServer(host, rule, entry, requested)
    entry.server = server
    entry.boundPort = port
  }

  /**
   * F.2 step 1-3: try the requested port once, then shift through
   * 39400-39800 (at most 100 candidates). A bind error other than "in use"
   * fails immediately; exhaust the range -> forward-bind-failed.
   */
  async openLocalServer(host, rule, entry, requested) {
    const candidates = []
    if (requested >= 1 && requested <= 65535) candidates.push(requested)
    for (let index = 0; index < MAX_PORT_SHIFT; index += 1) {
      candidates.push(LOCAL_PORT_RANGE[0] + index)
    }
    let attempts = 0
    const tried = new Set()
    for (const candidate of candidates) {
      if (tried.has(candidate)) continue
      tried.add(candidate)
      attempts += 1
      if (attempts > MAX_PORT_SHIFT + 1) break
      if (!(await canBindPort(candidate))) continue
      const server = net.createServer((socket) => {
        void this.handleLocalConnection(host, rule, entry, socket)
      })
      try {
        await listenOn(server, candidate)
        return { server, port: candidate }
      } catch (error) {
        await closeQuietly(server)
        // Only "someone else took it between probe and listen" deserves the
        // next candidate; every other bind error is a real failure.
        if (!/EADDRINUSE/u.test(String(error?.code || error?.message || ''))) {
          throw codedError('forward-bind-failed', `无法监听本机端口 ${LOOPBACK}:${candidate}：${firstLine(errorText(error))}`)
        }
      }
    }
    throw codedError('forward-bind-failed', `本机端口 ${requested || '自动'} 绑定失败，39400–39800 内没有可用端口`)
  }

  async startRemote(host, rule, entry) {
    if (!this.forwardIn) throw codedError('forward-remote-denied', '当前连接不支持远端端口转发')
    const requested = portOf(rule.remotePort, 0)
    if (requested <= 0) throw codedError('forward-remote-denied', '远端监听端口必须在 1–65535 之间')
    entry.requestedRemotePort = requested
    await this.openRemote(host, entry, requested)
  }

  /**
   * Ask the remote sshd to listen and keep the handle on the entry. Any failure
   * is reported verbatim with `forward-remote-denied`: the remote port is never
   * shifted (there is no sibling port to shift to) and the operator sees the
   * actual remote reason. Shared by start and the reconnect re-confirmation.
   */
  async openRemote(host, entry, requested) {
    if (!this.forwardIn) throw codedError('forward-remote-denied', '当前连接不支持远端端口转发')
    const port = portOf(requested, 0)
    if (port <= 0) throw codedError('forward-remote-denied', '远端监听端口必须在 1–65535 之间')
    const rule = entry.ruleSnapshot || { id: entry.ruleId, direction: 'remote', localPort: entry.localPort }
    let handle = null
    try {
      handle = await this.forwardIn(host, LOOPBACK, port, {
        onConnection: (channel, info) => {
          void this.handleRemoteConnection(host, rule, entry, channel, info)
        }
      })
    } catch (error) {
      if (error?.code) throw error
      throw codedError('forward-remote-denied', `远端监听 ${LOOPBACK}:${port} 失败：${firstLine(errorText(error)) || '未说明原因'}`)
    }
    if (!handle) throw codedError('forward-remote-denied', `远端没有确认监听 ${LOOPBACK}:${port}`)
    entry.remote = handle
    entry.remoteAddress = String(handle?.address || LOOPBACK)
    entry.boundPort = Number(handle?.port) || port
  }

  watchHost(host, client) {
    const hostId = hostIdOf(host)
    if (!hostId || !client || typeof client.once !== 'function') return
    const current = this.watchers.get(hostId)
    if (current?.client === client) return
    this.unwatchHost(hostId)
    const watcher = { client, onClose: null }
    watcher.onClose = () => {
      this.watchers.delete(hostId)
      // Scope the drop to the transport that closed: a late `close` from an old
      // client must not kill a tunnel already restored on the new one.
      // Runs on the transport's own `close` event with nobody awaiting it: an
      // unhandled rejection here would exit the whole DSH process.
      void this.markDisconnected(hostId, watcher.client).catch((error) => {
        this.log('warn', `[forward] ${hostId} 断线处理失败: ${errorText(error)}`)
      })
    }
    try {
      client.once('close', watcher.onClose)
    } catch {
      // A transport that cannot be observed simply has no drop detection.
    }
    this.watchers.set(hostId, watcher)
  }

  unwatchHost(hostId) {
    const watcher = this.watchers.get(String(hostId || ''))
    if (!watcher) return
    this.watchers.delete(String(hostId || ''))
    try {
      watcher.client.removeListener?.('close', watcher.onClose)
    } catch {
      // ignore
    }
  }

  /** One accepted local socket -> one direct-tcpip channel. */
  async handleLocalConnection(host, rule, entry, socket) {
    if (this.disposed || entry.state !== 'listening') {
      destroyQuietly(socket)
      return
    }
    entry.sockets.add(socket)
    socket.on('close', () => entry.sockets.delete(socket))
    socket.setNoDelay?.(true)
    let channel = null
    try {
      channel = await this.forwardOut(host, portOf(rule.remotePort, 0), String(rule.remoteHost || LOOPBACK))
    } catch (error) {
      this.log('warn', `[forward] ${hostLabel(host)} -L 走到 ${String(rule.remoteHost || LOOPBACK)}:${portOf(rule.remotePort, 0)} 失败: ${firstLine(errorText(error))}`)
      destroyQuietly(socket)
      return
    }
    if (this.disposed || entry.state !== 'listening') {
      destroyQuietly(socket)
      destroyQuietly(channel)
      return
    }
    entry.channels.add(channel)
    const onError = () => {
      entry.channels.delete(channel)
      entry.sockets.delete(socket)
      destroyQuietly(socket)
      destroyQuietly(channel)
    }
    const idle = this.watchIdle(entry, onError)
    socket.on('error', onError)
    channel.on('error', onError)
    socket.on('close', () => {
      idle.stop()
      entry.channels.delete(channel)
      destroyQuietly(channel)
    })
    channel.on('close', () => {
      idle.stop()
      entry.sockets.delete(socket)
      destroyQuietly(socket)
    })
    socket.pipe(channel)
    channel.pipe(socket)
    socket.on('data', () => idle.touch())
    channel.on('data', () => idle.touch())
  }

  /** One incoming remote channel -> one local service socket (ssh -R). */
  handleRemoteConnection(host, rule, entry, channel, info) {
    if (this.disposed || entry.state !== 'listening') {
      destroyQuietly(channel)
      return
    }
    const localPort = portOf(rule.localPort, 0)
    if (localPort <= 0) {
      destroyQuietly(channel)
      return
    }
    entry.channels.add(channel)
    const socket = net.connect({ host: LOOPBACK, port: localPort })
    entry.sockets.add(socket)
    const onError = () => {
      entry.channels.delete(channel)
      entry.sockets.delete(socket)
      destroyQuietly(channel)
      destroyQuietly(socket)
    }
    const idle = this.watchIdle(entry, onError)
    socket.on('error', onError)
    channel.on('error', onError)
    socket.on('connect', () => {
      socket.setNoDelay?.(true)
      socket.pipe(channel)
      channel.pipe(socket)
      // `pipe()` must own the channel before activity monitoring subscribes to
      // data: a data listener switches a Readable into flowing mode, so an SSH
      // channel can otherwise discard bytes received before this socket connects.
      socket.on('data', () => idle.touch())
      channel.on('data', () => idle.touch())
    })
    socket.on('close', () => {
      idle.stop()
      entry.channels.delete(channel)
      destroyQuietly(channel)
    })
    channel.on('close', () => {
      idle.stop()
      entry.sockets.delete(socket)
      destroyQuietly(socket)
    })
  }

  watchIdle(entry, dispose) {
    let timer = null
    const arm = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        try {
          dispose()
        } catch {
          // ignore
        }
      }, FORWARD_IDLE_TIMEOUT_MS)
      if (typeof timer.unref === 'function') timer.unref()
    }
    const stop = () => {
      if (timer) clearTimeout(timer)
      timer = null
    }
    arm()
    entry.cleanups.add(stop)
    return {
      touch: () => arm(),
      stop: () => {
        stop()
        entry.cleanups.delete(stop)
      }
    }
  }

  /** Close the runtime resources of one entry but keep its state row. */
  async release(entry) {
    if (!entry) return
    const server = entry.server
    const remote = entry.remote
    entry.server = null
    entry.remote = null
    for (const cleanup of entry.cleanups) {
      try {
        cleanup()
      } catch {
        // ignore
      }
    }
    entry.cleanups.clear()
    for (const socket of entry.sockets) destroyQuietly(socket)
    entry.sockets.clear()
    for (const channel of entry.channels) destroyQuietly(channel)
    entry.channels.clear()
    if (server) await closeQuietly(server)
    if (remote && typeof remote.close === 'function') {
      try {
        await settleWithin(Promise.resolve(remote.close()), 3000)
      } catch {
        // A dead transport must not hang the stop path.
      }
    }
    entry.client = null
  }

  /**
   * Persist the "was genuinely running" evidence. Best-effort: a read-only or
   * already-removed host must not fail the tunnel, so the error is logged and
   * the row keeps its runtime state. Writes are serialised per host, because a
   * rule start and another rule's stop can overlap and both rewrite the array.
   *
   * Nothing runtime-shaped is written: `lastActive` is the only added field and
   * `list()` never exposes it (the wire row shape stays frozen).
   */
  recordLastActive(host, ruleId, value) {
    if (!this.store || typeof this.store.patchHost !== 'function') return Promise.resolve()
    const hostId = hostIdOf(host)
    const id = String(ruleId || '')
    if (!hostId || !id) return Promise.resolve()
    return this.enqueuePersist(hostId, async () => {
      let owner = null
      try {
        owner = typeof this.store.host === 'function' ? this.store.host(hostId) : null
      } catch {
        owner = null
      }
      owner = owner || host
      const rules = Array.isArray(owner?.forwards) ? owner.forwards : []
      const index = rules.findIndex((rule) => String(rule?.id || '') === id)
      if (index < 0) return
      const current = rules[index] || {}
      if (Object.prototype.hasOwnProperty.call(current, 'lastActive') && current.lastActive === value) return
      const next = rules.slice()
      next[index] = { ...current, lastActive: String(value || '') }
      try {
        await this.store.patchHost(hostId, { forwards: next })
      } catch (error) {
        this.log('warn', `[forward] 记录 ${hostLabel(host)} 的转发运行状态失败: ${firstLine(errorText(error))}`)
      }
    })
  }

  enqueuePersist(hostId, task) {
    const previous = this.persistQueue.get(hostId) || Promise.resolve()
    const next = previous.then(task, task)
    this.persistQueue.set(hostId, next.then(() => {}, () => {}))
    return next
  }

  notify(hostId) {
    if (typeof this.onChanged !== 'function') return
    const id = String(hostId || '')
    let forwards = []
    try {
      const host = this.store?.host?.(id)
      if (host) forwards = this.list(host)
    } catch {
      // listeners get the hostId even when the store cannot answer
    }
    try {
      this.onChanged({ hostId: id, forwards })
    } catch (error) {
      this.log('warn', `[forward] onChanged 回调失败: ${errorText(error)}`)
    }
  }
}