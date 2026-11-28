// Safety shell for the real-host testing profile.
//
// This module is the direct answer to the 2026-11-27 incident in which an
// "is it writable?" probe ran `exec 7>/etc/passwd` on a live host and truncated
// the file. Real-host runs now need four independent things before a socket is
// opened, and one of them (the negative system-path list) can never be waived:
//
//   1. a host whitelist file (`analysis/live-host.json`, gitignored, fail-closed);
//   2. the process switch `DSH_ALLOW_REALHOST=1`;
//   3. a local identity that is not the real `~/.dsh` and lives under a temp dir;
//   4. a target whose host and port match the whitelist byte-for-byte.
//
// On top of that, every command and file path that would reach the remote side
// passes a static blacklist/inspection first, and every run writes an audit
// `plan.json` before connecting and a `result.json` afterwards.
//
// SCOPE / honest limits -- read before trusting this file:
//
//   * This is static, lexical analysis, not a sandbox. It cannot resolve remote
//     symlinks or `realpath()` on the far side; see `checkRemoteWrite`'s optional
//     `realpath` hook and docs/realhost-testing.md "what this cannot guarantee".
//   * It does not stop the operator from typing commands into a shell by hand.
//   * It cannot see a rootkit that is already on the host.
//   * Anything it does not recognise as a write is allowed; the blacklist is a
//     floor, not a proof. See docs/realhost-testing.md for the bypass list.
//
// Nothing here opens a connection or touches the network. The audit writers do
// local file I/O only.

import { existsSync as fsExistsSync, readFileSync as fsReadFileSync } from 'node:fs'
import { mkdir, writeFile as writeTextFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join, posix, resolve, sep } from 'node:path'

export const HOST_FILE_RELATIVE = 'analysis/live-host.json'
export const SWITCH_NAME = 'DSH_ALLOW_REALHOST'
export const DEFAULT_PORT = 22

// The last gate. These paths are refused even if a whitelist lists them in
// `allowedRoots` and even when `--allow-remote-write` is on. Keep this list the
// same shape as the task book; `/var/lib/**` covers docker/containers, and bare
// `/` is handled separately in checkRemoteWrite.
export const SYSTEM_WRITE_ROOTS = Object.freeze([
  '/etc',
  '/boot',
  '/var/lib',
  '/usr',
  '/lib',
  '/lib64',
  '/sbin',
  '/bin'
])

// Redirect targets that are not files. Writing here is not a host mutation.
export const SAFE_WRITE_SINKS = Object.freeze([
  '/dev/null',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/stdin',
  '/dev/tty'
])

// Commands that mutate the filesystem; their operands are write targets.
const WRITE_ALL_OPERANDS = new Set([
  'mkdir', 'touch', 'rm', 'rmdir', 'unlink', 'truncate', 'tee', 'shred'
])
// Commands whose *last* operand is a destination and earlier operands are reads.
const WRITE_LAST_OPERAND = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'scp'])
// chmod/chown/chgrp: skip the mode/owner argument, the rest are targets.
const WRITE_AFTER_FIRST = new Set(['chmod', 'chown', 'chgrp'])

// Always refused, whatever their arguments.
const BLOCKED_COMMANDS = new Set([
  'mkfs', 'mkswap', 'wipefs', 'fdisk', 'sfdisk', 'parted',
  'useradd', 'usermod', 'userdel', 'groupadd', 'groupmod', 'groupdel',
  'passwd', 'chpasswd', 'visudo',
  'shutdown', 'reboot', 'halt', 'poweroff', 'init'
])
const SYSTEMCTL_ALLOWED = new Set(['status', 'get-properties'])

// Commands that are transparent prefixes for the next real command word.
const PREFIX_WORDS = new Set(['sudo', 'env', 'command', 'nohup', 'setsid', 'time', 'exec', 'builtin'])

