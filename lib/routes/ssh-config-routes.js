// Import/sync routes for the OpenSSH client config (spec 0.5.0 C.2).
//
//   GET  /ssh-remote/ssh-config          parsed aliases + files + errors
//   POST /ssh-remote/ssh-config/apply    {mode:'add'|'sync', aliases:[...]}
//
// GET is registered by lib/routes/hosts-extra.js (its historical home) and
// delegates here, so the path is mounted exactly once. This module registers
// the POST route; `includeRead:true` is only for tests/standalone wiring.
//
// Import rules (spec C.2):
//   - new device: name=alias, address/user from the config, key auth when an
//     existing IdentityFile was found, no password is ever copied; source/
//     sourceAlias and the implicit line's provenance are stamped so later
//     syncs can match the same alias again.
//   - sync update: only host/port/username, the line that belongs to the alias
//     (or the only line) and auth.privateKeyPath. Name, password, passphrase,
//     default path and every other setting stay untouched.

import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ADDRESS_CHANGED,
  defaultOsUser,
  DUPLICATE,
  IMPORTABLE,
  IMPORTED,
  normalizeKeyPath,
  parseSshConfig,
  UNSUPPORTED
} from '../sshd-config.js'
import { randomId, redactText } from '../util.js'
import { readBody, sendJson } from './support.js'
// 0.6.0 (W7-1): the shared redacting failure body. `sendError` itself stays
// honest about raw messages (every other route depends on it); this boundary
// wraps the message in `redactText`, exactly as `lib/routes/files.js` does.
import { sendRedactedError } from './transfer.js'

function codedError(code, message) {
  return Object.assign(new Error(message), { code })
}

/** `homeDir` is the OS home; the SSH directory is always `<homeDir>/.ssh`. */
function sshPaths(homeDir) {
  const base = String(homeDir || '').trim() || homedir()
  const home = join(base, '.ssh')
  return { home, configPath: join(home, 'config') }
}

export function osUserOf(deps) {
  return String(deps?.osUser || '').trim() || defaultOsUser()
}

function existingHosts(store) {
  return Array.isArray(store?.hosts) ? store.hosts : []
}

/**
 * Parse the config and add the 0.4.x floating-menu fields the old client still
 * reads (`username`, `privateKeyPath`) next to the spec fields (`user`,
 * `identityFile`, `status`, `reason`). Extra fields are ignored by new clients.
 */
export async function buildSshConfigReport({ store, homeDir, osUser } = {}) {
  const { home, configPath } = sshPaths(homeDir)
  const report = await parseSshConfig({
    configPath,
    home,
    existing: existingHosts(store),
    osUser: osUserOf({ osUser })
  })
  return {
    aliases: report.aliases.map((alias) => ({
      ...alias,
      // legacy field names kept until the floating import menu is removed
      username: alias.user,
      privateKeyPath: alias.identityFile
    })),
    files: report.files,
    errors: report.errors
  }
}

/** Serve GET /ssh-remote/ssh-config (delegated from hosts-extra). */
export async function handleSshConfigRead({ store, homeDir, osUser, log } = {}, req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
  try {
    const report = await buildSshConfigReport({ store, homeDir, osUser })
    return sendJson(res, 200, { ok: true, aliases: report.aliases, files: report.files, errors: report.errors })
  } catch (error) {
    // A read failure that reaches here today names its errno, not a path
    // (`lib/sshd-config.js` builds the message from `error.code`), but this
    // catch is also where any future producer's message lands: redact the
    // boundary instead of trusting every producer (spec S.8).
    log?.('warn', redactText(`[ssh] ssh config read failed: ${error?.message || error}`, store))
    return sendRedactedError(res, 400, codedError('config-parse-failed', String(error?.message || error)), store)
  }
}

/**
 * Normalize the apply body. Spec shape is `{mode, aliases:[alias...]}`; strings
 * are the documented alias values, objects with `.alias` are tolerated so a
 * client may pass back the row it got from GET.
 */
