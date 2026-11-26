// part: 87-hover-patch -- remote path in DSH's own hover cards, workspace picker and row copy
    // DSH projects every remote project as a real local Workspace whose path is
    // an anchor directory (`<store.root>/anchors/<safeId>`). The plugin's own row
    // menu and actions can show the real remote path (86), but three DSH-owned
    // surfaces keep leaking the anchor: the workspace-row hover card (path text
    // and the "copy path" payload), the session-row hover card (cwd text; its
    // copy label copies the session title, which is left alone), and the
    // workspace picker (path suffix and `title` attribute when two item titles
    // collide).
    //
    // This part rewrites the rendered text in place. It never touches
    // Workspace.path or Workspace.title (they are the workspace identity and the
    // rename base), never changes DSH and never intercepts anything outside the
    // hover card's own copy root. Copies are corrected with a capturing
    // click/keydown handler on that root (aria-label "${label}: <anchor path>",
    // the hover card's copyText is row.cwd). Every query is wrapped: when the
    // markup stops matching, the patch turns itself off after three consecutive
    // misses, leaves one console.info line and restores the marks, so it can
    // never break the sidebar. The row menu/action wiring lives in 86; this part
    // exports openWorkspaceTerminal / copyWorkspaceRemotePath for it.
    Object.assign(DICT.zh, {
      'row.openTerminal': '在设备上打开终端',
      'row.copyRemotePath': '复制远端路径',
      'row.copiedRemotePath': '已复制路径'
    })
    Object.assign(DICT.en, {
      'row.openTerminal': 'Open terminal on device',
      'row.copyRemotePath': 'Copy remote path',
      'row.copiedRemotePath': 'Path copied'
    })

    // Marks a node this patch owns. Only nodes carrying the mark are considered
    // by the capturing copy handler, so the patch cannot hijack unrelated copy
    // buttons that happen to show a path.
    const HOVER_PATCH_ATTR = 'data-dsh-ssh-hover-patched'
    const HOVER_PATCH_VALUE = 'remote-path'
    // Terminal tab contract (spec D.4, owned by 61-terminal-tab.js).
    const HOVER_TERMINAL_KIND = 'dsh-ssh-remote-terminal'
    const HOVER_TERMINAL_PREFIX = 'dsh-resource://ssh-terminal/'
    // Only `<store root>/ssh-remote/anchors/...` counts as "the plugin's anchor
    // leaked"; a local project that happens to live in a folder named `anchors`
    // must never be touched or feed the miss counter.
    const HOVER_ANCHOR_MARK = /ssh-remote[\\/]+anchors[\\/]/iu
    const HOVER_BARE_ID = /^[a-z0-9._-]{1,40}$/u
    const HOVER_MAX_TEXT = 4096

    const hoverPatchState = {
      installed: false,
      active: false,
      misses: 0,
      errors: 0,
      version: '',
      lastRefreshAt: 0,
      observer: null,
      timer: null,
      scheduled: false,
      scheduleTimer: null,
      onVisibility: null,
      terminalInfoShown: false
    }

    // ---- pure helpers: path normalization + matching (no DOM access) ----

    function hoverEscapeRegExp(value) {
      return String(value == null ? '' : value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    }

    // Mirrors lib/util.js safeId(): the anchor directory DSH and the plugin both
    // derive from the plugin workspace id.
    function hoverSafeId(value) {
      const text = String(value == null ? '' : value)
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/gu, '-')
        .replace(/^-+|-+$/gu, '')
        .slice(0, 40)
      return text || 'ws'
    }

    // One regex that finds this exact anchor path with either separator style,
    // any case (Windows paths are case-insensitive; for POSIX a case-only
    // mismatch cannot be a different user path in practice) and with or without
    // its leading separator. Anchor paths from the Host may contain spaces.
    function hoverAnchorRegex(anchorPath) {
      const text = String(anchorPath == null ? '' : anchorPath)
      if (!text.trim()) return null
      const source = text
        .split(/([\\/]+)/u)
        .map((part) => (/^[\\/]+$/u.test(part) ? '[\\\\/]+' : hoverEscapeRegExp(part)))
        .join('')
      if (!/[A-Za-z0-9]/u.test(source)) return null
      try {
        return new RegExp(source, 'iu')
      } catch {
        return null
      }
    }

    // The real remote path shown to the user, verbatim: spec J.5.1 shows Linux
