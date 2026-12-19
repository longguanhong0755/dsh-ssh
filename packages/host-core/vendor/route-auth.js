// AUTO-GENERATED from lib/route-auth.js by scripts/vendor-packages.mjs - do not edit by hand.
// Per-route credentials (0.7.0): pure helpers shared by the store, the route
// validation/views and the public projections. No I/O here.
//
// A route's `auth` is optional: absent means "inherit the device credentials".
// When present it is the same shape the device uses (`kind` = password | key |
// agent, plus `password` or `privateKeyPath`/`passphrase`, and `secretBackend`
// when the value is held by the OS credential store). The OS entry lives under
// its own key (`route:<hostId>:<routeId>`), never the device's key.

export const ROUTE_AUTH_KINDS = Object.freeze(['password', 'key', 'agent'])
export const ROUTE_AUTH_LIMITS = Object.freeze({ privateKeyPath: 4096 })

function text(value) {
  return String(value ?? '').trim()
}

function rawText(value) {
  return String(value ?? '')
}

export function isRouteAuthObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function routeAuthKind(value) {
  return value === 'key' || value === 'agent' ? value : 'password'
}

/**
 * Lenient read of a stored route auth (state.json may be hand-edited or written
 * by an older build). Returns null for "inherit"; never throws.
 */
export function normalizeStoredRouteAuth(value) {
  if (!isRouteAuthObject(value)) return null
  const kind = routeAuthKind(value.kind)
  if (kind === 'agent') return { kind: 'agent' }
  const auth = { kind }
  if (kind === 'key') {
    auth.privateKeyPath = rawText(value.privateKeyPath).trim()
    auth.passphrase = rawText(value.passphrase)
  } else {
    auth.password = rawText(value.password)
  }
  const backend = text(value.secretBackend)
  if (backend) auth.secretBackend = backend
  return auth
}

/** The one secret value a route's auth owns (password for password, passphrase for key). */
export function routeAuthSecret(auth) {
  if (!isRouteAuthObject(auth)) return ''
  if (auth.kind === 'key') return rawText(auth.passphrase)
  if (auth.kind === 'agent') return ''
  return rawText(auth.password)
}

/** True when the record is only a pointer into the OS credential store. */
export function routeAuthNeedsSecret(auth) {
  if (!isRouteAuthObject(auth) || !auth.secretBackend || auth.kind === 'agent') return false
  return !routeAuthSecret(auth)
}

/**
 * Renderer-facing projection of a route's credential setting. Secrets never
 * travel: only the mode, the kind and "is one saved / where" booleans.
 * Returns null for an inherited route (the wire keeps the pre-0.7.0 shape).
 */
export function routeAuthView(auth) {
  if (!isRouteAuthObject(auth)) return null
  const kind = routeAuthKind(auth.kind)
  if (kind === 'agent') return { mode: 'own', kind: 'agent', hasPassword: false, privateKeyPath: '', hasPassphrase: false, secretStorage: 'agent' }
  const saved = Boolean(auth.secretBackend)
  if (kind === 'key') {
    return {
      mode: 'own',
      kind: 'key',
      hasPassword: false,
      privateKeyPath: rawText(auth.privateKeyPath),
      hasPassphrase: Boolean(rawText(auth.passphrase) || saved),
      secretStorage: auth.secretBackend || 'file'
    }
  }
  return {
    mode: 'own',
    kind: 'password',
    hasPassword: Boolean(rawText(auth.password) || saved),
    privateKeyPath: '',
    hasPassphrase: false,
    secretStorage: auth.secretBackend || 'file'
  }
}
