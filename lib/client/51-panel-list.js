// part: 51-panel-list -- PanelList: device list page (title, search, needs-attention, rows, footer)
    // ── Device list page ───────────────────────────────────────────────────
    // B.4/B.5/B.9: title row + summary, search + sort, the needs-attention block
    // (max four rows, expandable), the device rows, and the fixed bottom bar.
    // The row is a three-line stack under 360px and a two-line grid above it;
    // the width query lives in 31-styles-panel.js.
    const PANEL_ATTENTION_ACTION_LABEL = {
      retry: 'panel.attention.action.retry',
      reconnect: 'panel.attention.action.reconnect',
      update: 'panel.attention.action.update',
      logs: 'panel.attention.action.logs',
      view: 'panel.attention.action.view'
    }

    function panelAttentionActionLabel(item) {
      return t(PANEL_ATTENTION_ACTION_LABEL[item?.action] || PANEL_ATTENTION_ACTION_LABEL.view)
    }

    // The row menu keeps the old device-card actions that still make sense on a
    // device row; opening the terminal needs one of its projects.
    function panelRowMenuItems(snapshot, host) {
      return [
        {
          id: 'terminal',
          label: t('panel.detail.openTerminal'),
          icon: h(Icon, { name: 'terminal', size: 14 })
        },
        { id: 'edit', label: t('device.edit'), icon: h(Icon, { name: 'edit', size: 14 }) },
        { id: 'delete', label: t('device.removeDevice'), icon: h(Icon, { name: 'trash', size: 14 }), danger: true }
      ]
    }

    function NeedAttentionSection({ items = [], expanded = false, onOpen, onAction, onToggle } = {}) {
      if (!items.length) return null
      const shown = expanded ? items : items.slice(0, PANEL_ATTENTION_LIMIT)
      const rest = items.length - shown.length
      return h('section', { className: 'sshR-panel-attention', 'aria-label': t('panel.attentionTitle') },
        h('div', { className: 'sshR-panel-attention-head' },
          h('h3', { className: 'sshR-panel-attention-title' }, t('panel.attentionTitle')),
          h('span', { className: 'sshR-panel-attention-count' }, String(items.length))
        ),
        h('ul', { className: 'sshR-panel-attention-list', role: 'list' },
          shown.map((item) => h('li', { key: item.hostId, role: 'listitem', className: 'sshR-panel-attention-item' },
            h(StateDot, { tone: item.tone, size: 8, className: 'sshR-panel-attention-dot' }),
            h('button', {
              type: 'button',
              className: 'sshR-panel-attention-main',
              title: item.detail ? `${item.reason} · ${item.detail}` : item.reason,
              onClick: () => onOpen?.(item)
            },
              h('span', { className: 'sshR-panel-attention-name' }, item.hostName),
              h('span', { className: 'sshR-panel-attention-reason' },
                item.detail ? `${item.reason} · ${item.detail}` : item.reason)
            ),
            h('span', { className: 'sshR-panel-attention-action' },
              h('button', {
                type: 'button',
                className: 'sshR-panel-linkbtn',
                onClick: () => onAction?.(item)
              }, panelAttentionActionLabel(item))
            )
          ))
        ),
        items.length > PANEL_ATTENTION_LIMIT
          ? h('button', {
              type: 'button',
              className: 'sshR-panel-attention-more sshR-panel-linkbtn',
              onClick: () => onToggle?.(!expanded)
            }, rest > 0
              ? t('panel.attentionMore', { count: rest })
              : t('panel.attentionLess'))
          : null
      )
    }

    // Moved from the old device cards: the two device-page preferences live at
    // the bottom of the settings surface only.
    function PanelPreferences({ settings, onChange } = {}) {
      const rows = [
        {
          key: 'hideProjectDeviceNames',
          title: t('device.hideProjectDeviceNames'),
          description: t('device.hideProjectDeviceNamesDescription')
        },
        {
          key: 'startupAutoReconnect',
          title: t('device.startupAutoReconnect'),
          description: t('device.startupAutoReconnectDescription')
        }
      ]
      return h('section', { className: 'sshR-panel-prefs', 'aria-label': t('panel.prefsTitle') },
        h('h3', { className: 'sshR-panel-prefs-title' }, t('panel.prefsTitle')),
        rows.map((row) => h('div', { key: row.key, className: 'sshR-panel-pref' },
          h('div', { className: 'sshR-panel-pref-copy' },
            h('p', { className: 'sshR-panel-pref-desc' }, row.description)
          ),
          h(Switch, {
            checked: Boolean(settings?.[row.key]),
            label: row.title,
            onChange: (value) => onChange?.(row.key, value)
          })
        ))
      )
    }

    function PanelList({
      surface = 'settings',
      snapshot,
      onCreate,
      onEdit,
      onDelete,
      onImport,
      onOpenDevice,
      onAttentionAction,
      onOpenTerminal,
      onDismissOnboarding,
      onPreferenceChange,
      onFlash,
      openSettings
    } = {}) {
      const ui = usePanelUiState()
      const [menu, setMenu] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const [knownCount, setKnownCount] = useState(null)
      const focusIndexRef = useRef(-1)
      const rowRefs = useRef(new Map())
      const pageRef = useRef(null)
      const menuAnchorRef = useRef(null)

      const data = panelDataOf(snapshot)
      const settings = data.settings || null
      const allHosts = typeof visibleHosts === 'function' ? visibleHosts(data.hosts) : data.hosts
      const visibleIds = new Set(allHosts.map((host) => host.id))
      const attention = panelAttentionItems(snapshot).filter((item) => visibleIds.has(item.hostId))
      const sorted = panelSortHosts(snapshot, ui.sort)
        .filter((row) => panelMatchesQuery(row.host, data.workspaces, ui.search))
        .filter((row) => allHosts.some((host) => host.id === row.host.id))
      const projectCount = data.workspaces.length
      const summary = allHosts.length
        ? t('panel.summary', { devices: allHosts.length, projects: projectCount })
        : t('panel.summaryEmpty')
      const summaryText = attention.length
        ? `${summary} · ${t('panel.summaryAttention', { count: attention.length })}`
        : summary

      // The known-host count is a one-shot read: it only changes after the dialog
      // confirms/forgets an entry, so refetch it then.
      const loadKnownCount = useCallback(async () => {
        try {
          const result = await api('GET', '/ssh-remote/known-hosts')
          setKnownCount(Array.isArray(result?.entries) ? result.entries.length : null)
        } catch {
          setKnownCount(null)
        }
      }, [])
      useEffect(() => { void loadKnownCount() }, [loadKnownCount])

      useEffect(() => () => {
        focusIndexRef.current = -1
        rowRefs.current.clear()
      }, [])

      const focusRow = (index) => {
        const row = sorted[index]
        if (!row) return
        focusIndexRef.current = index
        rowRefs.current.get(row.host.id)?.focus?.()
      }
      const moveFocus = (delta) => {
        if (!sorted.length) return
        const next = focusIndexRef.current < 0
          ? 0
          : Math.min(sorted.length - 1, Math.max(0, focusIndexRef.current + delta))
        focusRow(next)
      }
      const focusSearch = () => {
        pageRef.current?.querySelector('.sshR-panel-search .sshR-fieldInput,.sshR-panel-search input')?.focus?.()
      }
      const onRowKeyDown = (event, row, index) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          focusIndexRef.current = index
          moveFocus(1)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          focusIndexRef.current = index
          moveFocus(-1)
          return
        }
        if (event.key === 'Enter') {
          event.preventDefault()
          onOpenDevice?.(row.host.id)
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          focusSearch()
        }
      }

      const openMenu = (event, host) => {
        const anchor = event?.currentTarget || event?.target
        if (!anchor) return
        menuAnchorRef.current = anchor
        setMenu({ hostId: host.id })
      }
      const menuHost = menu ? data.hosts.find((host) => host.id === menu.hostId) || null : null
      const onMenuSelect = (action) => {
        const host = menuHost
        setMenu(null)
        if (!host) return
        if (action === 'delete') onDelete?.(host)
        else if (action === 'edit') onEdit?.(host)
        else if (action === 'terminal') onOpenTerminal?.(host)
      }

      const refreshNow = async () => {
        setRefreshing(true)
        try {
          await panelStore.refresh({ force: true })
        } finally {
          setRefreshing(false)
        }
      }

      const openKnownHosts = async () => {
        if (typeof openKnownHostsDialog !== 'function') return
        try {
          await openKnownHostsDialog()
        } catch (error) {
          onFlash?.(errorMessage(error))
        }
        void loadKnownCount()
      }

      const titleRow = h('div', { className: 'sshR-panel-head-row' },
        // The settings page already renders the section label (settings.title);
        // keep the same heading for screen readers but do not repeat it visually.
        surface === 'settings'
          ? h('h3', { className: 'sshR-sr-only' }, t('panel.heading'))
          : h('h3', { className: 'sshR-panel-title' }, t('panel.heading')),
        h('span', { className: 'sshR-panel-head-count' }, summaryText),
        h('span', { className: 'sshR-panel-spacer' }),
        h('div', { className: 'sshR-panel-head-actions' },
          surface === 'sidebar' ? h(IconBtn, {
            name: 'search',
            title: t('quick.title'),
            onClick: () => openQuickConnect()
          }) : null,
          h(IconBtn, {
            name: 'rotate',
            title: t('panel.refreshTitle'),
            disabled: refreshing,
            onClick: refreshNow
          }),
          h(Btn, {
            kind: 'primary',
            size: 'sm',
            icon: h(Icon, { name: 'plus', size: 14 }),
            onClick: onCreate
          }, t('panel.new'))
        )
      )

      const toolbar = h('div', { className: 'sshR-panel-toolbar' },
        h('div', { className: 'sshR-panel-search' },
          h('span', { className: 'sshR-panel-search-icon' }, h(Icon, { name: 'search', size: 14 })),
          h(Input, {
            value: ui.search,
            placeholder: t('panel.searchPlaceholder'),
            'aria-label': t('panel.searchLabel'),
            className: 'sshR-panel-search-input',
            onKeyDown: (event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                focusRow(0)
              }
              if (event.key === 'Escape' && ui.search) {
                event.preventDefault()
                panelStore.setSearch('')
              }
            },
            onChange: (value) => panelStore.setSearch(value)
          }),
          ui.search
            ? h(IconBtn, { name: 'x', size: 12, title: t('panel.searchClear'), onClick: () => panelStore.setSearch('') })
            : null
        ),
        h(Select, {
          className: 'sshR-panel-sort',
          label: t('panel.sortLabel'),
          value: ui.sort,
          options: [
            { value: 'attention', label: t('panel.sort.attention') },
            { value: 'name', label: t('panel.sort.name') },
            { value: 'recent', label: t('panel.sort.recent') },
            { value: 'projects', label: t('panel.sort.projects') }
          ],
          onChange: (value) => panelStore.setSort(value)
        }),
        h('span', { className: 'sshR-sr-only' }, t('panel.sortLabel'))
      )

      const staleError = snapshot.data && snapshot.error
        ? h(ErrorRow, {
            message: snapshot.error.message,
            // Keep the Host's actionable hint even when stage/action are present.
            detail: [errorDetailOf(snapshot.error), snapshot.error.hint].filter(Boolean).join(' · '),
            code: snapshot.error.code,
            onRetry: snapshot.error.retryable === false ? null : refreshNow
          })
        : null

      let content
      if (!snapshot.data) {
        content = snapshot.status === 'error'
          ? h(ErrorRow, {
              message: snapshot.error?.message || t('panel.loadFailed'),
              detail: [errorDetailOf(snapshot.error), snapshot.error?.hint].filter(Boolean).join(' · '),
              code: snapshot.error?.code,
              onRetry: snapshot.error?.retryable === false ? null : refreshNow
            })
          : h('div', { className: 'sshR-panel-loading', role: 'status', 'aria-busy': 'true' },
              h(Spinner, { size: 16 }),
              h('span', { className: 'sshR-panel-loading-text' }, t('panel.loading'))
            )
      } else if (!allHosts.length) {
        content = h('div', { className: 'sshR-panel-empty-wrap' },
          h(EmptyState, {
            icon: h(Icon, { name: 'server', size: 24 }),
            title: t('panel.emptyTitle'),
            hint: t('panel.emptyHint'),
            action: [
              h(Btn, { key: 'create', kind: 'primary', size: 'sm', onClick: onCreate }, t('panel.emptyCreate')),
              h(Btn, { key: 'import', kind: 'outline', size: 'sm', onClick: onImport }, t('panel.emptyImport'))
            ]
          })
        )
        if (typeof OnboardingCard === 'function' && settings?.onboarded !== true) {
          content = h('div', { className: 'sshR-panel-empty-wrap' },
            content,
            h(OnboardingCard, { onCreate, onDismiss: onDismissOnboarding })
          )
        }
      } else if (!sorted.length) {
        content = h(EmptyState, {
          icon: h(Icon, { name: 'search', size: 20 }),
          title: t('panel.noMatch', { query: ui.search }),
          action: h(Btn, { kind: 'outline', size: 'sm', onClick: () => panelStore.setSearch('') }, t('panel.searchClear'))
        })
      } else {
        content = h('ul', {
          className: 'sshR-panel-list',
          role: 'list',
          'aria-label': t('panel.list.label'),
          'aria-busy': snapshot.status === 'loading' ? 'true' : undefined
        },
          sorted.map((row, index) => {
            const host = row.host
            const projects = panelProjectsOf(snapshot, host.id)
            const lastOnline = host.lastOnlineAt ? fmtRelative(host.lastOnlineAt) : ''
            const routes = Array.isArray(host.routes) ? host.routes.length : 0
            return h('li', { key: host.id, role: 'listitem', className: 'sshR-panel-li' },
              h('div', {
                ref: (node) => {
                  if (node) rowRefs.current.set(host.id, node)
                  else rowRefs.current.delete(host.id)
                },
                className: `sshR-panel-row${ui.selectedDeviceId === host.id ? ' is-selected' : ''}`,
                tabIndex: 0,
                'data-selected': ui.selectedDeviceId === host.id ? 'true' : undefined,
                'aria-label': `${host.name} ${typeof targetLabelFor === 'function' ? targetLabelFor(host) : ''}`,
                onFocus: () => { focusIndexRef.current = index },
                onPointerEnter: () => { void panelStore.warmHost(host.id) },
                onKeyDown: (event) => onRowKeyDown(event, row, index),
                onClick: () => onOpenDevice?.(host.id)
              },
                h('div', { className: 'sshR-panel-row-top' },
                  h('span', { className: 'sshR-panel-name sshR-truncate' }, host.name),
                  host.isDefault ? h(Tag, { tone: 'neutral', className: 'sshR-panel-default-tag' }, t('panel.defaultTag')) : null,
                  h('span', { className: 'sshR-panel-state', 'data-tone': row.presence.tone },
                    h(StateDot, { tone: row.presence.tone, size: 8 }),
                    h('span', { className: 'sshR-panel-state-label' }, row.presence.label),
                    !row.presence.online
                      ? h('span', { className: 'sshR-panel-state-time' }, lastOnline || t('panel.neverOnline'))
                      : null
                  )
                ),
                h('div', { className: 'sshR-panel-row-addr' },
                  h('span', { className: 'sshR-mono sshR-truncate' }, typeof targetLabelFor === 'function' ? targetLabelFor(host) : ''),
                  routes > 1 ? h('span', { className: 'sshR-panel-routes' }, `· ${t('panel.routesCount', { count: routes })}`) : null
                ),
                h('div', { className: 'sshR-panel-row-meta' },
                  h('span', { className: 'sshR-panel-field' },
                    h('span', { className: 'sshR-panel-field-label' }, t('panel.fields.projects')),
                    h('span', { className: 'sshR-panel-field-value' }, String(host.projectCount ?? projects.length))
                  ),
                  h('span', { className: 'sshR-panel-field' },
                    h('span', { className: 'sshR-panel-field-label' }, t('panel.fields.service')),
                    h('span', { className: 'sshR-panel-field-value', 'data-tone': row.service.tone }, row.service.label)
                  ),
                  h('span', { className: 'sshR-panel-field' },
                    h('span', { className: 'sshR-panel-field-label' }, t('panel.fields.version')),
                    h('span', { className: 'sshR-panel-field-value', 'data-tone': row.version.tone }, row.version.label || '—')
                  )
                ),
                h('div', {
                  className: 'sshR-panel-row-menu',
                  onClick: (event) => event.stopPropagation(),
                  onKeyDown: (event) => event.stopPropagation()
                },
                  h(IconBtn, {
                    name: 'more',
                    title: t('row.more'),
                    onClick: (event) => openMenu(event, host)
                  })
                )
              )
            )
          })
        )
      }

      const footer = h('footer', { className: 'sshR-panel-bottom' },
        h('button', {
          type: 'button',
          className: 'sshR-panel-footer-btn',
          disabled: typeof openKnownHostsDialog !== 'function',
          title: typeof openKnownHostsDialog === 'function' ? t('panel.knownHosts') : t('panel.knownHostsUnavailable'),
          onClick: openKnownHosts
        },
          h(Icon, { name: 'server', size: 14 }),
          h('span', null, t('panel.knownHostsCount', { count: knownCount == null ? '—' : knownCount }))
        ),
        h('span', { className: 'sshR-panel-spacer' }),
        surface !== 'settings' && openSettings
          ? h('button', {
              type: 'button',
              className: 'sshR-panel-footer-btn',
              title: t('panel.settings'),
              onClick: () => openSettings()
            }, t('panel.settings'))
          : null
      )

      return h('div', { ref: pageRef, className: 'sshR-panel-page' },
        h('header', { className: 'sshR-panel-head' },
          titleRow
        ),
        h(ScrollArea, { className: 'sshR-panel-body' },
          toolbar,
          staleError,
          attention.length
            ? h(NeedAttentionSection, {
                items: attention,
                expanded: ui.expandedAttention,
                onOpen: (item) => onOpenDevice?.(item.hostId, item.section),
                onAction: onAttentionAction,
                onToggle: (value) => panelStore.setExpandedAttention(value)
              })
            : null,
          content,
          surface === 'settings' ? h(PanelPreferences, { settings, onChange: onPreferenceChange }) : null
        ),
        footer,
        menuHost && typeof AnchoredMenu === 'function'
          ? h(AnchoredMenu, {
              open: true,
              anchorRef: menuAnchorRef,
              align: 'end',
              width: 220,
              estimatedHeight: 240,
              className: 'rem-import-menu rem-device-menu',
              onClose: () => setMenu(null)
            },
              panelRowMenuItems(snapshot, menuHost).map((item) => h(MenuItem, {
                key: item.id,
                icon: item.icon,
                disabled: item.disabled,
                disabledReason: item.disabledReason,
                danger: item.danger,
                onSelect: () => {
                  setMenu(null)
                  onMenuSelect(item.id)
                }
              }, item.label))
            )
          : null
      )
    }