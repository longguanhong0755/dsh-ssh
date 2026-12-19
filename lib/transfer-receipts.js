// Transfer commit receipts (0.7.0).
//
// A receipt is a small local file in the plugin state directory. It records
// what a successful transfer committed: which target, which inode, which
// content. After a lost response or a DSH restart a retry can then prove that
// the file already at the target is *our* committed file, instead of guessing
// from the name (or from equal bytes written by somebody else).
//
// Receipts are advisory: losing one only means the retry falls back to the
// normal conflict / re-send rules. A receipt never authorises deleting a
// target; it only authorises deleting our own leftover `.part` temp name.
//
// The store is deliberately tiny: one JSON file per target, written through a
// private temp name and renamed into place (0600). `maxReceipts` and `ttlMs`
// bound what can accumulate on disk.

import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const TRANSFER_RECEIPT_VERSION = 1
export const TRANSFER_RECEIPT_STATUS = Object.freeze(['committed', 'cleanup-pending'])
export const DEFAULT_TRANSFER_RECEIPT_LIMITS = Object.freeze({
  maxReceipts: 512,
  ttlMs: 7 * 24 * 60 * 60 * 1000
})

const HEX64 = /^[a-f0-9]{64}$/u

/** Stable on-disk name for "this target on this host in this direction". */
export function transferReceiptKey(direction, hostId, targetPath) {
  return createHash('sha256')
    .update(`${String(direction ?? '')}\0${String(hostId ?? '')}\0${String(targetPath ?? '')}`)
    .digest('hex')
}

/**
 * dev/ino as decimal strings (they are 64-bit on some systems and would lose
 * precision as JS numbers), or null when the platform cannot report them.
 */
export function receiptIdentity(stats) {
  if (!stats || typeof stats !== 'object') return null
  const dev = stats.dev == null ? null : String(stats.dev)
  const ino = stats.ino == null ? null : String(stats.ino)
  const size = stats.size == null ? null : Number(stats.size)
  if (dev == null || ino == null || !/^\d+$/u.test(dev) || !/^\d+$/u.test(ino)) return null
  // Some filesystems report ino 0 for every file. That is "unknown", not a
  // shared identity; adopting on it could claim somebody else's equal bytes.
  if (ino === '0') return null
  if (!Number.isFinite(size) || size < 0) return null
  return { dev, ino, size }
}

/** True only for a real same-file answer; unknown identity is never a match. */
export function sameReceiptFile(receipt, identity) {
  if (!receipt || !identity) return false
  if (receipt.dev == null || receipt.ino == null) return false
  if (String(receipt.ino) === '0' || String(identity.ino) === '0') return false
  return String(receipt.dev) === String(identity.dev) &&
    String(receipt.ino) === String(identity.ino) &&
    Number(receipt.size) === Number(identity.size)
}

export class TransferReceiptStore {
  constructor({ dir, fs, now, limits, log } = {}) {
    if (typeof dir !== 'string' || !dir.trim()) throw new TypeError('TransferReceiptStore requires a directory')
    this.dir = dir
    this.fs = {
      chmod,
      mkdir,
      readdir,
      readFile,
      rename,
      stat,
      unlink,
      writeFile,
      ...(fs || {})
    }
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.log = typeof log === 'function' ? log : () => {}
    this.limits = { ...DEFAULT_TRANSFER_RECEIPT_LIMITS, ...(limits || {}) }
    this.records = new Map()
    this.loaded = false
    this.loading = null
    this.writing = Promise.resolve()
  }

  fileFor(key) {
    return join(this.dir, `${key}.json`)
  }

