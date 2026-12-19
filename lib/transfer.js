// Transfer jobs: every file lands through a verified `.part` and an atomic
// no-clobber commit. The resume key fixes the part name per source identity;
// uploads never carry bytes over HTTP. Seams are constructor arguments.

import { createHash } from 'node:crypto'
import { createReadStream as nodeCreateReadStream, createWriteStream as nodeCreateWriteStream } from 'node:fs'
import {
  link as nodeLink,
  mkdir as nodeMkdir,
  rename as nodeRename,
  stat as nodeStat,
  unlink as nodeUnlink
} from 'node:fs/promises'
import { resolve as resolveLocalPath } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ERROR_CATALOG } from './errors.js'
// 0.6.0 W1：传输也走共享 SFTP 通道 + 流水线读写（PERF-02/PERF-01）。
import {
  SFTP_CHUNK_BYTES,
  SFTP_WINDOW,
  acquireSftp,
  closeSftpSession,
  createSftpReadStream,
  createSftpWriteStream,
  withSftp
} from './sftp-io.js'
import { isTransientTransportError } from './ssh/helpers.js'
import { errorText, joinRemote, randomId, redactText } from './util.js'
import { TransferReceiptStore, receiptIdentity, sameReceiptFile } from './transfer-receipts.js'

/** Terminal words, shared with `JobManager` so one poller serves both. */
export const TRANSFER_STATES = Object.freeze(['queued', 'running', 'done', 'failed', 'cancelled'])
/** The two directions a transfer can run in. */
export const TRANSFER_OPS = Object.freeze(['upload', 'download'])
/** How to answer "the target already exists". */
export const TRANSFER_CONFLICTS = Object.freeze(['rename', 'overwrite', 'skip'])
/** The marker every in-flight temp file carries; a committed file drops it. */
export const TRANSFER_PART_TAG = '.dsh-part-'
export const TRANSFER_PART_RE = /\.dsh-part-[a-z0-9]{4,16}$/u

// Deterministic 8-hex `.part` suffix: sha1(identity\0size\0mtimeMs).slice(0, 8).
// Upload identity is the absolute local path + mtime; download is hostId|path.
// A changed source gets a new part, so a stale part is never spliced onto it.
export function transferResumeKey(identity, size, mtimeMs) {
  const stamp = Number(mtimeMs) > 0 ? String(Math.floor(Number(mtimeMs))) : ''
  return createHash('sha1')
    .update(`${String(identity ?? '')}\0${Number(size) || 0}\0${stamp}`)
    .digest('hex')
    .slice(0, 8)
}

// Queue limits. Tests pass small values through `limits`; the plugin passes none.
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

// Max files per upload commit batch; failure falls back to per-file commits.
export const UPLOAD_COMMIT_BATCH = 32

// Fixed, path-free messages: raw fs errors can carry local absolute paths.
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

function codedError(code, message) {
  const error = new Error(message || TRANSFER_MESSAGES[code] || code)
  error.code = code
  return error
}

function contentMismatch() {
  return Object.assign(codedError('transfer-verify-failed'), { contentMismatch: true })
}

