// 0.5.0 M2 (native workspace surface), Stage A: the hover-card patch (spec
// S.3 / J.5).
//
// The old patch debounced every MutationObserver callback by 200 ms, re-scanned
// the whole document every 4 s, and permanently disabled itself after three
// consecutive misses -- which is exactly the situation a remote project hits
// when its overview entry is not loaded yet. The contract now is:
//
// - rewrite synchronously in the observer callback, scoped to added subtrees;
// - when the anchor cannot be resolved, show a placeholder (never the local
//   anchor) and retry on /overview updates, visibility and a bounded backoff;
// - copy and aria are corrected on the first frame, and a masked copy root
//   refuses to hand DSH's anchor payload to the clipboard.
//
// The DOM half cannot run in node, so this file pins the pure decisions and the
// source-level contract that ties them to the observer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(here, '..', 'lib', 'client', '87-hover-patch.js'), 'utf8')
const PART_82 = readFileSync(join(here, '..', 'lib', 'client', '82-row-projection.js'), 'utf8')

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
  'hoverLooksLikeAnchor',
  'hoverMaskValue'
]

const api = vm.runInNewContext([
  '(function () {',
  "const HOVER_ANCHOR_MARK = /ssh-remote[\\\\/]+anchors[\\\\/]/iu;",
  "const HOVER_BARE_ID = /^[a-z0-9._-]{1,40}$/u;",
  "const HOVER_WS_ID = /^ws-[a-z0-9]{1,20}-[a-z0-9]{1,12}$/u;",
  "const HOVER_MAX_TEXT = 4096;",
  "const HOVER_MASK = '…';",
  ...NAMES.map((name) => extractFunction(SOURCE, name)),
  `return { ${NAMES.join(', ')} };`,
  '})()'
].join('\n\n'), {})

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
const MAPS = { byId: new Map(), workspaces: [LINUX, WINDOWS], regexes: [] }
for (const workspace of [LINUX, WINDOWS]) {
  MAPS.byId.set(api.hoverSafeId(workspace.id), workspace)
  for (const regex of api.hoverAnchorRegexes(workspace.anchorPath)) MAPS.regexes.push({ workspace, regex })
}

test('S.3: an unresolved anchor is replaced by a placeholder, never by a local path', () => {
  const stale = 'C:\\Users\\Administrator\\.dsh\\ssh-remote\\anchors\\ws-gone'
  assert.equal(api.hoverMaskValue(stale), '…')
  assert.equal(api.hoverMaskValue('/home/u/.dsh/ssh-remote/anchors/ws-gone/demo'), '…')
  // A label prefix is kept for a11y; the path part is what gets masked.
  assert.equal(api.hoverMaskValue('复制路径: /home/u/.dsh/ssh-remote/anchors/ws-gone'), '复制路径: …')
  assert.equal(api.hoverMaskValue('Copy path: C:\\u\\.dsh\\ssh-remote\\anchors\\ws-gone'), 'Copy path: …')
  // A picker suffix that is exactly a plugin-safeId can be an unknown anchor.
  assert.equal(api.hoverMaskValue('ws-m3k9x2-a1b2c3'), '…')
  // Everything else is left alone: a local folder called `anchors` is not ours.
  assert.equal(api.hoverMaskValue('/home/u/anchors/ws-gone'), '')
  assert.equal(api.hoverMaskValue('/home/u/projects/demo'), '')
  assert.equal(api.hoverMaskValue('demo session - 2026-01-01'), '')
  assert.equal(api.hoverMaskValue(''), '')
  assert.equal(api.hoverMaskValue('ws-backend'), '', 'a local folder is not a plugin anchor')
})

