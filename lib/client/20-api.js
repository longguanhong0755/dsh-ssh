// part: 20-api -- HTTP API helper (apiPath/api)
    // ── API ────────────────────────────────────────────────────────────────
    // English fallback for a failure whose *message* only exists in Chinese.
    //
    // The Host translates the actionable half of every catalogued failure
    // (`hint`/`hintEn`), but the message is whatever the producer threw, and
    // most producers write the product language. An English UI would otherwise
    // show a Chinese sentence directly above an English hint. This table is
    // presentation only: it never changes the wire (still `error`/`code`/`hint`/
    // `hintEn`/`retryable`), and the zh path never reads it, so Chinese output
    // stays byte-identical. The original Chinese sentence is kept on the thrown
    // error as `rawMessage` instead of being dropped.
    //
    // Keys are only the codes that exist in `lib/errors.js` ERROR_CATALOG *and*
    // actually carry a Chinese producer message today; a code outside this table
    // falls back to one generic sentence rather than a guessed detail.
    //
    // Plain literals, not DICT pairs: the zh path keeps the original message, so
    // a zh twin here would be dead weight and `test/i18n-parity.test.mjs` would
    // rightly expect a partner key that no caller ever reads.
    const FAILURE_EN = {
      'config-parse-failed': 'The SSH config file could not be parsed.',
      'config-write-failed': 'The SSH config file could not be written.',
      'editor-unavailable': 'The local editor is not available.',
      'file-binary': 'This is a binary file and cannot be opened as text.',
      'file-remote-changed': 'The remote file changed on the server.',
      'file-too-large': 'The file is too large for this channel.',
      'forward-bind-failed': 'The local port could not be bound.',
      'forward-remote-denied': 'The remote server refused the port forward.',
      'known-host-not-found': 'That host-key record no longer exists.',
      'proxy-hop-loop': 'The jump chain loops or is too long.',
      'proxy-jump-missing': 'The jump device for this route is missing.',
      'remote-authentication-failed': 'SSH authentication failed.',
      'remote-authentication-unsupported': 'The server asks for a verification method this plugin does not support.',
      'remote-connection-closed': 'The SSH connection closed unexpectedly.',
      'remote-connection-timeout': 'The SSH operation timed out.',
      'remote-host-key-changed': 'The host key does not match the recorded fingerprint.',
      'remote-host-not-found': 'The host name could not be resolved.',
      'remote-host-unreachable': 'The host is unreachable.',
      'route-none': 'This device has no usable route.',
      'ssh-agent-unavailable': 'No usable ssh-agent was found.',
      'terminal-offline': 'The terminal could not reach the host.',
      'transfer-busy': 'Another transfer is still running.',
      'transfer-source-missing': 'The local source file is missing.'
    }
    // A sentence with no English at all: CJK unified ideographs (all four
    // blocks, so an uncommon character still counts) and nothing else assumed.
    const CJK_TEXT = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]/u
    /** One sentence for a catalogued code this table has no line for. */
    const FAILURE_EN_GENERIC = 'The request failed.'
    function apiPath(path) {
      return window.location && window.location.protocol === 'dsh-app:' ? `/api${path}` : path
    }
    /** The message the Host actually sent, before any presentation rewrite. */
    function rawFailureMessage(data, status) {
      return (data && (data.error || data.message)) || `HTTP ${status}`
    }
    /**
     * The message to show for a failed response. A sentence the Host wrote in
     * Chinese is left exactly as sent unless the UI is English, in which case the
     * code's own line replaces it (or one generic sentence when the code has no
     * line here). A message that is already English is never touched, so the
     * rewrite cannot silently drop a producer's own wording.
     */
    function apiFailureMessage(data, status) {
      const raw = rawFailureMessage(data, status)
      if (!CJK_TEXT.test(raw)) return raw
      if (!(document.documentElement.lang || '').startsWith('en')) return raw
      return FAILURE_EN[String(data?.code || '')] || FAILURE_EN_GENERIC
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
          const failure = new Error(apiFailureMessage(data, response.status))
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
          // The message above was rewritten for an English UI; keep the sentence
          // the Host actually sent so a caller can still show or log the original.
          // Only set when a rewrite happened, so the zh failure keeps its exact
          // old shape and a payload that was already English gains no field.
          const raw = rawFailureMessage(data, response.status)
          if (raw !== failure.message) failure.rawMessage = raw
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