export function normalizeApplyRequest(body) {
  const source = body && typeof body === 'object' ? body : {}
  const mode = source.mode === undefined || source.mode === null || source.mode === '' ? 'add' : String(source.mode)
  if (mode !== 'add' && mode !== 'sync') {
    throw codedError('config-parse-failed', `未知的 mode：${mode}（只支持 add / sync）`)
  }
  const aliases = []
  const push = (value) => {
    const name = typeof value === 'string' ? value.trim() : String(value?.alias ?? value?.name ?? '').trim()
    if (!name || aliases.includes(name)) return
    aliases.push(name)
  }
  for (const list of [source.aliases, source.items, source.add, source.update]) {
    if (Array.isArray(list)) list.forEach(push)
  }
  return { mode, aliases }
}

function authFor(alias) {
  return alias.identityFile
    ? { kind: 'key', privateKeyPath: alias.identityFile, passphrase: '' }
    : { kind: 'password', password: '' }
}

function writeFailure(error) {
  const tagged = error instanceof Error ? error : new Error(String(error ?? '写入配置失败'))
  tagged.code = 'config-write-failed'
  return tagged
}

async function removeLeftoverHost(store, id) {
  if (typeof store?.removeHost !== 'function') return
  try {
    await store.removeHost(id)
  } catch {
    // Best effort: the original write failure is what the caller reports.
  }
}

/**
 * Create one device from a parsed alias. The store has no API for route
 * provenance, so the implicit line is stamped after upsert and saved once more;
 * a failure removes the half-created record again.
 */
async function createImportedHost({ store, alias, osUser }) {
  const id = randomId('host')
  const username = String(alias.user || osUser || '').trim()
  try {
    const saved = await store.upsertHost({
      id,
      kind: 'ssh',
      name: alias.alias,
      host: alias.host,
      port: alias.port,
      username,
      auth: authFor(alias),
      hostKeyMode: 'accept-new',
      defaultPath: '~'
    })
    saved.source = 'ssh-config'
    saved.sourceAlias = alias.alias
    const activeId = String(saved.activeRouteId || '')
    for (const route of Array.isArray(saved.routes) ? saved.routes : []) {
      if (String(route?.id || '') !== activeId) continue
      route.source = 'ssh-config'
      route.sourceAlias = alias.alias
    }
    await store.save()
    return saved
  } catch (error) {
    await removeLeftoverHost(store, id)
    throw writeFailure(error)
  }
}

function routeForImport(host, alias) {
  const routes = Array.isArray(host?.routes) ? host.routes : []
  const matched = routes.find((route) => String(route?.sourceAlias || '') === alias.alias)
  if (matched) return matched
  return routes.length === 1 ? routes[0] : null
}

/**
 * Sync the address fields of an already imported device (spec C.2 "更新").
 * Returns `{changed, id}`; nothing is written when every field already matches.
 */
async function updateImportedHost({ store, host, alias, osUser }) {
  const username = String(alias.user || osUser || '').trim()
  const patch = {}
  if (String(host.host || '') !== alias.host) patch.host = alias.host
  if ((Number(host.port) || 22) !== alias.port) patch.port = alias.port
  if (String(host.username || '') !== username) patch.username = username

  const line = routeForImport(host, alias)
  if (line) {
    const next = { ...line }
    if (String(next.host || '') !== alias.host) next.host = alias.host
    if ((Number(next.port) || 22) !== alias.port) next.port = alias.port
    if (String(next.username || '') !== username) next.username = username
    if (next.host !== line.host || next.port !== line.port || next.username !== line.username) {
      patch.routes = (Array.isArray(host.routes) ? host.routes : []).map((route) => (
        route === line ? next : route
      ))
    }
  }

  // The private key follows the config only when auth is key-based or the
  // device has no key path yet; an existing password stays the user's choice.
  const auth = host.auth && typeof host.auth === 'object' ? host.auth : {}
  const keyEditable = auth.kind === 'key' || !String(auth.privateKeyPath || '').trim()
  if (alias.identityFile && keyEditable) {
    if (normalizeKeyPath(auth.privateKeyPath) !== normalizeKeyPath(alias.identityFile)) {
      patch.auth = { ...auth, privateKeyPath: alias.identityFile }
    }
  }

  const changed = Object.keys(patch).length > 0
  if (!changed) return { changed: false, id: host.id }
  try {
    await store.patchHost(host.id, patch)
  } catch (error) {
    throw writeFailure(error)
  }
  return { changed: true, id: host.id }
}