test('S.3: display and copy use the server display fields, never the anchor', () => {
  // /overview's displayPath wins over whatever spelling the record has.
  assert.equal(api.hoverDisplayRemotePath({ displayPath: '/srv/app', remotePath: '/old' }), '/srv/app')
  assert.equal(api.hoverDisplayRemotePath(LINUX), '/home/u/projects/demo')
  assert.equal(api.hoverDisplayRemotePath(WINDOWS), 'D:\\work\\demo')
  assert.equal(api.hoverRemoteCopyPath(LINUX, '/home/u/projects/demo'), '/home/u/projects/demo')
  assert.ok(!api.hoverRemoteCopyPath(LINUX, '/home/u/projects/demo').includes('anchors'))
  // A stale anchor resolves to "unresolved", so the caller masks instead of
  // printing `…/anchors/...` as if it were the project path.
  const stale = api.hoverResolveValue('C:\\Users\\Administrator\\.dsh\\ssh-remote\\anchors\\ws-gone', MAPS, false)
  assert.equal(stale?.unresolved, true)
  assert.equal(api.hoverResolveValue('复制路径: /home/u/.dsh/ssh-remote/anchors/ws-gone', MAPS, false)?.unresolved, true)
})

test('S.3: the patch is synchronous, scoped to the added subtree and reversible', () => {
  assert.match(SOURCE, /new MutationObserver\(\(records\) => hoverHandleMutations\(records\)\)/u)
  assert.match(SOURCE, /function hoverHandleMutations\(records\)/u)
  // Scoped: the observer hands the added subtree to hoverPatchSubtree, which
  // walks `root.querySelectorAll`, not the document.
  assert.match(SOURCE, /hoverPatchSubtree\(node, maps\)/u)
  assert.match(SOURCE, /root\.querySelectorAll\(HOVER_ELEMENT_SELECTOR\)/u)
  // The 200 ms debounce, the 4 s full-document timer and the 3-miss disable are
  // gone. Only the toast, the terminal fallback and the retry backoff may use a
  // timer, and each is bounded/disposed.
  assert.doesNotMatch(SOURCE, /function hoverRunPatchRound/u)
  assert.doesNotMatch(SOURCE, /function hoverSchedulePatch/u)
  assert.doesNotMatch(SOURCE, /setInterval/u)
  assert.doesNotMatch(SOURCE, /anchor-not-matched/u)
  assert.doesNotMatch(SOURCE, /misses/u)
  assert.match(SOURCE, /clearTimeout\(state\.retryTimer\)/u)
  assert.match(SOURCE, /if \(state\.observer\) state\.observer\.disconnect\(\)/u)
  assert.match(SOURCE, /removeEventListener\('visibilitychange', state\.onVisibility\)/u)
})

