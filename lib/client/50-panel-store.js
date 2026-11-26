// part: 50-panel-store -- panel snapshot store: polling, UI state, action wrappers
    // ── Panel snapshot store ───────────────────────────────────────────────
    // One module-level store serves every panel surface (settings page and the
    // sidebar panel). The snapshot is the `/ssh-remote/overview` payload; the UI
    // state (selection, search, sort) lives next to it so a list and a detail
    // page rendered in different shells still agree on what is selected.
    //
    // Polling is reference counted: the first listening surface starts it, the
    // last one stops it, and a hidden page suspends the timer (spec B.7/B.10).
    Object.assign(DICT.zh, {
      'panel.presence.online': '在线',
      'panel.presence.offline': '离线',
      'panel.presence.connecting': '连接中',
      'panel.presence.unknown': '未知',
      'panel.summary': '{devices} 台设备 · {projects} 个项目',
      'panel.summaryAttention': '{count} 个需要处理',
      'panel.summaryEmpty': '还没有设备',
      'panel.searchPlaceholder': '搜索设备名、地址或项目',
      'panel.searchLabel': '搜索设备',
      'panel.searchClear': '清除搜索',
      'panel.noMatch': '没有匹配「{query}」的设备',
      'panel.sortLabel': '排序方式',
      'panel.sort.attention': '需要处理优先',
      'panel.sort.name': '名称',
      'panel.sort.recent': '最近在线',
      'panel.sort.projects': '项目数',
      'panel.defaultTag': '默认',
      'panel.routesCount': '{count} 条线路',
      'panel.neverOnline': '从未在线',
      'panel.attentionTitle': '需要处理',
      'panel.attentionMore': '还有 {count} 个',
      'panel.attentionLess': '收起',
      'panel.attention.reason.connectFailed': '连接失败',
      'panel.attention.reason.serviceError': '服务异常',
      'panel.attention.reason.installing': '正在安装远端服务',
      'panel.attention.reason.connecting': '正在连接',
      'panel.attention.reason.stopped': '远端服务已停止',
      'panel.attention.reason.outdated': '远端服务版本落后',
      'panel.attention.action.retry': '重试连接',
      'panel.attention.action.logs': '查看日志',
      'panel.attention.action.update': '更新服务',
      'panel.attention.action.reconnect': '重新连接',
      'panel.attention.action.view': '查看详情',
      'panel.fields.projects': '项目',
      'panel.fields.service': '服务',
      'panel.fields.version': '版本',
      'panel.service.running': '运行中',
      'panel.service.stopped': '已停止',
      'panel.service.error': '异常',
      'panel.service.installing': '安装中',
      'panel.service.unknown': '未知',
      'panel.version.update': '需更新 {from}→{to}',
      'panel.emptyTitle': '还没有远程设备',
      'panel.emptyHint': '可以先添加一台机器，或者从 ~/.ssh/config 导入已有配置。',
      'panel.emptyCreate': '新建连接',
      'panel.emptyImport': '从 SSH config 导入',
      'panel.knownHosts': '已知主机',
      'panel.knownHostsCount': '已知主机 ({count})',
      'panel.knownHostsUnavailable': '已知主机列表尚未就绪，稍后再试',
      'panel.settings': '设置',
      'panel.settingsUnavailable': '设置入口尚未就绪',
      'panel.refresh': '刷新',
      'panel.refreshTitle': '刷新设备列表',
      'panel.refreshing': '正在刷新',
      'panel.loading': '正在连接本机服务…',
      'panel.loadFailed': '无法连接本机服务',
      'panel.retry': '重试',
      'panel.viewLogs': '查看日志',
      'panel.errorCode': '错误码',
      'panel.prefsTitle': '设备页偏好',
      'panel.detail.back': '返回设备列表',
      'panel.detail.notFound': '设备已不存在',
      'panel.detail.notFoundHint': '它可能已在本机被删除，返回列表刷新即可。',
      'panel.detail.openTerminal': '打开终端',
      'panel.section.health': '健康',
      'panel.section.projects': '项目',
      'panel.section.forwards': '端口转发',
      'panel.section.service': '服务',
      'panel.section.routes': '线路',
      'panel.section.danger': '危险操作',
      'panel.section.unavailable': '{name}区块尚未就绪',
      'panel.projects.empty': '还没有项目',
      'panel.projects.new': '新建项目',
      'panel.projects.open': '打开',
      'panel.projects.terminal': '终端',
      'panel.projects.files': '文件',
      'panel.projects.more': '项目操作',
      'panel.projects.rename': '重命名',
      'panel.projects.renameTitle': '重命名项目',
      'panel.projects.renameLabel': '项目名称',
      'panel.projects.pin': '置顶',
      'panel.projects.unpin': '取消置顶',
      'panel.projects.hide': '从侧栏隐藏',
      'panel.projects.reveal': '在侧栏显示',
      'panel.projects.remove': '删除本地记录',
      'panel.projects.removeTitle': '删除项目？',
      'panel.projects.removeBody': '只删除本机记录，不删除 {device} 上的项目文件。',
      'panel.projects.never': '未打开过',
      'panel.projects.lastOpened': '最近打开 {time}',
      'panel.danger.title': '危险操作',
      'panel.danger.description': '删除只清除本机记录与信任的主机指纹，不会删除远端服务、项目和文件；下次连接需要重新确认主机指纹。',
      'panel.danger.delete': '删除设备',
      'panel.terminalUnavailable': '终端功能尚未就绪',
      'panel.filesUnavailable': '文件浏览功能尚未就绪',
      'panel.importUnavailable': '导入功能尚未就绪',
      'panel.copyDone': '已复制',
      'panel.job.running': '正在处理',
      'panel.list.label': '设备列表',
      'panel.footer.knownHosts': '已知主机',
      'panel.footer.settings': '设置'
    })
    Object.assign(DICT.en, {
      'panel.presence.online': 'Online',
      'panel.presence.offline': 'Offline',
      'panel.presence.connecting': 'Connecting',
      'panel.presence.unknown': 'Unknown',
      'panel.summary': '{devices} devices · {projects} projects',
      'panel.summaryAttention': '{count} need attention',
      'panel.summaryEmpty': 'No devices yet',
      'panel.searchPlaceholder': 'Search devices, addresses or projects',
      'panel.searchLabel': 'Search devices',
      'panel.searchClear': 'Clear search',
      'panel.noMatch': 'No device matches “{query}”',
      'panel.sortLabel': 'Sort by',
      'panel.sort.attention': 'Needs attention first',
      'panel.sort.name': 'Name',
      'panel.sort.recent': 'Last online',
      'panel.sort.projects': 'Project count',
      'panel.defaultTag': 'Default',
      'panel.routesCount': '{count} routes',
      'panel.neverOnline': 'Never online',
      'panel.attentionTitle': 'Needs attention',
      'panel.attentionMore': '{count} more',
      'panel.attentionLess': 'Show less',
      'panel.attention.reason.connectFailed': 'Connection failed',
      'panel.attention.reason.serviceError': 'Service error',
      'panel.attention.reason.installing': 'Installing remote service',
      'panel.attention.reason.connecting': 'Connecting',
      'panel.attention.reason.stopped': 'Remote service stopped',
      'panel.attention.reason.outdated': 'Remote service is outdated',
      'panel.attention.action.retry': 'Retry connection',
      'panel.attention.action.logs': 'View logs',
      'panel.attention.action.update': 'Update service',
      'panel.attention.action.reconnect': 'Reconnect',
      'panel.attention.action.view': 'View details',
      'panel.fields.projects': 'Projects',
      'panel.fields.service': 'Service',
      'panel.fields.version': 'Version',
      'panel.service.running': 'Running',
      'panel.service.stopped': 'Stopped',
      'panel.service.error': 'Error',
      'panel.service.installing': 'Installing',
      'panel.service.unknown': 'Unknown',
      'panel.version.update': 'Update {from}→{to}',
      'panel.emptyTitle': 'No remote devices yet',
      'panel.emptyHint': 'Add a machine, or import existing entries from ~/.ssh/config.',
      'panel.emptyCreate': 'New connection',
      'panel.emptyImport': 'Import from SSH config',
      'panel.knownHosts': 'Known hosts',
      'panel.knownHostsCount': 'Known hosts ({count})',
      'panel.knownHostsUnavailable': 'Known hosts will be available once the dialog lands',
      'panel.settings': 'Settings',
      'panel.settingsUnavailable': 'The settings entry is not ready yet',
      'panel.refresh': 'Refresh',
      'panel.refreshTitle': 'Refresh the device list',
      'panel.refreshing': 'Refreshing',
      'panel.loading': 'Connecting to the local plugin service…',
      'panel.loadFailed': 'Cannot reach the local plugin service',
      'panel.retry': 'Retry',
      'panel.viewLogs': 'View logs',
      'panel.errorCode': 'Error code',
      'panel.prefsTitle': 'Device page preferences',
      'panel.detail.back': 'Back to device list',
      'panel.detail.notFound': 'This device is gone',
      'panel.detail.notFoundHint': 'It may have been deleted on this machine — go back to the list and refresh.',
      'panel.detail.openTerminal': 'Open terminal',
      'panel.section.health': 'Health',
      'panel.section.projects': 'Projects',
      'panel.section.forwards': 'Port forwards',
      'panel.section.service': 'Service',
      'panel.section.routes': 'Routes',
      'panel.section.danger': 'Danger zone',
      'panel.section.unavailable': 'The {name} section is not ready yet',
      'panel.projects.empty': 'No projects yet',
      'panel.projects.new': 'New project',
      'panel.projects.open': 'Open',
      'panel.projects.terminal': 'Terminal',
      'panel.projects.files': 'Files',
      'panel.projects.more': 'Project actions',
      'panel.projects.rename': 'Rename',
      'panel.projects.renameTitle': 'Rename project',
      'panel.projects.renameLabel': 'Project name',
      'panel.projects.pin': 'Pin',
      'panel.projects.unpin': 'Unpin',
      'panel.projects.hide': 'Hide from sidebar',
      'panel.projects.reveal': 'Show in sidebar',
      'panel.projects.remove': 'Delete local record',
      'panel.projects.removeTitle': 'Delete project?',
      'panel.projects.removeBody': 'Only the local record is removed; files on {device} stay untouched.',
      'panel.projects.never': 'Never opened',
      'panel.projects.lastOpened': 'Opened {time}',
      'panel.danger.title': 'Danger zone',
      'panel.danger.description': 'Deleting removes the local record and the trusted host key only; the remote service, projects and files stay untouched. The host key is confirmed again on the next connection.',
      'panel.danger.delete': 'Delete device',
      'panel.terminalUnavailable': 'The terminal is not ready yet',
      'panel.filesUnavailable': 'The file browser is not ready yet',
      'panel.importUnavailable': 'Import is not ready yet',
      'panel.copyDone': 'Copied',
      'panel.job.running': 'Working',
      'panel.list.label': 'Device list',
      'panel.footer.knownHosts': 'Known hosts',
      'panel.footer.settings': 'Settings'
    })

    const PANEL_POLL_FALLBACK_MS = 5000
    const PANEL_REFRESH_THROTTLE_MS = 800
    const PANEL_SORT_KEYS = ['attention', 'name', 'recent', 'projects']
    const PANEL_ATTENTION_LIMIT = 4

    // Every failure that reaches the panel becomes this plain record (spec B.7):
    // a host error code, a human message, an optional hint and a retryable flag.
    function panelErrorOf(error) {
      const source = error && typeof error === 'object' ? error : { message: String(error ?? '') }
      const message = String(source.message || '').trim() || t('common.unknownError')
      return {
        code: String(source.code || ''),
        message,
        hint: String(source.hint || ''),
        retryable: source.retryable !== false
      }
    }

    // Action wrappers throw this shape so a caller can render the same error row
    // as the snapshot error state.
    function panelFailure(error) {
      const info = panelErrorOf(error)
      const wrapped = new Error(info.message)
      wrapped.code = info.code
      wrapped.hint = info.hint
      wrapped.retryable = info.retryable
      wrapped.panelError = info
      return wrapped
    }

    function panelDataOf(snapshot) {
      const data = snapshot && snapshot.data
      if (!data || typeof data !== 'object') return { hosts: [], workspaces: [], settings: null, generatedAt: '' }
      return data
    }
    function panelHostOf(snapshot, hostId) {
      if (!hostId) return null
      return panelDataOf(snapshot).hosts.find((host) => host.id === hostId) || null
    }
    function panelWorkspacesOf(snapshot, hostId) {
      return panelDataOf(snapshot).workspaces.filter((workspace) => workspace.hostId === hostId)
    }
    function panelWorkspaceOf(snapshot, workspaceId) {
      return panelDataOf(snapshot).workspaces.find((workspace) => workspace.id === workspaceId) || null
    }
    // Projects of one device, most recently opened first (spec B.6 projects
    // block); the first entry is also what the list row's terminal action uses.
    function panelProjectsOf(snapshot, hostId) {
      return panelDataOf(snapshot).workspaces
        .filter((workspace) => workspace.hostId === hostId)
        .sort((left, right) => String(right.lastOpenedAt || right.updatedAt || '')
          .localeCompare(String(left.lastOpenedAt || left.updatedAt || '')))
    }
    function panelSettingsOf(snapshot) {
      return panelDataOf(snapshot).settings || null
    }
    function panelExpectedVersion(settings) {
      // Same resolution as the frozen helper (resolvedDshVersion wins), inlined
      // so the panel does not depend on that helper staying exported.
      if (typeof effectiveDshVersion === 'function') return effectiveDshVersion(settings)
      return String(settings?.resolvedDshVersion || settings?.dshVersion || '')
    }

    // Reachability: the poller writes `connState`; workspace runners are the
    // fallback for older payloads. Explicit stop/disconnect wins.
    function panelPresence(host, workspaces) {
      if (!host) return { tone: 'idle', label: t('panel.presence.unknown'), online: false }
      if (host.updating) return { tone: 'progress', label: t('device.status.updating'), online: false }
      if (host.serviceState === 'stopped') return { tone: 'idle', label: t('panel.presence.offline'), online: false }
      if (host.disconnectedAt) return { tone: 'idle', label: t('panel.presence.offline'), online: false }
      const related = (workspaces || []).filter((workspace) => workspace.hostId === host.id)
      if (host.connState === 'connected' || related.some((workspace) => workspace.status?.state === 'running')) {
        return { tone: 'success', label: t('panel.presence.online'), online: true }
      }
      if (host.connState === 'connecting' || related.some((workspace) => workspace.status?.state === 'starting')) {
        return { tone: 'progress', label: t('panel.presence.connecting'), online: false }
      }
      if (host.connState === 'error' || host.connError || related.some((workspace) => workspace.status?.state === 'error')) {
        return { tone: 'error', label: t('panel.presence.offline'), online: false, failed: true }
      }
      if (!host.connState) return { tone: 'idle', label: t('panel.presence.unknown'), online: false }
      return { tone: 'idle', label: t('panel.presence.offline'), online: false }
    }

    function panelServiceState(host, workspaces) {
      if (!host) return { state: 'unknown', tone: 'idle', label: t('panel.service.unknown') }
      if (host.updating) return { state: 'installing', tone: 'progress', label: t('panel.service.installing') }
      if (host.serviceState === 'stopped') return { state: 'stopped', tone: 'warn', label: t('panel.service.stopped') }
      const related = (workspaces || []).filter((workspace) => workspace.hostId === host.id)
      const failed = host.serviceState === 'error'
        || host.connState === 'error'
        || related.some((workspace) => workspace.status?.state === 'error')
      if (failed) return { state: 'error', tone: 'error', label: t('panel.service.error') }
      return { state: 'running', tone: 'success', label: t('panel.service.running') }
    }

    function panelVersionState(host, workspaces, expectedVersion) {
      const related = (workspaces || []).filter((workspace) => workspace.hostId === host?.id)
      const deployed = String(host?.runtimeVersion || related.find((workspace) => workspace.dshVersion)?.dshVersion || '')
        .replace(/^v/iu, '')
      const wanted = String(expectedVersion || '').replace(/^v/iu, '')
      const needsUpdate = Boolean(deployed && wanted && deployed !== wanted)
      const label = needsUpdate
        ? t('panel.version.update', { from: `v${deployed}`, to: `v${wanted}` })
        : deployed ? `v${deployed}` : ''
      return { deployed, wanted, needsUpdate, label, tone: needsUpdate ? 'warn' : 'idle' }
    }

    // One attention entry per device, taking its most severe problem; the list
    // page shows the first four and expands the rest on demand (spec B.5).
    function panelAttentionForHost(host, workspaces, expectedVersion) {
      if (!host) return null
      const related = (workspaces || []).filter((workspace) => workspace.hostId === host.id)
      const failedWorkspace = related.find((workspace) => workspace.status?.state === 'error')
      if (host.connState === 'error' || host.connError) {
        return {
          tone: 'error',
          reason: t('panel.attention.reason.connectFailed'),
          detail: String(host.connError || ''),
          action: 'retry',
          section: 'health'
        }
      }
      if (host.serviceState === 'error' || failedWorkspace) {
        return {
          tone: 'error',
          reason: t('panel.attention.reason.serviceError'),
          detail: String(failedWorkspace?.status?.errorText || ''),
          action: 'logs',
          section: 'service'
        }
      }
      if (host.updating) {
        return {
          tone: 'progress',
          reason: t('panel.attention.reason.installing'),
          detail: host.updatingVersion ? `v${String(host.updatingVersion).replace(/^v/iu, '')}` : '',
          action: 'view',
          section: 'service'
        }
      }
      if (host.connState === 'connecting' || related.some((workspace) => workspace.status?.state === 'starting')) {
        return { tone: 'progress', reason: t('panel.attention.reason.connecting'), detail: '', action: 'view', section: 'health' }
      }
      if (host.serviceState === 'stopped') {
        return { tone: 'warn', reason: t('panel.attention.reason.stopped'), detail: '', action: 'reconnect', section: 'service' }
      }
      const version = panelVersionState(host, workspaces, expectedVersion)
      if (version.needsUpdate) {
        return { tone: 'warn', reason: t('panel.attention.reason.outdated'), detail: version.label, action: 'update', section: 'service' }
      }
      return null
    }

    const PANEL_ATTENTION_WEIGHT = { error: 0, progress: 1, warn: 2 }

    function panelAttentionItems(snapshot) {
      const data = panelDataOf(snapshot)
      const expectedVersion = panelExpectedVersion(data.settings)
      const items = []
      for (const host of data.hosts) {
        const entry = panelAttentionForHost(host, data.workspaces, expectedVersion)
        if (entry) items.push({ hostId: host.id, hostName: host.name || '', ...entry })
      }
      return items.sort((left, right) => {
        const weight = (PANEL_ATTENTION_WEIGHT[left.tone] ?? 9) - (PANEL_ATTENTION_WEIGHT[right.tone] ?? 9)
        if (weight !== 0) return weight
        return String(left.hostName).localeCompare(String(right.hostName))
      })
    }

    // The list page sorts by "needs attention first" by default; ties always fall
    // back to the device name so the order is stable between polls.
    function panelSortHosts(snapshot, sort = 'attention') {
      const data = panelDataOf(snapshot)
      const expectedVersion = panelExpectedVersion(data.settings)
      const rows = data.hosts.map((host) => ({
        host,
        presence: panelPresence(host, data.workspaces),
        service: panelServiceState(host, data.workspaces),
        version: panelVersionState(host, data.workspaces, expectedVersion)
      }))
      const byName = (left, right) => String(left.host.name || '').localeCompare(String(right.host.name || ''))
      if (sort === 'recent') {
        return rows.sort((left, right) => {
          const rightAt = String(right.host.lastOnlineAt || '')
          const leftAt = String(left.host.lastOnlineAt || '')
          if (rightAt !== leftAt) return rightAt.localeCompare(leftAt)
          return byName(left, right)
        })
      }
      if (sort === 'projects') {
        return rows.sort((left, right) => {
          const count = (Number(right.host.projectCount) || 0) - (Number(left.host.projectCount) || 0)
          return count !== 0 ? count : byName(left, right)
        })
      }
      if (sort === 'name') return rows.sort(byName)
      return rows.sort((left, right) => {
        const leftWeight = left.presence.failed ? 0 : left.presence.tone === 'progress' ? 1 : left.version.needsUpdate || left.service.tone === 'warn' ? 2 : 3
        const rightWeight = right.presence.failed ? 0 : right.presence.tone === 'progress' ? 1 : right.version.needsUpdate || right.service.tone === 'warn' ? 2 : 3
        if (leftWeight !== rightWeight) return leftWeight - rightWeight
        return byName(left, right)
      })
    }

    function panelMatchesQuery(host, workspaces, query) {
      const needle = String(query || '').trim().toLocaleLowerCase()
      if (!needle) return true
      if (String(host.name || '').toLocaleLowerCase().includes(needle)) return true
      if (String(typeof targetLabelFor === 'function' ? targetLabelFor(host) : '').toLocaleLowerCase().includes(needle)) return true
      return (workspaces || []).some((workspace) => workspace.hostId === host.id
        && `${workspace.name || ''} ${workspace.remotePath || ''}`.toLocaleLowerCase().includes(needle))
    }

    // ── singleton store ────────────────────────────────────────────────────
    const panelStore = (() => {
      const listeners = new Set()
      let snapshot = { status: 'idle', data: null, error: null, fetchedAt: 0 }
      const ui = {
        selectedDeviceId: '',
        search: '',
        sort: 'attention',
        expandedAttention: false,
        view: 'list',
        section: ''
      }
      let inflight = null
      let lastStartedAt = 0
      let lastNavigationAt = 0
      let pollTimer = null
      let pollRetain = 0
      let visibilityBound = false

      const emit = () => {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // A broken subscriber must not starve the others.
          }
        }
      }
      const setSnapshot = (next) => {
        snapshot = typeof next === 'function' ? next(snapshot) : next
        emit()
      }
      const setUi = (patch) => {
        let changed = false
        for (const [key, value] of Object.entries(patch)) {
          if (ui[key] !== value) {
            ui[key] = value
            changed = true
          }
        }
        if (changed) emit()
      }

      const pollInterval = () => {
        const raw = Number(snapshot.data?.settings?.pollIntervalMs)
        const value = Number.isFinite(raw) && raw >= 1000 ? raw : PANEL_POLL_FALLBACK_MS
        return Math.min(Math.max(Math.round(value), 1000), 120000)
      }
      const clearPoll = () => {
        if (pollTimer !== null) {
          clearTimeout(pollTimer)
          pollTimer = null
        }
      }
      const schedulePoll = () => {
        clearPoll()
        if (pollRetain <= 0) return
        pollTimer = setTimeout(() => {
          pollTimer = null
          if (pollRetain <= 0) return
          if (typeof document !== 'undefined' && document.hidden) return
          void refresh({ force: true }).then(() => schedulePoll())
        }, pollInterval())
      }
      const onVisibility = () => {
        if (pollRetain <= 0) return
        if (typeof document !== 'undefined' && document.hidden) {
          clearPoll()
          return
        }
        void refresh({ force: true }).then(() => schedulePoll())
      }
      const bindVisibility = () => {
        if (visibilityBound || typeof document === 'undefined') return
        visibilityBound = true
        document.addEventListener('visibilitychange', onVisibility)
      }
      const unbindVisibility = () => {
        if (!visibilityBound || typeof document === 'undefined') return
        visibilityBound = false
        document.removeEventListener('visibilitychange', onVisibility)
      }

      // Release one poll retain through a closure rather than a bare sibling
      // method name: the cleanup returned by `startPolling()` may run detached
      // from the store object, and `stopPolling` is only a shorthand method name
      // (not a binding). Calling it bare used to throw `ReferenceError:
      // stopPolling is not defined` inside React's effect cleanup and crashed
      // the DSH root slot.
      const releasePoll = () => {
        pollRetain = Math.max(0, pollRetain - 1)
        if (pollRetain === 0) {
          clearPoll()
          unbindVisibility()
        }
      }

      // `force` bypasses the throttle but never the in-flight request: a burst of
      // clicks and the poller share one `/overview` round trip.
      function refresh(options = {}) {
        const force = Boolean(options && options.force)
        if (inflight) return inflight
        if (!force && Date.now() - lastStartedAt < PANEL_REFRESH_THROTTLE_MS) {
          return Promise.resolve(snapshot)
        }
        lastStartedAt = Date.now()
        if (!snapshot.data) {
          setSnapshot({ status: 'loading', data: null, error: null, fetchedAt: snapshot.fetchedAt })
        }
        inflight = api('GET', '/ssh-remote/overview')
          .then((data) => {
            const next = {
              status: 'ready',
              data: {
                hosts: Array.isArray(data?.hosts) ? data.hosts : [],
                workspaces: Array.isArray(data?.workspaces) ? data.workspaces : [],
                settings: data?.settings || null,
                generatedAt: String(data?.generatedAt || '')
              },
              error: null,
              fetchedAt: Date.now()
            }
            setSnapshot(next)
            // Forwards autostart (F.5): 65 owns the per-device online-cycle
            // dedupe and clears the mark when a device goes offline, so handing
            // it every snapshot is safe and exactly what its trigger expects.
            if (typeof syncForwardsAutostart === 'function') {
              for (const host of next.data.hosts) {
                try {
                  syncForwardsAutostart(host)
                } catch {
                  // Forwards are a separate surface: a failure must not break the poll.
                }
              }
            }
            return next
          })
          .catch((error) => {
            const next = {
              status: snapshot.data ? 'ready' : 'error',
              data: snapshot.data,
              error: panelErrorOf(error),
              fetchedAt: snapshot.fetchedAt
            }
            setSnapshot(next)
            return next
          })
          .finally(() => {
            inflight = null
          })
        return inflight
      }

      const touchNavigation = () => {
        lastNavigationAt = Date.now()
      }

      return {
        getSnapshot() {
          return snapshot
        },
        getState() {
          return { ...ui }
        },
        subscribe(listener) {
          if (typeof listener !== 'function') return () => {}
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        refresh,
        startPolling() {
          pollRetain += 1
          bindVisibility()
          if (pollRetain === 1) {
            schedulePoll()
          }
          if (Date.now() - snapshot.fetchedAt > PANEL_REFRESH_THROTTLE_MS) void refresh({ force: true })
          return releasePoll
        },
        stopPolling() {
          releasePoll()
        },
        setSearch(value) {
          setUi({ search: String(value ?? '') })
        },
        setSort(value) {
          setUi({ sort: PANEL_SORT_KEYS.includes(value) ? value : 'attention' })
        },
        setExpandedAttention(value) {
          setUi({ expandedAttention: Boolean(value) })
        },
        navigate(options = {}) {
          const deviceId = options.deviceId === undefined || options.deviceId === null ? '' : String(options.deviceId)
          const section = options.section === undefined || options.section === null ? '' : String(options.section)
          touchNavigation()
          setUi(deviceId
            ? { selectedDeviceId: deviceId, view: 'detail', section }
            : { selectedDeviceId: '', view: 'list', section: '' })
        },
        showList() {
          touchNavigation()
          setUi({ view: 'list', section: '', selectedDeviceId: '' })
        },
        setSection(section) {
          setUi({ section: String(section || '') })
        },
        hasRecentNavigation(maxAgeMs = 1500) {
          return Boolean(lastNavigationAt && Date.now() - lastNavigationAt < maxAgeMs)
        },
        async saveHost(host) {
          try {
            const result = await api('POST', '/ssh-remote/hosts/save', { host })
            if (host?.id && host.name) {
              // Display-only optimistic patch: the next refresh replaces it.
              setSnapshot((current) => {
                const data = panelDataOf(current)
                if (!data.hosts.some((row) => row.id === host.id)) return current
                return {
                  ...current,
                  data: {
                    ...data,
                    hosts: data.hosts.map((row) => (row.id === host.id ? { ...row, name: host.name } : row))
                  }
                }
              })
            }
            void refresh({ force: true })
            return result
          } catch (error) {
            throw panelFailure(error)
          }
        },
        async deleteHost(hostId) {
          try {
            const result = await api('POST', '/ssh-remote/hosts/delete', { id: hostId })
            void refresh({ force: true })
            return result
          } catch (error) {
            throw panelFailure(error)
          }
        },
        async hostAction(hostId, op, extra = {}) {
          try {
            const result = await api('POST', '/ssh-remote/hosts/action', { id: hostId, op, ...extra })
            void refresh({ force: true })
            if (typeof loadRowMeta === 'function') {
              Promise.resolve(loadRowMeta(true))
                .then(() => {
                  if (typeof scheduleRowDecorate === 'function') scheduleRowDecorate()
                })
                .catch(() => {})
            }
            return result
          } catch (error) {
            throw panelFailure(error)
          }
        },
        async workspaceAction(op, workspaceId, extra = {}) {
          try {
            const result = await api('POST', '/ssh-remote/workspaces/action', { op, id: workspaceId, ...extra })
            if (typeof scheduleRowDecorate === 'function') scheduleRowDecorate(true)
            void refresh({ force: true })
            return result
          } catch (error) {
            throw panelFailure(error)
          }
        },
        async renameWorkspace(workspaceId, name) {
          try {
            const result = await api('POST', '/ssh-remote/workspaces/rename', { id: workspaceId, name })
            void refresh({ force: true })
            return result
          } catch (error) {
            throw panelFailure(error)
          }
        },
        async pinWorkspace(workspaceId, pinned) {
          try {
            const result = await api('POST', '/ssh-remote/workspaces/pin', { id: workspaceId, pinned })
            setSnapshot((current) => {
              const data = panelDataOf(current)
              if (!data.workspaces.some((row) => row.id === workspaceId)) return current
              return {
                ...current,
                data: {
                  ...data,
                  workspaces: data.workspaces.map((row) => (row.id === workspaceId ? { ...row, pinned } : row))
                }
              }
            })
            void refresh({ force: true })
            return result
          } catch (error) {
            throw panelFailure(error)
          }
        },
        // Preferences apply optimistically and persist in the background; a
        // failed write rolls the switch back (same contract as the old settings
        // page). Returns the persisted settings.
        async updateSettings(patch) {
          const previous = panelDataOf(snapshot).settings
          const optimistic = { ...(previous || {}), ...(patch || {}) }
          setSnapshot((current) => ({
            ...current,
            data: { ...panelDataOf(current), settings: optimistic }
          }))
          try {
            const result = await api('POST', '/ssh-remote/settings', { settings: patch || {} })
            if (result?.settings) {
              setSnapshot((current) => ({
                ...current,
                data: { ...panelDataOf(current), settings: result.settings }
              }))
              if (typeof loadRowMeta === 'function') {
                Promise.resolve(loadRowMeta(true))
                  .then(() => {
                    if (typeof decorateRemoteRows === 'function') decorateRemoteRows()
                  })
                  .catch(() => {})
              }
            }
            return result
          } catch (error) {
            setSnapshot((current) => ({
              ...current,
              data: { ...panelDataOf(current), settings: previous }
            }))
            throw panelFailure(error)
          }
        },
        async openWorkspace(workspace) {
          if (!workspace?.id) throw panelFailure(new Error(t('common.unknownError')))
          try {
            return await api('POST', '/ssh-remote/workspaces/open', { id: workspace.id })
          } catch (error) {
            throw panelFailure(error)
          }
        },
        openTerminal(options = {}) {
          if (typeof openRemoteTerminal === 'function') {
            const opened = openRemoteTerminal(options)
            if (opened === false) {
              throw panelFailure(Object.assign(new Error(t('panel.terminalUnavailable')), { retryable: false }))
            }
            return opened
          }
          throw panelFailure(Object.assign(new Error(t('panel.terminalUnavailable')), { retryable: false }))
        },
        openFiles(workspace) {
          if (typeof openWorkspaceFiles === 'function') {
            const opened = openWorkspaceFiles(workspace)
            if (opened === false) {
              throw panelFailure(Object.assign(new Error(t('panel.filesUnavailable')), { retryable: false }))
            }
            return opened
          }
          throw panelFailure(Object.assign(new Error(t('panel.filesUnavailable')), { retryable: false }))
        },
        warmHost(hostId) {
          return panelWarmHost(hostId)
        }
      }
    })()

    // Warm the pooled SSH connection when the pointer enters a device row: the
    // next wizard/folder-picker starts on a live socket. One warm per host per
    // minute; the probe itself is deduped server-side.
    const panelWarmAt = new Map() // hostId -> last warm timestamp (60s throttle)
    async function panelWarmHost(hostId) {
      if (!hostId) return
      const last = panelWarmAt.get(hostId) || 0
      if (Date.now() - last < 60000) return
      panelWarmAt.set(hostId, Date.now())
      try {
        await api('POST', '/ssh-remote/hosts/warm', { id: hostId })
      } catch {
        // Warming is an optimisation; a failure is not user-visible.
      }
    }

    function usePanelSnapshot() {
      const [snapshot, setSnapshot] = useState(() => panelStore.getSnapshot())
      useEffect(() => panelStore.subscribe(() => setSnapshot(panelStore.getSnapshot())), [])
      return snapshot
    }

    function usePanelUiState() {
      const [ui, setUi] = useState(() => panelStore.getState())
      useEffect(() => panelStore.subscribe(() => setUi(panelStore.getState())), [])
      return ui
    }

    // Mount helper for a panel surface: subscribes to the snapshot and keeps the
    // shared poller alive exactly as long as at least one surface is mounted.
    function usePanelSurface() {
      const snapshot = usePanelSnapshot()
      useEffect(() => panelStore.startPolling(), [])
      return snapshot
    }