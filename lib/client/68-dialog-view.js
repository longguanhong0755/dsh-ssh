// part: 68-dialog-view -- RemoteDialog: derived view values and import hand-off
      const needle = query.trim().toLowerCase()
      const matches = (...parts) => !needle || parts.filter(Boolean).join(' ').toLowerCase().includes(needle)
      const filteredHosts = visibleHosts(hosts).filter((host) => matches(host.name, host.host, host.username, host.distro, host.user, host.container, host.image))
      const filteredAliases = aliases.filter((alias) => matches(alias.alias, alias.host, alias.username))
      const filteredDistros = (supportsWsl() ? discovery.wsl.distros || [] : []).filter((row) => matches(row.name))
      const filteredContainers = (discovery.docker.containers || []).filter((row) => matches(row.name, row.id, row.image))
      const activeHost = hostOf(dirHostId) || (editingId ? hostOf(editingId) : null)
      const activeKind = activeHost ? kindOfrow(activeHost) : kindOfrow(form)
      const deviceLabel = activeHost ? targetLabelFor(activeHost) : targetLabelFor(form)
      const flowIdle = bg.phase === 'idle'
      const displayPhases = flowIdle ? phases : bg.phases
      const displayLines = flowIdle ? connectLog : bg.lines.join('\n')
      const displayError = flowIdle ? error : (bg.error || error)
      // The mapped error title and its reason are rendered as two lines
      // (`remote.error.<code>` + `.reason`), e.g. while the remote service updates.
      const displayErrorReason = flowIdle ? '' : (bg.errorReason || '')
      // The error catalog's next step; shown under the reason line.
      const displayErrorHint = flowIdle ? '' : (bg.errorHint || '')
      // Spec T: which link of the chain failed and the action the Host named.
      // Both come from the error body and stay empty when the Host omits them.
      const displayErrorStage = flowIdle ? '' : errorStageLabel(bg.errorStage)
      const displayErrorAction = flowIdle ? '' : errorActionLabel(bg.errorAction)
      const deployActive = displayPhases.some((row) => row.key === 'deploy' && row.status === 'active')
      const createActive = displayPhases.some((row) => row.key === 'create' && row.status === 'active')
      const wizardName = activeHost?.name || form.name || deviceLabel
      // Preview line: SSH user@host:port, WSL distribution, Docker container.
      const previewTarget = (kind, row) => {
        if (kind === 'wsl') return String(row.distro ?? row.wslDistro ?? '').trim() || null
        if (kind === 'docker') return String(row.dockerMode === 'manual' ? row.manualContainer : (row.container || row.manualContainer) || '').trim() || null
        return row.host ? `${row.username || 'user'}@${row.host}:${row.port || 22}` : null
      }
      const header = step === 'device'
        ? { title: t('z.title.device'), desc: t('z.desc.device') }
        : step === 'settings'
          ? deviceManagement
            ? { title: t('z.settings.newConnection'), desc: '' }
            : { title: t('z.title.settings'), preview: previewTarget(activeKind, form), kind: activeKind }
          : step === 'directory'
            ? { title: t('z.title.directory'), desc: t('z.desc.directory', { method: wizardName }), kind: activeKind }
            : {
                title: t('z.title.connecting'),
                kind: bg.phase === 'idle' ? activeKind : (bg.targetKind || activeKind),
                desc: cancelled
                  ? t('z.cancelled')
                  : displayError
                    ? t('z.desc.failed')
                    : bg.phase === 'done'
                      ? t('z.connectedTo', { device: wizardName })
                      // The subtitle names the line type (SSH / WSL / Docker), not
                      // the full user@host target.
                      : t('z.connectingVia', { method: kindLabel(bg.phase === 'idle' ? activeKind : (bg.targetKind || activeKind)) })
              }

      // 0.5.0 C.3 replaced the old inline alias menu with the full import
      // dialog. 69's trigger still flips `importOpen` (and 67 still owns the
      // outside-click/Esc chain), so this part of the split RemoteDialog just
      // hands the click over to the standalone dialog and keeps the legacy
      // button state honest while it opens.
      useEffect(() => {
        if (!importOpen) return undefined
        setImportOpen(false)
        void openImportDialog({ mode: 'add' })
          .then((outcome) => {
            if (!outcome) return
            if (typeof onManaged === 'function') onManaged(null)
            else if (typeof onClose === 'function') onClose()
          })
          .catch(() => {})
        return undefined
      }, [importOpen, onManaged, onClose])

      // 70 still renders this node as a child of the wizard shell; the import
      // UI now lives in its own overlay (56), so the slot stays empty.
      const importMenuNode = null
