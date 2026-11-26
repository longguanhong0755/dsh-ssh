// part: 90-apply -- apply(ctx): slot registration
    function apply(ctx) {
      ensureCss()
      runtimeCtx = ctx
      // Learn the host platform once; every WSL surface waits on it.
      void api('GET', '/ssh-remote/discover?kind=none')
        .then((data) => setBackendPlatform(data?.platform))
        .catch(() => {})
      // 启动时自动重连: reattach devices seen online in the last 7 days.
      // This only rebuilds the local relay; remote daemons and tasks are left
      // untouched, so an app launch never interrupts running work. Failures are
      // reported by 59-reconnect as one banner with a retry.
      void runStartupReconnect()
      const slots = ctx.get('slots')
      // B.3: openPanel({deviceId}) first selects the DSH main panel, then routes
      // the plugin panel (55). `registerPanelOpener` binds that layout call for
      // every caller, including the ones that only have the shared runtime ctx.
      const disposePanelOpener = registerPanelOpener(() => {
        try {
          ctx.get('layout')?.selectPanel?.('ssh-remote')
        } catch {
          // layout may not be ready yet
        }
      })
      // B.4 footer: the 设置 button prefers the DSH settings page. There is no
      // public route for it, so ask layout for the `settings` panel; if the
      // service cannot switch panels, pass `undefined` and PanelList hides the
      // button instead of rendering a dead end.
      const openSettings = (() => {
        let layout = null
        try {
          layout = ctx.get('layout')
        } catch {
          layout = null
        }
        if (!layout || typeof layout.selectPanel !== 'function') {
          console.warn('[dsh-ssh-remote] layout.selectPanel unavailable; the panel settings shortcut stays hidden')
          return undefined
        }
        return () => {
          try {
            layout.selectPanel('settings')
          } catch (error) {
            console.warn('[dsh-ssh-remote] settings panel unavailable', error)
          }
        }
      })()
      // Host service that selects a workspace row and opens its blank session.
      // This is what makes "click a recent remote directory" land in the
      // native workspace instead of stopping at a status dialog.
      const openNativeWorkspace = (workspaceId) => {
        try {
          const uiWorkspace = ctx.get('uiWorkspace')
          if (uiWorkspace && typeof uiWorkspace.openWorkspace === 'function') {
            uiWorkspace.openWorkspace(String(workspaceId))
            return true
          }
        } catch {
          // fall back to the status panel
        }
        return false
      }
      slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: 'ssh-remote',
        order: 41,
        label: () => t('settings.title')
      }, SettingsSection))
      slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist',
        id: 'ssh-remote',
        order: 45,
        label: () => t('panel.title')
      }, PanelIcon))
      // B.3: the panel itself replaces the removed MainPanel: same key, but the
      // sidebar surface (272px) with its own open helpers.
      slots.inject('main', function* () {
        yield slots.register({
          name: 'main',
          key: 'ssh-remote',
          inject: () => ({ surface: 'sidebar', openPanel, openNativeWorkspace, openSettings })
        }, PanelRoot)
      })
      // B.3: the floating background pill is gone; progress lives in the
      // panel's 需要处理区 only.
      // 56: one dialog root renders the import and known-hosts dialogs (68 is a
      // fragment, not a component). O.4 pins the id.
      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'ssh-remote-dialogs'
      }, DialogRoot))
      // H: Ctrl+Shift+P palette. It draws its own mask inside the overlay slot
      // (spec H.5) so focus handling stays with the shell.
      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'ssh-remote-quick'
      }, QuickConnectOverlay))
      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'ssh-remote-reconnect'
      }, ReconnectBanner))
      slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'ssh-remote-row-dialogs'
      }, RemoteRowDialogs))
      for (const slot of ['conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow']) {
        slots.inject(slot, () => slots.register({
          name: slot,
          id: 'ssh-remote',
          priority: -100,
          inject: () => ({ openPanel, openNativeWorkspace })
        }, DirectoryFlow))
      }
      // Remote file panel: 查看文件 has to read the project's real tree, which the
      // native files tab cannot do off the local anchor. The tab registry is
      // provided by the sidebar-right plugin, so wait for it briefly.
      let tabAttempts = 0
      let filesTabsDisposed = false
      let filesTabTimer = null
      const registerFilesTabs = () => {
        if (filesTabsDisposed) return
        let tabTypes = null
        try { tabTypes = ctx.get('sidebarRightTabs') } catch { tabTypes = null }
        if (!tabTypes || typeof tabTypes.register !== 'function') {
          tabAttempts += 1
          if (tabAttempts < 40 && !filesTabsDisposed) {
            filesTabTimer = setTimeout(() => {
              filesTabTimer = null
              if (!filesTabsDisposed) registerFilesTabs()
            }, 250)
          }
          return
        }
        try {
          const disposers = []
          for (const definition of [
            {
              id: REMOTE_FILES_ID,
              kind: REMOTE_FILES_KIND,
              patterns: [`${REMOTE_FILES_PREFIX}**`],
              canOpen: (address) => parseRemoteAddress(address, REMOTE_FILES_PREFIX) !== null,
              title: () => t('files.title')
            },
            {
              id: REMOTE_FILE_ID,
              kind: REMOTE_FILE_KIND,
              patterns: [`${REMOTE_FILE_PREFIX}**`],
              canOpen: (address) => parseRemoteAddress(address, REMOTE_FILE_PREFIX) !== null,
              title: (address) => {
                const coords = parseRemoteAddress(address, REMOTE_FILE_PREFIX)
                const base = coords ? coords.path.split('/').filter(Boolean).pop() : ''
                return base || t('files.previewTitle')
              }
            }
          ]) {
            const dispose = tabTypes.register(definition)
            if (typeof dispose === 'function') disposers.push(dispose)
          }
          slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key: REMOTE_FILES_ID }, RemoteFilesBody))
          slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key: REMOTE_FILE_ID }, RemoteFilePreviewBody))
          slots.inject('sidebar.right.pane.tab.title', () => slots.register({ name: 'sidebar.right.pane.tab.title', key: REMOTE_FILES_ID }, RemoteFilesTitle))
          slots.inject('sidebar.right.pane.tab.title', () => slots.register({ name: 'sidebar.right.pane.tab.title', key: REMOTE_FILE_ID }, RemoteFileTitle))
          remoteFilesTabReady = true
          if (typeof ctx.effect === 'function') {
            ctx.effect(() => () => {
              remoteFilesTabReady = false
              for (const dispose of disposers) {
                try { dispose() } catch {}
              }
            }, 'dsh-ssh-remote.files-tabs')
          }
        } catch (error) {
          console.warn('[dsh-ssh-remote] remote files tab registration failed', error)
        }
      }
      // The registry may never appear (sidebar-right disabled). The retry chain
      // must die with the plugin, or a reload leaves up to 40 pending timers.
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          filesTabsDisposed = true
          if (filesTabTimer !== null) {
            clearTimeout(filesTabTimer)
            filesTabTimer = null
          }
        }, 'dsh-ssh-remote.files-tabs-retry')
      }
      registerFilesTabs()
      // O.4: terminal tabs (61) own their own retry/close-handler registration;
      // the quick-connect palette needs the global shortcut installed once the
      // overlay is mounted. Both are imperative installs, so chain them into one
      // effect disposer (slots.inject registrations are torn down by the slot
      // service itself).
      const chainedDisposers = [disposePanelOpener]
      const track = (dispose) => {
        if (typeof dispose === 'function') chainedDisposers.push(dispose)
      }
      track(installQuickConnectShortcut())
      track(registerTerminalTabs(ctx))
      // S.4: extend DSH's native workspace context menu. Registering inside
      // ctx.effect ties the contribution (and its retry timer) to plugin unload.
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => installNativeWorkspaceMenu(ctx), 'dsh-ssh-remote.native-menu')
      } else {
        track(installNativeWorkspaceMenu(ctx))
      }
      const stopRowDecorator = installRemoteRowDecorator()
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          for (const dispose of chainedDisposers.splice(0).reverse()) {
            try {
              dispose()
            } catch {
              // an installer that already removed itself is fine
            }
          }
        }, 'dsh-ssh-remote.0.5.0')
        ctx.effect(() => stopRowDecorator, 'dsh-ssh-remote.rows')
      }
    }