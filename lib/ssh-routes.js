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

export const ROUTE_LIMITS = Object.freeze({
  name: 64,
  host: 255,
  username: 64,
  priority: 999,
  port: 65535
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
  return { ...(route && typeof route === 'object' ? route : {}) }
}

/**
 * Shallow copy of the fields the API exposes for one route (G.3 `routes[]`).
 * The real values are kept on the stored route; this is the wire shape.
 */
export function routeView(route = {}) {
  return {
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
 * what the user expects from an added line).
 */
export function normalizeNewRoute(input = {}, base = {}) {
  return {
    name: normalizeName(input.name),
    host: normalizeHost(input.host),
    port: normalizePort(input.port, Number(base.port) || DEFAULT_PORT),
    username: normalizeUsername(input.username, base.username),
    priority: normalizePriority(input.priority, 0)
  }
}

/**
 * Validate the patch of an existing route: only the properties actually sent
 * are checked, the rest keep the stored value. `source`/`sourceAlias` are never
 * copied from input, so `update` cannot forge provenance.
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
  return patch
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
  const next = [...list.map(copyRoute), route]
  const current = routeId(base.activeRouteId)
  return {
    routes: next,
    route: routeView(route),
    activeRouteId: current || id
  }
}

/**
 * Replace the editable fields of one line. The id and the runtime bookkeeping
 * (`lastOkAt`/`lastErrorAt`/`failCount`/`source`) are preserved.
 */
export function updateRoute(routes = [], input = {}) {
  const list = Array.isArray(routes) ? routes : []
  const index = routeIndexById(list, input.id)
  if (index < 0) throw new Error('线路不存在或已被删除')
  const existing = list[index]
  const updated = { ...copyRoute(existing), ...normalizeRoutePatch(input, existing) }
  const next = list.map((route, position) => (position === index ? updated : copyRoute(route)))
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