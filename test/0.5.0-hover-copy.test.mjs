// 0.5.0 functional acceptance: remote project path in DSH's own hover cards,
// copy actions and workspace picker (spec J.5 / P.2 item 3).
//
// 87-hover-patch.js is DOM glue, but its matching and path-normalisation half is
// pure. This test evaluates those helpers in a vm so a host build can prove:
// Linux and Windows remote paths are shown verbatim, copies carry the real
// remotePath (never the local anchor), the session-row title copy is untouched
// and a stale anchor path is dropped instead of leaking into titles.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const clientDir = join(here, '..', 'lib', 'client')
const read = (name) => readFileSync(join(clientDir, name), 'utf8')

const SOURCE = read('87-hover-patch.js')
const ROW = read('86-row-decoration.js')

function extractFunction(source, name) {
  const patterns = [
    new RegExp(`^[ \\t]*function ${name}\\([^)]*\\) \\{`, 'mu'),
    new RegExp(`^[ \\t]*(?:const|let) ${name} = (?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*) => \\{`, 'mu')
  ]
  let match = null
  for (const pattern of patterns) {
    match = pattern.exec(source)
    if (match) break
  }
  assert.ok(match, `missing function ${name}`)
  let index = source.indexOf('{', match.index)
  let depth = 0
  for (; index < source.length; index += 1) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        index += 1
        break
      }
    }
  }
  return source.slice(match.index, index)
}

const NAMES = [
  'hoverEscapeRegExp',
  'hoverSafeId',
  'hoverAnchorRegex',
  'hoverAnchorRegexes',
  'hoverDisplayRemotePath',
  'hoverRemoteCopyPath',
  'hoverResolvePickerSuffix',
  'hoverResolveValue',
  'hoverLooksLikeAnchor'
]
const api = vm.runInNewContext([
  '(function () {',
  "const HOVER_ANCHOR_MARK = /ssh-remote[\\\\/]+anchors[\\\\/]/iu;",
  "const HOVER_BARE_ID = /^[a-z0-9._-]{1,40}$/u;",
  'const HOVER_MAX_TEXT = 4096;',
  ...NAMES.map((name) => extractFunction(SOURCE, name)),
  `return { ${NAMES.join(', ')} };`,
  '})()'
].join('\n\n'), {})

function mapsFor(rows) {
  const maps = { byId: new Map(), workspaces: [], regexes: [] }
  for (const { workspace } of rows) {
    maps.workspaces.push(workspace)
    maps.byId.set(api.hoverSafeId(workspace.id), workspace)
    const anchor = String(workspace.anchorPath || '').trim()
    if (!anchor) continue
    const tail = anchor.split(/[\\/]+/u).filter(Boolean).pop()
    if (tail) maps.byId.set(String(tail).toLowerCase(), workspace)
    for (const regex of api.hoverAnchorRegexes(anchor)) maps.regexes.push({ workspace, regex })
  }
  return maps
}

const LINUX = {
  id: 'ws-linux',
  name: 'demo',
  remotePath: '/home/u/projects/demo',
  anchorPath: '/home/u/.dsh/ssh-remote/anchors/ws-linux/demo'
}
const WINDOWS = {
  id: 'ws-win',
  name: 'win-demo',
  remotePath: 'D:\\work\\demo',
  anchorPath: 'C:\\Users\\Administrator\\.dsh\\ssh-remote\\anchors\\ws-win'
}
const MAPS = mapsFor([{ workspace: LINUX }, { workspace: WINDOWS }])

test('P.2-3: Linux and Windows remote paths are displayed verbatim', () => {
  assert.equal(api.hoverDisplayRemotePath(LINUX), '/home/u/projects/demo')
  assert.equal(api.hoverDisplayRemotePath({ remotePath: '/home/u/projects/demo/' }), '/home/u/projects/demo')
  // Drive letter, separator style and the home directory are never rewritten.
  assert.equal(api.hoverDisplayRemotePath(WINDOWS), 'D:\\work\\demo')
  assert.equal(api.hoverDisplayRemotePath({ remotePath: 'D:\\work\\demo\\' }), 'D:\\work\\demo')
  assert.equal(api.hoverDisplayRemotePath({ remotePath: '/' }), '')
  assert.equal(api.hoverDisplayRemotePath({ remotePath: '/', name: 'fallback' }), 'fallback')
  assert.equal(api.hoverDisplayRemotePath({ remotePath: '', name: 'named' }), 'named')
})

