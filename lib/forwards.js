// Port forwarding manager (spec F.1-F.5).
//
// `-L` binds a loopback listener here and tunnels accepted sockets through
// `pool.forwardOut`; `-R` asks sshd to listen remotely (`pool.forwardIn`) and
// pipes channels into a local service. Runtime state lives here; only
// `rule.lastActive` is persisted: written by a real start, cleared by a real
// stop/failure, untouched by reads, polls and drops. `-R` listeners need
// `reconcile(host)` after a transport upgrade. Local listeners bind 127.0.0.1
// only; logs carry no credentials. States: stopped -> starting -> listening ->
// stopping -> stopped, plus `error` from running states. start/stop are
// idempotent.
import net from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { errorText, redactText } from './util.js'

const execFileAsync = promisify(execFile)

// Auto-assigned local port range.
export const LOCAL_PORT_RANGE = Object.freeze([39400, 39800])
// Ports to try before forward-bind-failed.
export const MAX_PORT_SHIFT = 100
// Idle tunnel timeout.
export const FORWARD_IDLE_TIMEOUT_MS = 10 * 60 * 1000
// Discovery cache TTL.
export const DISCOVERY_TTL_MS = 5000
// F.5 disconnect message.
export const DISCONNECTED_MESSAGE = '设备连接已断开'
// Grace for stop/markDisconnected to wait for an in-flight listen()/forwardIn(); late handles are closed.
export const ACQUIRE_STOP_GRACE_MS = 1000

const LOOPBACK = '127.0.0.1'

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function stoppedDuringStart() {
  return new Error('端口转发在启动过程中被停止')
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/u).find((line) => line.trim()) || ''
}

// ISO timestamp for lastActive.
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

// Normalised lastActive evidence ('' when absent).
function markerOf(rule) {
  const marker = rule?.lastActive
  if (marker === undefined || marker === null) return ''
  return String(marker).trim()
}

function hostLabel(host) {
  return String(host?.name || host?.id || '设备')
}

// Legacy rules without lastActive restore once; a real start writes the marker.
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

// One-shot loopback listener; resolves once accepting.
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
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise()
    }
    try {
      server.close(() => finish())
    } catch {
      finish()
    }
    // A never-listening server throws above; a missing close callback must not hang stop.
    if (settled) return
    timer = setTimeout(finish, 2000)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

// True when 127.0.0.1:port is bindable now.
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

// Settle a promise within ms (remote closes).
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

// True when promise settles within ms; the timer is not unref'd so a bounded stop still resolves.
function settledWithin(promise, ms) {
  return new Promise((resolvePromise) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolvePromise(false)
    }, ms)
    Promise.resolve(promise).then(
      () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolvePromise(true)
      },
      () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolvePromise(true)
      }
    )
  })
}

// Close a net.Server, returning its error (never rejects).
function closeServerOutcome(server, ms = 2000) {
  return new Promise((resolvePromise) => {
    if (!server || typeof server.close !== 'function') {
      resolvePromise(new Error('本机监听句柄缺少 close()'))
      return
    }
    let settled = false
    let timer = null
    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise(error || null)
    }
    try {
      const result = server.close((error) => finish(error || null))
      // net.Server.close() returns the server; also accept a thenable return.
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).then(
          () => finish(null),
          (error) => finish(error || new Error('关闭本机监听失败'))
        )
      }
    } catch (error) {
      finish(error)
      return
    }
    if (settled) return
    timer = setTimeout(() => finish(new Error('关闭本机监听超时')), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

// Close a remote forwardIn handle, returning its error (never rejects).
function closeRemoteOutcome(handle, ms = 3000) {
  return new Promise((resolvePromise) => {
    if (!handle || typeof handle.close !== 'function') {
      resolvePromise(new Error('远端监听句柄缺少 close()'))
      return
    }
    let settled = false
    let timer = null
    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise(error || null)
    }
    timer = setTimeout(() => finish(new Error('关闭远端监听超时')), ms)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      Promise.resolve(handle.close()).then(
        () => finish(null),
        (error) => finish(error || new Error('关闭远端监听失败'))
      )
    } catch (error) {
      finish(error)
    }
  })
}