// Redirection: optional fd/&-prefix, operator, target. `<>` opens read-write
// (no O_TRUNC) but still needs write permission, so it is treated as a write --
// conservative on purpose. `<` alone is a read and is not matched.
const REDIRECT_RE = /(?:&|\d+)?(>>|>\||<>|>)\s*("[^"]*"|'[^']*'|[^\s;&|<>()]+)/gu

export const LIVE_ERROR = Object.freeze({
  whitelistMissing: 'realhost-whitelist-missing',
  whitelistInvalid: 'realhost-invalid-whitelist',
  switchOff: 'realhost-switch-off',
  hostMismatch: 'realhost-host-mismatch',
  identityNotIsolated: 'realhost-identity-not-isolated',
  dangerousCommand: 'realhost-dangerous-command',
  writeDisabled: 'realhost-write-disabled'
})

function fail(message, code, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

/* --------------------------------------------------------------- whitelist */

/** Resolve the default live-host file under a repo root. */
export function defaultLiveHostPath(repoRoot) {
  return join(String(repoRoot || '.'), HOST_FILE_RELATIVE)
}

/**
 * Read and validate the whitelist file. Missing file is a hard, permanent
 * refusal: live mode stays off until the operator supplies a one-off server.
 */
export function readHostWhitelist(filePath, {
  existsSync = fsExistsSync,
  readFileSync = fsReadFileSync
} = {}) {
  const path = String(filePath || '')
  if (!path) throw fail('no real-host whitelist path was given', LIVE_ERROR.whitelistMissing, { path })
  if (!existsSync(path)) {
    throw fail(
      `real-host mode is disabled: ${path} does not exist. ` +
      `Provide a one-off test server and write {host,port,user,identityFile,allowedRoots,note} into it; ` +
      'without that file real-host mode stays refused.',
      LIVE_ERROR.whitelistMissing,
      { path }
    )
  }
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw fail(`cannot read real-host whitelist ${path}: ${error.message}`, LIVE_ERROR.whitelistMissing, { path })
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw fail(`${path} is not valid JSON: ${error.message}`, LIVE_ERROR.whitelistInvalid, { path })
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw fail(`${path} must contain a JSON object`, LIVE_ERROR.whitelistInvalid, { path })
  }
  if (typeof data.host !== 'string' || !data.host.trim()) {
    throw fail(`${path}: "host" must be a non-empty string`, LIVE_ERROR.whitelistInvalid, { path })
  }
  if (/[*?[\]]/u.test(data.host)) {
    throw fail(`${path}: "host" must be an exact host, not a wildcard: ${data.host}`, LIVE_ERROR.whitelistInvalid, { path })
  }
  const port = data.port == null ? DEFAULT_PORT : Number(data.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw fail(`${path}: "port" must be an integer from 1 to 65535`, LIVE_ERROR.whitelistInvalid, { path })
  }
  if (data.allowedRoots != null && !Array.isArray(data.allowedRoots)) {
    throw fail(`${path}: "allowedRoots" must be an array when present`, LIVE_ERROR.whitelistInvalid, { path })
  }
  const allowedRoots = []
  for (const root of data.allowedRoots || []) {
    if (typeof root !== 'string' || !root.startsWith('/') || root.split('/').includes('..')) {
      throw fail(`${path}: every allowedRoots entry must be an absolute path without "..": ${JSON.stringify(root)}`, LIVE_ERROR.whitelistInvalid, { path })
    }
    allowedRoots.push(posix.normalize(root))
  }
  const user = typeof data.user === 'string' ? data.user : ''
  if (user && !/^[A-Za-z0-9._-]+$/u.test(user)) {
    throw fail(`${path}: "user" has characters that are not safe for a home path: ${user}`, LIVE_ERROR.whitelistInvalid, { path })
  }
  const remoteHome = typeof data.remoteHome === 'string' && data.remoteHome.startsWith('/')
    ? posix.normalize(data.remoteHome)
    : ''
  return {
    path,
    host: data.host,
    port,
    user,
    identityFile: typeof data.identityFile === 'string' ? data.identityFile : '',
    allowedRoots,
    remoteHome,
    note: typeof data.note === 'string' ? data.note : ''
  }
}

