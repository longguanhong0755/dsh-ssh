// Known-hosts dialog routes (spec 0.5.0 C.4).
//
//   GET  /ssh-remote/known-hosts          recorded host keys + matching devices
//   POST /ssh-remote/known-hosts/forget   {hostKey} -> forget one key
//
// The data belongs to the SSH transport (`SSHPool.knownHosts`, a JSON object
// keyed `host:port`) reached through the `TargetPool` facade (`pool.ssh`).
// Nothing here mutates the transport beyond the existing `forgetHostKey()`.

import { errorText } from '../util.js'
import { readBody, sendError, sendJson } from './support.js'

/** `host:port` -> `{host, port}`. IPv6 literals contain colons; split the last. */
export function parseKnownHostKey(key) {
  const text = String(key ?? '').trim()
  if (!text) return null
  const index = text.lastIndexOf(':')
  if (index > 0) {
    const port = Number(text.slice(index + 1))
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host: text.slice(0, index), port }
    }
  }
  return { host: text, port: 22 }
}

function portNumber(value) {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22
}

function holderOf(pool) {
  if (pool?.ssh && (pool.ssh.knownHosts || typeof pool.ssh.loadKnownHosts === 'function')) return pool.ssh
  return pool || null
}

/** The in-memory known-hosts object, loaded from disk on first use if needed. */
export async function readKnownHosts(pool) {
  const holder = holderOf(pool)
  if (!holder) return {}
  if (holder.knownHosts && typeof holder.knownHosts === 'object') return holder.knownHosts
  if (typeof holder.loadKnownHosts === 'function') {
    try {
      const loaded = await holder.loadKnownHosts()
      if (loaded && typeof loaded === 'object') return loaded
    } catch {
      // An unreadable known_hosts file means "nothing trusted yet"; the next
      // connection learns the key again instead of failing the dialog.
    }
  }
  return {}
}

function addressOf(device) {
  // Spec C.4 associates through the saved lines (routes/active route); only
  // pre-v3 records without routes fall back to the plain device address.
  const rows = []
  const routes = Array.isArray(device?.routes) ? device.routes : []
  if (routes.length > 0) {
    for (const route of routes) {
      if (String(route?.host || '').trim()) rows.push({ host: route.host, port: portNumber(route.port) })
    }
    return rows
  }
  if (String(device?.host || '').trim()) rows.push({ host: device.host, port: portNumber(device.port) })
  return rows
}

/** Saved devices whose address (device or any line) matches this host key. */
export function devicesForHostKey(store, host, port) {
  const rows = Array.isArray(store?.hosts) ? store.hosts : []
  const wantedHost = String(host ?? '').trim().toLowerCase()
  const wantedPort = portNumber(port)
  return rows.filter((device) => addressOf(device).some((row) => (
    String(row.host || '').trim().toLowerCase() === wantedHost && portNumber(row.port) === wantedPort
  )))
}

/**
 * One dialog row (spec C.4 entry shape). The transport entry is
 * `{algo, fingerprint, firstSeen, lastSeen}`; alternative spellings are
 * accepted so an older known_hosts.json still renders.
 */
export function publicKnownHostEntry(hostKey, entry, { store } = {}) {
  const parsed = parseKnownHostKey(hostKey) || { host: String(hostKey ?? ''), port: 22 }
  const hosts = devicesForHostKey(store, parsed.host, parsed.port)
    .map((device) => ({ id: String(device.id || ''), name: String(device.name || '') }))
  const body = entry && typeof entry === 'object' ? entry : {}
  const key = String(hostKey ?? '')
  return {
    hostKey: key,
    address: key,
    host: parsed.host,
    port: parsed.port,
    algorithm: String(body.algorithm ?? body.algo ?? ''),
    fingerprint: String(body.fingerprint ?? body.hash ?? ''),
    firstSeen: String(body.firstSeen ?? body.addedAt ?? ''),
    lastSeen: String(body.lastSeen ?? body.lastSeenAt ?? ''),
    hosts
  }
}