  async load() {
    if (this.loaded) return this.records
    if (this.loading) return await this.loading
    this.loading = (async () => {
      let names = []
      try {
        names = await this.fs.readdir(this.dir)
      } catch (error) {
        if (error?.code !== 'ENOENT') this.log('warn', `[ssh-remote] transfer receipts unreadable: ${error?.code || 'unknown'}`)
        this.loaded = true
        return this.records
      }
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue
        try {
          const parsed = JSON.parse(String(await this.fs.readFile(join(this.dir, name), 'utf8')))
          const record = this.normalize(parsed)
          if (record) this.records.set(record.key, record)
        } catch {
          // A corrupt receipt is the same as no receipt: the retry falls back
          // to the ordinary conflict rules. Leave the file for inspection.
        }
      }
      await this.prune()
      this.loaded = true
      return this.records
    })()
    try {
      return await this.loading
    } finally {
      this.loading = null
    }
  }

  normalize(value) {
    if (!value || typeof value !== 'object') return null
    if (value.version !== TRANSFER_RECEIPT_VERSION) return null
    const direction = value.direction === 'download' ? 'download' : value.direction === 'upload' ? 'upload' : ''
    if (!direction) return null
    if (typeof value.hostId !== 'string' || typeof value.targetPath !== 'string' || !value.targetPath) return null
    if (!Number.isFinite(Number(value.size)) || Number(value.size) < 0) return null
    if (!HEX64.test(String(value.sha256 || ''))) return null
    const status = TRANSFER_RECEIPT_STATUS.includes(value.status) ? value.status : 'committed'
    const updatedAtMs = Number.isFinite(Number(value.updatedAtMs)) ? Number(value.updatedAtMs) : Number(value.createdAtMs) || 0
    const createdAtMs = Number.isFinite(Number(value.createdAtMs)) ? Number(value.createdAtMs) : updatedAtMs
    const key = transferReceiptKey(direction, value.hostId, value.targetPath)
    return {
      version: TRANSFER_RECEIPT_VERSION,
      key,
      direction,
      hostId: value.hostId,
      targetPath: value.targetPath,
      targetName: String(value.targetName ?? ''),
      targetDir: String(value.targetDir ?? ''),
      partPath: String(value.partPath ?? ''),
      partName: String(value.partName ?? ''),
      dev: value.dev == null ? null : String(value.dev),
      ino: value.ino == null ? null : String(value.ino),
      size: Number(value.size),
      sha256: String(value.sha256),
      status,
      createdAt: new Date(createdAtMs).toISOString(),
      updatedAt: new Date(updatedAtMs).toISOString(),
      createdAtMs,
      updatedAtMs
    }
  }

  async list() {
    await this.load()
    await this.prune()
    return [...this.records.values()].map((record) => ({ ...record }))
  }

  async get(direction, hostId, targetPath) {
    await this.load()
    await this.prune()
    const record = this.records.get(transferReceiptKey(direction, hostId, targetPath))
    return record ? { ...record } : null
  }

  /** Remove expired receipts and enforce the count cap. Never touches targets. */
  async prune(keep = null) {
    const now = this.now()
    const ttl = Number(this.limits.ttlMs) || 0
    const max = Math.max(1, Number(this.limits.maxReceipts) || DEFAULT_TRANSFER_RECEIPT_LIMITS.maxReceipts)
    const removed = []
    if (ttl > 0) {
      for (const [key, record] of this.records) {
        if (now - Number(record.updatedAtMs || 0) > ttl) {
          this.records.delete(key)
          removed.push(key)
        }
      }
    }
    if (this.records.size > max) {
      const oldest = [...this.records.values()]
        .filter((record) => record.key !== keep)
        .sort((a, b) => a.updatedAtMs - b.updatedAtMs)
      for (const record of oldest.slice(0, this.records.size - max)) {
        this.records.delete(record.key)
        removed.push(record.key)
      }
    }
    for (const key of removed) {
      try {
        await this.fs.unlink(this.fileFor(key))
      } catch (error) {
        if (error?.code !== 'ENOENT') this.log('warn', `[ssh-remote] transfer receipt cleanup failed: ${error?.code || 'unknown'}`)
      }
    }
    return removed
  }

  /** Insert or replace one receipt. Returns the stored record. */
  async put(value) {
    await this.load()
    const nowMs = this.now()
    const previous = this.records.get(transferReceiptKey(value?.direction, value?.hostId, value?.targetPath))
    const record = this.normalize({
      ...value,
      version: TRANSFER_RECEIPT_VERSION,
      createdAtMs: previous?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs
    })
    if (!record) throw new TypeError('Invalid transfer receipt')
    this.records.set(record.key, record)
    await this.prune(record.key)
    await this.write(record)
    return { ...record }
  }

  async remove(direction, hostId, targetPath) {
    await this.load()
    const key = transferReceiptKey(direction, hostId, targetPath)
    if (!this.records.delete(key)) return false
    try {
      await this.fs.unlink(this.fileFor(key))
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log('warn', `[ssh-remote] transfer receipt removal failed: ${error?.code || 'unknown'}`)
    }
    return true
  }

  // One file per receipt, private temp name then rename. Serialised so two
  // concurrent commits cannot interleave their temp names.
  async write(record) {
    const run = async () => {
      await this.fs.mkdir(this.dir, { recursive: true, mode: 0o700 })
      const tmp = join(this.dir, `.${record.key}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
      const text = JSON.stringify(record)
      try {
        await this.fs.writeFile(tmp, text, { mode: 0o600 })
        try {
          await this.fs.chmod(tmp, 0o600)
        } catch {
          // Windows has no POSIX mode bits; the write already succeeded.
        }
        await this.fs.rename(tmp, this.fileFor(record.key))
      } catch (error) {
        await this.fs.unlink(tmp).catch(() => {})
        throw error
      }
    }
    const next = this.writing.then(run, run)
    this.writing = next.catch(() => {})
    return await next
  }
}