/** `<remoteHome>` derived from the whitelist, falling back to `/home/<user>` or `/root`. */
export function deriveRemoteHome(whitelist) {
  if (whitelist?.remoteHome) return whitelist.remoteHome
  const user = String(whitelist?.user || '')
  if (user && user !== 'root') return `/home/${user}`
  return '/root'
}

/**
 * Hard write roots for one run: the whitelist's own roots plus the two defaults
 * from the task book (`<remoteHome>/dsh-ssh-e2e` and `/tmp/<tag>`).
 */
export function resolveAllowedRoots(whitelist, { tag } = {}) {
  const roots = new Set()
  for (const root of whitelist?.allowedRoots || []) roots.add(posix.normalize(root))
  roots.add(posix.join(deriveRemoteHome(whitelist), 'dsh-ssh-e2e'))
  const cleanTag = String(tag || '').replace(/[^A-Za-z0-9._-]/gu, '-')
  if (cleanTag) roots.add(posix.join('/tmp', cleanTag))
  return [...roots]
}

/* ---------------------------------------------------------------- identity */

/** A best-effort real (OS) home, used as the anchor for the isolation check. */
export function resolveRealHome(env = process.env, platform = process.platform) {
  if (env.DSH_REAL_HOME) return env.DSH_REAL_HOME
  if (platform === 'win32') {
    if (env.HOMEDRIVE && env.HOMEPATH) return `${env.HOMEDRIVE}${env.HOMEPATH}`
    return ''
  }
  try {
    return os.userInfo().homedir
  } catch {
    return ''
  }
}