// Listening-port parsing (discovery); exported so tests can feed sample text.

// Normalize wildcard addresses (*, empty, ::) for display.
function normalizeAddress(value) {
  const address = String(value || '').trim()
  if (!address || address === '*') return '0.0.0.0'
  return address
}

// Parse one listening address: 127.0.0.1:5432, [::]:22, *:8080, or macOS 127.0.0.1.5432.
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

// Parse ss -ltn output (ss -ltnp keeps the process column).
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

// Parse macOS and Windows netstat shapes; a wrong-line shape is skipped.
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

// Resolve a pool method through its wrappers.
function resolveMethod(pool, name) {
  for (const candidate of [pool, pool?.ssh, pool?.sshPool, pool?.pool]) {
    if (candidate && typeof candidate[name] === 'function') return candidate[name].bind(candidate)
  }
  return null
}

export class ForwarderPool {
  /**
   * @param {object} options
   * @param {object} options.pool SSH pool: forwardOut/forwardIn/client/exec.
   * @param {object} [options.store] store used by onChanged.
   * @param {function} [options.log] log(level, message).
   * @param {function} [options.onChanged] onChanged({hostId, forwards}).
   * @param {function} [options.localScan] Test seam: local port scan.
   * @param {number} [options.acquireGraceMs] Test seam: stop grace for listen()/forwardIn().
   */
  constructor({ store = null, pool = null, log = null, onChanged = null, localScan = null, acquireGraceMs = ACQUIRE_STOP_GRACE_MS } = {}) {
    this.store = store
    this.pool = pool
    this.log = typeof log === 'function' ? (level, message) => log(level, redactText(message, { store })) : () => {}
    this.onChanged = typeof onChanged === 'function' ? onChanged : null
    this.localScan = typeof localScan === 'function' ? localScan : null
    this.acquireGraceMs = Number.isFinite(acquireGraceMs) && acquireGraceMs >= 0
      ? acquireGraceMs
      : ACQUIRE_STOP_GRACE_MS
    this.forwardOut = resolveMethod(pool, 'forwardOut')
    this.forwardIn = resolveMethod(pool, 'forwardIn')
    this.clientOf = resolveMethod(pool, 'client')
    this.execOf = resolveMethod(pool, 'exec')
    // Synchronous current-transport probe plus the liveness check for pool.entries.
    this.currentClientOf = resolveMethod(pool, 'currentClient')
    this.aliveOf = resolveMethod(pool, 'alive')
    if (!this.forwardOut) throw new Error('dsh-ssh-remote: ForwarderPool needs a pool with forwardOut()')
    /** ruleKey -> runtime entry */
    this.runtime = new Map()
    /** hostId -> drop watcher {client, onClose} */
    this.watchers = new Map()
    /** hostId -> in-flight reconcile() */
    this.confirming = new Map()
    /** hostId -> lastActive write queue */
    this.persistQueue = new Map()
    // key -> lastActive marker superseded by a manual stop; a different later marker restores.
    this.stopped = new Map()
    /** cacheKey -> {at, value} */
    this.discovery = new Map()
    this.windowsByHost = new Map()
    this.disposed = false
  }

  // -- lifecycle --

  /** Persisted rules merged with runtime state (F.3). */
  list(host) {
    const hostId = hostIdOf(host)
    const rules = Array.isArray(host?.forwards) ? host.forwards : []
    return rules.map((rule) => this.describe(hostId, rule))
  }