test('P.2-3: copying a project row copies the real remotePath, not the anchor', () => {
  assert.equal(api.hoverRemoteCopyPath(LINUX, '/home/u/projects/demo'), '/home/u/projects/demo')
  assert.equal(api.hoverRemoteCopyPath(WINDOWS, 'D:\\work\\demo'), 'D:\\work\\demo')
  // An empty remotePath falls back to what the row shows, then to its name.
  assert.equal(api.hoverRemoteCopyPath({ remotePath: '', name: 'only-name' }, 'shown'), 'shown')
  assert.equal(api.hoverRemoteCopyPath({ remotePath: '', name: 'only-name' }, ''), 'only-name')
  // The anchor directory is never the copy payload.
  assert.ok(!api.hoverRemoteCopyPath(LINUX, '/home/u/projects/demo').includes('anchors'))
})

test('P.2-3: anchor matching accepts both separators and case, not local paths', () => {
  const regex = api.hoverAnchorRegex(LINUX.anchorPath)
  // The helper runs in a vm realm, so `instanceof` does not cross realms.
  assert.equal(Object.prototype.toString.call(regex), '[object RegExp]')
  assert.equal(regex.test(LINUX.anchorPath), true)
  assert.equal(regex.test(LINUX.anchorPath.replace(/\//gu, '\\')), true)
  assert.equal(regex.test(LINUX.anchorPath.toUpperCase()), true)
  // A path that merely lives under a folder called "anchors" is not the anchor.
  assert.equal(regex.test('/home/u/anchors/ws-linux/demo'), false)
  const { regex: winRegex } = MAPS.regexes.find((entry) => entry.workspace === WINDOWS)
  assert.equal(winRegex.test('D:\\work\\demo'), false, 'remote path is not the anchor')
  assert.equal(winRegex.test('C:\\Users\\Administrator\\.dsh\\ssh-remote\\anchors\\ws-win'), true)
})

test('P.2-3: a session-row cwd is left alone (its copy label stays the title)', () => {
  // 87 only rewrites values that are a known anchor path (or a picker suffix);
  // a session row's free-form cwd and its title copy do not match either map.
  assert.equal(api.hoverResolveValue('/home/u/projects/demo', MAPS, false), null)
  assert.equal(api.hoverResolveValue('demo session - 2026-01-01', MAPS, false), null)
  assert.equal(api.hoverResolveValue('~/.dsh/ssh-remote/anchors/ws-linux/demo', MAPS, false)?.workspace, LINUX)
})

test('P.2-3: stale anchor text is dropped instead of leaking into titles', () => {
  const stale = 'C:\\Users\\Administrator\\.dsh\\ssh-remote\\anchors\\ws-gone'
  const resolved = api.hoverResolveValue(stale, MAPS, false)
  assert.equal(resolved?.unresolved, true)
  assert.equal(api.hoverLooksLikeAnchor(stale), true)
  // A local path that merely contains "anchors" never counts as stale anchor.
  assert.equal(api.hoverResolveValue('/home/u/anchors/ws-gone', MAPS, false), null)
  assert.equal(api.hoverLooksLikeAnchor('/home/u/anchors/ws-gone'), false)
  // The patch removes its marker from nodes it could not resolve, so the raw
  // title cannot stay patched (87 hoverPatchAttrNode -> hoverDropTextPatch).
  assert.match(SOURCE, /hoverDropTextPatch\(node\)/u)
})

test('P.2-3: workspace picker suffixes resolve only as whole path segments', () => {
  assert.equal(api.hoverResolvePickerSuffix('anchors/ws-linux/demo', MAPS)?.workspace, LINUX)
  assert.equal(api.hoverResolvePickerSuffix('demo', MAPS)?.workspace, LINUX)
  assert.equal(api.hoverResolvePickerSuffix('demo', MAPS)?.display, '/home/u/projects/demo')
  // Only a suffix of a known anchor matches...
  assert.equal(api.hoverResolvePickerSuffix('nothing', MAPS), null)
  // A bare safeId resolves through the id map when titles collide.
  const bare = api.hoverResolveValue('ws-linux', MAPS, true)
  assert.equal(bare?.workspace, LINUX)
  assert.equal(bare?.display, '/home/u/projects/demo')
  // ...and a path-looking value only matches when it is a whole-segment suffix.
  assert.equal(api.hoverResolveValue('demo', MAPS, true)?.workspace, LINUX)
})

test('P.2-3: hover patch is installed once and exposes remote copy helpers', () => {
  assert.match(ROW, /installHoverPathPatch/u)
  assert.match(SOURCE, /function installHoverPathPatch/u)
  assert.match(SOURCE, /function copyWorkspaceRemotePath/u)
  assert.match(SOURCE, /function openWorkspaceTerminal/u)
  assert.match(SOURCE, /'row\.copyRemotePath'/u)
  // The copy interception runs in the capture phase so DSH's own handler (which
  // copies row.cwd) never wins.
  assert.match(SOURCE, /addEventListener\('click',[\s\S]*?true\)/u)
})