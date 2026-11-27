// 0.6.0 W4a — transfer jobs (analysis/0.6.0-sftp-design.md §2.1–§2.8).
//
// `TransferManager` is deliberately **not** a `JobManager`: transfer progress is
// bytes, a total, a rate and an ETA, its watchdog watches *bytes* (a slow but
// healthy transfer must not be killed), and a queued task has to be cancellable
// before it ever starts. What it does share with `JobManager` is the id scheme
// and the terminal word list, so the client can poll one snapshot shape.
//
// Two rules make the failure story safe:
//
//   1. Every file is written to `<name>.dsh-part-<rand>` first and only renamed
//      into place after the byte stream ended *and* its size was checked. A
//      failed or cancelled transfer therefore never replaces the target path.
//   2. Uploads never carry bytes over HTTP: the caller passes a local path, the
//      Host stats it, streams it through SFTP and commits with an atomic move.
//
// Every outside dependency is a constructor argument — `ssh`/`targets` (the
// real remote), `remote` (an SFTP-shaped seam), `fs`, `now`, `random` — so the
// unit tests drive in-memory streams and a fake clock without a real machine.

import { randomBytes } from 'node:crypto'
import { createReadStream as nodeCreateReadStream, createWriteStream as nodeCreateWriteStream } from 'node:fs'
import {
  mkdir as nodeMkdir,
  rename as nodeRename,
  stat as nodeStat,
  unlink as nodeUnlink
} from 'node:fs/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ERROR_CATALOG } from './errors.js'
import { isTransientTransportError } from './ssh/helpers.js'
import { errorText, joinRemote, randomId } from './util.js'

/** Terminal words, shared with `JobManager` so one poller serves both. */
export const TRANSFER_STATES = Object.freeze(['queued', 'running', 'done', 'failed', 'cancelled'])
/** The two directions a transfer can run in. */
export const TRANSFER_OPS = Object.freeze(['upload', 'download'])
/** How to answer "the target already exists". */
export const TRANSFER_CONFLICTS = Object.freeze(['rename', 'overwrite', 'skip'])
/** The marker every in-flight temp file carries; `rename` leaves it behind. */
export const TRANSFER_PART_TAG = '.dsh-part-'
export const TRANSFER_PART_RE = /\.dsh-part-[a-z0-9]{4,16}$/u

/**
 * The one place the queue limits live. Tests pass small values through
 * `new TransferManager({ limits })`; the plugin passes none.
 *
 * `perHost` is 1 because one device's channel is the bottleneck (§2.4) and a
 * second concurrent upload to the same host only halves both. `maxTasks` is the
 * backpressure that answers `transfer-busy` instead of growing without bound.
 */
export const DEFAULT_TRANSFER_LIMITS = Object.freeze({
  perHost: 1,
  global: 2,
  maxTasks: 64,
  totalTimeoutMs: 6 * 60 * 60 * 1000,
  idleTimeoutMs: 180 * 1000,
  terminalRetentionMs: 10 * 60 * 1000,
  rateSlots: 8,
  rateSlotMs: 1000
})

// A fixed, path-free message per code. Local absolute paths must never reach a
// failure body (spec S.8 / plan §九), so a classified failure always uses one of
// these instead of echoing the raw fs text that carried the path.
const TRANSFER_MESSAGES = Object.freeze({
  'transfer-remote-disk-full': '远端磁盘空间不足',
  'transfer-local-disk-full': '本机磁盘空间不足',
  'transfer-permission-denied': '没有权限读写这个路径',
  'transfer-connection-lost': '传输过程中连接中断',
  'transfer-target-changed': '源文件或目标文件已变化',
  'transfer-verify-failed': '传输后大小校验不一致',
  'transfer-cancelled': '传输已取消',
  'transfer-busy': '传输队列已满',
  'transfer-source-missing': '本机源文件不存在或不可读',
  'file-missing': '远端源文件不存在'
})

function defaultRandom() {
  return randomBytes(3).toString('hex')
}

function codedError(code, message) {
  const error = new Error(message || TRANSFER_MESSAGES[code] || code)
  error.code = code
  return error
}