function samePath(a, b, platform = process.platform) {
  if (platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

/**
 * Assert the local process is not using the real DSH home. `DSH_HOME` must be
 * set, exist and live under a temp directory, and `HOME`/`USERPROFILE`/
 * `os.homedir()` must not point back at the real home. `realHome` is required
 * because there is no trustworthy way to recover it once the environment has
 * been scrubbed (see docs/realhost-testing.md).
 */
export function assertLocalIdentityIsolated({
  env = process.env,
  realHome,
  homedir = () => os.homedir(),
  existsSync = fsExistsSync,
  tmpRoot = os.tmpdir(),
  allowedTempRoots,
  platform = process.platform
} = {}) {
  const real = String(realHome || '')
  if (!real) {
    throw fail(
      'cannot verify local isolation: the real home directory is unknown. ' +
      'Set DSH_REAL_HOME to the real home (or pass realHome) before enabling real-host mode.',
      LIVE_ERROR.identityNotIsolated,
      { problems: ['real home unknown'] }
    )
  }
  const realResolved = resolve(real)
  const problems = []
  const dshHome = env.DSH_HOME
  const tempRoots = (allowedTempRoots && allowedTempRoots.length ? allowedTempRoots : [tmpRoot]).map((item) => resolve(item))
  const underTemp = (candidate) => tempRoots.some((root) => samePath(candidate, root, platform) || candidate.toLowerCase().startsWith(`${root}${sep}`.toLowerCase()))

  if (!dshHome) {
    problems.push('DSH_HOME is not set')
  } else {
    const resolved = resolve(String(dshHome))
    if (samePath(resolved, resolve(join(real, '.dsh')), platform)) {
      problems.push(`DSH_HOME points at the real ~/.dsh: ${resolved}`)
    }
    if (samePath(resolved, realResolved, platform)) {
      problems.push(`DSH_HOME points at the real home: ${resolved}`)
    }
    if (!underTemp(resolved)) {
      problems.push(`DSH_HOME must live under a temporary directory (${tempRoots.join(', ')}): ${resolved}`)
    }
    let exists = false
    try {
      exists = Boolean(existsSync(resolved))
    } catch {
      exists = false
    }
    if (!exists) problems.push(`DSH_HOME must exist: ${resolved}`)
  }
  for (const [name, value] of [['HOME', env.HOME], ['USERPROFILE', env.USERPROFILE]]) {
    if (value && samePath(resolve(String(value)), realResolved, platform)) {
      problems.push(`${name} still points at the real home: ${value}`)
    }
  }
  let ambient = ''
  try {
    ambient = String(homedir() || '')
  } catch {
    ambient = ''
  }
  if (ambient && samePath(resolve(ambient), realResolved, platform)) {
    problems.push(`os.homedir() still points at the real home: ${ambient}`)
  }
  if (problems.length) {
    throw fail(`local identity is not isolated: ${problems.join('; ')}`, LIVE_ERROR.identityNotIsolated, { problems })
  }
  return { ok: true, dshHome: resolve(String(dshHome)), realHome: realResolved }
}

/* ------------------------------------------------------------------ target */

/** Exact, case-sensitive host and port match. No DNS, no IP aliases, no wildcards. */
export function assertTargetAllowed(whitelist, { host, port } = {}) {
  const wantHost = String(whitelist?.host ?? '')
  const wantPort = whitelist?.port == null ? DEFAULT_PORT : Number(whitelist.port)
  const gotHost = String(host ?? '')
  const gotPort = port == null ? DEFAULT_PORT : Number(port)
  const problems = []
  if (!wantHost) problems.push('whitelist host is empty')
  if (gotHost !== wantHost) {
    problems.push(
      `host mismatch: target ${JSON.stringify(gotHost)} is not the whitelisted ${JSON.stringify(wantHost)} ` +
      '(exact and case-sensitive; no DNS resolution, IP aliases or wildcards)'
    )
  }
  if (gotPort !== wantPort) problems.push(`port mismatch: target ${gotPort} is not the whitelisted ${wantPort}`)
  if (problems.length) {
    throw fail(`target is not the whitelisted host: ${problems.join('; ')}`, LIVE_ERROR.hostMismatch, {
      problems,
      host: gotHost,
      port: gotPort
    })
  }
  return { host: wantHost, port: wantPort }
}

/** File + switch + identity. Run this before reading any host record. */
export function assertRealhostPrerequisites({
  whitelistPath,
  env = process.env,
  realHome,
  tag,
  ...rest
} = {}) {
  const whitelist = readHostWhitelist(whitelistPath, rest)
  if (String(env[SWITCH_NAME] ?? '') !== '1') {
    throw fail(
      `real-host execution is disabled: set ${SWITCH_NAME}=1 in addition to the whitelist file (${whitelist.path})`,
      LIVE_ERROR.switchOff,
      { path: whitelist.path }
    )
  }
  const identity = assertLocalIdentityIsolated({ env, realHome, ...rest })
  const effectiveTag = tag || createRunTag()
  const remoteHome = deriveRemoteHome(whitelist)
  const allowedRoots = resolveAllowedRoots(whitelist, { tag: effectiveTag })
  return { whitelist, identity, tag: effectiveTag, remoteHome, allowedRoots }
}

/** Full orchestration: prerequisites plus the exact target check. */
export function assertRealhostAllowed({ host, port, ...options } = {}) {
  const prerequisites = assertRealhostPrerequisites(options)
  const target = assertTargetAllowed(prerequisites.whitelist, { host, port })
  return { ...prerequisites, target }
}

/* --------------------------------------------------------------- commands */

/** Split a shell line into simple commands at `;`, `&&`, `||`, `|` and `&`. */
export function splitSimpleCommands(command) {
  const text = String(command ?? '')
  const segments = []
  let current = ''
  let quote = null
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      current += char
      if (char === quote && text[index - 1] !== '\\') quote = null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === ';' || char === '\n') {
      segments.push(current)
      current = ''
      continue
    }
    if (char === '&') {
      if (text[index + 1] === '&') { segments.push(current); current = ''; index += 1; continue }
      if (text[index + 1] === '>') { current += char; continue } // &> operator
      if (text[index - 1] === '>') { current += char; continue } // >&2 dup
      segments.push(current); current = ''
      continue
    }
    if (char === '|') {
      if (text[index + 1] === '|') { segments.push(current); current = ''; index += 1; continue }
      segments.push(current); current = ''
      continue
    }
    current += char
  }
  segments.push(current)
  return segments.map((segment) => segment.trim()).filter(Boolean)
}