test('S.3: a masked anchor retries after an overview update, not forever in the dark', () => {
  // 82 notifies after each /overview refresh; 87 subscribes and re-arms.
  assert.match(PART_82, /function subscribeRowMeta\(listener\)/u)
  assert.match(PART_82, /notifyRowMeta\(\)/u)
  assert.match(SOURCE, /subscribeRowMeta\(\(\) => \{/u)
  assert.match(SOURCE, /state\.unsubscribeMeta = subscribeRowMeta/u)
  assert.match(SOURCE, /if \(typeof state\.unsubscribeMeta === 'function'\) state\.unsubscribeMeta\(\)/u)
  // A bounded backoff, re-armed by refresh/visibility, with a visible state.
  assert.match(SOURCE, /const HOVER_MASK_ATTR = 'data-dsh-ssh-hover-masked'/u)
  assert.match(SOURCE, /const HOVER_RETRY_ATTEMPTS = 12/u)
  assert.match(SOURCE, /function hoverRetryPending\(\)/u)
  assert.match(SOURCE, /retrying after the next \/overview update/u)
  // Retry restores the raw value before re-patching, so an overview that
  // arrives later still turns the placeholder into the real remote path.
  assert.match(SOURCE, /node\.textContent = pending\.text\.raw/u)
})

test('S.3: copy and aria are correct on the first frame, and blocked while masked', () => {
  // Attribute patches are re-applied synchronously from the mutation record.
  assert.match(SOURCE, /if \(record\.type === 'attributes'\) \{/u)
  assert.match(SOURCE, /hoverPatchElement\(record\.target, maps\)/u)
  assert.match(SOURCE, /attributeFilter: \['aria-label', 'title'\]/u)
  // A copy root whose aria had to be masked must not copy the anchor.
  assert.match(SOURCE, /function hoverBlockCopyRoot\(node, rawValue\)/u)
  assert.match(SOURCE, /node\.__dshSshCopyPending = true/u)
  assert.match(SOURCE, /'row\.copyPathPending'/u)
  assert.match(SOURCE, /if \(hoverPatchState\.active && root\.__dshSshCopyPending === true\)/u)
  // The real remote path is still what a resolved copy writes, in the capture
  // phase, so DSH's own `row.cwd` handler never wins.
  assert.match(SOURCE, /node\.__dshSshCopyPath = hoverRemoteCopyPath\(resolved\.workspace, resolved\.display\)/u)
  assert.match(SOURCE, /addEventListener\('click',[\s\S]*?true\)/u)
})

// ---- regression tests (Stage A review) ------------------------------------

const PATCH_NAMES = [
  'hoverEscapeRegExp',
  'hoverSafeId',
  'hoverAnchorRegex',
  'hoverAnchorRegexes',
  'hoverDisplayRemotePath',
  'hoverRemoteCopyPath',
  'hoverResolvePickerSuffix',
  'hoverResolveValue',
  'hoverLooksLikeAnchor',
  'hoverMaskValue',
  'hoverFlagMasked',
  'hoverClearMask',
  'hoverRememberMask',
  'hoverMaskTextNode',
  'hoverMaskAttrNode',
  'hoverNodeAttrs',
  'hoverPatchTextNode',
  'hoverPatchAttrNode',
  'hoverTextMutationTarget',
  'hoverLooksLikeCopyRoot',
  'hoverRememberCopyRoot',
  'hoverBlockCopyRoot'
]

/** The patch functions with their DOM/UI collaborators stubbed, so a fake node can drive them. */
const patchApi = vm.runInNewContext([
  '(function () {',
  "const HOVER_ANCHOR_MARK = /ssh-remote[\\\\/]+anchors[\\\\/]/iu;",
  "const HOVER_BARE_ID = /^[a-z0-9._-]{1,40}$/u;",
  "const HOVER_WS_ID = /^ws-[a-z0-9]{1,20}-[a-z0-9]{1,12}$/u;",
  "const HOVER_MAX_TEXT = 4096;",
  "const HOVER_MASK = '…';",
  "const HOVER_MASK_ATTR = 'data-dsh-ssh-hover-masked';",
  "const HOVER_COPY_LABEL = /^[^:：\\r\\n]{1,40}[:：][ \\t]+/u;",
  "const hoverPatchState = { masked: new Set() };",
  'function hoverScheduleRetry() { testState.retries += 1 }',
  'function hoverRefreshMetaSoon() { testState.refreshes += 1 }',
  'function hoverWorkspaceRows() { return [] }',
  'function hoverMarkNode(node) { node.attributes["data-dsh-ssh-hover-patched"] = "remote-path" }',
  'function hoverTrimMarker() {}',
  'function hoverDropTextPatch(node) { delete node.__dshSshHoverText }',
  'function hoverNodeText(node) { return node.children && node.children.length ? "" : String(node.textContent || "") }',
  'function hoverDetachCopyRoot(node) { delete node.__dshSshCopyPath; delete node.__dshSshCopyPending }',
  'function hoverRemoteCopyPath(workspace, display) { return String(workspace?.remotePath || display || workspace?.name || "") }',
  'function hoverAttachCopyRoot(node) { node.__dshSshCopyAttached = true }',
  ...PATCH_NAMES.map((name) => extractFunction(SOURCE, name)),
  `return { ${PATCH_NAMES.join(', ')}, hoverPatchState, testState };`,
  '})()'
].join('\n\n'), { testState: { retries: 0, refreshes: 0 } })

function fakeNode(text, attributes = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: 'DIV',
    children,
    textContent: text,
    attributes: { ...attributes },
    listeners: [],
    matches(selector) {
      return matchesSelector(this, selector)
    },
    querySelector(selector) {
      for (const child of this.children) {
        if (matchesSelector(child, selector)) return child
        const nested = child.querySelector?.(selector)
        if (nested) return nested
      }
      return null
    },
    querySelectorAll(selector) {
      const found = []
      for (const child of this.children) {
        if (matchesSelector(child, selector)) found.push(child)
        if (child.querySelectorAll) found.push(...child.querySelectorAll(selector))
      }
      return found
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name)
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value)
    },
    removeAttribute(name) {
      delete this.attributes[name]
    },
    addEventListener(type, listener, capture) {
      this.listeners.push({ type, listener, capture: capture === true })
    },
    removeEventListener(type, listener, capture) {
      const index = this.listeners.findIndex((entry) => entry.type === type
        && entry.listener === listener && entry.capture === (capture === true))
      if (index >= 0) this.listeners.splice(index, 1)
    }
  }
  return node
}

