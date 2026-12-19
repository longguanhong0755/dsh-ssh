// part: 40-background-flow -- background connection flow and JobModal (the sidebar pill was removed in 0.5.0)
    // ── background connection flow ─────────────────────────────────────────
    // A connection stays alive when the wizard is minimized: the dialog is
    // only a view over this module-level flow, and a shell pill resumes it.
    const backgroundFlow = (() => {
      const listeners = new Set()
      const state = {
        phase: 'idle',
        kind: '',
        targetKind: 'ssh',
        title: '',
        device: '',
        hostId: '',
        path: '',
        name: '',
        jobId: '',
        lines: [],
        confirm: null,
        phases: [],
        result: null,
        workspace: null,
        error: '',
        // A failure carries a mapped title plus a separate reason line.
        errorCode: '',
        errorReason: '',
        // Next action from the Host's error catalog (lib/errors.js).
        errorHint: '',
        // Spec T stage/action tokens; '' when the Host did not send one.
        errorStage: '',
        errorAction: '',
        minimized: false,
        startedAt: 0,
        endedAt: 0
      }
      let runToken = 0
      let timer = null
      const emit = () => {
        for (const fn of [...listeners]) {
          try { fn() } catch { /* a stale subscriber must not break the flow */ }
        }
      }
      const update = (patch) => { Object.assign(state, patch); emit() }
      const stopTimer = () => { if (timer) { clearTimeout(timer); timer = null } }
      const sleep = (ms) => new Promise((resolve) => { timer = setTimeout(resolve, ms) })
      const setPhase = (key, status) => {
        const now = Date.now()
        update({
          phases: state.phases.map((row) => {
            if (row.key !== key || row.status === status) return row
            const times = row.times || {}
            if (status === 'active') times.start = times.start || now
            if (status === 'complete' || status === 'failed') times.end = times.end || now
            return { ...row, status, times }
          })
        })
      }
      const fail = (token, error) => {
        if (token !== runToken) return
        const message = errorMessage(error)
        update({
          phase: 'failed',
          error: message,
          errorCode: error?.code || '',
          errorReason: error?.reason || '',
          errorHint: error?.hint || '',
          // Spec T evidence; absent on older Hosts, so the dialog treats '' as
          // "no stage/action to show" instead of inventing one.
          errorStage: errorStageOf(error),
          errorAction: errorActionOf(error),
          lines: [...state.lines, message],
          phases: state.phases.map((row) => (row.status === 'active' ? { ...row, status: 'failed' } : row)),
          endedAt: Date.now()
        })
      }
      const pollJob = async (token, jobId) => {
        // 增量轮询：首包整段，之后只取 cursor 之后的新行；老 Host 自动退回整包。
        let cursor = null
        let lines = []
        let previousState = ''
        let failures = 0
        while (token === runToken) {
          // Keep the flow alive while hidden (it must finish), but stop paying
          // a request every 700 ms for a window nobody is looking at.
          if (typeof document !== 'undefined' && document.hidden) {
            await sleep(2000)
            continue
          }
          let data
          try {
            data = await api('GET', jobPollUrl(jobId, cursor))
          } catch (error) {
            if (token !== runToken) return
            // Plugin reload / host restart drops the in-memory job registry.
            // The operation may already have run: never tell the user to redo
            // it, and never re-POST the job — stop with an explicit warning.
            if (/job not found/iu.test(errorMessage(error))) {
              throw new Error(t('job.unconfirmedMissing'))
            }
            failures += 1
            if (failures >= JOB_MAX_LOOKUP_FAILURES) throw new Error(t('job.unconfirmed'))
            await sleep(Math.min(5000, 900 * (2 ** Math.min(failures, 3))))
            continue
          }
          if (token !== runToken) return
          const job = data.job
          if (!job || typeof job !== 'object' || Array.isArray(job) || !JOB_VALID_STATES.includes(job.state)) {
            failures += 1
            if (failures >= JOB_MAX_LOOKUP_FAILURES) throw new Error(t('job.unconfirmed'))
            await sleep(Math.min(5000, 900 * (2 ** Math.min(failures, 3))))
            continue
          }
          failures = 0
          const incremental = job.incremental === true && typeof job.cursor === 'number'
          const nextCursor = incremental ? job.cursor : null
          // 没有新行、状态也没变就不重渲染；轮询本身仍是 700ms。
          const changed = !incremental || nextCursor !== cursor || job.state !== previousState
          cursor = nextCursor
          previousState = job.state
          lines = mergeJobLines(lines, job, 240)
          if (changed) update({ lines })
          if (job.state === 'succeeded') {
            update({
              phase: 'done',
              result: job.result || null,
              workspace: job.result && job.result.id ? job.result : state.workspace,
              phases: state.phases.map((row) => ({ ...row, status: 'complete' })),
              endedAt: Date.now()
            })
            return
          }
          if (job.state === 'failed' || job.state === 'cancelled') {
            const failure = new Error(job.error || t('job.failed'))
            failure.code = job.errorCode || ''
            failure.reason = job.errorReason || ''
            failure.hint = job.errorHint || ''
            failure.retryable = job.errorRetryable
            failure.result = job.errorResult || (job.result && typeof job.result === 'object' ? job.result : null)
            throw failure
          }
          await sleep(700)
        }
      }
      const begin = (kind, options) => {
        runToken += 1
        stopTimer()
        const channelLabel = phaseChannelLabel(options.targetKind || 'ssh')
        const stages = [
          { key: 'channel', label: channelLabel, status: 'active' },
          { key: 'identify', label: t('z.phase.identify'), status: 'pending' },
          { key: 'deploy', label: t('z.phase.deploy'), status: 'pending' },
          { key: 'handshake', label: t('z.phase.handshake'), status: 'pending' },
          { key: 'workspace', label: t('z.phase.workspace'), status: 'pending' }
        ]
        // The connect phase stops at deploy; the create phase starts with the
        // channel already established and deploy being re-verified.
        const phases = kind === 'prepare'
          ? stages.slice(0, 3)
          : stages.map((row, index) => {
              if (index === 0 || index === 1) return { ...row, status: 'complete', times: { start: Date.now() - 1000, end: Date.now() } }
              if (index === 2) return { ...row, status: 'active', times: { start: Date.now() } }
              return row
            })
        update({
          phase: 'running',
          kind,
          targetKind: options.targetKind || 'ssh',
          title: kind === 'prepare' ? t('z.phase.deploy') : t('z.phase.create'),
          device: options.device || '',
          hostId: options.hostId || '',
          path: options.path || '',
          name: options.name || '',
          jobId: '',
          lines: [],
          confirm: null,
          phases,
          result: null,
          workspace: null,
          error: '',
          minimized: false,
          startedAt: Date.now(),
          endedAt: 0
        })
        return runToken
      }
      return {
        get snapshot() { return state },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        update,
        reset() {
          runToken += 1
          stopTimer()
          this.continuation = null
          update({
            phase: 'idle', kind: '', targetKind: 'ssh', title: '', device: '', hostId: '', path: '', name: '',
            jobId: '', lines: [], confirm: null, phases: [], result: null, workspace: null, error: '',
            minimized: false, startedAt: 0, endedAt: 0
          })
        },
        minimize() { update({ minimized: true }) },
        restore() { update({ minimized: false }) },
        async startPrepare(host, options = {}) {
          const token = begin('prepare', {
            device: targetLabelFor(host),
            targetKind: kindOfrow(host),
            hostId: host.id,
            path: options.path || host.defaultPath || '~'
          })
          try {
            this.update({ title: t('z.phase.deploy') })
            let probe = options.probe
            if (!probe) {
              const data = await api('POST', '/ssh-remote/hosts/test', { host: { id: host.id } })
              if (token !== runToken) return
              probe = data.probe || {}
            }
            update({
              lines: [
                `${t('z.connect')} ${targetLabelFor(host)}`,
                `${probe.platform || ''} ${probe.arch || ''} · Node ${probe.node || '—'} · ${probe.latencyMs ?? '?'}ms`
              ]
            })
            setPhase('channel', 'complete')
            setPhase('identify', 'active')
            const runtime = await this.gateInstallIfNeeded(token, host)
            if (runtime === 'gated') return
            await this.runPrepareJob(token, host)
          } catch (error) {
            fail(token, error)
          }
        },
        // Show an install-confirmation card inside the deploy stage before
        // touching the remote: target, version, path and size.
        async gateInstallIfNeeded(token, host) {
          const data = await api('POST', '/ssh-remote/hosts/runtime-check', { hostId: host.id })
          if (token !== runToken) return 'gated'
          const runtime = data.runtime || {}
          setPhase('identify', 'complete')
          if (runtime.present) return runtime
          setPhase('deploy', 'active')
          update({
            phase: 'confirm-install',
            confirm: {
              target: targetLabelFor(host),
              version: runtime.version || '',
              installPath: runtime.installPath || '',
              sizeBytes: runtime.sizeBytes ?? null,
              // An older runtime is already deployed: the device shows "needs
              // update" and the flow asks before replacing a working service.
              mode: runtime.outdated ? 'update' : 'install',
              fromVersion: runtime.installedVersion || ''
            }
          })
          this.continuation = { token, host, run: () => this.runPrepareJob(token, host) }
          return 'gated'
        },
        runPrepareJob(token, host) {
          setPhase('deploy', 'active')
          void (async () => {
            const data = await api('POST', '/ssh-remote/hosts/prepare', { hostId: host.id })
            if (token !== runToken) return
            update({ jobId: data.jobId })
            await pollJob(token, data.jobId)
          })().catch((error) => fail(token, error))
        },
        confirmInstall() {
          const pending = this.continuation
          if (!pending || pending.token !== runToken) return
          this.continuation = null
          update({ phase: 'running', confirm: null })
          pending.run()
        },
        cancelInstall() {
          this.continuation = null
          this.reset()
        },
        async startCreate(options = {}) {
          const token = begin('create', options)
          try {
            const host = options.host || null
            if (!host) throw new Error(t('common.hostNotFound'))
            const runtime = await this.gateInstallIfNeeded(token, host)
            if (runtime === 'gated') {
              // The create job includes the runtime install itself.
              this.continuation = {
                token,
                host,
                run: () => {
                  void (async () => {
                    const data = await api('POST', '/ssh-remote/workspaces/create', {
                      hostId: options.hostId,
                      remotePath: options.path,
                      name: options.name || undefined,
                      syncCredentials: options.syncCredentials !== false,
                      createIfMissing: options.createIfMissing !== false
                    })
                    if (token !== runToken) return
                    update({ jobId: data.jobId })
                    await pollJob(token, data.jobId)
                  })().catch((error) => fail(token, error))
                }
              }
              return
            }
            const data = await api('POST', '/ssh-remote/workspaces/create', {
              hostId: options.hostId,
              remotePath: options.path,
              name: options.name || undefined,
              syncCredentials: options.syncCredentials !== false,
              createIfMissing: options.createIfMissing !== false
            })
            if (token !== runToken) return
            update({ jobId: data.jobId })
            await pollJob(token, data.jobId)
          } catch (error) {
            fail(token, error)
          }
        }
      }
    })()

    function useBackgroundFlow() {
      const [snapshot, setSnapshot] = useState(backgroundFlow.snapshot)
      useEffect(() => backgroundFlow.subscribe(() => setSnapshot({ ...backgroundFlow.snapshot })), [])
      return snapshot
    }

    // A single dialog opener is enough: the create dialog lives either in the
    // status panel or in the workspace directory flow, and the shell pill asks
    // whichever one is mounted to reopen it.
    let dialogOpener = null
    let dialogPending = false
    // Set by the pill so the dialog knows it must resume the live background
    // flow instead of starting a fresh form.
    let dialogResumeFlow = false
    function setDialogOpener(opener) {
      if (typeof opener !== 'function') {
        dialogOpener = null
        return () => {}
      }
      const current = opener
      dialogOpener = current
      if (dialogPending) {
        dialogPending = false
        current()
      }
      // A surface that unmounts must not clear an opener registered later by
      // another surface (status panel vs. directory flow).
      return () => {
        if (dialogOpener === current) dialogOpener = null
      }
    }
    function requestRemoteDialog(openPanel) {
      if (dialogOpener) {
        dialogResumeFlow = true
        dialogOpener()
        return true
      }
      if (typeof openPanel !== 'function') {
        dialogResumeFlow = false
        return false
      }
      dialogPending = true
      dialogResumeFlow = true
      openPanel()
      return true
    }

    function JobModal({ jobId, title, onClose, onDone, onRetry, retrying }) {
      const { job, error } = useJob(jobId, onDone)
      const log = job ? job.lines.join('\n') : ''
      const state = job?.state || 'running'
      // A finished service action carries its per-workspace outcome either as
      // the error result (failed) or as the job result (succeeded/partial).
      const outcome = job
        ? (job.errorResult && Array.isArray(job.errorResult.items)
            ? job.errorResult
            : job.result && Array.isArray(job.result.items) ? job.result : null)
        : null
      // Only a failed action has anything to retry; succeeded workspaces are
      // never in the list. The recorded list also covers unconfirmed
      // workspaces: the Host re-probes each id and skips the ones already in
      // the desired state, but it may still retry an unconfirmed one.
      const retryable = Boolean(outcome && state === 'failed' && typeof onRetry === 'function' &&
        Array.isArray(outcome.retryWorkspaceIds) && outcome.retryWorkspaceIds.length &&
        outcome.items.some((item) => item && item.state === 'failed'))
      return h(Modal, {
        title: title || t('job.title'),
        onClose,
        wide: true,
        footer: h('button', {
          type: 'button',
          className: 'rem-btn rem-btn-default',
          onClick: onClose,
          disabled: state === 'running' || Boolean(retrying)
        }, t('job.close'))
      },
        h('div', { className: 'rem-conn-title-row' },
          state === 'running' ? h(Spinner, { size: 14 }) : null,
          h('span', null, state === 'running' ? t('job.running') : state === 'succeeded' ? t('job.succeeded') : state === 'unconfirmed' ? t('job.outcome.state.unconfirmed') : t('job.failed'))
        ),
        error ? h('div', { className: 'rem-error', style: { marginTop: 12 } }, h(Icon, { name: 'alert', size: 16 }), h('span', null, error)) : null,
        job?.error ? h('div', { className: 'rem-error', style: { marginTop: 12 } }, h(Icon, { name: 'alert', size: 16 }), h('span', null, job.error)) : null,
        outcome ? h('div', { style: { marginTop: 12 } },
          h('div', { className: 'rem-conn-title-row' }, h('span', null, t('job.outcome.title'))),
          ...outcome.items.map((item, index) => h('div', {
            key: `${item.workspaceId || index}-${index}`,
            className: 'rem-pre',
            style: { marginTop: 4 }
          }, `${item.name || item.workspaceId || ''} · ${item.state === 'succeeded' ? t('job.outcome.state.succeeded') : item.state === 'failed' ? t('job.outcome.state.failed') : t('job.outcome.state.unconfirmed')} · ${item.phase === 'stop' ? t('job.outcome.phase.stop') : t('job.outcome.phase.start')}${item.error ? ` · ${item.error}` : ''}`))
        ) : null,
        h('pre', { className: 'rem-pre' }, log || t('panel.loading')),
        h('div', { style: { marginTop: 10, display: 'flex', gap: 8 } },
          h('button', {
            type: 'button',
            className: 'rem-btn rem-btn-ghost rem-btn-sm',
            // UI-A11Y-10: never touch the clipboard API directly. A rejected call
            // (insecure context, permission denied) used to be an unhandled
            // rejection with no visible result. copyText() (35) tries every
            // clipboard lane and paints the shared aria-live failure notice with
            // common.copyFailed; the catch is the last-resort guard so even a
            // helper-level rejection cannot escape.
            onClick: () => {
              void copyText(log).catch(() => copyFailureNotice())
            }
          }, t('job.copyLog')),
          retryable ? h('button', {
            type: 'button',
            className: 'rem-btn rem-btn-default rem-btn-sm',
            disabled: Boolean(retrying) || state === 'running',
            onClick: () => {
              // Parent owns the POST; swallow its rejection here only so a
              // failed retry can never become an unhandled rejection. The
              // parent surfaces the error through its own notice.
              try {
                const pending = onRetry(outcome)
                if (pending && typeof pending.catch === 'function') pending.catch(() => {})
              } catch { /* parent handles visible errors */ }
            }
          }, retrying ? t('job.outcome.retrying') : t('job.outcome.retry')) : null
        )
      )
    }

    // A wizard minimized before it started a job (device/settings/directory)
    // is parked here so a reopened dialog continues where it stopped. The shell
    // pill that used to surface it was removed in 0.5.0 (spec B.3), so there is
    // no pill subscriber left; the parked value is still read by the dialog.
    let pausedWizard = null
    const pausedListeners = new Set()
    function setPausedWizard(value) {
      pausedWizard = value
      for (const fn of [...pausedListeners]) {
        try { fn() } catch { /* keep other subscribers alive */ }
      }
    }

    // ── i18n (zh + en pairs) ──────────────────────────────────────────────
    // job.* lives in 10/11/12; this part owns the one sentence the job poller
    // raises itself (a reloaded plugin loses the in-memory job registry).
    Object.assign(DICT.zh, {
      'job.interrupted': '任务已中断（插件可能重新加载过）。无法确认操作是否完成，请不要重复执行，先检查设备和工作区状态。',
      'job.lookupFailed': '暂时无法查询任务进度，正在自动重试…',
      'job.unconfirmed': '无法确认任务状态（连续多次查询失败）。请不要重复执行该操作，先检查设备和工作区状态。',
      'job.unconfirmedMissing': '无法确认任务状态（任务记录已不存在，操作可能已经执行）。请不要重复执行该操作，先检查设备和工作区状态。',
      'job.outcome.title': '工作区分项结果',
      'job.outcome.phase.start': '启动',
      'job.outcome.phase.stop': '停止',
      'job.outcome.state.succeeded': '成功',
      'job.outcome.state.failed': '失败',
      'job.outcome.state.unconfirmed': '未确认',
      'job.outcome.retry': '重试失败和未确认的工作区',
      'job.outcome.retrying': '正在重试…'
    })
    Object.assign(DICT.en, {
      'job.interrupted': 'The task was interrupted (the plugin may have reloaded). Its completion is unconfirmed; do not repeat the operation before checking the device and workspace state.',
      'job.lookupFailed': 'Could not check the task status; retrying automatically…',
      'job.unconfirmed': 'The task status is unconfirmed (status checks kept failing). Do not repeat the operation; check the device and workspace state first.',
      'job.unconfirmedMissing': 'The task status is unconfirmed (its record is gone, so the operation may already have run). Do not repeat the operation; check the device and workspace state first.',
      'job.outcome.title': 'Per-workspace results',
      'job.outcome.phase.start': 'Start',
      'job.outcome.phase.stop': 'Stop',
      'job.outcome.state.succeeded': 'Succeeded',
      'job.outcome.state.failed': 'Failed',
      'job.outcome.state.unconfirmed': 'Unconfirmed',
      'job.outcome.retry': 'Retry failed and unconfirmed workspaces',
      'job.outcome.retrying': 'Retrying…'
    })