/** The basename either way round: remote paths use `/`, local may use `\`. */
export function baseNameOf(path) {
  const text = String(path ?? '').replace(/\\/gu, '/')
  return text.split('/').filter(Boolean).pop() || ''
}

/** Join a remote directory and a file name. Remote paths are always `/`. */
export function joinRemotePath(dir, name) {
  const trimmed = String(dir ?? '').trim().replace(/[\\/]+$/u, '')
  if (!trimmed) return String(name ?? '')
  return `${trimmed}/${name}`
}

/** `dsh.log` + 1 → `dsh (1).log`: the rename conflict strategy. */
export function suffixedName(name, index) {
  const text = String(name ?? '')
  const dot = text.lastIndexOf('.')
  if (dot <= 0) return `${text} (${index})`
  return `${text.slice(0, dot)} (${index})${text.slice(dot)}`
}

/** Is this SFTP (or fs) failure "the path does not exist"? */
export function isMissingError(error) {
  const code = error?.code
  if (code === 'ENOENT' || code === 2) return true
  return /no such file|not found|cannot stat|不存在/u.test(errorText(error))
}

function isPermissionError(error) {
  const code = String(error?.code || '')
  if (code === 'EACCES' || code === 'EPERM') return true
  return /permission denied|read-only|operation not permitted|access denied/iu.test(errorText(error))
}

function isDiskFullError(error) {
  const code = String(error?.code || '')
  if (code === 'ENOSPC' || code === 'EDQUOT') return true
  return /no space left|disk quota|disk full|not enough space/iu.test(errorText(error))
}

/**
 * Map one raw failure onto the nine `transfer-*` codes. `side` decides which
 * disk is full: a local ENOSPC is the user's folder, a remote `Failure` is the
 * host's. Transport loss wins only after the concrete refusals, because a
 * dropped channel reports nothing about space.
 */
export function classifyTransferError(error, side = 'remote') {
  if (String(error?.code || '').startsWith('transfer-')) return error
  if (String(error?.code || '') === 'file-missing') return error
  if (isPermissionError(error)) return codedError('transfer-permission-denied')
  if (isDiskFullError(error)) {
    return codedError(side === 'local' ? 'transfer-local-disk-full' : 'transfer-remote-disk-full')
  }
  // A path that does not exist mid-stream is the destination directory the
  // transfer was told to write into: it was never created, or it is not the
  // directory the plan named. Reporting the bare `ENOENT` would leave the
  // snapshot without a code (and therefore without a hint), so it joins the
  // permission family — the user's next action is to check that directory.
  if (isMissingError(error)) return codedError('transfer-permission-denied')
  if (isTransientTransportError(error)) return codedError('transfer-connection-lost')
  return error
}

/** One snapshot `error` object, always with the catalog hint attached. */
function failureOf(error) {
  const code = String(error?.code || '')
  const entry = code ? ERROR_CATALOG[code] : null
  const fallback = TRANSFER_MESSAGES[code] || ''
  const message = fallback || errorText(error)
  return {
    code,
    message,
    hint: String(error?.hint || entry?.hint || ''),
    hintEn: String(error?.hintEn || entry?.hintEn || ''),
    retryable: error?.retryable === true || entry?.retryable === true
  }
}

/**
 * The real remote seam: SFTP through the shared pool for bytes and `stat`, and
 * the target's shell for the atomic move (SFTP `rename` is not available on
 * every Win32-OpenSSH build, and `mv -f`/`Move-Item -Force` is what
 * `lib/editor.js` already uses for the same commit).
 */
