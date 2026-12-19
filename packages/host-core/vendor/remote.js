// AUTO-GENERATED from lib/remote.js by scripts/vendor-packages.mjs - do not edit by hand.
// Remote side of the plugin. Mirrors what a remote workspace needs: upload a
// Node runtime when needed, install the dsh Web runtime under the remote home,
// write credentials, start the Web profile as a detached service (systemd when
// available, setsid/nohup otherwise), verify its health, and keep it alive when
// the local app disconnects.

// Entry point. This module keeps the class shell (constructor) and assembles the
// rest of the prototype from lib/remote/*.js at the end, so `import { RemoteManager }
// from './remote.js'` keeps working unchanged.

import { runtimeMethods } from './remote/runtime.js'
import { deployMethods } from './remote/deploy.js'
import { serviceMethods } from './remote/service.js'
import { statusMethods } from './remote/status.js'
import { fileMethods } from './remote/files.js'
import { pluginMethods } from './remote/plugins.js'
import { upgradeMethods } from './remote/upgrade.js'

export class RemoteManager {
  constructor({ dshHome, pool, store, log = () => {} }) {
    this.dshHome = dshHome
    this.pool = pool
    this.store = store
    this.log = log
    this.homeCache = new Map()
    this.runtimePromises = new Map()
    this.statusPromises = new Map()
    // In-flight per-host connection probes (device page status).
    this.connProbes = new Map()
    // Per-host mutexes for multi-step mutations that publish an id only at the
    // end (workspace create); see `withHostLock`.
    this.hostLocks = new Map()
    // hostId -> number of in-flight runtime switches. A forced install/switch
    // transaction holds one count from the moment it is requested (before the
    // host lock is queued for) until it has finished or rolled back; the
    // reinstall route holds another around its device-state commit. Lifecycle
    // routes consult this and refuse instead of interleaving with the switch.
    this.runtimeSwitching = new Map()
    // hostId -> { version, startedAt, lockDir } while a runtime install holds
    // the remote install lock. The device page renders 更新中 from this, and
    // it is released together with the lock.
    this.installing = new Map()
    // hostId -> last preflight result (checks shown by the wizard/diagnostics).
    this.preflights = new Map()
    this.disposed = false
  }

  /**
   * Run `fn` after every earlier holder of `key` has finished. Rejections do
   * not poison the queue: the next waiter still runs. The chain entry is
   * removed when the last holder releases, so an idle app keeps no state.
   */
  async withHostLock(key, fn) {
    const previous = this.hostLocks.get(key) || Promise.resolve()
    let release
    const current = new Promise((resolve) => { release = resolve })
    const queued = previous.then(() => current)
    this.hostLocks.set(key, queued)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.hostLocks.get(key) === queued) this.hostLocks.delete(key)
    }
  }

  /** True while a forced runtime switch (or an outer reinstall job) owns `hostId`. */
  isRuntimeSwitching(hostId) {
    return (this.runtimeSwitching.get(String(hostId)) || 0) > 0
  }

  /**
   * Count one holder of the runtime switch for `hostId`. Every call must be
   * paired with `endRuntimeSwitch`; prefer `holdRuntimeSwitch` when the whole
   * lifetime fits in one function.
   */
  beginRuntimeSwitch(hostId) {
    const key = String(hostId)
    this.runtimeSwitching.set(key, (this.runtimeSwitching.get(key) || 0) + 1)
  }

  /** Release one holder; the map entry disappears only when the last one leaves. */
  endRuntimeSwitch(hostId) {
    const key = String(hostId)
    const count = this.runtimeSwitching.get(key) || 0
    if (count <= 1) this.runtimeSwitching.delete(key)
    else this.runtimeSwitching.set(key, count - 1)
  }

  /** Hold the switching count for the whole of `fn`, releasing it in finally. */
  async holdRuntimeSwitch(hostId, fn) {
    this.beginRuntimeSwitch(hostId)
    try {
      return await fn()
    } finally {
      this.endRuntimeSwitch(hostId)
    }
  }

  /**
   * Lifecycle operations call this before touching a workspace. The thrown
   * error is intentionally uncoded: it is a transient "try again" message, not
   * a new catalog entry.
   */
  assertRuntimeIdle(hostId) {
    if (this.isRuntimeSwitching(hostId)) throw new Error('运行时正在切换，请稍后再试。')
  }
}

// Everything else lives in lib/remote/*.js as plain objects of method entries,
// grouped by concern; assigning them keeps the same names on the prototype.
Object.assign(RemoteManager.prototype, runtimeMethods, deployMethods, serviceMethods, statusMethods, fileMethods, pluginMethods, upgradeMethods)

// A class body declares its methods non-enumerable; the objects above are plain
// literals, so restore the descriptor shape the pre-split class had.
for (const name of Object.keys(RemoteManager.prototype)) {
  Object.defineProperty(RemoteManager.prototype, name, { enumerable: false })
}

export { deriveWorkspaceState } from './remote/status.js'
