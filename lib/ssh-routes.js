// Pure multi-line routing helpers (spec G.3).
//
// This module only validates and transforms the `host.routes` array that the
// store persists. The candidate order and the actual failover live in
// `lib/ssh.js` (`routeCandidates` / `clientViaRoutes`); nothing here may grow a
// second copy of that logic, because a line order that disagrees with the
// dialer would silently pick a different route than the one the user sees.
//
// Everything is synchronous and side-effect free: the API layer applies the
// returned arrays with `store.patchHost`, so a validation error cannot leave a
// half-written host behind.

import { ROUTE_AUTH_LIMITS, routeAuthKind, routeAuthView } from './route-auth.js'

export const ROUTE_LIMITS = Object.freeze({
  name: 64,
  host: 255,
  username: 64,
  priority: 999,
  port: 65535
})

/**
 * ProxyJump limits (0.6.0 B-02). A line may name another saved SSH device as its
 * jump host (`route.via`) instead of dialing directly.
 *
 * - `depth` is the number of jump devices in one chain; `ssh -J` in the field is
 *   almost always 1–2 hops, so 3 is the hard cap (design §3.6).
 * - `id` bounds the opaque device/route ids copied into the reference.
 */
export const VIA_LIMITS = Object.freeze({
  depth: 3,
  id: 128
})

const DEFAULT_PORT = 22
const MANUAL_SOURCE = 'manual'
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function text(value) {
  return String(value ?? '').trim()
}

/** Normalize an id without validating it; ids are opaque to this module. */
export function routeId(value) {
  return text(value)
}

function normalizeName(value) {
  const name = text(value)
  if (name.length > ROUTE_LIMITS.name) {
    throw new Error(`线路名称不能超过 ${ROUTE_LIMITS.name} 个字符`)
  }
  return name
}

function normalizeHost(value) {
  const host = text(value)
  if (!host) throw new Error('线路地址不能为空')
  if (host.length > ROUTE_LIMITS.host) {
    throw new Error(`线路地址不能超过 ${ROUTE_LIMITS.host} 个字符`)
  }
  if (/\s/u.test(host) || CONTROL_CHARS.test(host)) {
    throw new Error('线路地址不能包含空格或控制字符')
  }
  return host
}

function normalizeUsername(value, fallback = '') {
  const username = text(value) || text(fallback)
  if (!username) throw new Error('线路用户名不能为空')
  if (username.length > ROUTE_LIMITS.username) {
    throw new Error(`线路用户名不能超过 ${ROUTE_LIMITS.username} 个字符`)
  }
  if (/\s/u.test(username) || CONTROL_CHARS.test(username) || username.includes(':')) {
    throw new Error('线路用户名不能包含空格、冒号或控制字符')
  }
  return username
}

function normalizePort(value, fallback = DEFAULT_PORT) {
  if (value === undefined || value === null || text(value) === '') return fallback
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > ROUTE_LIMITS.port) {
    throw new Error(`线路端口必须是 1-${ROUTE_LIMITS.port} 的整数`)
  }
  return port
}

function normalizePriority(value, fallback = 0) {
  if (value === undefined || value === null || text(value) === '') return fallback
  const priority = Number(value)
  if (!Number.isInteger(priority) || priority < 0 || priority > ROUTE_LIMITS.priority) {
    throw new Error(`线路优先级必须是 0-${ROUTE_LIMITS.priority} 的整数`)
  }
  return priority
}

function copyRoute(route) {
  const copy = { ...(route && typeof route === 'object' ? route : {}) }
  // `auth` is a nested object: copy it too so a transformed route list never
  // shares a mutable credential record with the list it came from.
  if (copy.auth && typeof copy.auth === 'object' && !Array.isArray(copy.auth)) copy.auth = { ...copy.auth }
  return copy
}