export function createSshRemote({ ssh, targets } = {}) {
  const platformByHost = new Map()

  const openSftp = async (host) => {
    const client = await ssh.client(host)
    return await new Promise((resolvePromise, reject) => {
      client.sftp((error, sftp) => {
        if (error) reject(error)
        else resolvePromise(sftp)
      })
    })
  }
  const closeSftp = (sftp) => {
    try {
      sftp?.end?.()
    } catch {
      // channel already gone
    }
  }
  const sftpCall = (target, method, ...args) =>
    new Promise((resolvePromise, reject) => {
      target[method](...args, (error, value) => {
        if (error) reject(error)
        else resolvePromise(value)
      })
    })
  const destroyQuietly = (stream) => {
    try {
      stream?.destroy?.()
    } catch {
      // stream already closed
    }
  }

  const remote = {
    async stat(host, remotePath) {
      const sftp = await openSftp(host)
      try {
        const attrs = await sftpCall(sftp, 'stat', String(remotePath))
        const size = Number(attrs?.size)
        return {
          size: Number.isFinite(size) ? size : 0,
          dir: attrs?.isDirectory?.() === true,
          mode: Number(attrs?.mode) || 0
        }
      } finally {
        closeSftp(sftp)
      }
    },

    async exists(host, remotePath) {
      try {
        await remote.stat(host, remotePath)
        return true
      } catch (error) {
        if (isMissingError(error)) return false
        throw error
      }
    },

    async openRead(host, remotePath) {
      const sftp = await openSftp(host)
      try {
        const stream = sftp.createReadStream(String(remotePath))
        const close = () => {
          destroyQuietly(stream)
          closeSftp(sftp)
        }
        stream.once('close', () => closeSftp(sftp))
        stream.once('error', () => closeSftp(sftp))
        return { stream, close }
      } catch (error) {
        closeSftp(sftp)
        throw error
      }
    },

    async openWrite(host, remotePath, { mode = 0o644 } = {}) {
      const sftp = await openSftp(host)
      try {
        const stream = sftp.createWriteStream(String(remotePath), { mode })
        const close = () => {
          destroyQuietly(stream)
          closeSftp(sftp)
        }
        stream.once('close', () => closeSftp(sftp))
        stream.once('error', () => closeSftp(sftp))
        return { stream, close }
      } catch (error) {
        closeSftp(sftp)
        throw error
      }
    },

    async moveIntoPlace(host, from, to) {
      const platform = await remote.platform(host)
      const command = platform === 'windows'
        ? `powershell -NoProfile -NonInteractive -Command "Move-Item -Force -LiteralPath ${psQuote(from)} -Destination ${psQuote(to)}"`
        : `mv -f ${posixQuote(from)} ${posixQuote(to)}`
      const result = await targets.exec(host, command, { timeoutMs: 20000 })
      if (result?.code !== 0) {
        const detail = String(result?.stderr || result?.stdout || '').trim()
        throw new Error(detail || `远端文件替换失败（exit ${result?.code ?? '?'}）`)
      }
    },

    async unlink(host, remotePath) {
      try {
        const sftp = await openSftp(host)
        try {
          await sftpCall(sftp, 'unlink', String(remotePath))
        } finally {
          closeSftp(sftp)
        }
      } catch {
        // best effort: a leftover `.part` never blocks the next attempt
      }
    },

    async platform(host) {
      const key = String(host?.id || host?.host || '') || 'host'
      if (platformByHost.has(key)) return platformByHost.get(key)
      let platform = 'posix'
      try {
        const uname = await targets.exec(host, 'uname -s', { timeoutMs: 5000 })
        if (/mingw|msys|windows|cygwin/iu.test(String(uname?.stdout || ''))) platform = 'windows'
      } catch {
        // keep posix: `mv -f` exists on every real POSIX target
      }
      platformByHost.set(key, platform)
      return platform
    }
  }

  return remote
}

function posixQuote(value) {
  return `'${String(value).replace(/'/gu, `'\\''`)}'`
}

function psQuote(value) {
  return `'${String(value).replace(/'/gu, "''")}'`
}

/**
 * In-memory transfer queue plus the two directions of streaming.
 *
 * Injectable seams (all optional): `remote` (see `createSshRemote`), `fs`
 * (`createReadStream`/`createWriteStream`/`mkdir`/`rename`/`stat`/`unlink`),
 * `now`, `random`, `limits`, `log`, `onProgress`. The plugin passes only
 * `{ ssh, targets, log }`.
 */
