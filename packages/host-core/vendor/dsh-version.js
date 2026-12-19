// AUTO-GENERATED from lib/dsh-version.js by scripts/vendor-packages.mjs - do not edit by hand.
// Which dsh build a remote workspace must run, and the Node line that build
// needs. Everything is derived from the build this plugin is loaded into:
// the bridge speaks the same SDK dialect as the local Host, so a hard-coded
// remote version drifts the moment DeepSeek Harness updates.
//
// Resolution order for the target version:
//   1. `DSH_VERSION` (explicit override, set by some launch wrappers)
//   2. the CLI manifest under DSH_INSTALL_DIR, or the active profile
//   3. `require.resolve('@deepseek-ai/dsh/package.json')` (Web/profile install)
//   4. the fallback below, only when nothing can be read
//
// `settings.dshVersion` and `settings.nodeVersion` still win over all of this:
// an empty string means "follow this computer", a value pins it.

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

/** Used only when the local build cannot be inspected at all. */
export const FALLBACK_DSH_VERSION = '0.2.2-rc.5'
/** Node minimum of FALLBACK_DSH_VERSION; also the portable Node to download. */
export const FALLBACK_NODE_VERSION = '24.9.0'

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u
const NODE_VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/u

function readManifest(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/** Every manifest path that could describe the running dsh build, best first. */
function candidateManifests(env) {
  const rows = []
  const installDir = String(env.DSH_INSTALL_DIR || '').trim()
  if (installDir) {
    rows.push(join(installDir, 'package.json'))
    rows.push(join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  const dshHome = String(env.DSH_HOME || '').trim()
  const profile = String(env.DSH_PROFILE || '').trim()
  if (dshHome && profile) {
    rows.push(join(dshHome, 'profiles', profile, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  return rows
}

function pickManifest(env) {
  for (const path of candidateManifests(env)) {
    const manifest = readManifest(path)
    // The Desktop app manifest is not the dsh manifest, so accept the app one
    // only when it actually describes the package we care about.
    if (manifest && manifest.name === '@deepseek-ai/dsh') return manifest
  }
  try {
    const require = createRequire(import.meta.url)
    const manifest = readManifest(require.resolve('@deepseek-ai/dsh/package.json'))
    if (manifest) return manifest
  } catch {
    // Not resolvable from the plugin's own tree (Desktop runs from app.asar).
  }
  return null
}

/** The dsh version this Host runs, and where it came from. */
function detectLocal({ env }) {
  const override = String(env.DSH_VERSION || '').trim()
  if (VERSION_PATTERN.test(override)) return { version: override, source: 'env' }
  const manifest = pickManifest(env)
  const version = String(manifest?.version || '').trim()
  if (VERSION_PATTERN.test(version)) return { version, source: 'manifest' }
  return { version: FALLBACK_DSH_VERSION, source: 'fallback' }
}

/** The dsh version this Host runs; never empty. */
export function detectLocalDshVersion({ env = process.env } = {}) {
  return detectLocal({ env }).version
}

/** The local build's `engines.node`, e.g. `>=24.9.0`; '' when unknown. */
export function detectLocalDshEngines({ env = process.env } = {}) {
  const manifest = pickManifest(env)
  const engines = manifest?.engines
  const node = typeof engines === 'string' ? engines : engines?.node
  return String(node || '').trim()
}

function numbers(parts) {
  const triple = parts.map(Number)
  return triple.every((n, i) => Number.isSafeInteger(n) && String(n) === parts[i]) ? triple : null
}

/** Parse a `node -v` style string into a comparable triple, or null. */
export function parseVersion(text) {
  if (typeof text !== 'string') return null
  const match = text.trim().match(NODE_VERSION_PATTERN)
  return match && numbers(match.slice(1))
}

function compare(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/** True when `version` is at least `minimum` (both plain x.y.z). */
export function versionAtLeast(version, minimum) {
  const left = parseVersion(version)
  const right = parseVersion(minimum)
  return Boolean(left && right && compare(left, right) >= 0)
}

// DSH uses stable Node releases. Represent each comparator as [inclusive lower,
// exclusive upper), so choosing a download and checking a probe use the same
// boundaries. Unsupported syntax invalidates the entire range, even after ||.
function comparator(token) {
  const match = /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/u.exec(token)
  if (!match) return null
  const [, op, ...parts] = match
  const count = parts.filter((part) => part && /^\d+$/u.test(part)).length
  const value = numbers(parts.map((part, i) => i < count ? part : '0'))
  if (!value || value.some((n) => n === Number.MAX_SAFE_INTEGER)) return null
  if (!count) return op ? null : [[0, 0, 0], null]
  const next = (i) => value.map((n, j) => j < i ? n : j === i ? n + 1 : 0)
  switch (op) {
    case '>=': return [value, null]
    case '>': return [next(count - 1), null]
    case '<': return [[0, 0, 0], value]
    case '<=': return [[0, 0, 0], next(count - 1)]
    case '~': return [value, next(Math.min(count - 1, 1))]
    case '^': {
      const firstNonzero = value.findIndex((n) => n !== 0)
      return [value, next(firstNonzero < 0 ? count - 1 : firstNonzero)]
    }
    default: return [value, next(count - 1)]
  }
}

function nodeIntervals(engines) {
  if (typeof engines !== 'string') return []
  const intervals = []
  for (const branch of engines.split('||')) {
    const range = branch.trim().replace(/^([v\d][\d.xX*]*)\s+-\s+([v\d][\d.xX*]*)$/u, '>=$1 <=$2')
    let lower = [0, 0, 0]
    let upper = null
    for (const token of range.replace(/(>=|<=|>|<|=|\^|~)\s+/gu, '$1').split(/\s+/u)) {
      const bounds = comparator(token)
      if (!bounds) return []
      if (compare(bounds[0], lower) > 0) lower = bounds[0]
      if (bounds[1] && (!upper || compare(bounds[1], upper) < 0)) upper = bounds[1]
    }
    if (!upper || compare(lower, upper) < 0) intervals.push([lower, upper])
  }
  return intervals
}

export function nodeSatisfiesEngines(version, engines) {
  const actual = parseVersion(version)
  return Boolean(actual && nodeIntervals(engines).some(([lower, upper]) =>
    compare(actual, lower) >= 0 && (!upper || compare(actual, upper) < 0)))
}

/** Select a stable download candidate. Never use this floor as a reuse test. */
export function nodeMinimumFromEngines(engines) {
  const intervals = nodeIntervals(engines).sort(([a], [b]) => compare(a, b))
  return intervals[0]?.[0].join('.') || FALLBACK_NODE_VERSION
}

export function usableRuntimeNode(path, version, platform, engines) {
  return Boolean(path && !path.startsWith('/mnt/') && platform === 'linux' && nodeSatisfiesEngines(version, engines))
}

export function usablePortableNode(actual, platform, requested, engines) {
  return platform === 'linux' && versionAtLeast(actual, requested) && nodeSatisfiesEngines(actual, engines)
}

/**
 * Resolve the whole runtime target in one place so routes, the installer and
 * the diagnostics panel cannot disagree.
 *
 * @returns {{version: string, engines: string, nodeMinimum: string, source: 'settings'|'local'|'fallback'}}
 */
export function resolveRuntimeTarget(settings = {}, { env = process.env } = {}) {
  const pinned = String(settings?.dshVersion || '').trim()
  const engines = detectLocalDshEngines({ env })
  const local = detectLocal({ env })
  const fromSettings = VERSION_PATTERN.test(pinned)
  // For a different pinned dsh this is only a pre-installation estimate. Once
  // present, the installed package must also accept the actual Node executable.
  const effectiveEngines = engines || `>=${FALLBACK_NODE_VERSION}`
  return {
    version: fromSettings ? pinned : local.version,
    engines: effectiveEngines,
    nodeMinimum: nodeMinimumFromEngines(effectiveEngines),
    source: fromSettings ? 'settings' : local.source
  }
}

/** Portable build to download when the system Node is unavailable or incompatible. */
export function portableNodeVersion(settings = {}, { env = process.env } = {}) {
  const pin = settings?.nodeVersion ?? ''
  if (pin === '') return resolveRuntimeTarget(settings, { env }).nodeMinimum
  const parsed = typeof pin === 'string' && pin === pin.trim() && parseVersion(pin)
  if (!parsed) {
    const error = new Error('便携 Node 版本格式无效。请填写完整版本号，例如 24.22.3，或清空该设置。')
    error.code = 'runtime-version-invalid'
    throw error
  }
  return parsed.join('.')
}