function matchesDevice(host, alias) {
  return host
    && String(host.source || '') === 'ssh-config'
    && String(host.sourceAlias || '') === alias.alias
}

/**
 * Apply the request against a fresh parse of the config. Returns the spec C.2
 * payload; store write failures throw `config-write-failed` so the route can
 * answer 400 for the whole request (a persistent state.json write failure is
 * not a per-alias problem).
 */
export async function applySshConfig({ store, homeDir, osUser, body } = {}) {
  const request = normalizeApplyRequest(body)
  const user = osUserOf({ osUser })
  const report = await buildSshConfigReport({ store, homeDir, osUser: user })
  const byAlias = new Map(report.aliases.map((alias) => [alias.alias, alias]))
  const hosts = existingHosts(store)

  const progress = { added: [], updated: [], skipped: [], errors: [] }
  const requestNames = request.aliases.length > 0
    ? request.aliases
    : report.aliases
      .filter((alias) => (request.mode === 'sync'
        ? [IMPORTABLE, ADDRESS_CHANGED, DUPLICATE].includes(alias.status)
        : alias.status === IMPORTABLE))
      .map((alias) => alias.alias)
  const seen = new Set()

  for (const name of requestNames) {
    if (seen.has(name)) continue
    seen.add(name)
    const alias = byAlias.get(name)
    if (!alias) {
      progress.errors.push({ alias: name, reason: 'config 里已找不到这个别名，可能文件刚被修改，请重新读取。' })
      continue
    }
    if (alias.status === UNSUPPORTED) {
      progress.skipped.push({ alias: name, reason: UNSUPPORTED })
      continue
    }
    if (alias.status === IMPORTED) {
      progress.skipped.push({ alias: name, reason: IMPORTED })
      continue
    }
    if (alias.status === ADDRESS_CHANGED) {
      if (request.mode !== 'sync') {
        progress.skipped.push({ alias: name, reason: ADDRESS_CHANGED })
        continue
      }
      const host = hosts.find((row) => matchesDevice(row, alias))
      if (!host) {
        progress.skipped.push({ alias: name, reason: IMPORTED })
        continue
      }
      const result = await updateImportedHost({ store, host, alias, osUser: user })
      if (result.changed) progress.updated.push({ alias: name, id: result.id })
      else progress.skipped.push({ alias: name, reason: 'unchanged' })
      continue
    }
    if (alias.status === IMPORTABLE || alias.status === DUPLICATE) {
      const saved = await createImportedHost({ store, alias, osUser: user })
      progress.added.push({ alias: name, id: saved.id })
      continue
    }
    progress.skipped.push({ alias: name, reason: String(alias.status || 'skipped') })
  }
  return { ok: true, ...progress }
}

/** Serve POST /ssh-remote/ssh-config/apply. */
export async function handleSshConfigApply({ store, homeDir, osUser, log } = {}, req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
  let body = {}
  try {
    body = await readBody(req)
  } catch (error) {
    return sendRedactedError(res, 400, error, store)
  }
  try {
    const result = await applySshConfig({ store, homeDir, osUser, body })
    return sendJson(res, 200, result)
  } catch (error) {
    if (error?.code === 'config-parse-failed') {
      return sendRedactedError(res, 400, codedError('config-parse-failed', String(error.message || error)), store)
    }
    // A store write failure is the path-bearing case here: `lib/store.js` keeps
    // the raw fs message in its own error (`state.json 不可用…: EPERM … 'C:\…'`),
    // so this line must redact before either the log or the body reads it.
    log?.('warn', redactText(`[ssh] ssh config apply failed: ${error?.message || error}`, store))
    return sendRedactedError(res, 400, codedError('config-write-failed', String(error?.message || error)), store)
  }
}

/**
 * Register the routes. The POST route is always registered; GET is owned by
 * hosts-extra (historical path) unless `includeRead` asks for standalone use.
 */
export function registerSshConfigRoutes({ route, store, log, homeDir, osUser, includeRead = false } = {}) {
  const deps = { store, log, homeDir, osUser }
  if (includeRead) route('/ssh-remote/ssh-config', (req, res) => handleSshConfigRead(deps, req, res))
  route('/ssh-remote/ssh-config/apply', (req, res) => handleSshConfigApply(deps, req, res))
}