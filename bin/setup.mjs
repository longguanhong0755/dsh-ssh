// Local CLI: both commands share the profile lock and commit point.
import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
const ID = '@looooong/dsh-ssh'
const LEGACY = 'dsh-ssh-remote'
const IDS = [ID, LEGACY]
const conflict = 'Check the link and use the DSH plugin manager for managed packages.'
const mismatch = 'Profile or links changed. Keep the recovery files and check the profile before retrying.'
const stat = path => fs.lstatSync(path, { throwIfNoEntry: false })
const digest = data => createHash('sha256').update(data).digest('hex')
const object = value => value && typeof value === 'object' && !Array.isArray(value)
function check(ok, message = mismatch) { if (!ok) throw new Error(message) }
// Permission mode disables fsync; probe it so the flush stays on elsewhere.
let forcedFlush
function canForceFlush() {
 if (forcedFlush !== undefined) return forcedFlush
 let active = process.permission != null && typeof process.permission.has === 'function'
 if (active) {
  try {
   fs.fsyncSync(1)
   active = false
  } catch (error) {
   active = error?.code === 'ERR_ACCESS_DENIED'
  }
 }
 forcedFlush = !active
 return forcedFlush
}
let warned = false
function warnDurability() {
 if (canForceFlush() || warned) return
 warned = true
 console.error('Warning: the Node permission model is active, and it disables fsync (forced disk flush). --allow-weak-durability was given, so SSH setup can still install or uninstall, but its durability against power loss is weaker in this mode: a power loss at the wrong moment may lose the installation record. Run without --permission for the full durability guarantee.')
}
// Only the explicit opt-in may accept the weaker durability of a disabled fsync.
function requireDurability(allowWeak) {
 if (canForceFlush()) return
 if (!allowWeak) throw new Error('The Node permission model is active, and it disables fsync (forced disk flush). Refusing to write because the installation record may be lost on power loss. Run without --permission for the full durability guarantee, or pass --allow-weak-durability to accept the weaker guarantee.')
 warnDurability()
}
function regular(path, shared = false) {
 const info = stat(path)
 check(info?.isFile() && (shared || info.nlink === 1), `Expected a regular file at ${path}.`)
 return fs.readFileSync(path)
}
function directory(path, optional = false) {
 const info = stat(path)
 check((optional && !info) || info?.isDirectory(), `Expected a real directory at ${path}. ${conflict}`)
}
function readLink(path) {
 const info = stat(path)
 if (!info) return null
 check(info.isSymbolicLink(), `Refusing to replace ${path}. ${conflict}`)
 return fs.readlinkSync(path)
}
function packageIdentity(path, id, installing = false) {
 const pkg = JSON.parse(regular(join(path, 'package.json'), true))
 check(pkg?.name === ID || (id === LEGACY && pkg?.name === LEGACY), `Unexpected package at ${path}. ${conflict}`)
 if (!installing) return
 const incomplete = `Incomplete ${ID} package. Choose a built plugin directory.`
 check(typeof pkg.version === 'string' && pkg.version.trim() &&
  ['./cordis.patch.yml', 'cordis.patch.yml'].includes(pkg.dsh?.bundle?.patch), incomplete)
 directory(join(path, 'lib'))
 const required = (name) => {
  const info = stat(join(path, name))
  check(info?.isFile() && info.size, `${incomplete} Missing or empty ${name}.`)
 }
 required('cordis.patch.yml')
 required('lib/index.js')
 required('lib/client.js')
 if (fs.readFileSync(join(path, 'lib', 'client.js')).includes('client.xterm.js')) required('lib/client.xterm.js')
}
function paths(name) {
 check(name && !/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name), 'Expected a single --profile name.')
 const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
 const profiles = resolve(home, 'profiles')
 const profile = join(profiles, name)
 directory(profiles)
 directory(profile)
 const modules = join(profile, 'node_modules')
 const lock = join(profile, '.dsh-ssh-setup')
 return {
  profile, lock, modules, file: join(profile, 'package.json'),
  next: join(lock, 'package.next'), staged: join(lock, 'new'),
  links: IDS.map((id, i) => ({ id, path: join(modules, id), backup: join(lock, `old-${i}`) })),
 }
}
function validateParents(p) { directory(p.modules, true)
 directory(dirname(p.links[0].path), true) }