// Just enough of the browser selector surface for 87's class hooks: every
// selector this file builds is a comma-separated list of `[class*="..."]`
// tests (the production bundle keeps CSS-module local names after a hash).
function matchesSelector(node, selector) {
  const classValue = String(node.attributes?.class || '')
  for (const part of String(selector).split(',')) {
    const text = part.trim()
    const classMatch = /^\[class\*="([^"]+)"\]$/u.exec(text)
    if (classMatch) {
      if (classValue.toLowerCase().includes(classMatch[1].toLowerCase())) return true
      continue
    }
    if (/^[a-z]+$/u.test(text) && node.tagName?.toLowerCase() === text) return true
  }
  return false
}

function mapsForHover(...workspaces) {
  const maps = { byId: new Map(), workspaces: [...workspaces], regexes: [] }
  for (const workspace of workspaces) {
    maps.byId.set(api.hoverSafeId(workspace.id), workspace)
    for (const regex of api.hoverAnchorRegexes(workspace.anchorPath)) {
      maps.regexes.push({ workspace, regex })
    }
  }
  return maps
}

const EMPTY_MAPS = { byId: new Map(), workspaces: [], regexes: [] }

test('S.3 regression: a patched path rewritten back to an anchor is masked, not left raw', () => {
  const workspace = {
    id: 'ws-x',
    name: 'demo',
    remotePath: '/srv/app',
    displayPath: '/srv/app',
    anchorPath: 'C:\\u\\.dsh\\ssh-remote\\anchors\\ws-x'
  }
  const anchor = 'C:\\u\\.dsh\\ssh-remote\\anchors\\ws-x'
  const node = fakeNode(anchor)

  // First frame: the anchor becomes the real remote path.
  assert.equal(patchApi.hoverPatchTextNode(node, mapsForHover(workspace), false), 1)
  assert.equal(node.textContent, '/srv/app')

  // React writes the anchor back while /overview is momentarily empty. The node
  // must enter the pending queue and show the placeholder, never the anchor.
  node.textContent = anchor
  assert.equal(patchApi.hoverPatchTextNode(node, EMPTY_MAPS, false), -1)
  assert.equal(node.textContent, '…')
  assert.equal(patchApi.hoverPatchState.masked.size, 1)
  assert.equal(node.__dshSshHoverPending.text.raw, anchor)
  assert.equal(node.attributes['data-dsh-ssh-hover-masked'], '1')
  assert.ok(patchApi.testState.retries >= 1)

  // A bare plugin id on a path slot is anchor-shaped too (no `anchors/` marker,
  // so the resolver cannot see it): still masked, never shown.
  const bare = fakeNode('ws-m3k9x2-a1b2c3')
  assert.equal(patchApi.hoverPatchTextNode(bare, mapsForHover(workspace), false), -1)
  assert.equal(bare.textContent, '…')
  assert.equal(bare.__dshSshHoverPending.text.raw, 'ws-m3k9x2-a1b2c3')
})

