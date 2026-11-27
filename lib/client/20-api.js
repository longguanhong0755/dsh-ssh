// part: 20-api -- HTTP API helper (apiPath/api)
    // ── API ────────────────────────────────────────────────────────────────
    function apiPath(path) {
      return window.location && window.location.protocol === 'dsh-app:' ? `/api${path}` : path
    }
    async function api(method, path, body) {
      const options = { method, headers: {} }
      let controller = null
      let timer = null
      if (typeof AbortController === 'function') {
        controller = new AbortController()
        options.signal = controller.signal
        // A wedged SSH host must not leave the UI waiting forever; 15 s is
        // longer than any healthy status/probe call.
        timer = setTimeout(() => controller.abort(), 15000)
      }
      if (body !== undefined) {
        options.headers['content-type'] = 'application/json'
        options.body = JSON.stringify(body)
      }
      try {
        const response = await fetch(apiPath(path), options)
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.ok === false) {
          const failure = new Error((data && (data.error || data.message)) || `HTTP ${response.status}`)
          // Routes hand back stable codes (remote-authentication-failed,
          // source-server-update-in-progress, …) and an optional reason line.
          failure.code = data?.code || ''
          failure.reason = data?.reason || ''
          // The Host adds the next action (`hint`/`hintEn`) to every failed
          // payload; the wizard shows it under the reason line.
          failure.hint = (document.documentElement.lang || '').startsWith('en')
            ? (data?.hintEn || data?.hint || '')
            : (data?.hint || data?.hintEn || '')
          failure.retryable = data?.retryable
          // 0.6.0 W3: a jump failure is observed on the target connection but
          // belongs to the jump device. 45-device-ops rewrites it into「跳板「名」
          // 的问题」from `hop` + `hopDevice` + `causeCode`, and rethrows the same
          // three fields from the route dialog -- so they have to survive here.
          // Optional and whitelisted: a plain failure carries none of them, and
          // neither `cause`/`stack` nor any other Host field crosses a boundary.
          if (data?.hop === 'jump') {
            failure.hop = 'jump'
            const hopDevice = data?.hopDevice
            if (hopDevice && typeof hopDevice === 'object') {
              failure.hopDevice = {
                id: String(hopDevice.id || ''),
                name: String(hopDevice.name || ''),
                address: String(hopDevice.address || '')
              }
            }
            // The code the hop itself reported (wrap, never replace the target's).
            const causeCode = data?.causeCode || data?.cause?.code
            if (typeof causeCode === 'string' && causeCode) failure.causeCode = causeCode
          }
          throw failure
        }
        return data
      } catch (error) {
        if (error?.name === 'AbortError') throw new Error(t('api.timeout'))
        throw error
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

