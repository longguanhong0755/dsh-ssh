// Lexical checks shared by real-host e2e harnesses. These checks are not a
// sandbox: symlinks, shell expansion, subprocesses and unrecognized commands
// can escape the apparent path. They do not establish directory ownership or
// authorize deletion. --allow-remote-write bypasses even these checks.
//
// This module is imported by `scripts/e2e-live.mjs`, `e2e-bridge.mjs` and
// `e2e-lock.mjs` and is covered by `test/0.5.0-release-safety.test.mjs`.

import { posix } from 'node:path'

export const REMOTE_TMP = '/tmp'
export const UNSAFE_PATH_CODE = 'e2e-unsafe-remote-path'
export const INVALID_PATH_CODE = 'e2e-invalid-remote-path'

const VALID_PATH = /^[A-Za-z0-9._/-]+$/u
const SERVICE_MUTATION = [
  /(?:^|[\s;&|])(?:sudo\s+)?systemctl(?:\s|$)/u,
  /(?:^|[\s;&|])(?:sudo\s+)?crontab(?:\s|$)/u
]
const MUTATING_COMMAND = /(?:^|[\s;&|])(?:sudo\s+)?(?:mkdir|mkdirs|rmdir|rm|mv|cp|chmod|chown|touch|tee|ln|install|dd|truncate|rsync|scp)\b/u
const PATH_TOKEN = /(?:^|[\s"'=;(|&<>])((?:\/|~\/|\$HOME\/|\$\{HOME\}\/)[^\s"'`;|&<>)]*)/gu
const CD_TOKEN = /(?:^|[\s;&|])cd\s+((?:\/|~\/|\$HOME\/|\$\{HOME\}\/)[^\s"'`;|&<>)]*)/gu
const REDIRECT_TOKEN = /(?:>>?|&>)\s*["']?((?:\/|~\/|\$HOME\/|\$\{HOME\}\/)[^\s"'`;|&<>)]*)/gu
const SAFE_ABSOLUTE = [
  /^\/tmp(?:\/|$)/u,
  /^\/dev\/(?:null|stdin|stdout|stderr)$/u,
  /^\/bin\/sh$/u
]

function fail(message, code, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

export function parseArgs(argv = process.argv.slice(2)) {
  const args = new Map()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const next = argv[index + 1]
    if (next && !next.startsWith('--')) {
      args.set(arg.slice(2), next)
      index += 1
    } else {
      args.set(arg.slice(2), true)
    }
  }
  return args
}

export function stringArg(args, name, fallback = '') {
  const value = args.get(name)
  return typeof value === 'string' && value ? value : fallback
}

export function joinRemotePath(...parts) {
  return posix.join(...parts)
}

/** `/tmp`, `/tmp/x` and nothing that escapes it with `..`. */
export function isUnderTmp(value) {
  const path = String(value || '')
  if (!path.startsWith('/')) return false
  if (path.split('/').includes('..')) return false
  if (path === REMOTE_TMP) return true
  return path.startsWith(`${REMOTE_TMP}/`)
}

export function validateRemotePath(label, value) {
  const path = String(value || '').trim()
  if (!path) throw fail(`${label}: remote path is empty`, INVALID_PATH_CODE, { label, path })
  if (!path.startsWith('/')) throw fail(`${label}: remote path must be absolute: ${path}`, INVALID_PATH_CODE, { label, path })
  if (path.split('/').includes('..')) throw fail(`${label}: remote path must not contain "..": ${path}`, INVALID_PATH_CODE, { label, path })
  if (!VALID_PATH.test(path)) throw fail(`${label}: remote path contains characters the harness will not shell-quote: ${path}`, INVALID_PATH_CODE, { label, path })
  return path
}

export function normalizeRemoteEntries(entries) {
  return (entries || []).map((entry) => {
    if (typeof entry === 'string') return { label: 'remote path', path: entry }
    return { label: String(entry?.label || 'remote path'), path: String(entry?.path || '') }
  })
}

/**
 * Refuse to run unless every declared remote path is under `/tmp`.
 *
 * @param {Array<string|{label: string, path: string}>} entries
 * @param {{allowRemoteWrite?: boolean, log?: Function}} options
 * @returns {{ok: boolean, violations: object[]}}
 */
export function assertSafeRemotePaths(entries, { allowRemoteWrite = false, log = console.log } = {}) {
  const violations = []
  for (const entry of normalizeRemoteEntries(entries)) {
    let path = entry.path
    try {
      path = validateRemotePath(entry.label, entry.path)
    } catch (error) {
      violations.push({ label: entry.label, path: entry.path, message: error.message })
      continue
    }
    if (!isUnderTmp(path)) {
      violations.push({
        label: entry.label,
        path,
        message: `${entry.label}: ${path} is outside ${REMOTE_TMP}`
      })
    }
  }
  if (!violations.length) return { ok: true, violations }
  const detail = violations.map((item) => `  - ${item.message}`).join('\n')
  if (!allowRemoteWrite) {
    throw fail(
      `refusing to run: ${violations.length} remote path(s) are outside ${REMOTE_TMP}:\n${detail}\n` +
      `Pass --allow-remote-write only when the host may be modified outside ${REMOTE_TMP}.`,
      UNSAFE_PATH_CODE,
      { violations }
    )
  }
  log(`[e2e:safety] WARNING --allow-remote-write: ${violations.length} path(s) outside ${REMOTE_TMP}:\n${detail}`)
  return { ok: false, violations }
}

/**
 * Heuristically inspect known command and path patterns. This does not prove
 * that a command is read-only or confined to `/tmp`, and cannot resolve remote
 * symlinks or inspect subprocesses. Service-manager patterns are flagged.
 */
export function inspectRemoteCommand(command) {
  const text = String(command || '')
  const problems = []
  for (const pattern of SERVICE_MUTATION) {
    if (pattern.test(text)) problems.push('service-manager/crontab mutation is not allowed in an e2e harness')
  }
  const mutating = MUTATING_COMMAND.test(text)
  const scans = [CD_TOKEN, REDIRECT_TOKEN]
  if (mutating) scans.push(PATH_TOKEN)
  for (const pattern of scans) {
    pattern.lastIndex = 0
    let match = pattern.exec(text)
    while (match) {
      const token = match[1].replace(/[),.]+$/u, '')
      // `--prefix=/tmp/x` is caught by the `=` branch; a URL's `//` is not.
      if (!SAFE_ABSOLUTE.some((allowed) => allowed.test(token))) {
        problems.push(`command writes outside ${REMOTE_TMP}: ${token}`)
      }
      match = pattern.exec(text)
    }
  }
  return { ok: problems.length === 0, problems, mutating }
}

const DRY_RUN_RESULT = Object.freeze({ stdout: '', stderr: '', code: 0, dryRun: true })

/**
 * Wrap selected TargetPool methods with lexical checks. This is a diagnostic
 * filter, not isolation: unrecognized commands, other methods, subprocesses,
 * shell expansion and symlinks can bypass it.
 *
 * In `dryRun` mode the wrappers record the operations and return a stub
 * instead of calling the real pool, so a plan can be printed without opening a
 * connection.
 */
export function guardRemotePool(pool, {
  allowRemoteWrite = false,
  dryRun = false,
  log = console.log,
  label = 'e2e'
} = {}) {
  if (!pool) throw new Error('guardRemotePool: pool is required')
  if (pool.__e2eSafeGuard) return pool.__e2eSafeGuard
  const originals = new Map()
  const guard = {
    label,
    dryRun,
    allowRemoteWrite,
    violations: [],
    commands: [],
    writes: [],
    dispose() {
      for (const [name, original] of originals) {
        if (typeof original === 'function') pool[name] = original
        else delete pool[name]
      }
      delete pool.__e2eSafeGuard
    },
    assertCommand(command) {
      const inspected = inspectRemoteCommand(command)
      if (inspected.ok) return
      const message = inspected.problems.join('; ')
      guard.violations.push({ kind: 'command', command: String(command || ''), message })
      if (!allowRemoteWrite) {
        throw fail(`${label}: blocked remote command (${message})`, UNSAFE_PATH_CODE, { command: String(command || '') })
      }
      log(`[e2e:safety] WARNING --allow-remote-write: ${message}\n  ${String(command || '').slice(0, 300)}`)
    },
    assertPath(kind, remotePath) {
      const path = String(remotePath || '')
      try {
        validateRemotePath(kind, path)
      } catch (error) {
        guard.violations.push({ kind, path, message: error.message })
        if (!allowRemoteWrite) throw error
        log(`[e2e:safety] WARNING --allow-remote-write: ${error.message}`)
        return
      }
      if (!isUnderTmp(path)) {
        const message = `${kind}: ${path} is outside ${REMOTE_TMP}`
        guard.violations.push({ kind, path, message })
        if (!allowRemoteWrite) {
          throw fail(`${label}: blocked remote write (${message})`, UNSAFE_PATH_CODE, { kind, path })
        }
        log(`[e2e:safety] WARNING --allow-remote-write: ${message}`)
      }
    }
  }
  const replace = (name, wrap) => {
    if (typeof pool[name] !== 'function') return
    const original = pool[name].bind(pool)
    originals.set(name, pool[name])
    pool[name] = wrap(original)
  }
  replace('exec', (original) => async (host, command, options) => {
    guard.commands.push({ kind: 'exec', command: String(command || '') })
    guard.assertCommand(command)
    return dryRun ? { ...DRY_RUN_RESULT } : original(host, command, options)
  })
  replace('run', (original) => async (host, command, options) => {
    guard.commands.push({ kind: 'run', command: String(command || '') })
    guard.assertCommand(command)
    return dryRun ? { ...DRY_RUN_RESULT } : original(host, command, options)
  })
  replace('execStream', (original) => async (host, command, options) => {
    guard.commands.push({ kind: 'execStream', command: String(command || '') })
    guard.assertCommand(command)
    return dryRun ? { ...DRY_RUN_RESULT } : original(host, command, options)
  })
  replace('writeFile', (original) => async (host, remotePath, content, mode) => {
    guard.writes.push({ kind: 'writeFile', path: String(remotePath || '') })
    guard.assertPath('writeFile', remotePath)
    return dryRun ? undefined : original(host, remotePath, content, mode)
  })
  replace('upload', (original) => async (host, localPath, remotePath, options) => {
    guard.writes.push({ kind: 'upload', path: String(remotePath || ''), localPath: String(localPath || '') })
    guard.assertPath('upload', remotePath)
    return dryRun ? undefined : original(host, localPath, remotePath, options)
  })
  pool.__e2eSafeGuard = guard
  return guard
}

/** Print a dry-run plan without connecting to any host. */
export function printDryRun({ script, root, runtimeRoot = '', paths = [], commands = [], note = '' }) {
  const lines = [`[dry-run] ${script}`, `remote root: ${root}`]
  if (runtimeRoot && runtimeRoot !== root) lines.push(`remote runtime root: ${runtimeRoot}`)
  lines.push('guarded remote paths:')
  for (const entry of normalizeRemoteEntries(paths)) lines.push(`  - ${entry.label}: ${entry.path}`)
  lines.push('planned remote commands:')
  for (const command of commands) lines.push(`  ${command}`)
  if (note) lines.push(`note: ${note}`)
  lines.push('no remote connection was opened; exit 0')
  console.log(lines.join('\n'))
}

/** The default validated root for a harness: `/tmp/<prefix>-<stamp>`. */
export function defaultRemoteRoot(stamp, prefix) {
  return `${REMOTE_TMP}/${prefix}-${stamp}`
}