/**
 * Lenient read of a stored line's jump reference, for projections and the graph
 * walk. A hand-edited `state.json` must never make a GET throw, so a malformed
 * value is treated as "direct" instead of an error; the strict gate is
 * `normalizeVia`, which runs only on input.
 *
 * Only `deviceId`/`routeId` exist here — a jump reference never carries
 * credentials (the jump device owns its own auth). Exported so every projection
 * (`routeView` here, `publicRoute` in lib/routes/support.js) reads the reference
 * through one allowlist instead of growing a second copy of the shape.
 */
export function viaView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const deviceId = text(value.deviceId)
  if (!deviceId) return null
  const routeId = text(value.routeId)
  return routeId ? { deviceId, routeId } : { deviceId }
}

/**
 * Validate one `via` value from a request: `{ deviceId, routeId? }`, or
 * `null`/`undefined`/`''` for "direct". Unknown keys (a credential smuggled
 * into the reference, a stale `host`) are dropped instead of stored, so the
 * persisted shape stays exactly the two allowlisted fields.
 */
export function normalizeVia(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('跳板设置格式不正确：应为 { deviceId, routeId? }')
  }
  const deviceId = text(value.deviceId)
  if (!deviceId) throw new Error('跳板设备不能为空')
  if (deviceId.length > VIA_LIMITS.id || /\s/u.test(deviceId) || CONTROL_CHARS.test(deviceId)) {
    throw new Error('跳板设备标识不合法')
  }
  const routeId = text(value.routeId)
  if (routeId.length > VIA_LIMITS.id || /\s/u.test(routeId) || CONTROL_CHARS.test(routeId)) {
    throw new Error('跳板线路标识不合法')
  }
  return routeId ? { deviceId, routeId } : { deviceId }
}

/**
 * Validate one route credential setting from a request (0.7.0).
 *
 * `null` / `''` / `{ mode: 'inherit' }` clears the route's own credential back
 * to "inherit the device". A blank password/passphrase on a same-kind edit
 * means "keep the saved one" and is carried from `existing`; switching kind
 * starts without a secret (the client requires the new value before saving).
 * `secretBackend` from the client is ignored: only the store sets it after a
 * successful OS-store write.
 */
export function normalizeRouteAuthInput(value, existing = null) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('线路凭据设置格式不正确')
  }
  if (value.mode === 'inherit') return null
  const kind = routeAuthKind(value.kind)
  if (kind === 'agent') return { kind: 'agent' }
  const previous = existing && typeof existing === 'object' && !Array.isArray(existing) && routeAuthKind(existing.kind) === kind
    ? existing
    : null
  if (kind === 'password') {
    const password = String(value.password ?? '')
    if (password) return { kind: 'password', password }
    if (previous?.password) return { kind: 'password', password: String(previous.password) }
    if (previous?.secretBackend) return { kind: 'password', secretBackend: String(previous.secretBackend) }
    return { kind: 'password' }
  }
  const privateKeyPath = String(value.privateKeyPath ?? previous?.privateKeyPath ?? '').trim()
  if (CONTROL_CHARS.test(privateKeyPath)) throw new Error('线路私钥路径不能包含换行或控制字符')
  if (privateKeyPath.length > ROUTE_AUTH_LIMITS.privateKeyPath) {
    throw new Error(`线路私钥路径不能超过 ${ROUTE_AUTH_LIMITS.privateKeyPath} 个字符`)
  }
  const passphrase = String(value.passphrase ?? '')
  if (passphrase) return { kind: 'key', privateKeyPath, passphrase }
  if (previous?.passphrase) return { kind: 'key', privateKeyPath, passphrase: String(previous.passphrase) }
  if (previous?.secretBackend) return { kind: 'key', privateKeyPath, secretBackend: String(previous.secretBackend) }
  return { kind: 'key', privateKeyPath }
}

/** `route.via` in the wire shape; null when the line dials directly. */
function routeViaOf(route) {
  return viaView(route?.via)
}

/**
 * Shallow copy of the fields the API exposes for one route (G.3 `routes[]`).
 * The real values are kept on the stored route; this is the wire shape.
 */
