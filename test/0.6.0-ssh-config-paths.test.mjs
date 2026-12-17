// 0.6.0 W7-3: the display layer of GET /ssh-remote/ssh-config.
//
// `lib/routes/ssh-config-routes.js` turned the import dialog's payload into a
// UI surface: every config path leaves as `~`-relative (or `[other file]` when
// it sits outside home) and every parse message leaves redacted. This file
// locks that one boundary down:
//
//   home inside  -> `~/<relative>`, always `/`-separated   (item 1)
//   home itself  -> `~`                                    (item 2)
//   home outside -> `[other file]`, never the real spelling (item 3)
//   empty / non-string -> `''`                              (item 4)
//   Windows case differences still count as home            (item 5)
//   *private key* fields keep a real spelling outside home  (item 6, residual)
//   the route end to end                                    (item 7)
//   parse error messages are redacted                       (item 8)
//   the apply path still sees real paths                     (item 9)
//
// Fixtures live in a temporary home so nothing here reads the real ~/.ssh.

import assert from 'node:assert/strict'
import test from 'node:test'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import {
  displayConfigPath,
  registerSshConfigRoutes
} from '../lib/routes/ssh-config-routes.js'
import { registerHostExtraRoutes } from '../lib/routes/hosts-extra.js'

const WINDOWS = process.platform === 'win32'
const OTHER_FILE_LABEL = '[other file]'
const slashes = (value) => String(value).replace(/\\/gu, '/')

/** A throw-away OS home; the caller decides what hangs under it. */
async function fakeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-paths-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.ssh'), { recursive: true })
  return home
}

// ---------------------------------------------------------------------------
// 1. home inside -> `~/...`, `/`-separated
// ---------------------------------------------------------------------------

test('displayConfigPath: a file under home is `~`-relative with forward slashes', async (t) => {
  const home = await fakeHome(t)
  const config = join(home, '.ssh', 'config')
  await writeFile(config, 'Host alpha\n  HostName alpha.example\n', 'utf8')

  // `join` spells the separators the platform way; the answer never does.
  assert.equal(displayConfigPath(config, home), '~/.ssh/config')
  assert.equal(displayConfigPath(slashes(config), home), '~/.ssh/config')
  assert.equal(displayConfigPath(config, home).includes('\\'), false)

  // `slashPath` folds doubled and trailing separators before comparing.
  assert.equal(displayConfigPath(`${slashes(config)}//`, home), '~/.ssh/config')
  assert.equal(displayConfigPath(`  ${slashes(config)}  `, home), '~/.ssh/config')

  // Every segment below home survives, not just the first one.
  assert.equal(displayConfigPath(join(home, '.ssh', 'conf.d', 'work.conf'), home), '~/.ssh/conf.d/work.conf')
  // An Include target that does not exist yet still compares by spelling.
  assert.equal(displayConfigPath(join(home, '.ssh', 'missing.conf'), home), '~/.ssh/missing.conf')
})

// ---------------------------------------------------------------------------
// 2. home itself -> `~`
// ---------------------------------------------------------------------------

test('displayConfigPath: the home directory itself answers `~`', async (t) => {
  const home = await fakeHome(t)

  assert.equal(displayConfigPath(home, home), '~')
  assert.equal(displayConfigPath(slashes(home), home), '~')
  assert.equal(displayConfigPath(`${home}/`, home), '~')
  assert.equal(displayConfigPath(`${slashes(home)}`, `${slashes(home)}/`), '~')

  // A caller that already passes the display form keeps it verbatim.
  assert.equal(displayConfigPath('~', home), '~')
  assert.equal(displayConfigPath('~/.ssh/config', home), '~/.ssh/config')

  // No base (the default is `os.homedir()`) and no argument at all answer ''.
  assert.equal(displayConfigPath(), '')
  assert.equal(displayConfigPath(undefined, home), '')
})

// ---------------------------------------------------------------------------
// 3. home outside -> `[other file]`
// ---------------------------------------------------------------------------