export class TransferManager {
  constructor({ ssh, targets, remote, fs, now, random, limits, log, onProgress } = {}) {
    this.ssh = ssh || targets?.ssh || null
    this.targets = targets || null
    this.remote = remote || createSshRemote({ ssh: this.ssh, targets: this.targets })
    this.fs = {
      createReadStream: nodeCreateReadStream,
      createWriteStream: nodeCreateWriteStream,
      mkdir: nodeMkdir,
      rename: nodeRename,
      stat: nodeStat,
      unlink: nodeUnlink,
      ...(fs || {})
    }
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.random = typeof random === 'function' ? random : defaultRandom
    this.log = typeof log === 'function' ? log : () => {}
    this.onProgress = typeof onProgress === 'function' ? onProgress : () => {}
    this.limits = { ...DEFAULT_TRANSFER_LIMITS, ...(limits || {}) }
    this.tasks = new Map()
    this.disposed = false
  }

  // ── public API ─────────────────────────────────────────────────────────

  /**
   * Plan and enqueue an upload: only local *paths* come in, the sizes are read
   * here, and every file gets its own target + `.part` path before queueing.
   */
  async enqueueUpload({ host, hostId, localPaths, remoteDir, conflict = 'rename' } = {}) {
    const paths = asPathList(localPaths)
    if (paths.length === 0) throw codedError('transfer-source-missing')
    const dir = String(remoteDir ?? '').trim()
    if (!dir) throw codedError('transfer-source-missing')
    const items = []
    let totalBytes = 0
    let transferredBytes = 0
    for (const localPath of paths) {
      let stats = null
      try {
        stats = await this.fs.stat(localPath)
      } catch {
        throw codedError('transfer-source-missing')
      }
      if (!stats || stats.isDirectory?.() === true) throw codedError('transfer-source-missing')
      const size = Number(stats.size) || 0
      const name = baseNameOf(localPath)
      const planned = await this.planRemoteTarget(host, dir, name, conflict, size)
      totalBytes += size
      if (planned.skipped) transferredBytes += size
      items.push({
        sourcePath: localPath,
        targetPath: planned.targetPath,
        targetDir: planned.targetDir,
        partPath: '',
        name,
        size,
        skipped: planned.skipped
      })
    }
    return await this.createTask({ op: 'upload', host, hostId, items, totalBytes, transferredBytes })
  }

  /**
   * Plan and enqueue a download: the remote files are stat'ed here (so a typo
   * fails at the request instead of mid-queue) and committed into `localDir`.
   */
  async enqueueDownload({ host, hostId, remotePaths, localDir, conflict = 'rename' } = {}) {
    const paths = asPathList(remotePaths)
    if (paths.length === 0) throw codedError('file-missing')
    const dir = String(localDir ?? '').trim()
    if (!dir) throw codedError('file-missing')
    await this.fs.mkdir(dir, { recursive: true }).catch(() => {})
    const items = []
    let totalBytes = 0
    let transferredBytes = 0
    for (const remotePath of paths) {
      let attrs = null
      try {
        attrs = await this.remote.stat(host, remotePath)
      } catch (error) {
        throw isMissingError(error) ? codedError('file-missing') : classifyTransferError(error)
      }
      if (attrs?.dir) throw codedError('file-missing')
      const size = Number(attrs?.size) || 0
      const name = baseNameOf(remotePath)
      const planned = await this.planLocalTarget(dir, name, conflict)
      totalBytes += size
      if (planned.skipped) transferredBytes += size
      items.push({
        sourcePath: remotePath,
        targetPath: planned.targetPath,
        targetDir: planned.targetDir,
        partPath: '',
        name,
        size,
        skipped: planned.skipped
      })
    }
    return await this.createTask({ op: 'download', host, hostId, items, totalBytes, transferredBytes })
  }

  /** The frozen snapshot, or null for an unknown/expired id. */
  snapshot(id) {
    this.sweep()
    const record = this.tasks.get(String(id || ''))
    return record ? this.project(record) : null
  }

  /** Every live task, oldest first (the panel's list view). */
  list() {
    this.sweep()
    return [...this.tasks.values()].map((record) => this.project(record))
  }