  /** Persisted rule plus runtime fields; no credentials. */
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
      // Additive: only a stop that could not be confirmed yet carries the flag.
      ...(runtime?.state === 'stopping' ? { stopConfirmed: runtime.stopConfirmed === true } : {}),
      boundPort: runtime?.boundPort ? runtime.boundPort : null,
      error: runtime?.error || '',
      errorCode: runtime?.errorCode || ''
    }
  }

  isRunning(hostId, ruleId) {
    const entry = this.runtime.get(ruleKey(String(hostId || ''), String(ruleId || '')))
    return entry?.state === 'listening' || entry?.state === 'starting'
  }

  /** F.2: start one rule; idempotent while starting/listening. */
  async start(host, rule) {
    if (this.disposed) throw new Error('端口转发已停止')
    const hostId = hostIdOf(host)
    const id = String(rule?.id || '')
    if (!hostId || !id) throw new Error('端口转发需要设备 id 与规则 id')
    const key = ruleKey(hostId, id)
    const current = this.runtime.get(key)
    if (current?.state === 'listening') return this.describe(hostId, rule)
    if (current?.state === 'starting' && current.startPromise) return current.startPromise
    if (current?.state === 'stopping') return current.stopPromise || this.describe(hostId, rule)
    // Reserve the row synchronously; concurrent reconnects must not claim the same port.
    this.stopped.delete(key)
    const entry = this.createEntry(host, rule)
    this.runtime.set(key, entry)
    entry.startPromise = this.startEntry(host, rule, entry, current?.closing)
    // Caller gets the rejection from start(); this keeps the raw promise handled after stop stops awaiting it.
    entry.startPromise.catch(() => {})
    try {
      const row = await entry.startPromise
      // Only a real start writes "was running"; a failed start clears it so autostart stays off.
      if (this.owns(entry, 'listening')) await this.recordLastActive(host, id, nowIso())
      return this.owns(entry, 'listening') ? row : this.describe(hostId, rule)
    } catch (error) {
      if (this.owns(entry, 'error') && !entry.disconnected) await this.recordLastActive(host, id, '')
      throw error
    } finally {
      entry.startPromise = null
    }
  }

  /** F.2: stop one rule; returns its row. */
  async stop(host, rule) {
    const hostId = hostIdOf(host)
    const id = String(rule?.id || '')
    if (this.disposed) return this.describe(hostId, rule)
    const key = ruleKey(hostId, id)
    if (!this.stopped.has(key)) this.stopped.set(key, markerOf(rule))
    const entry = this.runtime.get(key)
    if (!entry) {
      await this.recordLastActive(host, id, '')
      return this.describe(hostId, rule)
    }
    if (entry.stopPromise) return entry.stopPromise
    entry.state = 'stopping'
    entry.stopConfirmed = false
    entry.stopPromise = this.stopEntry(host, rule, entry, key)
    return entry.stopPromise
  }

  async stopEntry(host, rule, entry, key) {
    const { hostId, ruleId: id } = entry
    try {
      // A start past preflight may have a listen()/forwardIn() in flight with no
      // handle on the entry yet. Wait (bounded by acquireGraceMs) for it to
      // settle so a late handle is closed before stop reports complete. After
      // the grace the start is abandoned; startLocal()/openRemote() close the
      // late handle because the entry is no longer owned. Starts still in
      // preflight or awaiting a previous close are not waited on; they abandon
      // at their next `owns` check without opening anything.
      if (entry.acquiring && entry.startPromise) {
        const settled = await settledWithin(entry.startPromise.catch(() => {}), this.acquireGraceMs)
        if (!settled) {
          // The listen()/forwardIn() may still hand back a live handle. Saying
          // "stopped" now would be a lie: keep the entry as `stopping`, block
          // start/autostart through it, and let the late settle path close the
          // handle and finish the stop (finishStopped()).
          this.log('info', `[forward] ${hostLabel(host)} 的规则 ${id} 停止时，取得监听句柄的启动超过 ${this.acquireGraceMs} ms 仍未结束，停止尚未确认`)
          entry.stopConfirmed = false
          if (!this.disposed) this.notify(hostId)
          return this.describe(hostId, rule)
        }
      }
      await (entry.closing || this.release(entry))
    } catch (error) {
      this.log('warn', `[forward] 停止 ${hostLabel(host)} 的规则 ${id} 失败: ${errorText(error)}`)
    }
    await this.finishStopped(host, entry)
    return this.describe(hostId, rule)
  }

  /**
   * Finish a stop once no listener handle can still arrive: clear lastActive
   * (autostart must not reopen it), drop the entry and tell the UI. Idempotent:
   * stopEntry() and the late start settle path may both reach it.
   */
  async finishStopped(host, entry) {
    if (entry.state === 'stopped') return
    const key = ruleKey(entry.hostId, entry.ruleId)
    entry.state = 'stopped'
    entry.stopConfirmed = true
    if (this.runtime.get(key) === entry) this.runtime.delete(key)
    // A real stop clears lastActive so autostart cannot reopen the tunnel; dispose does not come through here.
    if (!this.disposed) await this.recordLastActive(host, entry.ruleId, '')
    if (!this.disposed) this.notify(entry.hostId)
  }

  /** Start rules of the device; autoOnly limits to autoStart. */
  async startAll(host, { autoOnly = false } = {}) {
    const hostId = hostIdOf(host)
    // Snapshot only IDs; the user can stop/edit/remove rules during a bind.
    const ids = Array.isArray(host?.forwards) ? host.forwards.map(rule => rule.id) : []
    const rows = []
    for (const id of ids) {
      const owner = typeof this.store?.host === 'function' ? this.store.host(hostId) : host
      if (!owner || this.disposed) break
      const rule = owner.forwards?.find(candidate => candidate.id === id)
      if (!rule) continue
      if (autoOnly) {
        if (rule.autoStart !== true || !restoreCandidate(rule)) continue
        const key = ruleKey(hostId, id)
        if (this.stopped.has(key)) {
          // Same marker as a user stop: the stop is in flight or this snapshot is stale.
          if (markerOf(rule) === this.stopped.get(key)) continue
          this.stopped.delete(key)
        }
      }
      if (this.isRunning(hostId, rule.id)) {
        rows.push(this.describe(hostId, rule))
        continue
      }
      try {
        rows.push(await this.start(owner, rule))
      } catch (error) {
        rows.push(this.describe(hostId, rule))
      }
    }
    return rows
  }

  /** Stop every running rule of the device. */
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
   * F.5: a dropped device connection marks every running rule `error`
   * ("设备连接已断开") and releases it; rules stay configured for the caller
   * to restart. `client` scopes the drop to the transport that closed, so an
   * old client's late `close` cannot kill a tunnel restored on the new one.
   * The listener is released before returning; `lastActive` is untouched.
   */
  async markDisconnected(hostId = '', client = null) {
    const target = String(hostId || '')
    const ids = target ? [target] : [...new Set([...this.runtime.values()].map((entry) => entry.hostId))]
    const changed = []
    const releases = []
    for (const id of ids) {
      for (const entry of this.runtime.values()) {
        if (entry.hostId !== id) continue
        if (!['starting', 'listening'].includes(entry.state)) continue
        if (client && entry.client && entry.client !== client) continue
        entry.state = 'error'
        entry.disconnected = true
        entry.boundPort = 0
        entry.error = DISCONNECTED_MESSAGE
        entry.errorCode = 'terminal-offline'
        // Bounded wait for an in-flight acquisition before releasing, or a
        // later stop awaiting entry.closing could hang forever. A start still
        // in preflight is not waited on.
        const acquired = entry.acquiring && entry.startPromise
          ? settledWithin(entry.startPromise.catch(() => {}), this.acquireGraceMs)
          : Promise.resolve(true)
        entry.closing = acquired.then(() => this.release(entry)).catch(() => {})
        releases.push(entry.closing)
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
   * F.5/F.2: re-confirm runtime after transport upgrade/reconnect. Re-register
   * a `-R` listener on the new client before closing the stale handle, repair
   * a vanished same-client registration, or turn a failed re-register into
   * `error`. `-L` is client-independent; only its drop watcher moves. Runs at
   * most once per host and never writes `lastActive`.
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
      // ssh2 closes by address:port; closing an old handle after a same-client replacement would remove the new listener.
      const previous = sameClient ? null : entry.remote
      if (sameClient) entry.remote = null
      try {
        await this.openRemote(host, entry, entry.requestedRemotePort)
        if (!this.owns(entry, 'listening')) {
          await this.release(entry)
          continue
        }
        entry.client = this.currentClient(host) || client
        this.watchHost(host, entry.client)
        if (previous && typeof previous.close === 'function') {
          try {
            await settleWithin(Promise.resolve(previous.close()), 3000)
          } catch {
            // the stale listener is dead anyway
          }
        }
        if (!this.owns(entry, 'listening')) continue
        summary.restored += 1
        this.log('info', `[forward] ${hostLabel(host)} -R 设备连接已更新，重新确认远端监听 ${LOOPBACK}:${entry.boundPort}`)
        this.notify(hostId)
      } catch (error) {
        if (!this.owns(entry, 'listening')) continue
        entry.state = 'error'
        entry.error = redactText(String(error?.message || error), { store: this.store })
        entry.errorCode = String(error?.code || '')
        entry.boundPort = 0
        const port = entry.requestedRemotePort || portOf(entry.ruleSnapshot?.remotePort, 0)
        const code = entry.errorCode || 'forward-remote-denied'
        entry.closing = this.release(entry)
        await entry.closing
        this.log('warn', `[forward] ${hostLabel(host)} -R 重新确认远端监听 ${LOOPBACK}:${port} 失败 (${code}): ${firstLine(errorText(error))}`)
        this.notify(hostId)
        summary.failed += 1
      }
    }
    return summary
  }

  /** Transport serving this device; null when unknown (reconcile is a no-op). */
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

  /** True when the -R registration still exists on the entry's client; without registry info, trust the handle. */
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

  /** Stop everything and drop all listeners (plugin dispose). */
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
    this.stopped.clear()
    this.discovery.clear()
  }

  // -- discovery --

  /** Device/local listening ports; failures become data plus an error line, cached 5s like success. */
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

  // -- internals --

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
      // Keep requested remote port and a rule snapshot for reconcile.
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
      // Past preflight: a listen()/forwardIn() may be in flight (see stopEntry).
      acquiring: false,
      startPromise: null
    }
  }

  owns(entry, state) {
    return !this.disposed && entry.state === state && this.runtime.get(ruleKey(entry.hostId, entry.ruleId)) === entry
  }

  async startEntry(host, rule, entry, closing) {
    try {
      if (closing) await closing
      if (!this.owns(entry, 'starting')) throw stoppedDuringStart()
      // Transport errors surface their own code, not a local bind error.
      await this.preflight(host, entry)
      if (!this.owns(entry, 'starting')) throw stoppedDuringStart()
      // A handle may now be in flight; stop waits for this phase (see stopEntry).
      entry.acquiring = true
      if (entry.direction === 'remote') await this.startRemote(host, rule, entry)
      else await this.startLocal(host, rule, entry)
      if (!this.owns(entry, 'starting')) throw stoppedDuringStart()
      entry.state = 'listening'
      entry.error = ''
      entry.errorCode = ''
      this.log('info', `[forward] ${hostLabel(host)} ${entry.direction === 'remote' ? '-R' : '-L'} ${LOOPBACK}:${entry.boundPort} ${entry.direction === 'remote' ? `-> 本机:${portOf(rule.localPort, 0)}` : `-> ${String(rule.remoteHost || LOOPBACK)}:${portOf(rule.remotePort, 0)}`}`)
      this.notify(entry.hostId)
      return this.describe(entry.hostId, rule)
    } catch (error) {
      if (!this.owns(entry, 'starting')) {
        await this.release(entry)
        // A stop that gave up waiting for this acquire is still `stopping`;
        // now that the late handle/error is dealt with, the stop is real.
        if (entry.state === 'stopping') await this.finishStopped(host, entry)
        throw error
      }
      entry.state = 'error'
      entry.error = redactText(String(error?.message || error), { store: this.store })
      entry.errorCode = String(error?.code || '')
      const code = entry.errorCode
      const target = entry.direction === 'remote'
        ? `${LOOPBACK}:${portOf(entry.requestedRemotePort || rule?.remotePort, 0)}`
        : `${LOOPBACK}:${portOf(rule?.localPort, 0) || '自动端口'}`
      entry.closing = this.release(entry)
      await entry.closing
      this.log('warn', `[forward] ${hostLabel(host)} ${entry.direction === 'remote' ? '-R' : '-L'} ${target} 启动失败${code ? ` (${code})` : ''}: ${firstLine(errorText(error))}`)
      this.notify(entry.hostId)
      throw error
    }
  }

  async preflight(host, entry) {
    // The client a drop must be observed on.
    if (!this.clientOf) return
    const client = await this.clientOf(host)
    if (!this.owns(entry, 'starting')) return
    entry.client = client
    this.watchHost(host, client)
  }

  async startLocal(host, rule, entry) {
    const requested = portOf(rule.localPort, 0)
    const { server, port } = await this.openLocalServer(host, rule, entry, requested)
    if (!this.owns(entry, 'starting')) {
      // Acquisition lost to stop/dispose/disconnect: close the late handle, never attach it.
      await this.discardLateHandle(host, 'local', server)
      throw stoppedDuringStart()
    }
    entry.server = server
    entry.boundPort = port
  }

  /** Try requested port then 39400-39800; only EADDRINUSE shifts; else forward-bind-failed. */
  async openLocalServer(host, rule, entry, requested) {
    const candidates = []
    if (requested >= 1 && requested <= 65535) candidates.push(requested)
    for (let index = 0; index < MAX_PORT_SHIFT; index += 1) {
      candidates.push(LOCAL_PORT_RANGE[0] + index)
    }
    let attempts = 0
    const tried = new Set()
    for (const candidate of candidates) {
      if (!this.owns(entry, 'starting')) break
      if (tried.has(candidate)) continue
      tried.add(candidate)
      attempts += 1
      if (attempts > MAX_PORT_SHIFT + 1) break
      if (!(await canBindPort(candidate))) continue
      if (!this.owns(entry, 'starting')) break
      const server = net.createServer((socket) => {
        void this.handleLocalConnection(host, rule, entry, socket)
      })
      try {
        await listenOn(server, candidate)
        return { server, port: candidate }
      } catch (error) {
        await closeQuietly(server)
        // Only a probe/listen race (EADDRINUSE) shifts to the next candidate.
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

  /** Ask sshd to listen; keep forward-remote-denied on failure; never shift the remote port. */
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
    if (!this.owns(entry, 'starting') && !this.owns(entry, 'listening')) {
      // Acquisition lost: close the late remote listener instead of attaching it.
      await this.discardLateHandle(host, 'remote', handle)
      throw stoppedDuringStart()
    }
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
      // Scope the drop to the transport that closed; nobody awaits this handler.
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

  /** One incoming remote channel -> one local service socket. */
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
      // pipe() must own the channel before data monitoring: a data listener starts flowing and can drop early bytes.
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

  /** Close runtime resources, keep the state row. */
  async release(entry) {
    if (!entry) return
    const server = entry.server
    const remote = entry.remote
    entry.server = null
    entry.remote = null
    entry.boundPort = 0
    if (![...this.runtime.values()].some(other => other.hostId === entry.hostId && this.isRunning(other.hostId, other.ruleId))) {
      this.unwatchHost(entry.hostId)
    }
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
        // A dead transport must not hang stop.
      }
    }
    entry.client = null
  }

  /** Close a handle whose start lost the entry; never throws; logs one warn on failure. */
  async discardLateHandle(host, kind, handle) {
    if (!handle) return
    let failure = null
    try {
      failure = kind === 'remote'
        ? await closeRemoteOutcome(handle)
        : await closeServerOutcome(handle)
    } catch (error) {
      failure = error
    }
    if (failure) {
      this.log('warn', `[forward] ${hostLabel(host)} 启动已取消，迟到的${kind === 'remote' ? '远端监听' : '本机监听'}关闭失败: ${firstLine(errorText(failure))}`)
    }
  }

  /** Persist lastActive best-effort, serialised per host; the only persisted runtime evidence. */
  recordLastActive(host, ruleId, value) {
    if (this.disposed) return Promise.resolve()
    if (!this.store || typeof this.store.patchHost !== 'function') return Promise.resolve()
    const hostId = hostIdOf(host)
    const id = String(ruleId || '')
    if (!hostId || !id) return Promise.resolve()
    return this.enqueuePersist(hostId, async () => {
      if (this.disposed) return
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
    if (this.disposed) return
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