test('displayConfigPath: a file outside home answers `[other file]`', async (t) => {
  const home = await fakeHome(t)

  // POSIX shape, meaningful on every platform.
  assert.equal(displayConfigPath('/etc/ssh/config', home), OTHER_FILE_LABEL)
  assert.equal(displayConfigPath('/etc', home), OTHER_FILE_LABEL)

  // Drive-letter shape: `join('C:\\', ...)` keeps the drive on POSIX too.
  assert.equal(displayConfigPath(join('C:\\', 'other', 'id_rsa'), home), OTHER_FILE_LABEL)
  assert.equal(displayConfigPath('C:\\Users\\someone-else\\.ssh\\config', home), OTHER_FILE_LABEL)
  assert.equal(displayConfigPath('C:/Users/someone-else/.ssh/config', home), OTHER_FILE_LABEL)

  // Only a separator ends home: a sibling sharing the prefix is a different
  // directory (`<home>-backup` must not inherit home's `~`).
  assert.equal(displayConfigPath(`${home}-backup/.ssh/config`, home), OTHER_FILE_LABEL)
  assert.equal(displayConfigPath(join(dirname(home), 'other-home', '.ssh', 'config'), home), OTHER_FILE_LABEL)
  assert.equal(displayConfigPath(dirname(home), home), OTHER_FILE_LABEL)
})

// ---------------------------------------------------------------------------
// 4. empty / non-string -> ''
// ---------------------------------------------------------------------------

test('displayConfigPath: empty and non-string values answer `\'\'`', async (t) => {
  const home = await fakeHome(t)
  const empties = ['', '   ', '\t\n', null, undefined, 0, 42, NaN, true, false, {}, [], Symbol('x'), () => {}]
  for (const value of empties) {
    assert.equal(displayConfigPath(value, home), '', `value=${String(value)}`)
  }
  assert.equal(displayConfigPath('', ''), '')
  // An empty `base` is not "no home": `homeBase` falls back to `os.homedir()`,
  // so a file under the real home still answers `~`-relative.
  assert.equal(displayConfigPath(join(homedir(), '.ssh', 'config'), ''), '~/.ssh/config')
  assert.equal(displayConfigPath(join(homedir(), '.ssh', 'config'), '  '), '~/.ssh/config')
})

// ---------------------------------------------------------------------------
// 5. Windows case: a different spelling of the same directory is still home
// ---------------------------------------------------------------------------

test('displayConfigPath: case differences still count as home on Windows', async (t) => {
  const home = await fakeHome(t)
  const config = join(home, '.ssh', 'config')
  await writeFile(config, 'Host alpha\n', 'utf8')

  // A directory that does not exist keeps `canonicalPath` from rewriting the
  // tail, so only the case comparison decides. On Windows it is lower-cased,
  // exactly like the filesystem; on POSIX the two spellings are two directories.
  const mixedBase = join(home, 'no-such-dir', 'Path-Home')
  const mixedPath = join(home, 'no-such-dir', 'path-home', '.ssh', 'config')
  const expected = WINDOWS ? '~/.ssh/config' : OTHER_FILE_LABEL
  assert.equal(displayConfigPath(mixedPath, mixedBase), expected)
  assert.equal(displayConfigPath(`${mixedPath}/`, `${mixedBase}/`), expected)

  // An existing directory spelled `c:` instead of `C:` and `.SSH` instead of
  // `.ssh`: `realpath` normalises both, so the row stays home-relative.
  if (WINDOWS) {
    const flippedDrive = `${home.slice(0, 1).toLowerCase()}${home.slice(1)}`
    assert.equal(displayConfigPath(config, flippedDrive), '~/.ssh/config')
    assert.equal(displayConfigPath(config.toUpperCase(), home), '~/.ssh/config')
    assert.equal(displayConfigPath(join(home, '.SSH', 'config'), home), '~/.ssh/config')
    assert.equal(displayConfigPath(slashes(home).toLowerCase(), home.toUpperCase()), '~')
  } else {
    // POSIX filesystems are usually case-sensitive, but macOS's default APFS
    // volume is case-insensitive: upper-casing a real home can still name the
    // same existing directory. Ask the filesystem which behavior this volume
    // has instead of assuming.
    let sameDir = false
    try {
      sameDir = realpathSync.native(home.toUpperCase()) === realpathSync.native(home)
    } catch {
      sameDir = false
    }
    const expected = sameDir ? '~/.ssh/config' : OTHER_FILE_LABEL
    assert.equal(displayConfigPath(config, home.toUpperCase()), expected)
  }
})