function parseProfile(bytes) {
 const json = JSON.parse(bytes)
 check(object(json) && [json.dependencies, json.dsh, json.dsh?.profile].every(v => v === undefined || object(v)) &&
  (json.dsh?.profile?.bundles === undefined || Array.isArray(json.dsh.profile.bundles)),
  'Invalid profile package.json. Fix it before retrying.')
 return json
}
function plan(p, json, target) {
 validateParents(p)
 const previous = p.links.map(({ id, path }) => {
  const spec = json.dependencies?.[id]
  const raw = readLink(path)
  if (!raw && spec === undefined) return null
  check(typeof spec === 'string' && spec.startsWith('link:') && spec.length > 5, `Unowned installation of ${id}. ${conflict}`)
  const declared = resolve(p.profile, spec.slice(5))
  packageIdentity(declared, id)
  if (raw) {
   check(relative(fs.realpathSync(declared), fs.realpathSync(path)) === '', `Link target differs for ${id}. ${conflict}`)
  }
  return raw
 })
 if (target) {
  for (const { path } of p.links) {
   const rest = relative(path, target)
   check(isAbsolute(rest) || rest === '..' || rest.startsWith(`..${sep}`), 'Choose the original plugin directory, outside the installed link.')
  }
  packageIdentity(target, ID, true)
  json.dependencies ??= {}
  json.dsh ??= {}
  json.dsh.profile ??= {}
  json.dsh.profile.bundles ??= []
  json.dependencies[ID] = `link:${target.replaceAll(sep, '/')}`
 } else if (json.dependencies) delete json.dependencies[ID]
 if (json.dependencies) delete json.dependencies[LEGACY]
 const bundles = json.dsh?.profile?.bundles
 if (bundles) {
  const next = bundles.filter((id, i) => id !== LEGACY && (id !== ID || (target && i === bundles.indexOf(ID))))
  if (target && !next.includes(ID)) next.push(ID)
  json.dsh.profile.bundles = next
 }
 return previous
}
// Fixed paths only; journal strings are compared, never used as destinations.
function finish(p, tx) {
 validateParents(p)
 const hash = digest(regular(p.file))
 check(hash === tx.before || hash === tx.after)
 const pending = stat(p.next)
 if (pending) check(digest(regular(p.next)) === tx.after)
 const committed = !pending && hash === tx.after
 check(committed || hash === tx.before)
 const staged = readLink(p.staged)
 check(!staged || staged === tx.target)
 const actions = []
 for (const [i, { path, backup, id }] of p.links.entries()) {
  const old = tx.previous[i]
  const next = i === 0 ? tx.target : null
  const saved = readLink(backup)
  const live = readLink(path)
  check(!saved || saved === old)
  if (committed) {
   check(live === next)
   if (saved) actions.push(() => fs.unlinkSync(backup))
  } else if (old && !saved) {
   check(live === old)
  } else {
   check(!live || live === next)
   if (live) {
    packageIdentity(path, id)
    actions.push(() => fs.unlinkSync(path))
   }
   if (saved) {
    packageIdentity(resolve(dirname(path), saved), id)
    actions.push(() => fs.renameSync(backup, path))
   }
  }
 }
 for (const act of actions) act()
 return committed
}
function clean(dir, journal = 'transaction.json') {
 for (const name of ['new', 'package.next', journal]) {
  const path = join(dir, name)
  const info = stat(path)
  if (!info) continue
  check(name === 'new' ? info.isSymbolicLink() : info.isFile())
  fs.unlinkSync(path)
 }
 fs.rmdirSync(dir)
}
// Rename the lock away first, so no published lock lacks its journal.
function release(p, journal) {
 const retired = `${p.lock}-${randomUUID()}`
 fs.renameSync(p.lock, retired)
 clean(retired, journal)
}
function busy(p, recover) {
 directory(p.lock)
 const journals = fs.readdirSync(p.lock).filter(name => /^transaction(?:-\d+-[a-f0-9-]+)?\.json$/.test(name))
 check(journals.length === 1)
 const journal = join(p.lock, journals[0])
 const record = regular(journal)
 const tx = JSON.parse(record)
 const owner = journals[0] === 'transaction.json' ? tx?.pid : Number(journals[0].split('-')[1])
 check(tx?.version === 1 && Number.isSafeInteger(owner) && owner > 0 && owner <= 0x7fffffff &&
  Array.isArray(tx.previous) && tx.previous.length === 2 &&
  [...tx.previous, tx.target].every(v => v === null || (typeof v === 'string' && v.length > 0)))
 let alive = true
 try { process.kill(owner, 0) } catch (error) {
  if (error.code !== 'ESRCH') throw error
  alive = false
 }
 check(!alive, 'Another setup process is running. Wait for it to finish.')
 check(recover, 'Interrupted setup. Retry with --recover and the same --profile to recover only.')
 // One claimant renames the journal; its PID identifies a dead recovery.
 const claim = `transaction-${process.pid}-${randomUUID()}.json`
 const guard = join(p.lock, claim)
 fs.renameSync(journal, guard)
 let committed
 try {
  check(regular(guard).equals(record))
  committed = finish(p, tx)
 } catch (error) {
  fs.renameSync(guard, journal)
  throw error
 }
 release(p, claim)
 console.log(committed ? 'Kept the committed changes.' : 'Restored the previous installation.')
}
function change(p, target) {
 const before = regular(p.file)
 const json = parseProfile(before)
 const original = JSON.stringify(json)
 const previous = plan(p, json, target)
 const same = JSON.stringify(json) === original
 if (same && previous[0] === target && !previous[1]) return
 const after = same ? before : Buffer.from(`${JSON.stringify(json, null, 2)}\n`)
 const temp = fs.mkdtempSync(`${p.lock}-`)
 const durable = canForceFlush() ? { flush: true } : {}
 let tx
 try {
  const staged = join(temp, 'new')
  if (target) fs.symlinkSync(target, staged, process.platform === 'win32' ? 'junction' : 'dir')
  tx = { version: 1, pid: process.pid, before: digest(before), after: digest(after), previous, target: readLink(staged) }
  fs.writeFileSync(join(temp, 'package.next'), after, { flag: 'wx', mode: stat(p.file).mode & 0o777, ...durable })
  fs.writeFileSync(join(temp, 'transaction.json'), JSON.stringify(tx), { flag: 'wx', mode: 0o600, ...durable })
  // One rename publishes the complete lock; no profile entry is touched yet.
  fs.renameSync(temp, p.lock)
 } catch (error) {
  clean(temp)
  throw error
 }
 try {
  validateParents(p)
  check(regular(p.file).equals(before))
  for (const [i, { path }] of p.links.entries()) check(readLink(path) === previous[i])
 } catch (error) {
  release(p)
  throw error
 }
 try {
  if (target) fs.mkdirSync(dirname(p.links[0].path), { recursive: true })
  for (const [i, { path, backup }] of p.links.entries()) {
   if (previous[i]) fs.renameSync(path, backup)
  }
  if (target) {
   check(!stat(p.links[0].path))
   fs.renameSync(p.staged, p.links[0].path)
   packageIdentity(p.links[0].path, ID, true)
  }
  check(regular(p.file).equals(before))
  fs.renameSync(p.next, p.file)
 } finally {
  // Manifest rename commits; earlier failures restore old links; failed cleanup keeps the journal for --recover.
  finish(p, tx)
  release(p)
 }
}
export function setup(command) {
 try {
  const options = {
   profile: { type: 'string', default: 'desktop' }, recover: { type: 'boolean' },
   'allow-weak-durability': { type: 'boolean', default: false },
  }
  if (command === 'install') options.package = { type: 'string' }
  const { values } = parseArgs({ options })
  check(values.package === undefined || (!values.recover && values.package.trim()), 'Use --package with an install path only.')
  // Refuse before any filesystem access. With the explicit opt-in, warn once at entry.
  requireDurability(values['allow-weak-durability'])
  const p = paths(values.profile)
  if (stat(p.lock)) return busy(p, values.recover)
  if (values.recover) return console.log('No interrupted setup to recover.')
  const target = command === 'install' ? resolve(values.package ?? join(import.meta.dirname, '..')) : null
  change(p, target)
  console.log(`${target ? 'Installed' : 'Removed'} ${ID} in profile "${values.profile}". Restart DeepSeek Harness. Remote services are untouched.`)
 } catch (error) {
  console.error(`SSH setup failed. ${error.message}`)
  process.exitCode = 1
 }
}