// Both retry refusals reuse `transfer-busy`; only the next-step hint differs.
function retryBusyError(reason) {
  if (reason === 'queue') {
    const error = codedError('transfer-busy')
    error.hint = '队列已满：等当前任务结束后再重试，或者先取消一个任务。'
    error.hintEn = 'The queue is full: retry after a running task ends, or cancel one first.'
    return error
  }
  const error = codedError('transfer-busy', '这个传输任务还没结束')
  error.hint = '任务还在跑：等它结束，或者先取消它再重试。'
  error.hintEn = 'The task is still running: wait for it to finish, or cancel it and retry.'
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

// Map a raw failure onto a `transfer-*` code; concrete refusals beat transport loss.
export function classifyTransferError(error, side = 'remote') {
  if (String(error?.code || '').startsWith('transfer-')) return error
  if (String(error?.code || '') === 'file-missing') return error
  if (isPermissionError(error)) return codedError('transfer-permission-denied')
  if (isDiskFullError(error)) {
    return codedError(side === 'local' ? 'transfer-local-disk-full' : 'transfer-remote-disk-full')
  }
  // A mid-stream ENOENT is the destination directory: classify it as permission
  // denied so the snapshot still has a code and a next step.
  if (isMissingError(error)) return codedError('transfer-permission-denied')
  if (isTransientTransportError(error)) return codedError('transfer-connection-lost')
  return error
}

/** One snapshot `error` object, always with the catalog hint attached. */
function failureOf(error) {
  const code = String(error?.code || '')
  const entry = code ? ERROR_CATALOG[code] : null
  const fallback = TRANSFER_MESSAGES[code] || ''
  const message = error?.contentMismatch ? '传输文件内容校验不一致' : fallback || errorText(error)
  return {
    code,
    message,
    hint: String(error?.hint || entry?.hint || ''),
    hintEn: String(error?.hintEn || entry?.hintEn || ''),
    retryable: error?.retryable === true || entry?.retryable === true
  }
}

// Real remote seam: pooled SFTP for bytes/stat, target shell for atomic moves.
export function createSshRemote({ ssh, targets } = {}) {
  const platformByHost = new Map()
  // 这个 remote 用过的连接：dispose() 时只回收自己引用过的共享通道。
  const usedClients = new Set()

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

  const track = (lease) => {
    if (lease?.client) usedClients.add(lease.client)
    return lease
  }

  const remote = {
    async stat(host, remotePath) {
      return await withSftp(ssh, host, async (sftp, client) => {
        if (client) usedClients.add(client)
        const attrs = await sftpCall(sftp, 'stat', String(remotePath))
        const size = Number(attrs?.size)
        return {
          size: Number.isFinite(size) ? size : 0,
          dir: attrs?.isDirectory?.() === true,
          mode: Number(attrs?.mode) || 0
        }
      })
    },

    // Commit receipts need dev+ino to tell "our file" from "same bytes that
    // somebody else wrote". SFTP's stat does not carry them, so ask the POSIX
    // shell. Returns null when the platform cannot answer (Windows): callers
    // then never adopt a receipt instead of guessing from content alone.
    async identify(host, remotePath) {
      if (typeof targets?.exec !== 'function') return null
      let platform = 'posix'
      try {
        platform = await remote.platform(host)
      } catch {
        return null
      }
      if (platform !== 'posix') return null
      let result = null
      try {
        result = await targets.exec(host, `stat -c '%d|%i|%s' -- ${posixQuote(remotePath)}`, { timeoutMs: 15000 })
      } catch {
        return null
      }
      if (!result || Number(result.code) !== 0) return null
      const line = String(result.stdout || '').trim().split('\n')[0] || ''
      const [dev, ino, sizeText] = line.split('|')
      if (!/^\d+$/u.test(String(dev || '')) || !/^\d+$/u.test(String(ino || ''))) return null
      const size = Number(sizeText)
      if (!Number.isFinite(size) || size < 0) return null
      return { dev, ino, size }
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

    async openRead(host, remotePath, { start = 0 } = {}) {
      const lease = track(await acquireSftp(ssh, host))
      try {
        const offset = Number(start) > 0 ? Number(start) : 0
        // `start` is the resume offset: SFTP reads from there instead of byte 0.
        // 真实 ssh2 用窗口流式预取（PERF-01），fake 通道退回 ssh2 原语。
        const stream = createSftpReadStream(lease.sftp, String(remotePath), { start: offset, window: SFTP_WINDOW, chunkBytes: SFTP_CHUNK_BYTES })
          || (offset > 0
            ? lease.sftp.createReadStream(String(remotePath), { start: offset })
            : lease.sftp.createReadStream(String(remotePath)))
        let released = false
        const release = () => {
          if (released) return
          released = true
          lease.release()
        }
        const close = () => {
          destroyQuietly(stream)
          release()
        }
        stream.once('close', release)
        stream.once('error', release)
        return { stream, close }
      } catch (error) {
        lease.release()
        throw error
      }
    },

    async openWrite(host, remotePath, { mode = 0o644, flags = 'w' } = {}) {
      const lease = track(await acquireSftp(ssh, host))
      try {
        // `flags: 'a'` appends a resumed `.part`; the default `'w'` truncates。
        const stream = createSftpWriteStream(lease.sftp, String(remotePath), { mode, flags })
          || lease.sftp.createWriteStream(String(remotePath), { mode, flags })
        let released = false
        const release = () => {
          if (released) return
          released = true
          lease.release()
        }
        const close = () => {
          destroyQuietly(stream)
          release()
        }
        stream.once('close', release)
        stream.once('error', release)
        return { stream, close }
      } catch (error) {
        lease.release()
        throw error
      }
    },

    async moveIntoPlace(host, from, to, { noClobber = false } = {}) {
      const platform = await remote.platform(host)
      const command = noClobber ? exclusiveMove(platform, from, to) : platform === 'windows'
        ? `powershell -NoProfile -NonInteractive -Command "Move-Item -Force -LiteralPath ${psQuote(from)} -Destination ${psQuote(to)}"`
        : `mv -f ${posixQuote(from)} ${posixQuote(to)}`
      const result = await targets.exec(host, command, { timeoutMs: 20000 })
      if (noClobber) {
        // Windows keeps one atomic [IO.File]::Move: exit 0 is the only success.
        if (platform === 'windows') {
          if (result?.code !== 0) throw targetChangedError()
          return
        }
        // POSIX answers Y (landed + part removed), C (landed, part cleanup is
        // still pending) or N (not landed: target is another file, or ln failed).
        if (result?.code !== 0) throw targetChangedError()
        const token = String(result?.stdout || '').trim()
        if (token === 'Y' || token === 'C') return
        if (token === 'N') throw targetChangedError()
        // An answer we cannot interpret is not proof the target was untouched;
        // the caller's landed-probe decides (see `stagedAlreadyLanded`).
        throw new Error(`远端文件提交结果不明确（${token || 'empty'}）`)
      }
      if (result?.code !== 0) {
        const detail = String(result?.stderr || result?.stdout || '').trim()
        throw new Error(detail || `远端文件替换失败（exit ${result?.code ?? '?'}）`)
      }
    },

    // One POSIX exec commits many pairs, each printing Y/C/N. Null means
    // unavailable/untrusted output: the caller falls back to per-file commits.
    async moveIntoPlaceMany(host, pairs) {
      const list = (Array.isArray(pairs) ? pairs : [])
        .map((pair) => ({ from: String(pair?.from ?? ''), to: String(pair?.to ?? ''), noClobber: pair?.noClobber === true }))
        .filter((pair) => pair.from && pair.to)
      if (list.length === 0) return new Map()
      if (typeof targets?.exec !== 'function') return null
      let platform = 'posix'
      try {
        platform = await remote.platform(host)
      } catch {
        return null
      }
      if (platform !== 'posix') return null
      const answers = new Map()
      const chunkSize = UPLOAD_COMMIT_BATCH
      for (let start = 0; start < list.length; start += chunkSize) {
        const chunk = list.slice(start, start + chunkSize)
        const script = chunk
          .map(({ from, to, noClobber }) => {
            // The exclusive item already prints its own Y/C/N token (C means
            // the target landed but the temp name could not be removed yet).
            if (noClobber) return exclusiveMove('posix', from, to)
            return `if mv -f ${posixQuote(from)} ${posixQuote(to)} 2>/dev/null; then printf Y; else printf N; fi`
          })
          .join('; ')
        let result = null
        try {
          result = await targets.exec(host, script, { timeoutMs: 20000 + chunk.length * 1000 })
        } catch {
          return null
        }
        const out = String(result?.stdout || '')
        if (!result || result.code !== 0 || out.length !== chunk.length || /[^YCN]/u.test(out)) return null
        for (let index = 0; index < chunk.length; index += 1) {
          // Y and C both mean the target name was created by the atomic link;
          // C only leaves the already-landed temp name for best-effort cleanup.
          answers.set(chunk[index].from, out[index] === 'Y' || out[index] === 'C')
        }
      }
      return answers
    },

    async unlink(host, remotePath) {
      try {
        await withSftp(ssh, host, async (sftp, client) => {
          if (client) usedClients.add(client)
          await sftpCall(sftp, 'unlink', String(remotePath))
        })
      } catch {
        // best effort: a leftover `.part` never blocks the next attempt
      }
    },

    // One POSIX shell round-trip for many `exists` checks; null means the caller
    // must fall back to per-file stat. Correctness never depends on this.
    async existsMany(host, remotePaths) {
      const paths = (Array.isArray(remotePaths) ? remotePaths : []).map((row) => String(row))
      if (paths.length < 2 || typeof targets?.exec !== 'function') return null
      let platform = 'posix'
      try {
        platform = await remote.platform(host)
      } catch {
        return null
      }
      if (platform !== 'posix') return null
      const answers = new Map()
      const chunkSize = 64
      for (let start = 0; start < paths.length; start += chunkSize) {
        const chunk = paths.slice(start, start + chunkSize)
        // `printf Y/N` per path: the output length is the integrity check.
        const script = chunk
          .map((path) => `if [ -e ${posixQuote(path)} ]; then printf Y; else printf N; fi`)
          .join('; ')
        let result = null
        try {
          result = await targets.exec(host, script, { timeoutMs: 15000 })
        } catch {
          return null
        }
        const out = String(result?.stdout || '')
        if (!result || result.code !== 0 || out.length !== chunk.length || /[^YN]/u.test(out)) return null
        for (let index = 0; index < chunk.length; index += 1) answers.set(chunk[index], out[index] === 'Y')
      }
      return answers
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
    },

    /** Release every shared SFTP session this seam opened. */
    async dispose() {
      for (const client of usedClients) closeSftpSession(client)
      usedClients.clear()
      platformByHost.clear()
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

// Link creates a new name atomically or fails. -T also rejects a directory
// (including a symlink to one). Never fall back to an overwriting move.
function exclusiveMove(platform, from, to) {
  if (platform === 'windows') {
    const script = `try { [IO.File]::Move(${psQuote(from)}, ${psQuote(to)}) } catch { exit 1 }`
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`
  }
  const source = posixQuote(from)
  const target = posixQuote(to)
  // `ln -T` lands atomically or leaves the target untouched. `-ef` (same inode)
  // means an earlier attempt landed it: remove only the temp name.
  // Y = landed + cleaned, C = landed + cleanup pending, N = not landed.
  return `if ln -T -- ${source} ${target} 2>/dev/null || [ ${source} -ef ${target} ]; then if rm -- ${source} 2>/dev/null; then printf Y; else printf C; fi; else printf N; fi`
}

/** A no-clobber refusal is a final answer: the target name belongs to another file. */
function targetChangedError() {
  const error = codedError('transfer-target-changed')
  error.definitive = true
  return error
}

// In-memory transfer queue and both streaming directions. `remote`, `fs`, `now`,
// `limits`, `log` and `onProgress` are injectable seams.
export class TransferManager {
  constructor({ ssh, targets, remote, fs, now, limits, log, onProgress, receiptsDir, receipts, receiptLimits } = {}) {
    this.ssh = ssh || targets?.ssh || null
    this.targets = targets || null
    this.remote = remote || createSshRemote({ ssh: this.ssh, targets: this.targets })
    this.fs = {
      createReadStream: nodeCreateReadStream,
      createVerifyStream: nodeCreateReadStream,
      createWriteStream: nodeCreateWriteStream,
      link: nodeLink,
      mkdir: nodeMkdir,
      rename: nodeRename,
      stat: nodeStat,
      unlink: nodeUnlink,
      ...(fs || {})
    }
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.log = typeof log === 'function' ? log : () => {}
    this.onProgress = typeof onProgress === 'function' ? onProgress : () => {}
    this.limits = { ...DEFAULT_TRANSFER_LIMITS, ...(limits || {}) }
    this.tasks = new Map()
    this.disposed = false
    // Commit receipts are optional: without a state directory every retry
    // keeps the old conflict rules. The routes layer calls attachReceipts().
    this.receipts = receipts || null
    if (!this.receipts && typeof receiptsDir === 'string' && receiptsDir.trim()) {
      this.receipts = new TransferReceiptStore({
        dir: receiptsDir,
        now: () => this.now(),
        limits: receiptLimits,
        log: this.log
      })
    }
  }

  /** Wire the plugin state directory after construction (idempotent). */
  attachReceipts({ dir, limits, receipts } = {}) {
    if (receipts) {
      this.receipts = receipts
      return this.receipts
    }
    if (!this.receipts && typeof dir === 'string' && dir.trim()) {
      this.receipts = new TransferReceiptStore({
        dir,
        now: () => this.now(),
        limits,
        log: this.log
      })
    }
    return this.receipts
  }

  // ── commit receipts ────────────────────────────────────────────────────

  async remoteIdentity(host, path) {
    if (typeof this.remote?.identify !== 'function') return null
    try {
      return receiptIdentity(await this.remote.identify(host, path))
    } catch {
      return null
    }
  }

  /** sha256 of the first `size` bytes; null when the file is shorter. */
  async hashForReceipt({ host, path, remote, size }) {
    const expected = Math.max(0, Number(size) || 0)
    const read = remote
      ? await this.remote.openRead(host, path, { start: 0 })
      : { stream: this.fs.createVerifyStream(path) }
    const hash = createHash('sha256')
    let remaining = expected
    const sink = new Writable({
      write(chunk, _, next) {
        if (remaining > 0) {
          const take = chunk.subarray(0, remaining)
          hash.update(take)
          remaining -= take.length
        }
        next()
      }
    })
    try {
      await pipeline(read.stream, sink)
    } finally {
      try {
        read.close?.()
      } catch {
        // already closed
      }
    }
    if (remaining !== 0) return null
    return hash.digest('hex')
  }

  // 'match' = the receipt still describes the file at the target; 'missing'
  // and 'changed' mean the receipt is stale and must be dropped; 'unknown'
  // means this platform cannot prove identity, so the receipt is kept but
  // never used to claim the file is ours.
  async verifyReceiptTarget(receipt, { host } = {}) {
    if (!receipt || !this.receipts) return 'unknown'
    if (receipt.direction === 'upload') {
      try {
        await this.remote.stat(host, receipt.targetPath)
      } catch (error) {
        return isMissingError(error) ? 'missing' : 'unknown'
      }
      const identity = await this.remoteIdentity(host, receipt.targetPath)
      if (!identity) return 'unknown'
      if (!sameReceiptFile(receipt, identity)) return 'changed'
      const sha = await this.hashForReceipt({ host, path: receipt.targetPath, remote: true, size: receipt.size })
      if (sha == null) return 'unknown'
      return sha === receipt.sha256 ? 'match' : 'changed'
    }
    let stats = null
    try {
      stats = await this.fs.stat(receipt.targetPath)
    } catch (error) {
      return isMissingError(error) ? 'missing' : 'unknown'
    }
    const identity = receiptIdentity(stats)
    if (!identity) return 'unknown'
    if (!sameReceiptFile(receipt, identity)) return 'changed'
    const sha = await this.hashForReceipt({ path: receipt.targetPath, remote: false, size: receipt.size })
    if (sha == null) return 'unknown'
    return sha === receipt.sha256 ? 'match' : 'changed'
  }

  async markReceipt(receipt, status) {
    await this.receipts.put({ ...receipt, status })
  }

  // Retry removing a leftover `.part` only while the target is still the
  // very inode the receipt recorded. A replaced target drops the receipt and
  // leaves both the target and any temp name alone.
  async cleanupReceipt(receipt, { host } = {}) {
    if (!this.receipts || !receipt) return
    const verdict = await this.verifyReceiptTarget(receipt, { host })
    if (verdict === 'missing' || verdict === 'changed') {
      await this.receipts.remove(receipt.direction, receipt.hostId, receipt.targetPath)
      return
    }
    if (verdict !== 'match') return
    if (!receipt.partPath) {
      await this.markReceipt(receipt, 'committed')
      return
    }
    if (receipt.direction === 'upload') {
      let exists = true
      try {
        await this.remote.stat(host, receipt.partPath)
      } catch (error) {
        if (isMissingError(error)) exists = false
        else return
      }
      if (!exists) {
        await this.markReceipt(receipt, 'committed')
        return
      }
      const tempIdentity = await this.remoteIdentity(host, receipt.partPath)
      if (!tempIdentity) return
      if (!sameReceiptFile(receipt, tempIdentity)) {
        await this.receipts.remove('upload', receipt.hostId, receipt.targetPath)
        return
      }
      try {
        await this.remote.unlink(host, receipt.partPath)
      } catch (error) {
        this.log('warn', `[ssh-remote] transfer receipt could not remove a committed temp file (${error?.code || 'unknown'})`)
        return
      }
      await this.markReceipt(receipt, 'committed')
      return
    }
    let stats = null
    try {
      stats = await this.fs.stat(receipt.partPath)
    } catch (error) {
      if (isMissingError(error)) {
        await this.markReceipt(receipt, 'committed')
        return
      }
      return
    }
    const tempIdentity = receiptIdentity(stats)
    if (!tempIdentity) return
    if (!sameReceiptFile(receipt, tempIdentity)) {
      await this.receipts.remove('download', receipt.hostId, receipt.targetPath)
      return
    }
    try {
      await this.fs.unlink(receipt.partPath)
    } catch (error) {
      if (!isMissingError(error)) {
        this.log('warn', `[ssh-remote] transfer receipt could not remove a committed temp file (${error?.code || 'unknown'})`)
        return
      }
    }
    await this.markReceipt(receipt, 'committed')
  }

  async retryReceiptCleanups({ host, hostId, direction } = {}) {
    if (!this.receipts) return
    const key = String(hostId || host?.id || '')
    let list = []
    try {
      list = await this.receipts.list()
    } catch {
      return
    }
    for (const receipt of list) {
      if (receipt.status !== 'cleanup-pending' || receipt.hostId !== key) continue
      if (direction && receipt.direction !== direction) continue
      try {
        await this.cleanupReceipt(receipt, { host })
      } catch (error) {
      this.log('warn', `[ssh-remote] transfer receipt cleanup failed: ${redactText(errorText(error))}`)
      }
    }
  }

  // Re-enqueue after a restart: the planner would rename around our own
  // committed file, so look for a receipt of this content in this directory
  // before planning. Only a receipt whose target still has the recorded
  // dev/ino/size/sha is adopted.
  async adoptReceiptTarget({ direction, host, hostId, targetDir, size, sourcePath } = {}) {
    if (!this.receipts) return null
    const key = String(hostId || host?.id || '')
    let candidates = []
    try {
      candidates = (await this.receipts.list()).filter((receipt) =>
        receipt.direction === direction &&
        receipt.hostId === key &&
        receipt.targetDir === String(targetDir ?? '') &&
        Number(receipt.size) === Number(size) &&
        receipt.dev != null && receipt.ino != null)
    } catch {
      return null
    }
    if (candidates.length === 0) return null
    let sourceSha = null
    try {
      sourceSha = await this.hashForReceipt({
        host,
        path: sourcePath,
        remote: direction === 'download',
        size
      })
    } catch {
      return null
    }
    if (!sourceSha) return null
    for (const receipt of candidates) {
      if (receipt.sha256 !== sourceSha) continue
      const verdict = await this.verifyReceiptTarget(receipt, { host })
      if (verdict === 'match') return receipt
      if (verdict === 'missing' || verdict === 'changed') {
        await this.receipts.remove(direction, key, receipt.targetPath)
      }
    }
    return null
  }

  async adoptReceiptUpload(record, item) {
    if (!this.receipts || item.targetConflict === true) return false
    try {
      const receipt = await this.receipts.get('upload', record.hostId, item.targetPath)
      if (!receipt || Number(receipt.size) !== Number(item.size)) return false
      if (receipt.dev == null || receipt.ino == null) return false
      const sourceSha = await this.hashForReceipt({ path: item.sourcePath, remote: false, size: item.size })
      if (!sourceSha || sourceSha !== receipt.sha256) return false
      const verdict = await this.verifyReceiptTarget(receipt, { host: record.host })
      if (verdict !== 'match') {
        if (verdict === 'missing' || verdict === 'changed') {
          await this.receipts.remove('upload', record.hostId, item.targetPath)
        }
        return false
      }
      item.digest = receipt.sha256
      if (receipt.status === 'cleanup-pending') await this.cleanupReceipt(receipt, { host: record.host })
      return true
    } catch (error) {
      this.log('warn', `[ssh-remote] transfer ${record.id} receipt check failed: ${redactText(errorText(error))}`)
      return false
    }
  }

  async adoptReceiptDownload(record, item) {
    if (!this.receipts || item.targetConflict === true) return false
    try {
      const receipt = await this.receipts.get('download', record.hostId, item.targetPath)
      if (!receipt || Number(receipt.size) !== Number(item.size)) return false
      if (receipt.dev == null || receipt.ino == null) return false
      const sourceSha = await this.hashForReceipt({
        host: record.host,
        path: item.sourcePath,
        remote: true,
        size: item.size
      })
      if (!sourceSha || sourceSha !== receipt.sha256) return false
      const verdict = await this.verifyReceiptTarget(receipt, { host: record.host })
      if (verdict !== 'match') {
        if (verdict === 'missing' || verdict === 'changed') {
          await this.receipts.remove('download', record.hostId, item.targetPath)
        }
        return false
      }
      item.digest = receipt.sha256
      if (receipt.status === 'cleanup-pending') await this.cleanupReceipt(receipt, { host: record.host })
      return true
    } catch (error) {
      this.log('warn', `[ssh-remote] transfer ${record.id} receipt check failed: ${redactText(errorText(error))}`)
      return false
    }
  }

  // A receipt is written after the target was verified, before the item is
  // marked done. Failure to write it is only a warning: the file is already
  // committed and must not be rolled back.
  async writeUploadReceipt(record, item) {
    if (!this.receipts) return
    try {
      const identity = await this.remoteIdentity(record.host, item.targetPath)
      if (!identity || Number(identity.size) !== Number(item.size)) {
        // The platform cannot prove an identity (for example Windows remotes
        // have no `stat -c`). No receipt is safer than a guessable one.
        return
      }
      const sha = item.digest || await this.hashForReceipt({ host: record.host, path: item.targetPath, remote: true, size: item.size })
      if (!sha) return
      let cleanupPending = false
      try {
        await this.remote.stat(record.host, item.partPath)
        cleanupPending = true
      } catch (error) {
        if (!isMissingError(error)) cleanupPending = true
      }
      await this.receipts.put({
        direction: 'upload',
        hostId: record.hostId,
        targetPath: item.targetPath,
        targetName: baseNameOf(item.targetPath),
        targetDir: String(item.targetDir ?? ''),
        partPath: String(item.partPath ?? ''),
        partName: baseNameOf(item.partPath),
        dev: identity.dev,
        ino: identity.ino,
        size: item.size,
        sha256: sha,
        status: cleanupPending ? 'cleanup-pending' : 'committed'
      })
    } catch (error) {
      this.log('warn', `[ssh-remote] transfer ${record.id} committed ${item.name} but could not write its receipt: ${redactText(errorText(error))}`)
    }
  }

  async writeDownloadReceipt(record, item, cleaned) {
    if (!this.receipts) return
    try {
      let stats = null
      try {
        stats = await this.fs.stat(item.targetPath)
      } catch {
        stats = null
      }
      const identity = receiptIdentity(stats)
      if (!identity || Number(identity.size) !== Number(item.size)) {
        // A filesystem without a usable inode cannot prove ownership later.
        return
      }
      const sha = item.digest || await this.hashForReceipt({ path: item.targetPath, remote: false, size: item.size })
      if (!sha) return
      await this.receipts.put({
        direction: 'download',
        hostId: record.hostId,
        targetPath: item.targetPath,
        targetName: baseNameOf(item.targetPath),
        targetDir: String(item.targetDir ?? ''),
        partPath: String(item.partPath ?? ''),
        partName: baseNameOf(item.partPath),
        dev: identity.dev,
        ino: identity.ino,
        size: item.size,
        sha256: sha,
        status: cleaned === false ? 'cleanup-pending' : 'committed'
      })
    } catch (error) {
      this.log('warn', `[ssh-remote] transfer ${record.id} committed ${item.name} but could not write its receipt: ${redactText(errorText(error))}`)
    }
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
    const hostKey = String(hostId || host?.id || '')
    await this.retryReceiptCleanups({ host, hostId: hostKey, direction: 'upload' }).catch(() => {})
    const items = []
    let totalBytes = 0
    let transferredBytes = 0
    // PERF-04：先把整批「目标是否已存在」用一个 shell 往返问出来（POSIX 且同名
    // 互不重复时）。拿不到答案就退回逐文件 exists，规划语义完全不变。
    const preflight = await this.preflightRemoteTargets(host, dir, paths.map((row) => baseNameOf(row)), conflict)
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
      // The resume key is fixed here, at plan time: a retry of this same file
      // (same absolute path, same size, same mtime) must find this same `.part`
      // again, while a touched or resized file must not.
      const resumeKey = transferResumeKey(resolveLocalPath(localPath), size, stats.mtimeMs)
      // After a restart the planner would rename around a file this plugin
      // committed earlier. A matching receipt proves it is ours instead.
      const receipt = await this.adoptReceiptTarget({
        direction: 'upload', host, hostId: hostKey, targetDir: dir, size, sourcePath: localPath
      })
      const planned = receipt
        ? { targetPath: receipt.targetPath, targetDir: receipt.targetDir || dir, skipped: false }
        : await this.planRemoteTarget(host, dir, name, conflict, size, preflight?.get(name))
      totalBytes += size
      if (planned.skipped || receipt) transferredBytes += size
      items.push({
        sourcePath: localPath,
        noClobber: normalizeConflict(conflict) !== 'overwrite',
        targetPath: planned.targetPath,
        targetDir: planned.targetDir,
        partPath: this.remotePartPath(planned.targetDir, planned.targetPath, resumeKey),
        resumeKey,
        name,
        size,
        transferredBytes: 0,
        skipped: planned.skipped,
        receiptAdopted: receipt !== null,
        digest: receipt?.sha256,
        // Internal, and deliberately absent from `project()`: "this item still
        // has bytes to send", which is what `retry()` clones (W4c-2).
        committed: false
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
    const hostKey = String(hostId || host?.id || '')
    await this.retryReceiptCleanups({ host, hostId: hostKey, direction: 'download' }).catch(() => {})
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
      // A download has no mtime to trust (SFTP stat carries none), so identity
      // and size are the whole key: `host.id|remotePath`.
      const resumeKey = transferResumeKey(`${hostKey}|${remotePath}`, size)
      const receipt = await this.adoptReceiptTarget({
        direction: 'download', host, hostId: hostKey, targetDir: dir, size, sourcePath: remotePath
      })
      const planned = receipt
        ? { targetPath: receipt.targetPath, targetDir: receipt.targetDir || dir, skipped: false }
        : await this.planLocalTarget(dir, name, conflict)
      totalBytes += size
      if (planned.skipped || receipt) transferredBytes += size
      items.push({
        sourcePath: remotePath,
        noClobber: normalizeConflict(conflict) !== 'overwrite',
        targetPath: planned.targetPath,
        targetDir: planned.targetDir,
        partPath: this.localPartPath(planned.targetDir, planned.targetPath, resumeKey),
        resumeKey,
        name,
        size,
        transferredBytes: 0,
        skipped: planned.skipped,
        receiptAdopted: receipt !== null,
        digest: receipt?.sha256,
        committed: false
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
   * writing, so a cancelled task leaves nothing at the target. Its `.part` is
   * deliberately kept: a retry of the same source resumes from those bytes, and
   * `sweep()` removes the part once the terminal record expires. A task that
   * already committed stays committed.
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

  /**
   * Resume only uncommitted items in a new task, keeping every planned path and
   * `.part` identity (never re-plan). Unknown id -> null; running -> busy; done
   * or nothing left -> original snapshot. `retriedTaskId` makes one click one task.
   */
  async retry(id) {
    this.sweep()
    const record = this.tasks.get(String(id || ''))
    if (!record) return null
    if (record.state === 'queued' || record.state === 'running') throw retryBusyError('running')
    if (record.state === 'done') return this.project(record)
    // Repeat clicks reuse the first retry's task until that task is swept.
    if (record.retriedTaskId) {
      const created = this.tasks.get(record.retriedTaskId)
      if (created) return this.project(created)
      record.retriedTaskId = ''
    }
    const pending = (record.items || []).filter((item) => item?.committed !== true)
    // Nothing left to resume: the original snapshot is the answer.
    if (pending.length === 0) return this.project(record)
    // Spread keeps planned paths and sticky `targetConflict`; reset only counters.
    const items = pending.map((item) => ({ ...item, transferredBytes: 0, committed: false }))
    const totalBytes = items.reduce((sum, item) => sum + (Number(item.size) || 0), 0)
    try {
      const created = await this.createTask({
        op: record.op,
        host: record.host,
        hostId: record.hostId,
        items,
        totalBytes,
        transferredBytes: 0
      })
      // Link only after queueing, so a refused retry leaves no dangling id.
      record.retriedTaskId = created.id
      return created
    } catch (error) {
      // createTask's only possible failure here is the maxTasks gate.
      if (String(error?.code) === 'transfer-busy') throw retryBusyError('queue')
      throw error
    }
  }

  /** The promise a route awaits when it wants the final snapshot. */
  whenSettled(id) {
    const record = this.tasks.get(String(id || ''))
    if (!record) return Promise.resolve(null)
    return record.settled.promise.then(() => this.project(record))
  }

  /**
   * Synchronous shutdown: cancel in-flight tasks, drop only their local parts
   * (no record can resume them), and never touch the remote side.
   */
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
        // Destroy streams before unlinking; shutdown cleanup is local-only.
        this.dropParts(record, new Set(), { localOnly: true })
      }
      this.clearWatchdogs(record)
    }
    this.tasks.clear()
    // 共享 SFTP 通道属于连接池；这里只释放本 manager 自己引用过的会话。
    void Promise.resolve(this.remote?.dispose?.()).catch(() => {})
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
      // The retry that this record came from (W4c-2, see `retry`). Every record
      // is born with an empty link, so a cloned task never inherits the reverse
      // pointer of the record it was cloned from. Internal: `project()` does not
      // publish it.
      retriedTaskId: '',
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
      void this.runTask(record).catch((error) => {
        // runTask handles its own transfer failures; this only catches the
        // synchronous/arming faults that escape before its try block.
        this.log('warn', `[ssh-remote] transfer ${record.id} failed to start: ${redactText(errorText(error))}`)
      })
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
    // Batch upload commits (2+ files, seam permitting); failures fall back to
    // per-file commits. Planning and byte transfer are unchanged.
    const uploadCount = record.items.filter((item) => !item.skipped).length
    const batching = record.op === 'upload' && uploadCount >= 2 && typeof this.remote?.moveIntoPlaceMany === 'function'
    const staged = []
    try {
      for (const item of record.items) {
        if (record.cancelRequested) throw codedError('transfer-cancelled')
        record.progress.currentFile = item.name
        // Set `committed` only after commit + size verify (or a skip), so retry
        // clones only unfinished items.
        if (item.skipped || item.receiptAdopted) {
          item.committed = true
          record.files.done += 1
          continue
        }
        if (batching) {
          await this.stageUploadItem(record, item)
          staged.push(item)
          if (staged.length >= UPLOAD_COMMIT_BATCH) await this.commitStagedUploads(record, staged.splice(0))
          continue
        }
        if (record.op === 'upload') await this.uploadItem(record, item)
        else await this.downloadItem(record, item)
        item.committed = true
        record.files.done += 1
        this.emitProgress(record)
      }
      if (staged.length > 0) await this.commitStagedUploads(record, staged.splice(0))
      this.settle(record, 'done')
      this.log('info', `[ssh-remote] transfer ${record.id} done files=${record.files.done}/${record.files.total} bytes=${record.progress.transferredBytes}`)
    } catch (error) {
      // Files fully staged before a failure/cancel still commit; dispose never
      // touches the remote side.
      if (staged.length > 0 && !this.disposed) {
        try {
          await this.commitStagedUploads(record, staged.splice(0))
        } catch (commitError) {
      this.log('warn', `[ssh-remote] transfer ${record.id} pending commit failed: ${redactText(errorText(commitError))}`)
        }
      }
      // A watchdog or `cancel()` already settled the record; its verdict stands.
      if (record.state !== 'running') return
      const mapped = record.cancelRequested ? codedError('transfer-cancelled') : classifyTransferError(error)
      this.settle(record, record.cancelRequested ? 'cancelled' : 'failed', { error: mapped })
      this.log('warn', `[ssh-remote] transfer ${record.id} ${record.state} code=${record.error.code || 'none'} files=${record.files.done}/${record.files.total}`)
    }
  }

  // ── the two directions ─────────────────────────────────────────────────

  // Upload: resume the planned `.part`, verify the whole part, then commit.
  // Failures/cancels leave the part for the next attempt.
  async uploadItem(record, item) {
    await this.stageUploadItem(record, item)
    // A retry may find the target already committed; only the size check remains.
    if (!item.alreadyCommitted) await this.moveStagedItem(record, item)
    await this.assertRemoteSize(record.host, item.targetPath, item.size)
    await this.writeUploadReceipt(record, item)
  }

  /** Both commit paths require a verified, closed part. */
  async stageUploadItem(record, item) {
    const partPath = item.partPath
      || this.remotePartPath(item.targetDir, item.targetPath, item.resumeKey)
    item.partPath = partPath
    // A commit receipt from an earlier process can prove the target is ours
    // even though this task never computed a digest for the part.
    if (await this.adoptReceiptUpload(record, item)) {
      item.alreadyCommitted = true
      return item
    }
    // Adopt our own landed commit before the resume probe can drop its part.
    if (await this.adoptCommittedUpload(record, item)) {
      item.alreadyCommitted = true
      return item
    }
    const offset = await this.remoteResumeOffset(record, partPath, item.size)
    const resumedFrom = await this.checkedOffset(record, item, offset)
    this.noteResume(record, item, resumedFrom)
    const sink = await this.remote.openWrite(record.host, partPath, {
      mode: 0o644,
      flags: resumedFrom > 0 ? 'a' : 'w'
    })
    record.streams.add(sink.stream)
    try {
      const source = resumedFrom > 0
        ? this.fs.createReadStream(item.sourcePath, { start: resumedFrom })
        : this.fs.createReadStream(item.sourcePath)
      record.streams.add(source)
      await this.pipeCounted(record, source, sink.stream)
    } finally {
      record.streams.delete(sink.stream)
      sink.close()
    }
    this.assertNotCancelled(record)
    await this.assertRemoteSize(record.host, partPath, item.size)
    item.digest = await this.verifyContents(record, item.sourcePath, partPath, item.size)
    return item
  }

  // Commit staged parts in one batch when possible, else per file. Ambiguous
  // answers are content-checked; every committed target is size-checked.
  async commitStagedUploads(record, items) {
    if (!items || items.length === 0) return
    const movable = items.filter((item) => !item.alreadyCommitted)
    let answers = null
    if (movable.length > 0) {
      try {
        answers = await this.remote.moveIntoPlaceMany(
          record.host,
          movable.map((item) => ({ from: item.partPath, to: item.targetPath, noClobber: item.noClobber }))
        )
      } catch {
        answers = null
      }
    }
    const committed = items.filter((item) => item.alreadyCommitted)
    const pending = []
    if (answers && typeof answers.get === 'function') {
      for (const item of movable) {
        if (answers.get(item.partPath) === true) committed.push(item)
        else pending.push(item)
      }
    } else {
      pending.push(...movable)
    }
    const failures = []
    for (const item of pending) {
      try {
        // A lost batch response may mean a subset has landed already. Never
        // replay an overwrite with a new or modified part at the same path.
        if (!(await this.stagedAlreadyLanded(record, item))) {
          await this.assertDigest(record, item.partPath, item)
          await this.moveStagedItem(record, item)
        }
        committed.push(item)
      } catch (error) {
        failures.push({ item, error })
      }
    }
    // Two passes: verify every moved file before failing the batch, so a single
    // bad size cannot leave later files' `committed` flag unset (they already
    // landed and a retry should not re-send them).
    for (const item of committed) {
      try {
        await this.assertRemoteSize(record.host, item.targetPath, item.size)
        await this.writeUploadReceipt(record, item)
        item.committed = true
        record.files.done += 1
      } catch (error) {
        failures.push({ item, error })
      }
    }
    this.emitProgress(record)
    if (failures.length > 0) {
      for (const extra of failures.slice(1)) {
        this.log('warn', `[ssh-remote] transfer ${record.id} commit failed for ${extra.item.name}: ${redactText(errorText(extra.error))}`)
      }
      throw failures[0].error
    }
  }

  /** 逐文件提交；批量 exec 中途报错时容忍「其实已经搬走」的那一个。 */
  async moveStagedItem(record, item) {
    this.assertNotCancelled(record)
    try {
      await this.remote.moveIntoPlace(record.host, item.partPath, item.targetPath, { noClobber: item.noClobber })
      return
    } catch (error) {
      if (error?.code === 'EEXIST') {
        item.targetConflict = true
        throw targetChangedError()
      }
      if (error?.code === 'transfer-target-changed') item.targetConflict = true
      if (item.targetConflict !== true && !error?.definitive && await this.stagedAlreadyLanded(record, item)) return
      throw error
    }
  }

  /** A missing part alone is inconclusive, even with a same-size target. */
  async stagedAlreadyLanded(record, item) {
    if (item.targetConflict === true) return false
    try {
      await this.remote.stat(record.host, item.partPath)
      return false
    } catch (error) {
      if (!isMissingError(error)) throw error
    }
    await this.assertDigest(record, item.targetPath, item)
    return true
  }

  async assertDigest(record, path, item) {
    const digest = await this.hashFile(record, path, true, item.size)
    if (digest !== item.digest) throw contentMismatch()
  }

  // Adopt only when a prior attempt recorded a verified digest. Same-inode
  // part+target is ours; a different-inode target is a sticky conflict.
  // Part gone + target digest equal means the commit landed.
  async adoptCommittedUpload(record, item) {
    if (!item.noClobber) return false
    // A definitive conflict stays sticky even after the part is gone.
    if (item.targetConflict === true) throw targetChangedError()
    if (!item.digest) return false
    let partExists = true
    try {
      await this.remote.stat(record.host, item.partPath)
    } catch (error) {
      if (!isMissingError(error)) throw error
      partExists = false
    }
    if (!partExists) {
      try {
        await this.assertDigest(record, item.targetPath, item)
        return true
      } catch {
        return false
      }
    }
    let targetExists = true
    try {
      await this.remote.stat(record.host, item.targetPath)
    } catch (error) {
      if (!isMissingError(error)) throw error
      targetExists = false
    }
    if (!targetExists) return false
    try {
      await this.remote.moveIntoPlace(record.host, item.partPath, item.targetPath, { noClobber: true })
      return true
    } catch (error) {
      if (error?.code === 'EEXIST' || error?.code === 'transfer-target-changed') {
        item.targetConflict = true
        throw targetChangedError()
      }
      throw error
    }
  }

  async downloadItem(record, item) {
    const partPath = item.partPath
      || this.localPartPath(item.targetDir, item.targetPath, item.resumeKey)
    item.partPath = partPath
    if (await this.adoptReceiptDownload(record, item)) return
    if (await this.adoptCommittedDownload(record, item)) return
    const offset = await this.localResumeOffset(partPath, item.size)
    const resumedFrom = await this.checkedOffset(record, item, offset)
    this.noteResume(record, item, resumedFrom)
    const read = resumedFrom > 0
      ? await this.remote.openRead(record.host, item.sourcePath, { start: resumedFrom })
      : await this.remote.openRead(record.host, item.sourcePath)
    record.streams.add(read.stream)
    const sink = resumedFrom > 0
      ? this.fs.createWriteStream(partPath, { flags: 'a' })
      : this.fs.createWriteStream(partPath)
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
    await this.assertLocalSize(partPath, item.size)
    item.digest = await this.verifyContents(record, partPath, item.sourcePath, item.size)
    if (!item.noClobber) {
      await this.fs.rename(partPath, item.targetPath)
      await this.writeDownloadReceipt(record, item, true)
      return
    }
    try {
      await this.fs.link(partPath, item.targetPath)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      // The only target allowed to block the link is our own previous commit:
      // the target is a hard link of this exact part (same device + inode).
      if (!(await this.localSameFile(partPath, item.targetPath))) {
        item.targetConflict = true
        throw targetChangedError()
      }
    }
    // The target name now exists atomically. Removing the temp name is
    // post-commit garbage collection: failing it must not fail the transfer.
    const cleaned = await this.cleanupLocalPart(record, item, partPath)
    await this.writeDownloadReceipt(record, item, cleaned)
  }

  /**
   * A retry of a local no-clobber download: same inode (the link landed, the
   * temp name survived a crash/failed unlink) or the temp name is gone and
   * the target is byte-identical to the digest verified last time.
   */
  async adoptCommittedDownload(record, item) {
    if (!item.noClobber) return false
    // Same sticky rule as the upload side: an explicitly conflicting target
    // stays a conflict on every retry, even when only the target digest is left.
    if (item.targetConflict === true) throw targetChangedError()
    if (!item.digest) return false
    if (await this.localSameFile(item.partPath, item.targetPath)) {
      await this.cleanupLocalPart(record, item, item.partPath)
      return true
    }
    try {
      await this.fs.stat(item.partPath)
      return false
    } catch (error) {
      if (!isMissingError(error)) return false
    }
    try {
      return await this.hashFile(record, item.targetPath, false, item.size) === item.digest
    } catch {
      return false
    }
  }

  async localSameFile(first, second) {
    try {
      const [a, b] = await Promise.all([this.fs.stat(first), this.fs.stat(second)])
      const inoA = Number(a?.ino)
      const inoB = Number(b?.ino)
      if (!Number.isFinite(inoA) || !Number.isFinite(inoB) || inoA === 0 || inoB === 0) return false
      if (a?.dev !== undefined && b?.dev !== undefined && Number(a.dev) !== Number(b.dev)) return false
      return inoA === inoB
    } catch {
      return false
    }
  }

  async cleanupLocalPart(record, item, partPath) {
    try {
      await this.fs.unlink(partPath)
    } catch (error) {
      if (isMissingError(error)) return true
      // No absolute path in logs: the temp name is enough to find it.
      this.log('warn', `[ssh-remote] transfer ${record.id} landed ${item.name} but could not remove its temp file (${error?.code || 'unknown'})`)
      return false
    }
    return true
  }

  // A resume key only locates a candidate. Compare the actual prefix before
  // crediting progress or opening an append handle. A mismatch starts fresh.
  async checkedOffset(record, item, offset) {
    this.assertNotCancelled(record)
    if (!offset) return 0
    const upload = record.op === 'upload'
    const part = await this.hashFile(record, item.partPath, upload, offset)
    const prefix = await this.hashFile(record, item.sourcePath, !upload, offset, true)
    return part === prefix ? offset : 0
  }

  async verifyContents(record, localPath, remotePath, size) {
    const local = await this.hashFile(record, localPath, false, size)
    const remote = await this.hashFile(record, remotePath, true, size)
    if (local !== remote) throw contentMismatch()
    return local
  }

  // Hash through the same bounded stream interface as transfers. Verification
  // keeps the idle watchdog alive without double-counting progress or speed.
  async hashFile(record, path, remote, size, prefix = false) {
    this.assertNotCancelled(record)
    const read = remote
      ? await this.remote.openRead(record.host, path, { start: 0 })
      : { stream: this.fs.createVerifyStream(path) }
    const hash = createHash('sha256')
    let remaining = size
    const complete = new Error('prefix complete')
    const sink = new Writable({ write: (chunk, _, next) => {
      record.lastByteMs = this.now()
      if (!prefix && chunk.length > remaining) return next(codedError('transfer-verify-failed'))
      hash.update(chunk.subarray(0, remaining))
      remaining -= Math.min(chunk.length, remaining)
      next(prefix && !remaining ? complete : null)
    } })
    record.streams.add(read.stream)
    try {
      await pipeline(read.stream, sink, { signal: record.controller.signal })
    } catch (error) {
      if (error !== complete) throw error
    } finally {
      record.streams.delete(read.stream)
      read.close?.()
    }
    this.assertNotCancelled(record)
    if (remaining !== 0) throw codedError('transfer-verify-failed')
    return hash.digest('hex')
  }

  /** How many bytes of the remote `.part` are reusable; stale parts are dropped. */
  async remoteResumeOffset(record, partPath, expectedSize) {
    let size = 0
    try {
      const attrs = await this.remote.stat(record.host, partPath)
      size = Number(attrs?.size) || 0
    } catch (error) {
      if (isMissingError(error)) return 0
      // A `.part` we cannot measure is never trusted: drop it, start over.
      await this.remote.unlink(record.host, partPath)
      return 0
    }
    return await this.resumeOffsetOrStale(size, expectedSize, () =>
      this.remote.unlink(record.host, partPath))
  }

  /** The local half of the same probe. */
  async localResumeOffset(partPath, expectedSize) {
    let size = 0
    try {
      const stats = await this.fs.stat(partPath)
      size = Number(stats?.size) || 0
    } catch (error) {
      if (isMissingError(error)) return 0
      await this.unlinkLocal(partPath)
      return 0
    }
    return await this.resumeOffsetOrStale(size, expectedSize, () => this.unlinkLocal(partPath))
  }

  /**
   * `0 < size < expected` is a resumable tail. Zero is a fresh start (the open
   * truncates it), and a part at or beyond the expected size is stale: a
   * finished part is re-sent rather than trusted, and an over-long one can
   * never pass the size check.
   */
  async resumeOffsetOrStale(size, expectedSize, drop) {
    if (size <= 0) return 0
    if (size >= (Number(expectedSize) || 0)) {
      await drop()
      return 0
    }
    return size
  }

  /**
   * Count bytes that are already on disk before the first new chunk arrives,
   * so a resumed transfer never reports 0% again. Deliberately not fed through
   * `noteBytes`: those bytes were never on the wire, so they must not inflate
   * the rate ring.
   */
  noteResume(record, item, resumedFrom) {
    if (!(resumedFrom > 0)) return
    record.progress.transferredBytes += resumedFrom
    item.transferredBytes = resumedFrom
    this.emitProgress(record)
  }

  /** The size check on the committed (or about-to-be-committed) remote file. */
  async assertRemoteSize(host, path, expected) {
    const attrs = await this.remote.stat(host, path)
    if (Number(attrs?.size) !== expected) throw codedError('transfer-verify-failed')
  }

  /** The same check on the local `.part` before its rename. */
  async assertLocalSize(path, expected) {
    const stats = await this.fs.stat(path)
    if (Number(stats?.size) !== expected) throw codedError('transfer-verify-failed')
  }

  /** Count bytes through the pipe; `pipeline` destroys both ends on abort. */
  async pipeCounted(record, source, sink) {
    const counter = new Transform()
    // The counter needs the live manager (clock + buckets), so it is bound per
    // pipe instead of at construction: this `_transform` below is the only
    // counting implementation, because a constructor-time transform has no
    // manager to reach.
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
    // Not unref'd on purpose: the idle/total watchdog is what fails a stalled
    // transfer and settles the awaited record; Node 22's node:test would cancel
    // the test if an unref'd interval were the only live handle. Cleared by
    // clearWatchdogs() on every terminal transition.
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

  // Drop expired terminal records and their best-effort `.part` cleanup, never
  // touching a part that a live task still owns.
  sweep() {
    const retention = Number(this.limits.terminalRetentionMs) || 0
    const now = this.now()
    const liveParts = new Set()
    for (const record of this.tasks.values()) {
      if (this.isTerminal(record)) continue
      for (const item of record.items || []) {
        if (item?.partPath) liveParts.add(item.partPath)
      }
    }
    for (const [id, record] of this.tasks) {
      if (!this.isTerminal(record)) continue
      if (retention > 0 && record.expireAt > now) continue
      this.tasks.delete(id)
      this.dropParts(record, liveParts)
    }
  }

  isTerminal(record) {
    return record.state === 'done' || record.state === 'failed' || record.state === 'cancelled'
  }

  // Best-effort `.part` removal shared by sweep() and dispose(). `liveParts`
  // protects live tasks; `localOnly` keeps shutdown cleanup off the remote side.
  dropParts(record, liveParts = new Set(), { localOnly = false } = {}) {
    // A committed transfer renamed its part away, so there is nothing to delete.
    if (record.state === 'done') return
    for (const item of record.items || []) {
      const partPath = String(item?.partPath || '')
      if (!partPath || liveParts.has(partPath)) continue
      // Re-check the marker: only a real `.part` temp may be unlinked here, never
      // a committed file or any other path from a bad record.
      if (!TRANSFER_PART_RE.test(partPath)) continue
      // Direction is `record.op`; an unknown direction is skipped, never guessed.
      if (record.op === 'upload') {
        if (localOnly) continue
        void Promise.resolve(this.remote.unlink(record.host, partPath)).catch(() => {})
      } else if (record.op === 'download') {
        if (localOnly) {
          // Dropped promise needs `.catch`: a refused unlink must not become an
          // unhandled rejection during shutdown.
          void this.unlinkLocal(partPath).catch((error) => {
      this.log('warn', `[ssh-remote] transfer ${record.id} .part cleanup failed: ${redactText(errorText(error))}`)
          })
        } else {
          // unlinkLocal swallows its own error; this exact statement is on the
          // fire-and-forget whitelist.
          void this.unlinkLocal(partPath)
        }
      }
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

  // PERF-04 preflight: Map<basename, exists> for rename/skip, or null when
  // batching is unavailable/untrusted (including duplicate basenames).
  async preflightRemoteTargets(host, dir, names, conflict) {
    if (normalizeConflict(conflict) === 'overwrite') return null
    if (names.length < 2 || typeof this.remote?.existsMany !== 'function') return null
    if (new Set(names).size !== names.length) return null
    const wanted = new Map(names.map((name) => [joinRemotePath(dir, name), name]))
    let answers = null
    try {
      answers = await this.remote.existsMany(host, [...wanted.keys()])
    } catch {
      return null
    }
    if (!answers || typeof answers.get !== 'function') return null
    const byName = new Map()
    for (const [path, name] of wanted) {
      const found = answers.get(path)
      // A batch that did not answer for one path is not a batch answer at all.
      if (typeof found !== 'boolean') return null
      byName.set(name, found)
    }
    return byName
  }

  async planRemoteTarget(host, dir, name, conflict, size, knownExists) {
    const strategy = normalizeConflict(conflict)
    const first = joinRemotePath(dir, name)
    if (strategy === 'overwrite') return { targetPath: first, targetDir: dir, skipped: false }
    let exists = knownExists
    if (typeof exists !== 'boolean') {
      exists = false
      try {
        exists = await this.remote.exists(host, first)
      } catch (error) {
        throw classifyTransferError(error)
      }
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

  // Part path is built in the planned targetDir, never sliced from targetPath:
  // a rename target has a different basename.
  remotePartPath(targetDir, targetPath, resumeKey) {
    return joinRemotePath(targetDir, `${baseNameOf(targetPath)}${TRANSFER_PART_TAG}${resumeKey}`)
  }

  localPartPath(targetDir, targetPath, resumeKey) {
    return this.localJoin(targetDir, `${baseNameOf(targetPath)}${TRANSFER_PART_TAG}${resumeKey}`)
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