// ---------------------------------------------------------------------------
// Route harness -- the same fake request/response the deep test file uses, kept
// local so this file stands on its own.
// ---------------------------------------------------------------------------

function routeHarness() {
  const routes = new Map()
  return { routes, route: (path, handler) => routes.set(path, handler) }
}

function getRequest(method = 'GET') {
  return { method, url: '/', async *[Symbol.asyncIterator]() {} }
}

function postRequest(body) {
  return {
    method: 'POST',
    url: '/',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body), 'utf8')
    }
  }
}

function responseSink() {
  const out = { status: 0, body: null, headers: {} }
  return {
    out,
    res: {
      set statusCode(value) { out.status = value },
      get statusCode() { return out.status },
      setHeader(key, value) { out.headers[key] = value },
      end(text) { out.body = JSON.parse(text) }
    }
  }
}

async function call(routes, path, req) {
  const { out, res } = responseSink()
  await routes.get(path)(req, res)
  return out
}

/** In-memory mirror of RemoteStore's public host API (no disk, no real state). */
function fakeStore(hosts = []) {
  const store = {
    hosts: [...hosts],
    async save() {},
    host(id) {
      return store.hosts.find((row) => row.id === id) || null
    },
    async upsertHost(input) {
      const host = String(input.host || '').trim()
      if (!host) throw new Error('host is required')
      const record = {
        id: input.id || `host_${store.hosts.length + 1}`,
        kind: input.kind || 'ssh',
        name: String(input.name || host).trim(),
        host,
        port: Number(input.port) || 22,
        username: String(input.username || 'root').trim(),
        auth: { kind: 'password', password: '', privateKeyPath: '', passphrase: '', ...input.auth },
        defaultPath: input.defaultPath || '~',
        routes: [],
        source: '',
        sourceAlias: ''
      }
      store.hosts.push(record)
      return record
    },
    async patchHost(id, patch) {
      const record = store.host(id)
      if (!record) return null
      Object.assign(record, patch)
      return record
    },
    async removeHost(id) {
      store.hosts = store.hosts.filter((row) => row.id !== id)
      return []
    }
  }
  return store
}

/** GET through the historical mount (`lib/routes/hosts-extra.js`) like the app. */
async function readOverHttp(home, store, log = () => {}) {
  const harness = routeHarness()
  registerHostExtraRoutes({
    route: harness.route,
    ctx: {}, store, pool: {}, manager: {}, jobs: {}, bridge: {}, log,
    homeDir: home
  })
  return call(harness.routes, '/ssh-remote/ssh-config', getRequest())
}

/** Every string a JSON-ish payload carries, in order. */
function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) collectStrings(item, out)
  return out
}

/**
 * One fixture used by items 6, 7 and 9: a key inside home and a key outside it.
 * `IdentityFile` is written with `/` and quoted so the config parser keeps it
 * verbatim on Windows too (a quoted `\` is an escape there).
 */
async function keyFixture(t) {
  const home = await fakeHome(t)
  const ring = await mkdtemp(join(tmpdir(), 'dsh-ssh-keys-'))
  t.after(() => rm(ring, { recursive: true, force: true }))
  const insideKey = join(home, '.ssh', 'id_alpha')
  const outsideKey = resolve(join(ring, 'id_outside'))
  await writeFile(insideKey, 'A', 'utf8')
  await writeFile(outsideKey, 'K', 'utf8')
  await writeFile(join(home, '.ssh', 'config'), `Host alpha
  HostName alpha.example
  User deploy
  IdentityFile id_alpha
Host outside
  HostName outside.example
  User deploy
  IdentityFile "${slashes(outsideKey)}"
Host nokey
  HostName nokey.example
`, 'utf8')
  return { home, insideKey, outsideKey }
}

// ---------------------------------------------------------------------------
// 6. displayKeyPath (through the route): keys under home -> `~`,
//    keys outside home keep their real spelling -- deliberately, see below.
// ---------------------------------------------------------------------------