test('S.3 regression: a patched title/aria rewritten back to an anchor is masked', () => {
  const workspace = {
    id: 'ws-x',
    name: 'demo',
    remotePath: '/srv/app',
    displayPath: '/srv/app',
    anchorPath: '/home/u/.dsh/ssh-remote/anchors/ws-x'
  }
  const node = fakeNode('')
  node.setAttribute('title', '/home/u/.dsh/ssh-remote/anchors/ws-x')
  node.setAttribute('role', 'button')
  node.setAttribute('tabindex', '0')
  assert.equal(patchApi.hoverPatchAttrNode(node, 'title', mapsForHover(workspace)), 1)
  assert.equal(node.getAttribute('title'), '/srv/app')

  node.setAttribute('title', '/home/u/.dsh/ssh-remote/anchors/ws-x')
  assert.equal(patchApi.hoverPatchAttrNode(node, 'title', EMPTY_MAPS), -1)
  assert.equal(node.getAttribute('title'), '…')
  assert.equal(node.__dshSshHoverPending.attrs.title.raw, '/home/u/.dsh/ssh-remote/anchors/ws-x')
})

test('S.3 regression: a known workspace with an empty display path masks instead of leaking', () => {
  const empty = {
    id: 'ws-empty',
    name: '',
    remotePath: '',
    displayPath: '',
    anchorPath: '/home/u/.dsh/ssh-remote/anchors/ws-empty'
  }
  const maps = mapsForHover(empty)
  // Direct anchor hit: `display` is empty, which used to mean "not ours" and
  // left the local spelling on screen.
  const direct = api.hoverResolveValue('/home/u/.dsh/ssh-remote/anchors/ws-empty', maps, false)
  assert.equal(direct && direct.unresolved, true)
  // Picker suffix and bare id resolve to the same workspace; both must mask.
  const suffix = api.hoverResolveValue('anchors/ws-empty', maps, true)
  assert.equal(suffix && suffix.unresolved, true)
  const bare = api.hoverResolveValue('ws-empty', maps, true)
  assert.equal(bare && bare.unresolved, true)
})

