import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const read = (path) => readFileSync(join(here, '..', path), 'utf8')
const rowDecoration = read('lib/client/86-row-decoration.js')

test('remote workspace icons use the allocated native icon slot without changing row flow', () => {
  assert.match(rowDecoration, /const folderSlot = children\[0\]/u)
  assert.match(rowDecoration, /decorateRowDeviceIcon\(row, folderSlot, host\)/u)
  assert.match(rowDecoration, /const rowIconDecorations = new WeakMap\(\)/u)
  assert.match(rowDecoration, /svg\.style\.position = 'absolute'/u)
  assert.match(rowDecoration, /svg\.style\.pointerEvents = 'none'/u)
  assert.match(rowDecoration, /nativeIcon\.style\.opacity = '0'/u)
  assert.doesNotMatch(rowDecoration, /folderSlot\.(?:replaceWith|remove)\(/u)
  assert.doesNotMatch(rowDecoration, /row\.replaceChildren\(/u)
})

test('remote workspace device glyphs follow the plugin device kinds', () => {
  assert.match(rowDecoration, /ssh: \[\['path', \{ d: 'M17\.5 19H9a7 7 0 1 1 6\.71-9h1\.79a4\.5 4\.5 0 1 1 0 9Z'/u)
  assert.match(rowDecoration, /wsl: \[\['rect', \{ x: 2, y: 3, width: 20, height: 14, rx: 2 \}/u)
  assert.match(rowDecoration, /docker: \[\['path', \{ d: 'M21 8a2 2 0 0 0-1-1\.73/u)
  assert.match(rowDecoration, /host\?\.kind === 'wsl' \|\| host\?\.kind === 'docker' \? host\.kind : 'ssh'/u)
})

test('local workspace rows remain outside the remote-only decoration path', () => {
  assert.match(rowDecoration, /const workspace = byNativeId\.get\(key\.slice\('workspace:'\.length\)\)\s+if \(!workspace\) continue\s+try \{\s+decorateRemoteRow\(row, workspace\)/u)
  assert.match(rowDecoration, /const remote = rowMeta\.workspaces\.filter\(\(workspace\) => workspace\.nativeWorkspaceId && workspace\.nativeHidden !== true\)/u)
})

test('icon cleanup restores original inline style only for plugin-decorated rows', () => {
  assert.match(rowDecoration, /const decoration = rowIconDecorations\.get\(row\)\s+if \(!decoration\) return/u)
  assert.match(rowDecoration, /if \(decoration\.nativeIcon\?\.style\.opacity === '0'\) decoration\.nativeIcon\.style\.opacity = decoration\.nativeOpacity/u)
  assert.match(rowDecoration, /if \(decoration\.slot\.style\.position === 'relative'\) decoration\.slot\.style\.position = decoration\.originalPosition/u)
  assert.match(rowDecoration, /if \(decoration\.nativeIcon !== nativeIcon\) \{\s+if \(decoration\.nativeIcon\) decoration\.nativeIcon\.style\.opacity = decoration\.nativeOpacity/u)
  assert.match(rowDecoration, /const rowIconDecorations = new WeakMap\(\)/u)
  assert.doesNotMatch(rowDecoration, /const rowIconDecorations = new Map\(\)/u)
  assert.match(rowDecoration, /const rows = new Set\(document\.querySelectorAll\('\[data-dsh-ssh-row\]'\)\)/u)
  assert.match(rowDecoration, /document\.querySelectorAll\('\[data-dsh-ssh-device-icon\]'\)/u)
  assert.match(rowDecoration, /restoreVisibleRowDeviceIcons\(new Set\(byNativeId\.keys\(\)\)\)/u)
  assert.match(rowDecoration, /observer\.disconnect\(\)\s+restoreVisibleRowDeviceIcons\(\)\s+clearInterval\(timer\)/u)
})


test('existing workspace status decoration remains independent of the icon kind', () => {
  assert.match(rowDecoration, /const view = workspaceStatusView\(workspace, host\)/u)
  assert.match(rowDecoration, /const statusText = view\.label/u)
  assert.match(rowDecoration, /if \(status\.textContent !== statusText\) status\.textContent = statusText/u)
})

test('icon lifecycle restores native styles when a row becomes local or is detached', () => {
  const snippet = rowDecoration.slice(rowDecoration.indexOf('    const ROW_DEVICE_ICON_SHAPES ='), rowDecoration.indexOf('    function nativeWorkspaceOrder()'))
  const overlays = new Set()
  const rows = new Set()
  const doc = {
    createElementNS: (_ns, tag) => {
      const node = {
        tag, attributes: {}, style: {}, children: [], parentNode: null,
        setAttribute(name, value) { this.attributes[name] = value },
        getAttribute(name) { return this.attributes[name] ?? null },
        appendChild(child) { child.parentNode = this; this.children.push(child); if (child.attributes['data-dsh-ssh-device-icon']) overlays.add(child); return child },
        remove() { this.parentNode?.children.splice(this.parentNode.children.indexOf(this), 1); overlays.delete(this); this.parentNode = null },
        closest() { return this.parentNode?.row || null }
      }
      return node
    },
    querySelectorAll(selector) {
      if (selector === '[data-dsh-ssh-row]') return [...rows]
      if (selector === '[data-dsh-ssh-device-icon]') return [...overlays]
      return []
    }
  }
  const { decorateRowDeviceIcon, restoreVisibleRowDeviceIcons, restoreDetachedRowDeviceIcons } = vm.runInNewContext(`${snippet}\n({ decorateRowDeviceIcon, restoreVisibleRowDeviceIcons, restoreDetachedRowDeviceIcons })`, { document: doc })
  const row = { getAttribute() { return 'workspace:remote-1' } }
  const local = { getAttribute() { return 'workspace:local-2' } }
  rows.add(row); rows.add(local)
  const original = { style: { opacity: '.5' } }
  const slot = {
    row, style: { position: 'static' }, children: [original],
    querySelectorAll(selector) {
      if (selector.includes('not(')) return this.children.filter((node) => node !== this.overlay && node.tag !== 'svg')
      return []
    },
    querySelector(selector) {
      if (selector.includes('not(')) return this.children.find((node) => node !== this.overlay && node.tag !== 'svg') || null
      return this.children.find((node) => node.attributes?.['data-dsh-ssh-device-icon']) || null
    },
    appendChild(node) { this.overlay = node; node.parentNode = this; this.children.push(node); overlays.add(node) }
  }
  decorateRowDeviceIcon(row, slot, { kind: 'ssh' })
  assert.equal(original.style.opacity, '0')
  assert.equal(slot.style.position, 'relative')
  assert.equal(overlays.size, 1)
  restoreVisibleRowDeviceIcons(new Set())
  assert.equal(original.style.opacity, '.5')
  assert.equal(slot.style.position, 'static')
  assert.equal(overlays.size, 0)
  const hostExtraIcon = { style: { opacity: '.8' } }
  slot.children.push(hostExtraIcon)
  decorateRowDeviceIcon(row, slot, { kind: 'ssh' })
  assert.equal(original.style.opacity, '.5')
  assert.equal(hostExtraIcon.style.opacity, '.8')
  assert.equal(overlays.size, 0)
  slot.children.pop()
  decorateRowDeviceIcon(row, slot, { kind: 'wsl' })
  assert.equal(slot.overlay.getAttribute('data-dsh-ssh-device-icon'), 'wsl')
  row.nodeType = 1; row.matches = () => true; row.querySelectorAll = () => []
  restoreDetachedRowDeviceIcons([{ removedNodes: [row] }])
  assert.equal(original.style.opacity, '.5')
  assert.equal(overlays.size, 0)
})