export function routeView(route = {}) {
  const view = {
    id: text(route.id),
    name: text(route.name),
    host: text(route.host),
    port: normalizePort(route.port, DEFAULT_PORT),
    username: text(route.username),
    priority: normalizePriority(route.priority, 0),
    lastOkAt: text(route.lastOkAt),
    lastErrorAt: text(route.lastErrorAt),
    failCount: Math.max(0, Math.trunc(Number(route.failCount) || 0)),
    source: text(route.source) || MANUAL_SOURCE,
    sourceAlias: text(route.sourceAlias)
  }
  // Optional 0.6.0 field: absent means "direct", so an unchanged route keeps
  // the exact pre-0.6.0 wire shape.
  const via = routeViaOf(route)
  if (via) view.via = via
  // Optional 0.7.0 field: absent means "inherit the device credentials", so an
  // inherited route keeps its old wire shape. A route with its own credential
  // travels only as a non-secret projection (mode/kind/saved flags).
  const auth = routeAuthView(route.auth)
  if (auth) view.auth = auth
  return view
}

/** `user@host:port` for a compact, layout-friendly route label. */
export function routeTarget(route = {}) {
  const host = text(route.host)
  if (!host) return ''
  const username = text(route.username)
  const port = Number(route.port) || DEFAULT_PORT
  return `${username ? `${username}@` : ''}${host}:${port}`
}

/** First free `r<n>` id; ids stay stable for the lifetime of a host. */
export function nextRouteId(routes = []) {
  const list = Array.isArray(routes) ? routes : []
  const used = new Set(list.map((route) => text(route?.id)).filter(Boolean))
  for (let index = 1; index <= 10000; index += 1) {
    if (!used.has(`r${index}`)) return `r${index}`
  }
  throw new Error('线路数量已达上限')
}

/** Index of `id` in the list; ids are compared as trimmed strings. */
export function routeIndexById(routes = [], id) {
  const want = routeId(id)
  const list = Array.isArray(routes) ? routes : []
  if (!want) return -1
  return list.findIndex((route) => routeId(route?.id) === want)
}

/**
 * Validate the fields of a new route. `base` supplies the device defaults the
 * dialog left empty (port/username follow the device's current values, which is
 * what the user expects from an added line). `base.hosts`/`base.hostId` are
 * optional: when given, the prospective list is also checked as a jump graph
 * (existence, kind, cycles, depth) before anything is written.
 */
export function normalizeNewRoute(input = {}, base = {}) {
  const fields = {
    name: normalizeName(input.name),
    host: normalizeHost(input.host),
    port: normalizePort(input.port, Number(base.port) || DEFAULT_PORT),
    username: normalizeUsername(input.username, base.username),
    priority: normalizePriority(input.priority, 0)
  }
  const via = normalizeVia(input.via)
  if (via) fields.via = via
  if (input.auth !== undefined) {
    const auth = normalizeRouteAuthInput(input.auth, null)
    if (auth) fields.auth = auth
  }
  return fields
}

/**
 * Validate the patch of an existing route: only the properties actually sent
 * are checked, the rest keep the stored value. `source`/`sourceAlias` are never
 * copied from input, so `update` cannot forge provenance.
 *
 * `via: null` (or `''`) means "go back to a direct connection" and is passed
 * through as an explicit clear; `updateRoute` deletes the field for it.
 */
export function normalizeRoutePatch(input = {}, existing = {}) {
  const patch = {}
  if (input.name !== undefined) {
    const name = normalizeName(input.name)
    patch.name = name || normalizeName(existing.name)
  }
  if (input.host !== undefined) patch.host = normalizeHost(input.host)
  if (input.port !== undefined) {
    patch.port = normalizePort(input.port, normalizePort(existing.port, DEFAULT_PORT))
  }
  if (input.username !== undefined) {
    patch.username = normalizeUsername(input.username, existing.username)
  }
  if (input.priority !== undefined) {
    patch.priority = normalizePriority(input.priority, normalizePriority(existing.priority, 0))
  }
  if (input.via !== undefined) {
    patch.via = normalizeVia(input.via === '' ? null : input.via)
  }
  if (input.auth !== undefined) {
    patch.auth = normalizeRouteAuthInput(input.auth, existing?.auth)
  }
  return patch
}

