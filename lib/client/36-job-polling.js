// part: 36-job-polling -- polling a long-running job (useJob)
    // ── polling a long job ─────────────────────────────────────────────────
    // 增量轮询：首包不带 since（服务端回最近 400 行），之后只带上一包的 cursor，
    // 客户端把新行续进 job.lines；服务端不支持增量时退回整包替换（旧行为）。
    const JOB_TAIL_LIMIT = 400
    // 一次查询拿不到可信快照（网络错、畸形包）时按次数封顶，绝不无限重试。
    const JOB_MAX_LOOKUP_FAILURES = 4
    const JOB_VALID_STATES = ['running', 'succeeded', 'failed', 'cancelled']

    // 组装轮询 URL：cursor 为 null 时与旧客户端完全一致。
    function jobPollUrl(jobId, cursor) {
      const since = cursor === null || cursor === undefined ? '' : `&since=${cursor}`
      return `/ssh-remote/jobs?id=${encodeURIComponent(jobId)}${since}`
    }

    // 合并一包快照：lost 表示游标落在服务端已丢弃的区间，必须整段替换。
    function mergeJobLines(previous, job, limit) {
      const incoming = Array.isArray(job?.lines) ? job.lines : []
      const replace = job?.incremental !== true || job?.lost === true
      const merged = replace ? incoming.slice() : (previous || []).concat(incoming)
      return merged.slice(-limit)
    }

    function useJob(jobId, onDone) {
      const [job, setJob] = useState(null)
      const [error, setError] = useState('')
      useEffect(() => {
        if (!jobId) { setJob(null); return undefined }
        let stopped = false
        let timer = null
        let inFlight = false
        let finished = false
        let failures = 0
        // 后端支持的增量轮询状态：cursor 有值才带 since。
        let cursor = null
        let lines = []
        let previousState = ''
        const schedule = (delay) => {
          if (stopped || finished) return
          if (timer) clearTimeout(timer)
          timer = setTimeout(tick, delay)
        }
        const finish = (snapshot) => {
          if (stopped || finished) return
          finished = true
          if (timer) { clearTimeout(timer); timer = null }
          if (onDone) onDone(snapshot)
        }
        // 查不到任务不等于远端操作失败：自动查询到此为止，结果标成未确认，
        // 并明确提醒用户不要重复执行同一个有副作用的操作。
        const giveUp = (message) => {
          if (stopped || finished) return
          const snapshot = { state: 'unconfirmed', lines, error: message }
          setError('')
          setJob(snapshot)
          finish(snapshot)
        }
        const registerLookupFailure = (missing) => {
          if (stopped || finished) return
          failures += 1
          if (missing || failures >= JOB_MAX_LOOKUP_FAILURES) {
            giveUp(t(missing ? 'job.unconfirmedMissing' : 'job.unconfirmed'))
            return
          }
          setError(t('job.lookupFailed'))
          schedule(Math.min(5000, 900 * (2 ** Math.min(failures, 3))))
        }
        const tick = async () => {
          if (stopped || finished || inFlight) return
          timer = null
          // A hidden window does not need job progress; check back later
          // instead of issuing one request per second forever.
          if (typeof document !== 'undefined' && document.hidden) {
            schedule(5000)
            return
          }
          inFlight = true
          try {
            const data = await api('GET', jobPollUrl(jobId, cursor))
            if (stopped || finished) return
            const snapshot = data?.job
            if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) ||
              !JOB_VALID_STATES.includes(snapshot.state)) {
              registerLookupFailure(false)
              return
            }
            const nextLines = mergeJobLines(lines, data.job, JOB_TAIL_LIMIT)
            // 老 Host 不带 cursor/incremental：保持整包读取，绝不发 since。
            const incremental = data.job.incremental === true && typeof data.job.cursor === 'number'
            const nextCursor = incremental ? data.job.cursor : null
            // 没有新行、状态也没变时不重渲染；轮询节奏仍是 700ms。
            const changed = !incremental || nextCursor !== cursor || data.job.state !== previousState
            cursor = nextCursor
            previousState = data.job.state
            lines = nextLines
            failures = 0
            if (changed) setJob({ ...data.job, lines })
            setError('')
            if (data.job.state === 'succeeded' || data.job.state === 'failed' || data.job.state === 'cancelled') {
              finish({ ...data.job, lines })
              return
            }
            schedule(700)
          } catch (err) {
            if (stopped || finished) return
            // 只有明确的“任务记录不存在”才立即收口；其余错误保留游标重试。
            const missing = /job not found/iu.test(errorMessage(err))
            registerLookupFailure(missing)
          } finally {
            inFlight = false
          }
        }
        const onVisible = () => {
          if (typeof document === 'undefined' || document.hidden) return
          // 一个在途 GET 已经会带着结果回来；终态之后或正在请求时，
          // 切回前台不能叠加第二个请求，也不能重复触发完成回调。
          if (stopped || finished || inFlight) return
          if (timer) { clearTimeout(timer); timer = null }
          void tick()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        void tick()
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [jobId])
      return { job, error }
    }
