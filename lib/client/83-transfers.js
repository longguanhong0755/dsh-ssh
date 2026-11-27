// part: 83-transfers -- transfer queue panel
    // ── transfer queue panel (0.6.0 W4b-1) ─────────────────────────────────
    // Pure view over the W4a transfer backend. The queue, the `.part` protocol,
    // the concurrency gates and the conflict strategies all live in
    // lib/transfer.js; this part only renders the frozen `task` snapshot that
    // `GET /ssh-remote/transfer/list` returns and forwards a cancel.
    //
    // Snapshot fields (lib/transfer.js project(), do not invent more):
    //   { id, op, hostId, state, createdAt, startedAt, endedAt,
    //     files:{total,done},
    //     progress:{totalBytes,transferredBytes,bytesPerSec,etaSec,
    //               filesDone,filesTotal,currentFile},
    //     error:{code,message,hint,hintEn,retryable}, attempts }
    // `state` is one of queued|running|done|failed|cancelled.
    //
    // Polling: one read on mount, then every TRANSFER_POLL_MS while the page is
    // visible. Hidden pages do not talk to the Host; becoming visible refreshes
    // once immediately. The timer and the visibility listener are both torn down
    // on unmount. No global keyboard listener is added here.
    //
    // A local absolute path may be rendered in this panel (plan §九 allows it),
    // but it never reaches a log, a console line or a hint string: the Host
    // already redacts `error` before it hands the snapshot over.
    Object.assign(DICT.zh, {
      'transfers.title': '传输队列',
      'transfers.count': '{count} 个任务',
      'transfers.refresh': '刷新',
      'transfers.empty': '还没有传输任务',
      'transfers.emptyHint': '上传本机文件到远端，或把远端文件下载到本机，进度会显示在这里。',
      'transfers.upload': '上传文件',
      'transfers.loadFailed': '传输队列加载失败',
      'transfers.noHost': '没有选中的设备，无法查看传输队列',
      'transfers.cancel': '取消',
      'transfers.cancelling': '取消中…',
      'transfers.eta': '剩余 {eta}',
      'transfers.failedFallback': '传输失败',
      'transfers.taskFiles': '{done}/{total} 个文件',
      'transfers.taskUnnamed': '传输任务',
      'transfers.state.queued': '排队中',
      'transfers.state.running': '传输中',
      'transfers.state.done': '已完成',
      'transfers.state.failed': '失败',
      'transfers.state.cancelled': '已取消',
      'transfers.state.unknown': '未知状态'
    })
    Object.assign(DICT.en, {
      'transfers.title': 'Transfers',
      'transfers.count': '{count} tasks',
      'transfers.refresh': 'Refresh',
      'transfers.empty': 'No transfers yet',
      'transfers.emptyHint': 'Upload local files to the remote or download remote files; progress appears here.',
      'transfers.upload': 'Upload files',
      'transfers.loadFailed': 'Could not load the transfer queue',
      'transfers.noHost': 'No device selected, so the transfer queue cannot be shown',
      'transfers.cancel': 'Cancel',
      'transfers.cancelling': 'Cancelling…',
      'transfers.eta': '{eta} left',
      'transfers.failedFallback': 'Transfer failed',
      'transfers.taskFiles': '{done}/{total} files',
      'transfers.taskUnnamed': 'Transfer',
      'transfers.state.queued': 'Queued',
      'transfers.state.running': 'Transferring',
      'transfers.state.done': 'Done',
      'transfers.state.failed': 'Failed',
      'transfers.state.cancelled': 'Cancelled',
      'transfers.state.unknown': 'Unknown'
    })

    const TRANSFER_POLL_MS = 900

    // ── pure formatters (unit-tested) ──────────────────────────────────────

    function transferStateKey(state) {
      const known = {
        queued: 'transfers.state.queued',
        running: 'transfers.state.running',
        done: 'transfers.state.done',
        failed: 'transfers.state.failed',
        cancelled: 'transfers.state.cancelled'
      }
      return known[String(state || '')] || 'transfers.state.unknown'
    }

    // Integer 0..100 only when there is a real total to divide by. A missing or
    // zero total is "unknown", never a fake 100% bar.
    function transferPercent(progress) {
      const item = progress || {}
      const total = Number(item.totalBytes)
      if (!Number.isFinite(total) || total <= 0) return null
      const done = Number(item.transferredBytes)
      const value = Number.isFinite(done) && done > 0 ? done : 0
      const percent = Math.floor((value / total) * 100)
      if (percent <= 0) return 0
      if (percent >= 100) return 100
      return percent
    }

    function transferBytesText(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value < 0) return ''
      if (value < 1024) return `${Math.round(value)} B`
      const units = ['KiB', 'MiB', 'GiB']
      let size = value / 1024
      let index = 0
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
      }
      const digits = size >= 100 ? 0 : 1
      return `${size.toFixed(digits)} ${units[index]}`
    }

    function transferRateText(bytesPerSec) {
      const value = Number(bytesPerSec)
      if (!Number.isFinite(value) || value <= 0) return ''
      return `${transferBytesText(value)}/s`
    }

    // A missing, negative or blank ETA is '' rather than an invented "0s".
    function transferEtaText(etaSec) {
      const value = Number(etaSec)
      if (!Number.isFinite(value) || value <= 0) return ''
      if (value < 1) return '<1s'
      const total = Math.round(value)
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const seconds = total % 60
      if (hours > 0) return `${hours}h ${minutes}m`
      if (minutes > 0) return `${minutes}m ${seconds}s`
      return `${seconds}s`
    }

    // `currentFile` may be a local or a remote absolute path; only its tail is a
    // user-facing name. Multi-file tasks use the files count instead.
    function transferBaseName(path) {
      const text = String(path || '').replace(/[\\/]+$/u, '')
      if (!text) return ''
      const cut = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
      return cut >= 0 ? text.slice(cut + 1) : text
    }

    function transferTaskName(task) {
      const item = task || {}
      const progress = item.progress || {}
      const files = item.files || {}
      let total = Number(files.total)
      if (!Number.isFinite(total)) total = Number(progress.filesTotal)
      let done = Number(files.done)
      if (!Number.isFinite(done)) done = Number(progress.filesDone)
      if (!Number.isFinite(done) || done < 0) done = 0
      if (Number.isFinite(total) && total > 1) {
        return t('transfers.taskFiles', { done: done, total: total })
      }
      const current = transferBaseName(progress.currentFile)
      if (current) return current
      return t('transfers.taskUnnamed')
    }

    function transferStateTone(state) {
      const key = String(state || '')
      if (key === 'running') return 'progress'
      if (key === 'done') return 'success'
      if (key === 'failed') return 'error'
      return 'neutral'
    }

    // The snapshot carries both hint languages; pick the one the document speaks.
    function transferErrorHint(error) {
      if (!error) return ''
      const english = typeof document !== 'undefined' &&
        String((document.documentElement && document.documentElement.lang) || '').startsWith('en')
      const hint = english ? (error.hintEn || error.hint) : (error.hint || error.hintEn)
      return String(hint || '')
    }

    // ── one queue row ──────────────────────────────────────────────────────
    function TransferRow(props) {
      const task = props.task || {}
      const state = String(task.state || '')
      const progress = task.progress || {}
      const percent = transferPercent(progress)
      const name = transferTaskName(task)
      const busy = props.busy === true
      const failed = state === 'failed'
      const error = task.error || {}
      const cancelable = (state === 'queued' || state === 'running') && typeof props.onCancel === 'function'

      const meta = []
      const transferred = Number(progress.transferredBytes)
      const total = Number(progress.totalBytes)
      if (Number.isFinite(total) && total > 0) {
        meta.push(`${transferBytesText(transferred)} / ${transferBytesText(total)}`)
      } else if (Number.isFinite(transferred) && transferred > 0) {
        meta.push(transferBytesText(transferred))
      }
      const rate = transferRateText(progress.bytesPerSec)
      if (rate && state === 'running') meta.push(rate)
      const eta = transferEtaText(progress.etaSec)
      if (eta && state === 'running') meta.push(t('transfers.eta', { eta: eta }))

      return h('div', { className: 'sshR-transfer-row', 'data-state': state },
        h('span', { className: 'sshR-transfer-op', 'aria-hidden': 'true' },
          h(Icon, { name: task.op === 'download' ? 'chevronDown' : 'chevronUp', size: 14 })
        ),
        h('div', { className: 'sshR-transfer-main' },
          h('div', { className: 'sshR-transfer-head' },
            h('span', { className: 'sshR-transfer-name sshR-truncate', title: name }, name),
            h(Tag, { tone: transferStateTone(state) }, t(transferStateKey(state)))
          ),
          h('div', {
            className: 'sshR-transfer-bar',
            'data-state': state,
            'data-indeterminate': percent === null ? 'true' : 'false'
          },
            h('div', {
              className: 'sshR-transfer-bar-fill',
              style: percent === null ? undefined : { '--sshR-progress': percent + '%' }
            })
          ),
          meta.length > 0 ? h('div', { className: 'sshR-transfer-meta' },
            meta.map((text, index) => h('span', { key: index, className: 'sshR-transfer-meta-item' }, text))
          ) : null,
          failed ? h(ErrorRow, {
            className: 'sshR-transfer-error',
            message: String(error.message || t('transfers.failedFallback')),
            detail: transferErrorHint(error) || undefined,
            code: String(error.code || '') || undefined
          }) : null
        ),
        cancelable ? h(Btn, {
          kind: 'outline',
          size: 'sm',
          className: 'sshR-transfer-cancel',
          disabled: busy,
          loading: busy,
          onClick: () => props.onCancel(task)
        }, busy ? t('transfers.cancelling') : t('transfers.cancel')) : null
      )
    }

    // ── queue section ──────────────────────────────────────────────────────
    // Called by W4b-2 as `h(TransferQueue, { hostId, onOpenFiles })`.
    function TransferQueue(props) {
      const hostId = String((props && props.hostId) || '')
      const onOpenFiles = props && typeof props.onOpenFiles === 'function' ? props.onOpenFiles : null
      const [tasks, setTasks] = useState([])
      const [loading, setLoading] = useState(Boolean(hostId))
      const [loadError, setLoadError] = useState('')
      const [cancelBusy, setCancelBusy] = useState({})
      const mountedRef = useRef(true)
      const seqRef = useRef(0)
      const timerRef = useRef(null)
      const refreshRef = useRef(null)
      const cancelBusyRef = useRef(null)
      if (cancelBusyRef.current === null) cancelBusyRef.current = new Set()

      const refresh = useCallback(async (options) => {
        const silent = Boolean(options && options.silent)
        if (!hostId) return
        const seq = seqRef.current + 1
        seqRef.current = seq
        if (!silent) setLoading(true)
        try {
          const data = await api('GET', `/ssh-remote/transfer/list?hostId=${encodeURIComponent(hostId)}`)
          if (!mountedRef.current || seq !== seqRef.current) return
          setTasks(Array.isArray(data && data.tasks) ? data.tasks : [])
          setLoadError('')
        } catch (failure) {
          if (!mountedRef.current || seq !== seqRef.current) return
          // Keep the rows we already have; only a foreground read surfaces the
          // error so a flaky poll does not flicker the list away.
          if (!silent) setLoadError(errorMessage(failure))
        } finally {
          if (mountedRef.current && seq === seqRef.current && !silent) setLoading(false)
        }
      }, [hostId])
      refreshRef.current = refresh

      useEffect(() => {
        mountedRef.current = true
        setTasks([])
        setLoadError('')
        setCancelBusy({})
        if (cancelBusyRef.current) cancelBusyRef.current.clear()
        seqRef.current += 1
        if (!hostId) {
          setLoading(false)
          return undefined
        }
        void refresh()
        return () => {
          mountedRef.current = false
        }
      }, [hostId, refresh])

      useEffect(() => {
        if (!hostId) return undefined
        const tick = () => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          if (refreshRef.current) void refreshRef.current({ silent: true })
        }
        timerRef.current = setInterval(tick, TRANSFER_POLL_MS)
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible' && refreshRef.current) {
            void refreshRef.current({ silent: true })
          }
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        return () => {
          if (timerRef.current) {
            clearInterval(timerRef.current)
            timerRef.current = null
          }
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [hostId])

      const cancelTask = useCallback(async (task) => {
        const id = String((task && task.id) || '')
        if (!id) return
        if (cancelBusyRef.current && cancelBusyRef.current.has(id)) return
        if (cancelBusyRef.current) cancelBusyRef.current.add(id)
        setCancelBusy((current) => ({ ...current, [id]: true }))
        try {
          const data = await api('POST', '/ssh-remote/transfer/cancel', { id })
          if (!mountedRef.current) return
          const snapshot = data && data.task
          if (snapshot && snapshot.id) {
            setTasks((current) => current.map((row) => (String(row.id) === String(snapshot.id) ? snapshot : row)))
          } else {
            void refresh({ silent: true })
          }
        } catch (failure) {
          if (!mountedRef.current) return
          // A cancel failure (including transfer-not-found) just refetches truth.
          setLoadError(errorMessage(failure))
          void refresh({ silent: true })
        } finally {
          if (cancelBusyRef.current) cancelBusyRef.current.delete(id)
          if (mountedRef.current) {
            setCancelBusy((current) => {
              const next = { ...current }
              delete next[id]
              return next
            })
          }
        }
      }, [refresh])

      const head = h('div', { className: 'sshR-transfers-head' },
        h('h3', { className: 'sshR-transfers-title' }, t('transfers.title')),
        h('span', { className: 'sshR-transfers-count' }, t('transfers.count', { count: tasks.length })),
        h('div', { className: 'sshR-transfers-actions' },
          h(Btn, {
            kind: 'ghost',
            size: 'icon',
            title: t('transfers.refresh'),
            'aria-label': t('transfers.refresh'),
            disabled: loading,
            icon: h(Icon, { name: 'rotate', size: 14 }),
            onClick: () => void refresh()
          })
        )
      )

      let body
      if (!hostId) {
        body = h(EmptyState, { title: t('transfers.noHost') })
      } else if (loading && tasks.length === 0 && !loadError) {
        body = h('div', { className: 'sshR-transfers-loading' },
          h(Spinner, { size: 14 }),
          h('span', { className: 'sshR-caption' }, t('common.loading'))
        )
      } else if (tasks.length === 0 && loadError) {
        body = h(ErrorRow, {
          message: t('transfers.loadFailed'),
          detail: loadError,
          onRetry: () => void refresh()
        })
      } else if (tasks.length === 0) {
        body = h(EmptyState, {
          icon: h(Icon, { name: 'box', size: 20 }),
          title: t('transfers.empty'),
          hint: t('transfers.emptyHint'),
          action: onOpenFiles
            ? h(Btn, { kind: 'primary', size: 'sm', onClick: () => onOpenFiles() }, t('transfers.upload'))
            : undefined
        })
      } else {
        body = h('div', { className: 'sshR-transfers-body' },
          loadError ? h(ErrorRow, {
            className: 'sshR-transfers-error',
            message: t('transfers.loadFailed'),
            detail: loadError,
            onRetry: () => void refresh()
          }) : null,
          h('div', { className: 'sshR-transfers-list' },
            tasks.map((task, index) => h(TransferRow, {
              key: String(task.id || `row-${index}`),
              task: task,
              busy: Boolean(cancelBusy[String(task.id || '')]),
              onCancel: cancelTask
            }))
          )
        )
      }

      return h('div', { className: 'sshR-transfers' }, head, body)
    }