/** Split one simple command into quote-stripped words. */
export function splitWords(segment) {
  const text = String(segment ?? '')
  const words = []
  let current = ''
  let started = false
  let quote = null
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === quote) { quote = null; continue }
      current += char
      continue
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue }
    if (/\s/u.test(char)) {
      if (started) { words.push(current); current = ''; started = false }
      continue
    }
    current += char
    started = true
  }
  if (started) words.push(current)
  return words
}

function isUnder(candidate, root) {
  const base = String(root || '').replace(/\/+$/u, '') || '/'
  if (base === '/') return candidate === '/' || candidate.startsWith('/')
  return candidate === base || candidate.startsWith(`${base}/`)
}

/**
 * Classify one write target. Returns null when it is allowed, otherwise a
 * `{ kind, message }` problem. The system-path check runs on the (optionally
 * realpath-resolved) value *before* the allowed-roots check, which is what makes
 * the blacklist non-waivable: even a whitelisted `/etc` root cannot pass.
 */
export function checkRemoteWrite(target, { allowedRoots = [], realpath } = {}) {
  const raw = String(target ?? '')
  if (!raw) return { kind: 'empty', message: 'write target is empty' }
  if (SAFE_WRITE_SINKS.includes(raw)) return null
  if (/^&\d+$/u.test(raw)) return null
  if (/\s/u.test(raw)) return { kind: 'unsafe-token', message: `write target contains whitespace: ${raw}` }
  if (!raw.startsWith('/')) return { kind: 'relative', message: `write target must be absolute: ${raw}` }
  if (raw.split('/').includes('..')) return { kind: 'traversal', message: `write target must not contain "..": ${raw}` }
  const normalized = posix.normalize(raw)
  let resolved = normalized
  if (typeof realpath === 'function') {
    let mapped
    try {
      mapped = realpath(normalized)
    } catch (error) {
      return { kind: 'realpath-failed', message: `cannot resolve realpath of ${normalized}: ${error?.message || error}` }
    }
    resolved = posix.normalize(String(mapped ?? ''))
    if (!resolved.startsWith('/')) return { kind: 'realpath-relative', message: `realpath of ${normalized} is not absolute: ${resolved}` }
  }
  if (resolved === '/') {
    return { kind: 'system-path', message: 'write to "/" itself is never allowed' }
  }
  for (const root of SYSTEM_WRITE_ROOTS) {
    if (isUnder(resolved, root)) {
      return { kind: 'system-path', message: `write to a system path is never allowed (not even with --allow-remote-write): ${resolved}` }
    }
  }
  if (!allowedRoots.some((root) => isUnder(resolved, posix.normalize(String(root))))) {
    return { kind: 'outside-allowed-roots', message: `write outside the whitelisted roots: ${resolved}` }
  }
  return null
}

function inspectRedirections(segment, allowedRoots, realpath, sink) {
  REDIRECT_RE.lastIndex = 0
  let match = REDIRECT_RE.exec(segment)
  while (match) {
    const target = match[2]
    const problem = checkRemoteWrite(target, { allowedRoots, realpath })
    if (problem) sink.problems.push({ ...problem, command: segment, target })
    else if (target.startsWith('/') && !SAFE_WRITE_SINKS.includes(target)) sink.writes.push(posix.normalize(target))
    if (target) sink.mutating = true
    match = REDIRECT_RE.exec(segment)
  }
}