  /**
   * Cancel a queued or running task. The target path was never opened for
   * writing, so the only cleanup is the `.part` file; a task that already
   * committed stays committed.
   */
  cancel(id) {
    const record = this.tasks.get(String(id || ''))
    if (!record) return null
    if (!this.settle(record, 'cancelled', { error: codedError('transfer-cancelled') })) {
      return this.project(record)
    }
    record.cancelRequested = true
    try {
      record.controller.abort()
    } catch {
      // nothing to abort
    }
    for (const stream of record.streams) {
      try {
        stream.destroy()
      } catch {
        // already closed
      }
    }
    return this.project(record)
  }

  /** The promise a route awaits when it wants the final snapshot. */
  whenSettled(id) {
    const record = this.tasks.get(String(id || ''))
    if (!record) return Promise.resolve(null)
    return record.settled.promise.then(() => this.project(record))
  }

  dispose() {
    this.disposed = true
    for (const record of this.tasks.values()) {
      if (record.state === 'queued' || record.state === 'running') {
        this.settle(record, 'cancelled', { error: codedError('transfer-cancelled') })
        try {
          record.controller.abort()
        } catch {
          // nothing to abort
        }
        for (const stream of record.streams) {
          try {
            stream.destroy()
          } catch {
            // already closed
          }
        }
      }
      this.clearWatchdogs(record)
    }
    this.tasks.clear()
  }

  // ── queue ──────────────────────────────────────────────────────────────

  async createTask({ op, host, hostId, items, totalBytes, transferredBytes }) {
    this.sweep()
    if (!host && !this.remote) throw codedError('transfer-source-missing')
    if (this.tasks.size >= this.limits.maxTasks) throw codedError('transfer-busy')
    const id = randomId('transfer')
    let resolveSettled = () => {}
    const settled = new Promise((resolvePromise) => {
      resolveSettled = resolvePromise
    })
    const record = {
      id,
      op,
      hostId: String(hostId || host?.id || ''),
      host,
      state: 'queued',
      createdAt: this.iso(),
      createdAtMs: this.now(),
      startedAt: null,
      startedAtMs: 0,
      endedAt: null,
      expireAt: 0,
      files: { total: items.length, done: 0 },
      progress: {
        totalBytes,
        transferredBytes,
        currentFile: ''
      },
      error: { code: '', message: '', hint: '', hintEn: '', retryable: false },
      attempts: 0,
      items,
      buckets: Array.from({ length: this.limits.rateSlots }, () => ({ slot: -1, bytes: 0 })),
      firstByteSlot: null,
      lastByteMs: this.now(),
      controller: new AbortController(),
      streams: new Set(),
      watchdog: null,
      cancelRequested: false,
      settled: { promise: settled, resolve: resolveSettled }
    }
    this.tasks.set(id, record)
    this.log('info', `[ssh-remote] transfer ${id} queued op=${op} hostId=${record.hostId} files=${items.length} bytes=${totalBytes}`)
    this.pump()
    return this.project(record)
  }

  /** Start every queued task the gates allow. */
  pump() {
    if (this.disposed) return
    let running = 0
    const busyHosts = new Set()
    for (const record of this.tasks.values()) {
      if (record.state !== 'running') continue
      running += 1
      busyHosts.add(record.hostId)
    }
    for (const record of this.tasks.values()) {
      if (record.state !== 'queued') continue
      if (running >= this.limits.global) return
      if (busyHosts.has(record.hostId)) continue
      running += 1
      busyHosts.add(record.hostId)
      void this.runTask(record)
    }
  }

  async runTask(record) {
    if (record.state !== 'queued') return
    record.state = 'running'
    record.startedAt = this.iso()
    record.startedAtMs = this.now()
    record.lastByteMs = this.now()
    record.attempts += 1
    this.armWatchdogs(record)
    try {
      for (const item of record.items) {
        if (record.cancelRequested) throw codedError('transfer-cancelled')
        record.progress.currentFile = item.name
        if (item.skipped) {
          record.files.done += 1
          continue
        }
        if (record.op === 'upload') await this.uploadItem(record, item)
        else await this.downloadItem(record, item)
        record.files.done += 1
        this.emitProgress(record)
      }
      this.settle(record, 'done')
      this.log('info', `[ssh-remote] transfer ${record.id} done files=${record.files.done}/${record.files.total} bytes=${record.progress.transferredBytes}`)
    } catch (error) {
      // A watchdog or `cancel()` already settled the record; its verdict stands.
      if (record.state !== 'running') return
      const mapped = record.cancelRequested ? codedError('transfer-cancelled') : classifyTransferError(error)
      this.settle(record, record.cancelRequested ? 'cancelled' : 'failed', { error: mapped })
      this.log('warn', `[ssh-remote] transfer ${record.id} ${record.state} code=${record.error.code || 'none'} files=${record.files.done}/${record.files.total}`)
    }
  }

