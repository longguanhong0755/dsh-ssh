// Visibility-gated background poll used by the host half. The browser reports
// whether its panel is mounted and whether the document/window is visible; the
// host only keeps a timer while at least one of those is true (unless the user
// explicitly asks for hidden polling). Hidden time is silent, and becoming
// visible again performs one immediate refresh instead of a catch-up burst.

export function createVisibilityPoll({
  poll,
  delay = () => 5000,
  hiddenPolling = () => false,
  log = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  let disposed = false
  let mounted = true
  let visible = true
  let timer = null
  let running = false

  const allowed = () => !disposed && mounted && (visible || Boolean(hiddenPolling()))
  const clear = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }
  const arm = () => {
    if (timer !== null || disposed || !allowed()) return
    const raw = Number(delay())
    const wait = Number.isFinite(raw) && raw > 0 ? raw : 5000
    timer = setTimer(() => {
      timer = null
      void cycle()
    }, wait)
    if (typeof timer?.unref === 'function') timer.unref()
  }
  const cycle = async () => {
    if (disposed || running || !allowed()) return
    running = true
    try {
      await poll()
    } catch (error) {
      // `poll` already logs its own failures; a sandbox/test stub may throw.
      log('warn', `background poll failed: ${error?.message || error}`)
    } finally {
      running = false
      arm()
    }
  }
  const refresh = async () => {
    if (disposed || !allowed()) return
    clear()
    await cycle()
  }

  return {
    async start() {
      mounted = true
      await refresh()
    },
    setVisibility(next = {}) {
      const was = allowed()
      if (typeof next.mounted === 'boolean') mounted = next.mounted
      if (typeof next.visible === 'boolean') visible = next.visible
      if (disposed || !allowed()) {
        clear()
        return { running: false, mounted, visible }
      }
      if (!was) {
        // Restored: one immediate refresh, then the ordinary cadence.
        void refresh()
      } else {
        arm()
      }
      return { running: true, mounted, visible }
    },
    refresh,
    dispose() {
      disposed = true
      clear()
    },
    state() {
      return { running: allowed(), mounted, visible, pending: timer !== null, disposed }
    }
  }
}