function checkOperands(name, args, allowedRoots, realpath, sink) {
  const operands = []
  let afterDoubleDash = false
  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue }
    if (!afterDoubleDash && arg.startsWith('-')) continue
    operands.push(arg)
  }
  let targets = []
  if (WRITE_LAST_OPERAND.has(name)) {
    if (operands.length) targets = [operands[operands.length - 1]]
  } else if (WRITE_AFTER_FIRST.has(name)) {
    targets = operands.slice(1)
  } else {
    targets = operands
  }
  for (const target of targets) {
    sink.mutating = true
    const problem = checkRemoteWrite(target, { allowedRoots, realpath })
    if (problem) sink.problems.push({ ...problem, target })
    else if (target.startsWith('/')) sink.writes.push(posix.normalize(target))
  }
}

/**
 * Inspect one command string. Structural only: it does not care whether writes
 * are switched on (that is `assertLiveCommand`). Reports system-path writes,
 * dangerous commands, relative/unverifiable targets and writes outside roots.
 */
export function inspectLiveCommand(command, { allowedRoots = [], realpath } = {}) {
  const sink = { problems: [], writes: [], mutating: false }
  for (const segment of splitSimpleCommands(command)) {
    inspectRedirections(segment, allowedRoots, realpath, sink)
    const words = splitWords(segment)
    let index = 0
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index])) index += 1
    while (index < words.length && PREFIX_WORDS.has(words[index])) index += 1
    if (index >= words.length) continue
    const name = posix.basename(words[index])
    const args = words.slice(index + 1)
    if (BLOCKED_COMMANDS.has(name) || /^mkfs(?:\.|$)/u.test(name)) {
      sink.mutating = true
      sink.problems.push({ kind: 'dangerous-command', message: `command is never allowed: ${name}`, command: segment })
      continue
    }
    if (name === 'systemctl') {
      const sub = args.find((arg) => !arg.startsWith('-'))
      if (!sub || !SYSTEMCTL_ALLOWED.has(sub)) {
        sink.mutating = true
        sink.problems.push({
          kind: 'dangerous-command',
          message: `systemctl is only allowed with ${[...SYSTEMCTL_ALLOWED].join('/')}; got ${sub || '(none)'}`,
          command: segment
        })
      }
      continue
    }
    if (name === 'dd') {
      for (const arg of args) {
        if (!arg.startsWith('of=')) continue
        const target = arg.slice(3)
        sink.mutating = true
        const problem = checkRemoteWrite(target, { allowedRoots, realpath })
        if (problem) sink.problems.push({ ...problem, target, command: segment })
        else if (target.startsWith('/')) sink.writes.push(posix.normalize(target))
      }
      continue
    }
    if (name === 'sed') {
      if (!args.some((arg) => arg === '-i' || arg.startsWith('-i') || arg === '--in-place' || arg.startsWith('--in-place'))) continue
      checkOperands(name, args.filter((arg) => !arg.startsWith('-i') && !arg.startsWith('--in-place')), allowedRoots, realpath, sink)
      continue
    }
    if (WRITE_ALL_OPERANDS.has(name) || WRITE_LAST_OPERAND.has(name) || WRITE_AFTER_FIRST.has(name)) {
      checkOperands(name, args, allowedRoots, realpath, sink)
    }
  }
  return {
    ok: sink.problems.length === 0,
    problems: sink.problems,
    writes: [...new Set(sink.writes)],
    mutating: sink.mutating
  }
}

/**
 * Throwing wrapper. System-path / dangerous-command / outside-root problems are
 * refused unconditionally. A structural-OK write is refused unless
 * `allowRemoteWrite` is true (live runs are read-only by default).
 */
export function assertLiveCommand(command, {
  allowedRoots = [],
  allowRemoteWrite = false,
  realpath,
  label = 'realhost'
} = {}) {
  const inspected = inspectLiveCommand(command, { allowedRoots, realpath })
  if (!inspected.ok) {
    const message = inspected.problems.map((problem) => problem.message).join('; ')
    throw fail(`${label}: blocked remote command (${message})`, LIVE_ERROR.dangerousCommand, {
      command: String(command ?? ''),
      problems: inspected.problems
    })
  }
  if (inspected.writes.length && !allowRemoteWrite) {
    throw fail(
      `${label}: remote writes are disabled; pass --allow-remote-write to write inside the whitelisted roots: ` +
      inspected.writes.join(', '),
      LIVE_ERROR.writeDisabled,
      { command: String(command ?? ''), writes: inspected.writes }
    )
  }
  return { writes: inspected.writes, mutating: inspected.mutating }
}