/** Build the GET payload, newest-seen first. */
export async function buildKnownHostsReport({ store, pool } = {}) {
  const known = await readKnownHosts(pool)
  const entries = Object.entries(known)
    .map(([hostKey, entry]) => publicKnownHostEntry(hostKey, entry, { store }))
    .sort((left, right) => {
      const bySeen = String(right.lastSeen || '').localeCompare(String(left.lastSeen || ''))
      if (bySeen !== 0) return bySeen
      return left.hostKey.localeCompare(right.hostKey)
    })
  return { entries }
}

/** Serve GET /ssh-remote/known-hosts. */
export async function handleKnownHostsRead({ store, pool, log } = {}, req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
  try {
    const report = await buildKnownHostsReport({ store, pool })
    return sendJson(res, 200, { ok: true, entries: report.entries })
  } catch (error) {
    log?.('warn', `[ssh] known-hosts read failed: ${errorText(error)}`)
    return sendError(res, 400, error)
  }
}

function forgetHostKeyFor(pool) {
  if (typeof pool?.forgetHostKey === 'function') return (host) => pool.forgetHostKey(host)
  if (typeof pool?.ssh?.forgetHostKey === 'function') return (host) => pool.ssh.forgetHostKey(host)
  return null
}

function closeHostFor(pool) {
  if (typeof pool?.closeHost === 'function') return (hostId) => pool.closeHost(hostId)
  if (typeof pool?.ssh?.closeHost === 'function') return (hostId) => pool.ssh.closeHost(hostId)
  return null
}

/**
 * Serve POST /ssh-remote/known-hosts/forget.
 *
 * Body `{hostKey}` (the row key from GET). Spec C.4: forget the key through
 * `SSHPool.forgetHostKey({host, port})`, then close the pooled connection of
 * every device whose line address matched, so the next connection re-confirms
 * the fingerprint. Unknown keys answer 404.
 */
export async function handleKnownHostsForget({ store, pool, log } = {}, req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
  let body = {}
  try {
    body = await readBody(req)
  } catch (error) {
    return sendError(res, 400, error)
  }
  const hostKey = String(body?.hostKey ?? body?.key ?? '').trim()
  const parsed = hostKey ? parseKnownHostKey(hostKey) : null
  if (!parsed) return sendError(res, 400, new Error('hostKey 必填'))
  const known = await readKnownHosts(pool)
  if (!known[hostKey]) {
    return sendJson(res, 404, {
      ok: false,
      error: `没有找到这条已知主机记录（${hostKey}）`,
      code: 'known-host-not-found'
    })
  }
  const forget = forgetHostKeyFor(pool)
  if (!forget) {
    return sendJson(res, 400, { ok: false, error: 'SSH 传输不可用，无法删除主机密钥' })
  }
  const matched = devicesForHostKey(store, parsed.host, parsed.port)
  const affectedHosts = matched.map((device) => String(device.id || '')).filter(Boolean)
  let forgotten = false
  try {
    // No device id: the connection closing below is what this route owns.
    forgotten = await forget({ host: parsed.host, port: parsed.port })
  } catch (error) {
    log?.('warn', `[ssh] forget host key failed for ${hostKey}: ${errorText(error)}`)
    return sendError(res, 400, error)
  }
  if (!forgotten) {
    return sendJson(res, 404, {
      ok: false,
      error: `没有找到这条已知主机记录（${hostKey}）`,
      code: 'known-host-not-found'
    })
  }
  const close = closeHostFor(pool)
  for (const id of affectedHosts) {
    try {
      close?.(id)
    } catch (error) {
      log?.('warn', `[ssh] closeHost failed after forgetting ${hostKey}: ${errorText(error)}`)
    }
  }
  log?.('info', `[ssh] host key forgotten for ${hostKey}${affectedHosts.length ? ` (devices: ${affectedHosts.join(', ')})` : ''}`)
  return sendJson(res, 200, { ok: true, forgotten: true, affectedHosts })
}

/** Register the known-hosts routes. */
export function registerKnownHostsRoutes({ route, store, pool, log } = {}) {
  route('/ssh-remote/known-hosts', (req, res) => handleKnownHostsRead({ store, pool, log }, req, res))
  route('/ssh-remote/known-hosts/forget', (req, res) => handleKnownHostsForget({ store, pool, log }, req, res))
}