  // ── the two directions ─────────────────────────────────────────────────

  async uploadItem(record, item) {
    // The plan already knows the target directory; slicing it back out of
    // `targetPath` breaks under a `rename` conflict, where the basename
    // differs from `item.name`.
    const partPath = joinRemotePath(
      item.targetDir,
      `${baseNameOf(item.targetPath)}${TRANSFER_PART_TAG}${this.random()}`
    )
    item.partPath = partPath
    let committed = false
    try {
      const sink = await this.remote.openWrite(record.host, partPath, { mode: 0o644 })
      record.streams.add(sink.stream)
      try {
        const source = this.fs.createReadStream(item.sourcePath)
        record.streams.add(source)
        await this.pipeCounted(record, source, sink.stream)
      } finally {
        record.streams.delete(sink.stream)
        sink.close()
      }
      this.assertNotCancelled(record)
      // Commit only after the byte stream ended: until this line the target
      // path has not been opened at all.
      await this.remote.moveIntoPlace(record.host, partPath, item.targetPath)
      committed = true
      const attrs = await this.remote.stat(record.host, item.targetPath)
      if (Number(attrs?.size) !== item.size) throw codedError('transfer-verify-failed')
    } finally {
      if (!committed) await this.remote.unlink(record.host, partPath)
    }
  }

  async downloadItem(record, item) {
    const partPath = this.localPartPath(item)
    item.partPath = partPath
    let committed = false
    try {
      const read = await this.remote.openRead(record.host, item.sourcePath)
      record.streams.add(read.stream)
      const sink = this.fs.createWriteStream(partPath)
      record.streams.add(sink)
      try {
        await this.pipeCounted(record, read.stream, sink)
      } finally {
        record.streams.delete(read.stream)
        record.streams.delete(sink)
        read.close()
      }
      this.assertNotCancelled(record)
      // Verify before the rename: a short `.part` must never become the target.
      const stats = await this.fs.stat(partPath)
      if (Number(stats?.size) !== item.size) throw codedError('transfer-verify-failed')
      await this.fs.rename(partPath, item.targetPath)
      committed = true
    } finally {
      if (!committed) await this.unlinkLocal(partPath)
    }
  }