/**
 * Walk the jump graph reachable from `hostId` and reject anything the transport
 * could not dial: a reference to an unknown device (`proxy-jump-missing`), a
 * jump that is not an SSH device, a `routeId` the jump does not have, a
 * reference back to the device itself, a cycle, or a chain deeper than
 * `VIA_LIMITS.depth`.
 *
 * The walk follows *every* line's `via` edge of each visited device, not just
 * the currently selected line, because failover may try them all — a cycle
 * hidden behind a second line is still a cycle (design §3.6). Validation belongs
 * at write time so the API can answer 400 with a clear text instead of leaving
 * the failure to the next connection attempt; `resolveJumpDevice` in the
 * transport layer still re-checks at connect time for hand-edited state.
 */
export function validateRouteVias({ hosts = [], hostId = '', routes = [] } = {}) {
  const selfId = text(hostId)
  const list = Array.isArray(routes) ? routes : []
  const byId = new Map()
  for (const host of Array.isArray(hosts) ? hosts : []) {
    const id = text(host?.id)
    if (id) byId.set(id, host)
  }
  // A caller may validate before the host exists in the list (pure helpers in
  // tests); the edited device is always addressed by `routes`.
  const routesOf = (id) => (
    id === selfId
      ? list
      : (Array.isArray(byId.get(id)?.routes) ? byId.get(id).routes : [])
  )
  const nameOf = (id) => {
    const host = byId.get(id)
    return text(host?.name) || text(host?.host) || id
  }
  const visit = (deviceId, path) => {
    for (const route of routesOf(deviceId)) {
      const via = viaView(route?.via)
      if (!via) continue
      const jumpId = via.deviceId
      if (jumpId === deviceId) {
        throw codedError('proxy-hop-loop', `跳板不能是设备自己：${nameOf(deviceId)}`)
      }
      if (path.includes(jumpId)) {
        throw codedError(
          'proxy-hop-loop',
          `跳板链路形成环：${[...path, jumpId].map(nameOf).join(' → ')}`
        )
      }
      const jump = byId.get(jumpId)
      if (!jump) throw codedError('proxy-jump-missing', `跳板设备不存在：${jumpId}`)
      if (String(jump.kind || '') !== 'ssh') {
        throw new Error(`跳板必须是 SSH 设备：${nameOf(jumpId)} 不是 SSH 设备`)
      }
      const nextPath = [...path, jumpId]
      const hops = nextPath.length - 1
      if (hops > VIA_LIMITS.depth) {
        throw codedError(
          'proxy-hop-loop',
          `跳板链路超过 ${VIA_LIMITS.depth} 跳（当前 ${hops} 跳）`
        )
      }
      if (via.routeId && !routesOf(jumpId).some((row) => routeId(row?.id) === via.routeId)) {
        throw new Error(`跳板「${nameOf(jumpId)}」上没有线路「${via.routeId}」`)
      }
      visit(jumpId, nextPath)
    }
  }
  visit(selfId, [selfId])
}

/**
 * The graph check only runs when the caller can supply the device list, which
 * the API layer can and pure callers cannot. Keeping it optional is what makes
 * `addRoute`/`updateRoute` usable as pure transforms in tests.
 */
function validateAgainstHosts(base, routes) {
  if (!Array.isArray(base?.hosts)) return
  validateRouteVias({ hosts: base.hosts, hostId: base.hostId, routes })
}

/**
 * Append one manually added line.
 *
 * Returns `{ routes, activeRouteId }`: `activeRouteId` is only filled when the
 * host had none yet, so the first added line becomes usable immediately. No
 * other line changes.
 */