test('GET ssh-config: private key fields are home-relative inside home only', async (t) => {
  const { home, outsideKey } = await keyFixture(t)
  const out = await readOverHttp(home, fakeStore())
  assert.equal(out.status, 200)
  const byAlias = Object.fromEntries(out.body.aliases.map((row) => [row.alias, row]))

  // Inside home the transport expands `~/` again, so the shorter spelling is
  // safe (`lib/ssh/helpers.js` expandLocalPath, `lib/sshd-config.js` normalizeKeyPath).
  assert.equal(byAlias.alpha.identityFile, '~/.ssh/id_alpha')
  assert.equal(byAlias.alpha.privateKeyPath, '~/.ssh/id_alpha')

  // W7-3 residual, intentional: a key *outside* home is NOT replaced by
  // `[other file]`, because this exact string is copied into the editable
  // private-key field of the floating import menu and then saved as the host's
  // key; `expandLocalPath('[other file]')` would name no file and the next
  // connection would fail with "私钥文件不存在". This test locks the exception
  // in place so a future cleanup has to reconsider that flow on purpose.
  assert.equal(byAlias.outside.identityFile, outsideKey)
  assert.equal(byAlias.outside.privateKeyPath, outsideKey)
  assert.equal(byAlias.outside.identityFile.includes(OTHER_FILE_LABEL), false)
  // `sourceFile` has no such exception: it is display-only, never a field.
  assert.equal(byAlias.outside.sourceFile, '~/.ssh/config')
  assert.equal(byAlias.alpha.sourceFile, '~/.ssh/config')

  // A block without IdentityFile has nothing to show. Note the shape of this
  // field: `parseSshConfig` only reports a key that exists on disk
  // (`lib/sshd-config.js` `pickIdentityFile` stats every candidate), so an
  // `IdentityFile` naming a missing file arrives here as `''`, not as its
  // spelling -- which is why a home-outside key is only ever observable as a
  // real path when that file really exists (see the fixture above).
  assert.equal(byAlias.nokey.identityFile, '')
  assert.equal(byAlias.nokey.privateKeyPath, '')
})

// ---------------------------------------------------------------------------
// 7. End to end: the same fixture over the real GET handler
// ---------------------------------------------------------------------------

test('GET ssh-config end to end: no home spelling leaves except the outside key', async (t) => {
  const { home, outsideKey } = await keyFixture(t)
  const out = await readOverHttp(home, fakeStore())
  assert.equal(out.status, 200)
  assert.equal(out.body.ok, true)
  assert.deepEqual(out.body.files, ['~/.ssh/config'])
  assert.deepEqual(out.body.errors, [])

  const byAlias = Object.fromEntries(out.body.aliases.map((row) => [row.alias, row]))
  assert.equal(byAlias.outside.identityFile, outsideKey)
  assert.equal(byAlias.outside.sourceFile, '~/.ssh/config')

  const strings = collectStrings(out.body)
  // The fixture home -- the very directory that was parsed -- never travels.
  assert.equal(strings.some((text) => text.startsWith(home) || text.startsWith(slashes(home))), false)
  // The one documented exception does travel, and this is what it looks like.
  assert.equal(strings.filter((text) => text === outsideKey).length, 2) // identityFile + privateKeyPath
  // Any drive-letter spelling left is the one documented exception above.
  const driveLike = strings.filter((text) => /^[A-Za-z]:[\\/]/u.test(text))
  assert.deepEqual([...new Set(driveLike)], WINDOWS ? [outsideKey] : [])
  // Every row's source file points at the parsed config through `~`.
  assert.equal(out.body.aliases.every((row) => row.sourceFile === '~/.ssh/config'), true)
})

// ---------------------------------------------------------------------------
// 8. Parse errors: file is home-relative, message is redacted
// ---------------------------------------------------------------------------