/** Throwing wrapper for a single file path (SFTP write/upload). */
export function assertRemoteWritePath(target, {
  allowedRoots = [],
  allowRemoteWrite = false,
  realpath,
  label = 'realhost'
} = {}) {
  const problem = checkRemoteWrite(target, { allowedRoots, realpath })
  if (problem) {
    throw fail(`${label}: blocked remote write (${problem.message})`, LIVE_ERROR.dangerousCommand, { path: String(target ?? '') })
  }
  if (!allowRemoteWrite) {
    throw fail(`${label}: remote writes are disabled; pass --allow-remote-write`, LIVE_ERROR.writeDisabled, { path: String(target ?? '') })
  }
  return posix.normalize(String(target))
}

/* ------------------------------------------------------------------- audit */

const RUN_TAG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u

export function assertRunTag(tag) {
  const value = String(tag ?? '')
  if (!RUN_TAG_RE.test(value)) throw fail(`invalid run tag (must match ${RUN_TAG_RE}): ${value || '(empty)'}`, LIVE_ERROR.whitelistInvalid, { tag: value })
  return value
}

export function createRunTag(prefix = 'dsh-ssh-live', now = new Date()) {
  const stamp = new Date(now).toISOString().replace(/[:.]/gu, '-').replace('T', '-').slice(0, 19)
  const random = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  const cleanPrefix = String(prefix || 'dsh-ssh-live').toLowerCase().replace(/[^a-z0-9-]/gu, '-')
  return `${cleanPrefix}-${stamp.toLowerCase()}-${random}`
}

export function liveRunsRoot(repoRoot, override = '') {
  return override ? resolve(String(override)) : join(String(repoRoot || '.'), 'analysis', 'live-runs')
}