export function addRoute(routes = [], input = {}, base = {}) {
  const list = Array.isArray(routes) ? routes : []
  const fields = normalizeNewRoute(input, base)
  const id = nextRouteId(list)
  const route = {
    id,
    name: fields.name || `线路 ${Number(id.slice(1))}`,
    host: fields.host,
    port: fields.port,
    username: fields.username,
    priority: fields.priority,
    lastOkAt: '',
    lastErrorAt: '',
    failCount: 0,
    source: MANUAL_SOURCE,
    sourceAlias: ''
  }
  if (fields.via) route.via = fields.via
  if (fields.auth) route.auth = fields.auth
  const next = [...list.map(copyRoute), route]
  validateAgainstHosts(base, next)
  const current = routeId(base.activeRouteId)
  return {
    routes: next,
    route: routeView(route),
    activeRouteId: current || id
  }
}

/**
 * Replace the editable fields of one line. The id and the runtime bookkeeping
 * (`lastOkAt`/`lastErrorAt`/`failCount`/`source`) are preserved. `via` follows
 * the same rule as the rest of the patch: absent keeps the stored jump, `null`
 * clears it back to a direct connection.
 */
export function updateRoute(routes = [], input = {}, base = {}) {
  const list = Array.isArray(routes) ? routes : []
  const index = routeIndexById(list, input.id)
  if (index < 0) throw new Error('线路不存在或已被删除')
  const existing = list[index]
  const patch = normalizeRoutePatch(input, existing)
  const updated = { ...copyRoute(existing), ...patch }
  // `null` is the explicit "direct again" marker; the stored shape never keeps
  // a `via` key for a direct line (spec: 缺省 = 直连).
  if (patch.via === null) delete updated.via
  // `null` is likewise the explicit "inherit the device again" marker.
  if (patch.auth === null) delete updated.auth
  const next = list.map((route, position) => (position === index ? updated : copyRoute(route)))
  validateAgainstHosts(base, next)
  return { routes: next, route: routeView(updated) }
}

/**
 * Remove one line without ever leaving the host routeless (400 `route-none`).
 * Removing the active line moves the active id to the next line in order, so a
 * delete cannot strand the device on a non-existent route. Forward sessions are
 * not touched here; the caller decides whether a reconnect is required.
 */
export function removeRoute(routes = [], activeRouteId = '', id) {
  const list = Array.isArray(routes) ? routes : []
  const index = routeIndexById(list, id)
  if (index < 0) throw new Error('线路不存在或已被删除')
  if (list.length <= 1) {
    throw codedError('route-none', '至少保留一条线路，不能删除最后一条')
  }
  const removed = list[index]
  const next = list.filter((route, position) => position !== index).map(copyRoute)
  const current = routeId(activeRouteId)
  let active = current
  if (!current || current === routeId(removed.id) || !next.some((route) => routeId(route.id) === current)) {
    const following = next[index % next.length]
    active = routeId(following?.id) || routeId(next[0]?.id)
  }
  return { routes: next, activeRouteId: active, removed: routeView(removed) }
}

/** Mark one existing line as the preferred one (`activate`). */
export function activateRoute(routes = [], id) {
  const list = Array.isArray(routes) ? routes : []
  const index = routeIndexById(list, id)
  if (index < 0) throw codedError('route-none', '线路不存在或已被删除')
  return { routes: list.map(copyRoute), activeRouteId: routeId(list[index].id) }
}

/**
 * Keep an active id that still points at an existing line; otherwise fall back
 * to the first line. Used by the API layer before it writes the host back so a
 * stale `activeRouteId` can never survive an edit.
 */
export function settleActiveRouteId(routes = [], activeRouteId = '') {
  const list = Array.isArray(routes) ? routes : []
  if (!list.length) return ''
  const current = routeId(activeRouteId)
  if (current && list.some((route) => routeId(route?.id) === current)) return current
  return routeId(list[0]?.id)
}