  /** Count bytes through the pipe; `pipeline` destroys both ends on abort. */
  async pipeCounted(record, source, sink) {
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
        record.progress.transferredBytes += size
        TransferManager.prototype.noteBytes.call(TransferManager.__owner, record, size)
        callback(null, chunk)
      }
    })
    // The counter needs the live manager (clock + buckets); bind it per pipe.
    counter._transform = (chunk, _encoding, callback) => {
      const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
      record.progress.transferredBytes += size
      this.noteBytes(record, size)
      callback(null, chunk)
    }
    await pipeline(source, counter, sink, { signal: record.controller.signal })
  }

  // ── progress ───────────────────────────────────────────────────────────

  /** O(1) progress bookkeeping: one counter plus one 1s slot in a ring. */
  noteBytes(record, bytes) {
    const size = Number(bytes) || 0
    if (size <= 0) return
    const slotMs = Math.max(1, Number(this.limits.rateSlotMs) || 1000)
    const slot = Math.floor(this.now() / slotMs)
    if (record.firstByteSlot == null) record.firstByteSlot = slot
    const bucket = record.buckets[((slot % record.buckets.length) + record.buckets.length) % record.buckets.length]
    if (bucket.slot === slot) bucket.bytes += size
    else {
      bucket.slot = slot
      bucket.bytes = size
    }
    record.lastByteMs = this.now()
    this.emitProgress(record)
  }

  /** Bytes per second over the sliding window (never negative, never NaN). */
  bytesPerSec(record) {
    const slotMs = Math.max(1, Number(this.limits.rateSlotMs) || 1000)
    const slots = record.buckets.length
    const slot = Math.floor(this.now() / slotMs)
    let sum = 0
    for (const bucket of record.buckets) {
      if (bucket.slot < 0) continue
      if (slot - bucket.slot >= slots) continue
      sum += bucket.bytes
    }
    const from = record.firstByteSlot == null ? slot : Math.max(record.firstByteSlot, slot - slots + 1)
    const span = Math.max(1, slot - from + 1)
    return Math.round(sum / ((span * slotMs) / 1000))
  }

  /** Seconds left, or null while the total or the rate is still unknown. */
  etaSec(record) {
    const rate = this.bytesPerSec(record)
    const total = Number(record.progress.totalBytes) || 0
    if (total <= 0 || rate <= 0) return null
    const left = total - (Number(record.progress.transferredBytes) || 0)
    if (left <= 0) return 0
    return Math.round(left / rate)
  }

  emitProgress(record) {
    if (record.state !== 'running') return
    try {
      this.onProgress(this.project(record))
    } catch {
      // a listener must never break the transfer
    }
  }

  // ── watchdogs ──────────────────────────────────────────────────────────

  armWatchdogs(record) {
    const idleMs = Number(this.limits.idleTimeoutMs) || 0
    const totalMs = Number(this.limits.totalTimeoutMs) || 0
    if (idleMs <= 0 && totalMs <= 0) return
    const tick = Math.max(15, Math.min(1000, Math.floor((idleMs || 1000) / 4) || 15))
    record.watchdog = setInterval(() => {
      if (record.state !== 'running') {
        this.clearWatchdogs(record)
        return
      }
      const now = this.now()
      if (idleMs > 0 && now - record.lastByteMs >= idleMs) {
        this.failByWatchdog(record, 'transfer-connection-lost')
        return
      }
      if (totalMs > 0 && record.startedAtMs > 0 && now - record.startedAtMs >= totalMs) {
        this.failByWatchdog(record, 'transfer-connection-lost')
      }
    }, tick)
    if (typeof record.watchdog.unref === 'function') record.watchdog.unref()
  }

  /** A wedged channel: the transfer itself is gone, so fail with the evidence. */
  failByWatchdog(record, code) {
    if (!this.settle(record, 'failed', { error: codedError(code) })) return
    record.cancelRequested = true
    try {
      record.controller.abort()
    } catch {
      // nothing to abort
    }
    for (const stream of record.streams) {
      try {
        stream.destroy()
      } catch {
        // already closed
      }
    }
    this.log('warn', `[ssh-remote] transfer ${record.id} failed code=${code}`)
  }

  clearWatchdogs(record) {
    if (record.watchdog) clearInterval(record.watchdog)
    record.watchdog = null
  }

  // ── settling + snapshots ───────────────────────────────────────────────

  assertNotCancelled(record) {
    if (record.cancelRequested || record.state !== 'running') throw codedError('transfer-cancelled')
  }

  settle(record, state, { error } = {}) {
    if (record.state === 'done' || record.state === 'failed' || record.state === 'cancelled') return false
    record.state = state
    record.endedAt = this.iso()
    record.expireAt = this.now() + (Number(this.limits.terminalRetentionMs) || 0)
    this.clearWatchdogs(record)
    if (error) record.error = failureOf(error)
    if (state !== 'done') record.progress.currentFile = ''
    this.emitProgress(record)
    try {
      record.settled.resolve()
    } catch {
      // already resolved
    }
    this.pump()
    return true
  }

  /** Drop terminal records once their retention window passed. */
  sweep() {
    const retention = Number(this.limits.terminalRetentionMs) || 0
    const now = this.now()
    for (const [id, record] of this.tasks) {
      const terminal = record.state === 'done' || record.state === 'failed' || record.state === 'cancelled'
      if (!terminal) continue
      if (retention <= 0 || record.expireAt <= now) this.tasks.delete(id)
    }
  }

  /** The frozen W4a snapshot. Field set is a contract; do not reorder-by-accident. */
  project(record) {
    return {
      id: record.id,
      op: record.op,
      hostId: record.hostId,
      state: record.state,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      files: {
        total: record.files.total,
        done: record.files.done
      },
      progress: {
        totalBytes: record.progress.totalBytes,
        transferredBytes: record.progress.transferredBytes,
        bytesPerSec: this.bytesPerSec(record),
        etaSec: this.etaSec(record),
        filesDone: record.files.done,
        filesTotal: record.files.total,
        currentFile: record.progress.currentFile || ''
      },
      error: {
        code: record.error.code || '',
        message: record.error.message || '',
        hint: record.error.hint || '',
        hintEn: record.error.hintEn || '',
        retryable: record.error.retryable === true
      },
      attempts: record.attempts
    }
  }

  // ── planning helpers ───────────────────────────────────────────────────

  async planRemoteTarget(host, dir, name, conflict, size) {
    const strategy = normalizeConflict(conflict)
    const first = joinRemotePath(dir, name)
    if (strategy === 'overwrite') return { targetPath: first, targetDir: dir, skipped: false }
    let exists = false
    try {
      exists = await this.remote.exists(host, first)
    } catch (error) {
      throw classifyTransferError(error)
    }
    if (!exists) return { targetPath: first, targetDir: dir, skipped: false }
    if (strategy === 'skip') return { targetPath: first, targetDir: dir, skipped: true }
    for (let index = 1; index <= 99; index += 1) {
      const candidate = joinRemotePath(dir, suffixedName(name, index))
      // eslint-disable-next-line no-await-in-loop
      const taken = await this.remote.exists(host, candidate).catch(() => true)
      if (!taken) return { targetPath: candidate, targetDir: dir, skipped: false }
    }
    // 99 same-named files in one folder: overwriting is the only honest answer
    // left, and `size` is unused here on purpose (kept for the W4c resume plan).
    void size
    return { targetPath: first, targetDir: dir, skipped: false }
  }

  async planLocalTarget(dir, name, conflict) {
    const strategy = normalizeConflict(conflict)
    const first = this.localJoin(dir, name)
    if (strategy === 'overwrite') return { targetPath: first, targetDir: dir, skipped: false }
    const exists = await this.fs.stat(first).then(() => true).catch(() => false)
    if (!exists) return { targetPath: first, targetDir: dir, skipped: false }
    if (strategy === 'skip') return { targetPath: first, targetDir: dir, skipped: true }
    for (let index = 1; index <= 99; index += 1) {
      const candidate = this.localJoin(dir, suffixedName(name, index))
      // eslint-disable-next-line no-await-in-loop
      const taken = await this.fs.stat(candidate).then(() => true).catch(() => false)
      if (!taken) return { targetPath: candidate, targetDir: dir, skipped: false }
    }
    return { targetPath: first, targetDir: dir, skipped: false }
  }

  localJoin(dir, name) {
    const base = String(dir ?? '').replace(/[\\/]+$/u, '')
    const separator = /\\/u.test(base) || /^[A-Za-z]:$/u.test(base) ? '\\' : '/'
    return `${base}${separator}${name}`
  }

  /**
   * The `.part` sibling of the target. The directory comes from the plan
   * (`item.targetDir`), never from slicing `targetPath`: a `rename` conflict
   * gives the target a different basename (`report (1).txt`), and deriving the
   * directory from that name silently wrote the temp file into a sibling
   * folder that does not exist.
   */
  localPartPath(item) {
    return this.localJoin(item.targetDir, `${baseNameOf(item.targetPath)}${TRANSFER_PART_TAG}${this.random()}`)
  }

  async unlinkLocal(path) {
    if (!path) return
    try {
      await this.fs.unlink(path)
    } catch {
      // best effort: the `.part` may never have been created
    }
  }

  iso() {
    return new Date(this.now()).toISOString()
  }
}

function asPathList(value) {
  if (Array.isArray(value)) return value.map((row) => String(row ?? '').trim()).filter(Boolean)
  const single = String(value ?? '').trim()
  return single ? [single] : []
}

function normalizeConflict(value) {
  const text = String(value ?? '').trim()
  return TRANSFER_CONFLICTS.includes(text) ? text : 'rename'
}