/** Write plan.json BEFORE any connection. Returns `{dir, path, plan}`. */
export async function writeLivePlan({
  runsRoot,
  tag,
  host = '',
  port = DEFAULT_PORT,
  user = '',
  commands = [],
  allowedRoots = [],
  note = '',
  now = new Date()
} = {}) {
  const safeTag = assertRunTag(tag)
  if (!runsRoot) throw new Error('writeLivePlan: runsRoot is required')
  const dir = join(String(runsRoot), safeTag)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const plan = {
    kind: 'dsh-ssh-realhost-plan',
    tag: safeTag,
    host: String(host ?? ''),
    port: Number(port) || DEFAULT_PORT,
    user: String(user ?? ''),
    at: new Date(now).toISOString(),
    allowedRoots: allowedRoots.map(String),
    commands: commands.map(String),
    note: String(note ?? '')
  }
  const path = join(dir, 'plan.json')
  await writeTextFile(path, `${JSON.stringify(plan, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return { dir, path, plan }
}

/** Write result.json AFTER the run, success or failure. */
export async function writeLiveResult({
  runsRoot,
  tag,
  host = '',
  port = DEFAULT_PORT,
  startedAt,
  elapsedMs = 0,
  exitCode = 0,
  stdoutTail = '',
  wrotePaths = [],
  error = ''
} = {}) {
  const safeTag = assertRunTag(tag)
  if (!runsRoot) throw new Error('writeLiveResult: runsRoot is required')
  const dir = join(String(runsRoot), safeTag)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const result = {
    kind: 'dsh-ssh-realhost-result',
    tag: safeTag,
    host: String(host ?? ''),
    port: Number(port) || DEFAULT_PORT,
    startedAt: startedAt ? new Date(startedAt).toISOString() : null,
    finishedAt: new Date().toISOString(),
    elapsedMs: Number(elapsedMs) || 0,
    exitCode: Number(exitCode) || 0,
    stdoutTail: String(stdoutTail ?? '').slice(-4000),
    wrotePaths: [...new Set((wrotePaths || []).map(String))],
    error: String(error ?? '')
  }
  const path = join(dir, 'result.json')
  await writeTextFile(path, `${JSON.stringify(result, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return { dir, path, result }
}

/* -------------------------------------------------------------- pool guard */

/**
 * Wrap a pool's command/file methods with `assertLiveCommand` /
 * `assertRemoteWritePath`. `dryRun` records the operations and returns a stub
 * without ever calling the real pool, so a plan can be produced offline.
 */
export function guardLivePool(pool, {
  allowedRoots = [],
  allowRemoteWrite = false,
  dryRun = false,
  realpath,
  label = 'realhost'
} = {}) {
  if (!pool) throw new Error('guardLivePool: pool is required')
  if (pool.__realhostGuard) return pool.__realhostGuard
  const originals = new Map()
  const commands = []
  const writes = []
  const violations = []
  const guard = { label, dryRun, allowedRoots, allowRemoteWrite, commands, writes, violations }
  // A dry run never connects, so it plans writes instead of refusing them; the
  // non-waivable system-path check still runs because it lives in the inspector.
  const effectiveAllowWrite = allowRemoteWrite || dryRun

  const checkCommand = (command) => {
    commands.push(String(command ?? ''))
    try {
      const result = assertLiveCommand(command, { allowedRoots, allowRemoteWrite: effectiveAllowWrite, realpath, label })
      for (const write of result.writes) writes.push(write)
      return result
    } catch (error) {
      violations.push({ kind: 'command', command: String(command ?? ''), message: error.message, code: error.code })
      throw error
    }
  }
  const checkWrite = (kind, target) => {
    try {
      const normalized = assertRemoteWritePath(target, { allowedRoots, allowRemoteWrite: effectiveAllowWrite, realpath, label })
      writes.push(normalized)
      return normalized
    } catch (error) {
      violations.push({ kind, path: String(target ?? ''), message: error.message, code: error.code })
      throw error
    }
  }
  guard.checkCommand = checkCommand
  guard.checkWrite = checkWrite

  const replace = (name, wrap) => {
    if (typeof pool[name] !== 'function') return
    const original = pool[name].bind(pool)
    originals.set(name, pool[name])
    pool[name] = wrap(original)
  }
  replace('exec', (original) => async (host, command, options) => {
    checkCommand(command)
    return dryRun ? { stdout: '', stderr: '', code: 0, dryRun: true } : original(host, command, options)
  })
  replace('run', (original) => async (host, command, options) => {
    checkCommand(command)
    return dryRun ? { stdout: '', stderr: '', code: 0, dryRun: true } : original(host, command, options)
  })
  replace('execStream', (original) => async (host, command, options) => {
    checkCommand(command)
    return dryRun ? { stdout: '', stderr: '', code: 0, dryRun: true } : original(host, command, options)
  })
  replace('writeFile', (original) => async (host, remotePath, content, mode) => {
    checkWrite('writeFile', remotePath)
    return dryRun ? undefined : original(host, remotePath, content, mode)
  })
  replace('upload', (original) => async (host, localPath, remotePath, options) => {
    checkWrite('upload', remotePath)
    return dryRun ? undefined : original(host, localPath, remotePath, options)
  })
  guard.dispose = () => {
    for (const [name, original] of originals) {
      if (typeof original === 'function') pool[name] = original
      else delete pool[name]
    }
    delete pool.__realhostGuard
  }
  pool.__realhostGuard = guard
  return guard
}

/** Directory that holds a run's audit files (for callers that only have the dir). */
export function auditDirOf(planResult) {
  if (!planResult) return ''
  return planResult.dir || (planResult.path ? dirname(planResult.path) : '')
}