test('GET ssh-config: a parse error message carries no local path', async (t) => {
  const home = await fakeHome(t)
  // A missing Include under the *real* OS home is the reproducible shape: the
  // parser puts the target into the message ("Include 文件不存在：<path>"), and
  // `redactText` masks the known home root it was given.
  const marker = `dsh-ssh-paths-missing-${process.pid}-${Date.now()}`
  await writeFile(join(home, '.ssh', 'config'), `Host alpha
  HostName alpha.example
Include ~/${marker}/ssh-extra.conf
`, 'utf8')

  const out = await readOverHttp(home, fakeStore())
  assert.equal(out.status, 200)
  assert.equal(out.body.errors.length, 1)
  const [row] = out.body.errors
  assert.equal(row.line, 3)

  // `errors[].file` goes through displayConfigPath: the target sits outside the
  // fixture home, so it is labelled, never spelled.
  assert.equal(row.file, OTHER_FILE_LABEL)

  // `errors[].message` goes through redactText, which masks the *known* local
  // roots (here `os.homedir()`, the default when the store has none) -- it is
  // not a wildcard: the whole path run after that root is replaced.
  assert.equal(row.message.includes(marker), false, row.message)
  assert.equal(row.message.includes('[local path]'), true, row.message)
  assert.equal(row.message.includes(homedir()), false, row.message)
  assert.equal(slashes(row.message).toLowerCase().includes(slashes(homedir()).toLowerCase()), false)

  const strings = collectStrings(out.body)
  assert.equal(strings.some((text) => text.toLowerCase().includes(marker.toLowerCase())), false)
  assert.deepEqual(strings.filter((text) => /^[A-Za-z]:[\\/]/u.test(text)), [])
})

// ---------------------------------------------------------------------------
// 9. The apply path is untouched: it reads (and stores) real paths
// ---------------------------------------------------------------------------

test('POST ssh-config/apply stores real key paths, not display spellings', async (t) => {
  const { home, insideKey, outsideKey } = await keyFixture(t)
  const store = fakeStore()
  const harness = routeHarness()
  registerSshConfigRoutes({ route: harness.route, store, homeDir: home, osUser: 'deploy' })

  const out = await call(
    harness.routes,
    '/ssh-remote/ssh-config/apply',
    postRequest({ mode: 'add', aliases: ['alpha', 'outside'] })
  )
  assert.equal(out.status, 200)
  assert.deepEqual(out.body.added.map((row) => row.alias).sort(), ['alpha', 'outside'])

  const alpha = store.hosts.find((row) => row.sourceAlias === 'alpha')
  const outside = store.hosts.find((row) => row.sourceAlias === 'outside')
  // `authFor` copies `alias.identityFile` from the *parse* (buildSshConfigReport),
  // which never went through the display layer: the absolute path is stored.
  assert.equal(alpha.auth.privateKeyPath, insideKey)
  assert.equal(outside.auth.privateKeyPath, outsideKey)
  for (const host of [alpha, outside]) {
    assert.equal(String(host.auth.privateKeyPath).startsWith('~'), false)
    assert.equal(String(host.auth.privateKeyPath).includes(OTHER_FILE_LABEL), false)
  }

  // The apply response itself has no display spelling either.
  const strings = collectStrings(out.body)
  assert.equal(strings.some((text) => text.startsWith('~') || text === OTHER_FILE_LABEL), false)
})

test('source: the display layer is reachable from the GET handler only', async () => {
  // Static proof for the same claim: `applySshConfig` / `handleSshConfigApply`
  // never call into `displayConfig*`, so the POST path cannot pick it up.
  const source = await readFile(new URL('../lib/routes/ssh-config-routes.js', import.meta.url), 'utf8')
  const readStart = source.indexOf('export async function handleSshConfigRead')
  const applyStart = source.indexOf('export async function applySshConfig')
  const applyHandlerStart = source.indexOf('export async function handleSshConfigApply')
  const registerStart = source.indexOf('export function registerSshConfigRoutes')
  assert.equal([readStart, applyStart, applyHandlerStart, registerStart].includes(-1), false)
  assert.equal(readStart < applyStart && applyStart < applyHandlerStart && applyHandlerStart < registerStart, true)

  const readHandler = source.slice(readStart, applyStart)
  const applyCore = source.slice(applyStart, applyHandlerStart)
  const applyHandler = source.slice(applyHandlerStart, registerStart)

  assert.equal(readHandler.includes('displayConfigReport('), true)
  assert.equal(applyCore.includes('displayConfig'), false)
  assert.equal(applyHandler.includes('displayConfig'), false)
  // Exactly two mentions in the module: the definition and that one GET call.
  assert.equal(source.match(/displayConfigReport\(/gu).length, 2)
})