test('S.3 regression: characterData is observed and filtered to path slots', () => {
  // The observer must see nodeValue-only rewrites (React reuses text nodes).
  assert.match(SOURCE, /characterData: true/u)
  assert.doesNotMatch(SOURCE, /characterDataOldValue/u)
  assert.match(SOURCE, /if \(record\.type === 'characterData'\) \{/u)
  assert.match(SOURCE, /record\.target\.nodeType === 3 \? record\.target\.parentElement : null/u)
  assert.match(SOURCE, /if \(parent && hoverTextMutationTarget\(parent\)\) hoverPatchElement\(parent, maps\)/u)

  const pathSlot = { nodeType: 1, matches: (selector) => selector.includes('hoverPath') }
  assert.equal(patchApi.hoverTextMutationTarget(pathSlot), true)
  const patchedAttr = { nodeType: 1, matches: () => false, __dshSshHoverAttrs: { title: '/srv/app' } }
  assert.equal(patchApi.hoverTextMutationTarget(patchedAttr), true)
  assert.equal(patchApi.hoverTextMutationTarget({ nodeType: 1, matches: () => false }), false)
  assert.equal(patchApi.hoverTextMutationTarget({ nodeType: 3 }), false)
  assert.equal(patchApi.hoverTextMutationTarget(null), false)
})

test('S.3 regression: a known workspace with an empty display masks its picker suffix on screen', () => {
  const empty = {
    id: 'ws-empty',
    name: '',
    remotePath: '',
    displayPath: '',
    anchorPath: '/home/u/.dsh/ssh-remote/anchors/ws-empty'
  }
  // `hoverResolveValue` already reports `unresolved`; the mask step must have a
  // value for that state too. An anchor suffix has no `/ssh-remote/anchors/`
  // marker, so the plain `hoverMaskValue` would return '' and the local path
  // segments would stay visible forever.
  const suffix = fakeNode('anchors/ws-empty')
  assert.equal(patchApi.hoverPatchTextNode(suffix, mapsForHover(empty), true), -1)
  assert.equal(suffix.textContent, '…')
  assert.equal(suffix.__dshSshHoverPending.text.raw, 'anchors/ws-empty')

  // A longer suffix must be masked as a whole, not partially.
  const deep = fakeNode('u/.dsh/ssh-remote/anchors/ws-empty')
  assert.equal(patchApi.hoverPatchTextNode(deep, mapsForHover(empty), true), -1)
  assert.equal(deep.textContent, '…')
})

test('S.3 regression: the production CSS-module copy root is detected and gets the remote path', () => {
  const workspace = {
    id: 'ws-live',
    name: 'demo',
    remotePath: '/srv/live',
    displayPath: '/srv/live',
    anchorPath: 'C:\\Users\\Administrator\\.dsh\\ssh-remote\\anchors\\ws-live'
  }
  const pathSlot = fakeNode('', { class: 'GZLnfW_hoverPath' })
  // DSH's built CSS module keeps the local class name after a hash; the card
  // root is `_card_<hash> _copyable_<hash>`, not `HoverCard_card`, so detection
  // cannot rely on the word "hover" in the root class.
  const root = fakeNode('', {
    class: '_card_l6gf9_9 _copyable_l6gf9_20',
    role: 'button',
    tabindex: '0',
    'aria-label': `复制: ${workspace.anchorPath}`
  }, [pathSlot])
  assert.equal(patchApi.hoverLooksLikeCopyRoot(root), true)
  // Detection must not depend on the hover content having been mounted before
  // the aria-label mutation is delivered; the card root owns `copyable`.
  assert.equal(patchApi.hoverLooksLikeCopyRoot(fakeNode('', {
    class: '_card_l6gf9_9 _copyable_l6gf9_20',
    role: 'button',
    tabindex: '0',
    'aria-label': `复制: ${workspace.anchorPath}`
  })), true)

  assert.equal(patchApi.hoverPatchAttrNode(root, 'aria-label', mapsForHover(workspace)), 1)
  assert.equal(root.getAttribute('aria-label'), '复制: /srv/live')
  assert.equal(root.__dshSshCopyPath, '/srv/live')
  assert.equal(root.__dshSshCopyPending, undefined)
  assert.equal(root.__dshSshCopyAttached, true)
})

test('S.3 regression: an unresolved copy root refuses to copy the anchor', () => {
  const empty = {
    id: 'ws-empty',
    name: '',
    remotePath: '',
    displayPath: '',
    anchorPath: '/home/u/.dsh/ssh-remote/anchors/ws-empty'
  }
  const root = fakeNode('', {
    class: '_card_l6gf9_9 _copyable_l6gf9_20',
    role: 'button',
    tabindex: '0',
    'aria-label': `复制: ${empty.anchorPath}`
  })
  assert.equal(patchApi.hoverPatchAttrNode(root, 'aria-label', mapsForHover(empty)), -1)
  assert.equal(root.getAttribute('aria-label'), '复制: …')
  assert.equal(root.__dshSshCopyPath, '')
  assert.equal(root.__dshSshCopyPending, true)
  assert.equal(root.__dshSshCopyAttached, true)
})

test('S.3 regression: re-patching an already correct node performs no DOM write', () => {
  const workspace = {
    id: 'ws-idempotent',
    name: 'demo',
    remotePath: '/srv/idem',
    displayPath: '/srv/idem',
    anchorPath: '/home/u/.dsh/ssh-remote/anchors/ws-idempotent'
  }
  const pathSlot = fakeNode(workspace.anchorPath)
  assert.equal(patchApi.hoverPatchTextNode(pathSlot, mapsForHover(workspace), false), 1)
  assert.equal(pathSlot.textContent, '/srv/idem')
  assert.equal(patchApi.hoverPatchTextNode(pathSlot, mapsForHover(workspace), false), 0)

  const attrSlot = fakeNode('', { title: workspace.anchorPath })
  assert.equal(patchApi.hoverPatchAttrNode(attrSlot, 'title', mapsForHover(workspace)), 1)
  assert.equal(attrSlot.getAttribute('title'), '/srv/idem')
  assert.equal(patchApi.hoverPatchAttrNode(attrSlot, 'title', mapsForHover(workspace)), 0)
})