// `/home/u/proj` and a Windows path exactly as it is. Only trailing separators
// are trimmed; the drive letter, the home directory and the separator style are
// never rewritten (`~` is deliberately not used, unlike DSH's own display of the
// *local* anchor path).
    function hoverDisplayRemotePath(workspace) {
      let path = String(workspace?.remotePath || '').trim()
      const name = String(workspace?.name || '').trim()
      if (/^[\\/]+$/u.test(path)) path = ''
      else if (path.length > 1) path = path.replace(/[\\/]+$/u, '')
      return path || name
    }

    function hoverRemoteCopyPath(workspace, display) {
      return String(workspace?.remotePath || '').trim()
        || String(display || '').trim()
        || String(workspace?.name || '').trim()
        || ''
    }

    function hoverWorkspaceRows() {
      try {
        const meta = typeof rowMeta === 'undefined' ? null : rowMeta
        if (meta && Array.isArray(meta.workspaces)) return meta.workspaces
      } catch {
        // 82 owns the /overview cache; a missing one just means "nothing to map"
      }
      return []
    }

    // anchor path -> workspace, plus the regex list used for exact matching. The
    // map is rebuilt per round (a few dozen entries) so a renamed/moved project
    // or a fresh /overview is picked up without caching bugs.
    function hoverPatchMaps() {
      const maps = { byId: new Map(), workspaces: [], regexes: [] }
      for (const workspace of hoverWorkspaceRows()) {
        if (!workspace || typeof workspace !== 'object' || workspace.id == null) continue
        maps.workspaces.push(workspace)
        maps.byId.set(hoverSafeId(workspace.id), workspace)
        const anchorPath = String(workspace.anchorPath || '').trim()
        if (!anchorPath) continue
        const tail = anchorPath.split(/[\\/]+/u).filter(Boolean).pop()
        if (tail) maps.byId.set(String(tail).toLowerCase(), workspace)
        for (const regex of hoverAnchorRegexes(anchorPath)) {
          maps.regexes.push({ workspace, regex })
        }
      }
      return maps
    }

    // The hover card renders `abbreviateHomePath(row.cwd, home)`, so a POSIX
    // anchor under the local home appears as `~` + the path after that home.
    // The client cannot read the host's home value, so every literal `~` variant
    // of this exact anchor path is matched (one per prefix depth); these are
    // derived from the anchor path itself, never from a shape.
    function hoverAnchorRegexes(anchorPath) {
      const text = String(anchorPath == null ? '' : anchorPath)
      const list = []
      const base = hoverAnchorRegex(text)
      if (base) list.push(base)
      if (!text.startsWith('/')) return list
      const parts = text.split('/').filter((part) => part !== '')
      const depth = Math.min(4, parts.length - 1)
      for (let k = 1; k <= depth; k += 1) {
        const regex = hoverAnchorRegex(`~/${parts.slice(k).join('/')}`)
        if (regex) list.push(regex)
      }
      return list
    }

    // WorkspacePicker suffix: DSH renders the trailing path segments that tell
    // same-titled rows apart, keeping the anchor path's own separators. Only a
    // value that is a whole-segment suffix of a known anchor path is accepted.
    function hoverResolvePickerSuffix(text, maps) {
      const candidate = text.replace(/[\\/]+/gu, '/').replace(/^\/+|\/+$/gu, '').toLowerCase()
      if (!candidate) return null
      for (const workspace of maps.workspaces) {
        const anchor = String(workspace.anchorPath || '')
          .trim()
          .replace(/[\\/]+/gu, '/')
          .replace(/\/+$/u, '')
          .toLowerCase()
        if (!anchor || !anchor.endsWith(`/${candidate}`)) continue
        const display = hoverDisplayRemotePath(workspace)
        if (!display) continue
        return { workspace, display }
      }
      return null
    }

    // Resolves a rendered value to {workspace, display, start, end} or null.
    // `allowBareId` additionally accepts a WorkspacePicker path suffix (it only
    // shows the suffix when item titles collide).
    function hoverResolveValue(raw, maps, allowBareId) {
      const text = typeof raw === 'string' ? raw : String(raw == null ? '' : raw)
      if (!text || text.length > HOVER_MAX_TEXT) return null
      const trimmed = text.trim()
      if (!trimmed) return null
      // 1. exact anchor path of a known workspace, anywhere in the value (the
      //    hover path text itself or the copy label's "${label}: <path>").
      for (const entry of maps.regexes) {
        const match = entry.regex.exec(text)
        if (!match) continue
        const display = hoverDisplayRemotePath(entry.workspace)
        if (!display) return null
        return { workspace: entry.workspace, display, start: match.index, end: match.index + match[0].length }
      }
      // 2. a WorkspacePicker path suffix (`ws-x`, `anchors/ws-x`, ...): only a
      //    whole-segment suffix of a known anchor path counts, never a generic
      //    folder that merely happens to be called `anchors`.
      if (allowBareId === true) {
        const suffix = hoverResolvePickerSuffix(trimmed, maps)
        if (suffix) {
          const start = text.indexOf(trimmed)
          return { workspace: suffix.workspace, display: suffix.display, start, end: start + trimmed.length }
        }
        // A picker suffix can be the bare safeId when every trailing path
        // segment collides; fall back to the id map.
        const key = trimmed.toLowerCase()
        if (HOVER_BARE_ID.test(key)) {
          const workspace = maps.byId.get(key)
          const display = workspace ? hoverDisplayRemotePath(workspace) : ''
          if (display) {
            const start = text.indexOf(trimmed)
            return { workspace, display, start, end: start + trimmed.length }
          }
        }
      }
      // 3. An anchor-shaped value that matches no workspace is a stale anchor
      //    (deleted/moved project). Count it as a miss; local paths that merely
      //    contain a folder named `anchors` never carry the `ssh-remote/` marker.
      return HOVER_ANCHOR_MARK.test(text) ? { unresolved: true } : null
    }

    function hoverLooksLikeAnchor(value) {
      return HOVER_ANCHOR_MARK.test(String(value || ''))
    }

    function hoverMetaAt() {
      try {
        const meta = typeof rowMeta === 'undefined' ? null : rowMeta
        return meta && typeof meta.at === 'number' ? meta.at : 0
      } catch {
        return 0
      }
    }

    // An unmapped anchor can simply mean the /overview cache is older than the
    // workspace that was just created. Refresh before counting a miss, so a
    // normal create-then-hover never disables the patch.
    function hoverRefreshMetaSoon() {
      const state = hoverPatchState
      const now = Date.now()
      if (now - state.lastRefreshAt < 2000) return
      state.lastRefreshAt = now
      try {
        if (typeof loadRowMeta === 'function') {
          const pending = loadRowMeta(true)
          if (pending && typeof pending.catch === 'function') pending.catch(() => {})
        }
      } catch {
        // row decoration keeps its own refresh loop; this is only a hint
      }
    }

    // DSH's boot manifest: `{ rev, release: { version, commit? }, entries }`.
    // The version is what a page upgrade changes; `rev` is a per-boot hash, used
    // only as a fallback so an unknown manifest still gives a stable value.
    function hoverDshVersion() {
      try {
        const boot = globalThis.__DSH_BOOT__
        if (!boot || typeof boot !== 'object') return ''
        const release = boot.release
        const version = release && typeof release === 'object' ? release.version : ''
        const value = version || boot.version || boot.appVersion || boot.rev
        return value ? String(value) : ''
      } catch {
        return ''
      }
    }

    // ---- DOM patching -----------------------------------------------------

    function hoverNodeText(node) {
      try {
        if (node.children && node.children.length > 0) return ''
        return String(node.textContent || '')
      } catch {
        return ''
      }
    }

    function hoverQueryAll(selector) {
      try {
        return Array.from(document.querySelectorAll(selector))
      } catch {
        // an unknown selector (older DSH markup or a renamed CSS module) is just
        // an empty result, never an exception for the caller
        return []
      }
    }

    function hoverHasMarker(node) {
      try {
        return node.getAttribute(HOVER_PATCH_ATTR) === HOVER_PATCH_VALUE
      } catch {
        return false
      }
    }

    function hoverMarkNode(node) {
      try {
        if (node.getAttribute(HOVER_PATCH_ATTR) !== HOVER_PATCH_VALUE) {
          node.setAttribute(HOVER_PATCH_ATTR, HOVER_PATCH_VALUE)
        }
      } catch {
        // marker is best-effort
      }
    }

    function hoverTrimMarker(node) {
      try {
        const attrs = node.__dshSshHoverAttrs
        const hasText = node.__dshSshHoverText != null
        const hasAttr = Boolean(attrs && Object.keys(attrs).length > 0)
        const hasCopy = typeof node.__dshSshCopyPath === 'string' && node.__dshSshCopyPath !== ''
        if (!hasText && !hasAttr && !hasCopy && node.getAttribute(HOVER_PATCH_ATTR) !== null) {
          node.removeAttribute(HOVER_PATCH_ATTR)
        }
      } catch {
        // ignore
      }
    }

    function hoverNodeAttrs(node) {
      try {
        if (!node.__dshSshHoverAttrs || typeof node.__dshSshHoverAttrs !== 'object') node.__dshSshHoverAttrs = {}
        return node.__dshSshHoverAttrs
      } catch {
        return null
      }
    }

    function hoverDropTextPatch(node) {
      try {
        delete node.__dshSshHoverText
      } catch {
        // ignore
      }
      hoverTrimMarker(node)
    }

    // A hover card / session row path text node: replace the anchor path span.
    function hoverPatchTextNode(node, maps, allowBareId) {
      if (!node || node.nodeType !== 1) return 0
      if (node.children && node.children.length > 0) return 0
      const value = hoverNodeText(node)
      const recorded = node.__dshSshHoverText
      if (recorded != null && recorded === value) {
        hoverMarkNode(node)
        return 0
      }
      const resolved = hoverResolveValue(value, maps, allowBareId === true)
      if (!resolved) {
        if (recorded != null) hoverDropTextPatch(node)
        return 0
      }
      if (resolved.unresolved) return -1
      const next = value.slice(0, resolved.start) + resolved.display + value.slice(resolved.end)
      if (next === value) {
        if (recorded != null) hoverDropTextPatch(node)
        return 0
      }
      try {
        node.textContent = next
        node.__dshSshHoverText = next
      } catch {
        return 0
      }
      hoverMarkNode(node)
      return 1
    }

    // A `title` / `aria-label` value: replace only the path span, keeping any
    // label prefix ("复制路径: ") intact. When the node is the hover card's copy
    // root, remember the remote path for the capturing copy handler.
    function hoverPatchAttrNode(node, attr, maps) {
      if (!node || node.nodeType !== 1) return 0
      let value = ''
      try {
        value = node.getAttribute(attr) || ''
      } catch {
        return 0
      }
      const attrs = hoverNodeAttrs(node)
      if (!attrs) return 0
      const recorded = attrs[attr]
      if (recorded != null && recorded === value) {
        hoverMarkNode(node)
        return 0
      }
      const resolved = hoverResolveValue(value, maps, false)
      if (!resolved) {
        if (recorded != null) {
          delete attrs[attr]
          if (attr === 'aria-label') {
            hoverDetachCopyRoot(node)
            try {
              delete node.__dshSshCopyPath
            } catch {
              // ignore
            }
          }
          hoverTrimMarker(node)
        }
        return 0
      }
      if (resolved.unresolved) return -1
      const next = value.slice(0, resolved.start) + resolved.display + value.slice(resolved.end)
      if (next === value) {
        attrs[attr] = value
        if (attr === 'aria-label') hoverRememberCopyRoot(node, resolved)
        hoverMarkNode(node)
        return 0
      }
      try {
        node.setAttribute(attr, next)
        attrs[attr] = next
      } catch {
        return 0
      }
      if (attr === 'aria-label') hoverRememberCopyRoot(node, resolved)
      hoverMarkNode(node)
      return 1
    }

    // Remember the remote copy target on the card's copy root and intercept its
    // click/keydown there. The clipboard always gets the full `remotePath`, never
    // the display form.
    function hoverRememberCopyRoot(node, resolved) {
      if (!hoverLooksLikeCopyRoot(node)) return
      try {
        node.__dshSshCopyPath = hoverRemoteCopyPath(resolved.workspace, resolved.display)
      } catch {
        return
      }
      hoverAttachCopyRoot(node)
    }

    // The copy root of a DSH hover card is the focusable ancestor that renders
    // the hover content and carries `aria-label="${copyLabel}: ${copyText}"`.
    // Requiring the `hover` class keeps unrelated path-copy buttons out.
    function hoverLooksLikeCopyRoot(node) {
      try {
        const focusable = node.getAttribute('role') === 'button'
          || node.tagName === 'BUTTON'
          || node.tagName === 'A'
          || node.hasAttribute('tabindex')
        if (!focusable) return false
        if (node.matches && node.matches('[class*="hover"], [class*="Hover"]')) return true
        return Boolean(node.querySelector('[class*="hover"], [class*="Hover"]'))
      } catch {
        return false
      }
    }

    function hoverCopyBlocked(event) {
      if (!hoverPatchState.active) return true
      if (!event || event.defaultPrevented) return true
      if (event.altKey || event.ctrlKey || event.metaKey) return true
      return false
    }

    function hoverCopyFromRoot(root, event) {
      const path = String(root.__dshSshCopyPath || '')
      if (!path) return
      // Text selection inside the card is not a copy request; DSH's own handler
      // skips it too, so leave the event alone.
      try {
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed) {
          for (let i = 0; i < selection.rangeCount; i += 1) {
            if (selection.getRangeAt(i).intersectsNode(root)) return
          }
        }
      } catch {
        // selection API unavailable; treat it as a click
      }
      // The hover card's own handler copies row.cwd (the anchor path). Capture
      // on the copy root runs before the card's React handler, so the default is
      // cancelled and the remote path is written instead.
      event.preventDefault()
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
      event.stopPropagation()
      void hoverWriteClipboard(path).then((ok) => {
        if (ok) hoverCopyFeedback(root)
      })
    }

    // Listeners live on the copy root itself (capture phase) instead of on the
    // document, so nothing outside the hover card can ever reach this handler.
    function hoverAttachCopyRoot(node) {
      try {
        if (node.__dshSshCopyHandler) return
        const onClick = (event) => {
          if (hoverCopyBlocked(event)) return
          if (typeof event.button === 'number' && event.button !== 0) return
          hoverCopyFromRoot(node, event)
        }
        const onKey = (event) => {
          if (hoverCopyBlocked(event)) return
          if (event.repeat) return
          const key = event.key
          if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return
          hoverCopyFromRoot(node, event)
        }
        node.__dshSshCopyHandler = { onClick, onKey }
        node.addEventListener('click', onClick, true)
        node.addEventListener('keydown', onKey, true)
      } catch {
        // the button keeps DSH's own behaviour when listeners cannot attach
      }
    }

    function hoverDetachCopyRoot(node) {
      const handler = node.__dshSshCopyHandler
      if (!handler) return
      try {
        node.removeEventListener('click', handler.onClick, true)
        node.removeEventListener('keydown', handler.onKey, true)
      } catch {
        // ignore
      }
      try {
        delete node.__dshSshCopyHandler
      } catch {
        // ignore
      }
    }

    // A lightweight toast next to the hover card. DSH's own `.status` node is
    // visually hidden and its visible "copied" state is React-owned, so pointing
    // at it from outside would either do nothing or fight reconciliation.
    let hoverToastNode = null

    function hoverCopyFeedback(root) {
      try {
        if (typeof document === 'undefined' || !document.body) return
        if (hoverToastNode) {
          hoverToastNode.remove()
          hoverToastNode = null
        }
        const rect = root.getBoundingClientRect()
        const tip = document.createElement('div')
        tip.textContent = t('row.copiedRemotePath')
        tip.setAttribute('role', 'status')
        tip.setAttribute('data-dsh-ssh-toast', 'copied-path')
        const below = rect.top < 40
        const viewport = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0
        const left = Math.max(8, Math.round(rect.left))
        tip.style.cssText = [
          'position:fixed',
          `left:${viewport ? Math.min(left, viewport - 140) : left}px`,
          `top:${Math.round(below ? rect.bottom + 6 : rect.top - 6)}px`,
          below ? '' : 'transform:translateY(-100%)',
          'z-index:2147483000',
          'pointer-events:none',
          'padding:4px 8px',
          'border-radius:var(--dsw-radius-lg)',
          'background:var(--dsw-alias-hovercard-bg)',
          'color:var(--dsw-alias-hovercard-label-primary)',
          'font-size:12px',
          'line-height:16px',
          'white-space:nowrap'
        ].filter(Boolean).join(';')
        document.body.appendChild(tip)
        hoverToastNode = tip
        setTimeout(() => {
          if (hoverToastNode !== tip) return
          try {
            tip.remove()
          } catch {
            // cosmetic only
          }
          hoverToastNode = null
        }, 1400)
      } catch {
        // cosmetic only
      }
    }

    function hoverWriteClipboardFallback(value) {
      try {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy') === true
        area.remove()
        return ok
      } catch {
        return false
      }
    }

    function hoverWriteClipboard(text) {
      const value = String(text == null ? '' : text)
      if (!value) return Promise.resolve(false)
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(value).then(
            () => true,
            () => hoverWriteClipboardFallback(value)
          )
        }
      } catch {
        // fall through to the DOM copy path
      }
      return Promise.resolve(hoverWriteClipboardFallback(value))
    }

    function hoverRunPatchRound() {
      const state = hoverPatchState
      if (!state.installed || !state.active) return
      if (typeof document === 'undefined' || !document.body) return
      try {
        const version = hoverDshVersion()
        if (state.version && version && version !== state.version) {
          hoverDeactivatePatch('dsh-version-changed')
          return
        }
        if (!state.version && version) state.version = version
        const maps = hoverPatchMaps()
        if (maps.byId.size === 0) {
          state.misses = 0
          return
        }
        // CSS-module locals keep the source names (`hoverPath` / `pathSuffix`), so
        // matching the substring survives the build's hash and any prefix style.
        const texts = hoverQueryAll('[class*="hoverPath"]')
        const suffixes = hoverQueryAll('[class*="pathSuffix"]')
        const arias = hoverQueryAll('[aria-label*="anchors" i]')
        const titles = hoverQueryAll('[title*="anchors" i]')
        let patched = 0
        let unresolved = 0
        let anchorSeen = false
        for (const node of texts) {
          if (hoverLooksLikeAnchor(hoverNodeText(node))) anchorSeen = true
          const result = hoverPatchTextNode(node, maps, false)
          if (result === 1) patched += 1
          else if (result === -1) unresolved += 1
        }
        for (const node of suffixes) {
          const suffixText = hoverNodeText(node)
          if (hoverLooksLikeAnchor(suffixText)) anchorSeen = true
          const result = hoverPatchTextNode(node, maps, true)
          if (result === 1) patched += 1
          else if (result === -1) unresolved += 1
        }
        for (const node of arias) {
          if (hoverLooksLikeAnchor(node.getAttribute('aria-label') || '')) anchorSeen = true
          const result = hoverPatchAttrNode(node, 'aria-label', maps)
          if (result === 1) patched += 1
          else if (result === -1) unresolved += 1
        }
        for (const node of titles) {
          if (hoverLooksLikeAnchor(node.getAttribute('title') || '')) anchorSeen = true
          const result = hoverPatchAttrNode(node, 'title', maps)
          if (result === 1) patched += 1
          else if (result === -1) unresolved += 1
        }
        if (!anchorSeen) {
          // A local workspace hover (or no hover at all) is not a failure.
          state.misses = 0
          state.errors = 0
          return
        }
        if (patched > 0) {
          state.misses = 0
        } else if (unresolved > 0) {
          const at = hoverMetaAt()
          if (!at || Date.now() - at > 1500) {
            // The anchor may belong to a workspace the cached /overview does not
            // know yet; refresh and look again on the next round.
            hoverRefreshMetaSoon()
            state.misses = 0
            return
          }
          state.misses += 1
          if (state.misses >= 3) {
            hoverDeactivatePatch('anchor-not-matched')
            return
          }
        }
        state.errors = 0
      } catch {
        state.errors += 1
        if (state.errors >= 3) hoverDeactivatePatch('patch-error')
      }
    }

    function hoverSchedulePatch(delay) {
      const state = hoverPatchState
      if (!state.installed || !state.active) return
      if (typeof document !== 'undefined' && document.hidden) return
      if (state.scheduled) return
      state.scheduled = true
      state.scheduleTimer = setTimeout(() => {
        state.scheduleTimer = null
        state.scheduled = false
        hoverRunPatchRound()
      }, typeof delay === 'number' ? delay : 200)
    }

    // Stops the patch and takes every mark off the DOM. Text already rewritten
    // stays until the host re-renders the node (the next hover/render shows the
    // anchor again), which is exactly the pre-patch behaviour.
    function hoverDeactivatePatch(reason, silent) {
      const state = hoverPatchState
      if (!state.active && !state.installed) return
      state.active = false
      state.installed = false
      try {
        if (state.observer) state.observer.disconnect()
      } catch {
        // ignore
      }
      state.observer = null
      try {
        if (state.timer) clearInterval(state.timer)
      } catch {
        // ignore
      }
      state.timer = null
      try {
        if (state.scheduleTimer) clearTimeout(state.scheduleTimer)
      } catch {
        // ignore
      }
      state.scheduleTimer = null
      state.scheduled = false
      try {
        if (state.onVisibility) document.removeEventListener('visibilitychange', state.onVisibility)
      } catch {
        // ignore
      }
      state.onVisibility = null
      try {
        if (typeof document !== 'undefined') {
          for (const node of document.querySelectorAll('[' + HOVER_PATCH_ATTR + ']')) {
            try {
              hoverDetachCopyRoot(node)
              delete node.__dshSshHoverText
              delete node.__dshSshHoverAttrs
              delete node.__dshSshCopyPath
              node.removeAttribute(HOVER_PATCH_ATTR)
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
      try {
        if (hoverToastNode) hoverToastNode.remove()
      } catch {
        // ignore
      }
      hoverToastNode = null
      if (silent !== true) console.info(`[dsh-ssh-remote] hover path patch inactive (${reason || 'unknown'})`)
    }

    function stopHoverPathPatch() {
      hoverDeactivatePatch('uninstalled', true)
    }

    // Installed from 86's installRemoteRowDecorator so 90-apply keeps owning the
    // lifecycle; returns the disposer that 86's disposer calls.
    function installHoverPathPatch() {
      const state = hoverPatchState
      if (typeof document === 'undefined' || !document.body) return () => {}
      if (state.installed) return stopHoverPathPatch
      state.installed = true
      state.active = true
      state.misses = 0
      state.errors = 0
      state.version = hoverDshVersion()
      state.onVisibility = () => {
        if (typeof document !== 'undefined' && !document.hidden) hoverSchedulePatch(400)
      }
      try {
        document.addEventListener('visibilitychange', state.onVisibility)
      } catch {
        // a document without listeners is not a reason to fail decoration
      }
      try {
        state.observer = new MutationObserver(() => hoverSchedulePatch())
        // characterData is not observed on purpose: the hover card is built by
        // React with node inserts/attribute writes, and a text-only observer
        // would also fire for every unrelated counter on the page. The 4 s
        // timer covers a hover card that is only retitled in place.
        state.observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['aria-label', 'title']
        })
      } catch {
        state.observer = null
      }
      state.timer = setInterval(() => {
        if (typeof document !== 'undefined' && !document.hidden) hoverSchedulePatch(0)
      }, 4000)
      hoverSchedulePatch(0)
      return stopHoverPathPatch
    }

    // ---- row entries shared with 86 ----

    // Row menu / hover button: open the terminal tab rooted at the remote project
    // directory. 61 owns the tab (spec D.4) and exposes openRemoteTerminal(); the
    // sidebar-right fallback keeps the entry usable before that part lands.
    function hoverTerminalAddress(hostId, cwd) {
      return HOVER_TERMINAL_PREFIX + encodeURIComponent(String(hostId)) + '//' + encodeURIComponent(String(cwd))
    }

    function hoverTerminalInfo() {
      if (hoverPatchState.terminalInfoShown) return
      hoverPatchState.terminalInfoShown = true
      console.info('[dsh-ssh-remote] terminal tab is unavailable (61-terminal-tab not loaded or sidebarRight missing)')
    }

    function hoverTerminalFallback(hostId, cwd) {
      let right = null
      try {
        right = runtimeCtx?.get?.('sidebarRight') || null
      } catch {
        right = null
      }
      if (!right) {
        hoverTerminalInfo()
        return
      }
      const address = hoverTerminalAddress(hostId, cwd)
      let attempts = 0
      // Same settle window the files tab uses: the call needs an active session
      // in the pane, so retry briefly while the workspace navigation catches up.
      const show = () => {
        try {
          if (typeof right.openResource === 'function') {
            right.openResource(address, { kind: HOVER_TERMINAL_KIND })
            return
          }
          if (typeof right.openTab === 'function') {
            right.openTab(HOVER_TERMINAL_KIND, { params: { hostId: String(hostId), cwd: String(cwd), sessionId: '' } })
            return
          }
          hoverTerminalInfo()
        } catch {
          attempts += 1
          if (attempts >= 12) {
            hoverTerminalInfo()
            return
          }
          setTimeout(show, 120)
        }
      }
      setTimeout(show, 120)
    }

    function openWorkspaceTerminal(workspace) {
      const hostId = String(workspace?.hostId || '')
      const cwd = String(workspace?.remotePath || '')
      if (!hostId || !cwd) {
        hoverTerminalInfo()
        return false
      }
      try {
        if (typeof openRemoteTerminal === 'function') {
          openRemoteTerminal({ hostId, cwd, sessionId: '' })
          return true
        }
      } catch (error) {
        console.warn('[dsh-ssh-remote] opening the terminal tab failed', error)
      }
      hoverTerminalFallback(hostId, cwd)
      return true
    }

    // Row menu: copy the real remote path (the anchor path is an implementation
    // detail of this device). Same writer as the hover-card interception, with a
    // DOM fallback for when the clipboard API is unavailable.
    function copyWorkspaceRemotePath(workspace) {
      const path = String(workspace?.remotePath || '').trim() || String(workspace?.name || '').trim()
      if (!path) return Promise.resolve(false)
      return hoverWriteClipboard(path)
    }