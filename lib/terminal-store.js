// Durable terminal records (0.7.0, aggregate Host only).
//
// One small JSON file under `<store.root>/terminals.json` lists the tmux-backed
// terminals this plugin created, so a DSH restart (or a page reload after the
// in-memory manager was recreated) can offer to resume them. The record only
// holds what is needed to re-attach: the validated terminal id (which is also
// the tmux name suffix), the host, cwd/title for display, timestamps and a
// status (`active` while a channel is attached, `detached` otherwise).
//
// Writes are atomic (temp file + rename) and serialized. A missing or corrupt
// file never throws: it is logged and treated as "no records". Retention is
// 7 days by last use and at most 8 records per host; `prune()` returns the
// removed records so the manager can kill their tmux sessions.

import { promises as nodeFs } from 'node:fs'
import { join } from 'node:path'

export const TERMINAL_RECORD_VERSION = 1
export const TERMINAL_RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const TERMINAL_RECORDS_PER_HOST = 8

const TERMINAL_ID_RE = /^term-[a-z0-9]{1,16}-[a-f0-9]{6,32}$/u

function toIso(value, fallback = 0) {
  const time = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
  const safe = Number.isFinite(time) && time > 0 ? time : fallback
  return new Date(safe).toISOString()
}

function normalizeRecord(value) {
  if (!value || typeof value !== 'object') return null
  const id = String(value.id ?? '')
  if (!TERMINAL_ID_RE.test(id)) return null
  const hostId = String(value.hostId ?? '').trim()
  if (!hostId) return null
  const createdAt = toIso(value.createdAt, Date.now())
  const lastUsedAt = toIso(value.lastUsedAt, Date.parse(createdAt))
  return {
    id,
    hostId,
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
    title: typeof value.title === 'string' ? value.title : '',
    remoteName: `dsh-ssh-${id}`,
    createdAt,
    lastUsedAt,
    status: value.status === 'active' ? 'active' : 'detached'
  }
}

export class TerminalRecordStore {
  /**
   * @param {object} options `root` (store root dir), `log`, `now`, `fs` (node:fs/promises shape), `maxPerHost`, `ttlMs`.
   */
  constructor({ root = '', log = () => {}, now = Date.now, fs = nodeFs, maxPerHost = TERMINAL_RECORDS_PER_HOST, ttlMs = TERMINAL_RECORD_TTL_MS } = {}) {
    this.root = String(root || '')
    this.file = this.root ? join(this.root, 'terminals.json') : ''
    this.log = typeof log === 'function' ? log : () => {}
    this.now = typeof now === 'function' ? now : Date.now
    this.fs = fs
    this.maxPerHost = Math.max(1, Number(maxPerHost) || TERMINAL_RECORDS_PER_HOST)
    this.ttlMs = Math.max(0, Number(ttlMs) || TERMINAL_RECORD_TTL_MS)
    this.records = new Map()
    this.loaded = false
    this.writeTail = Promise.resolve()
  }

  /** Read the file once; corrupt content is logged and treated as empty. */
  async load() {
    if (this.loaded) return this
    if (!this.file) {
      this.loaded = true
      return this
    }
    let rows = []
    try {
      const text = await this.fs.readFile(this.file, 'utf8')
      const parsed = JSON.parse(String(text))
      rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.records) ? parsed.records : []
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log('warn', `[ssh-remote] terminal records unreadable: ${error?.message || error}`)
      rows = []
    }
    // A record created while the file was still loading wins over the file
    // (the read is async; open() may finish before it). Never lose it.
    const loaded = new Map()
    for (const row of rows) {
      const record = normalizeRecord(row)
      if (record) loaded.set(record.id, record)
    }
    for (const [id, record] of this.records) loaded.set(id, record)
    this.records = loaded
    this.loaded = true
    return this
  }

  list() {
    return [...this.records.values()].map((record) => ({ ...record }))
  }

  get(id) {
    const record = this.records.get(String(id ?? ''))
    return record ? { ...record } : null
  }

  /** Insert or replace a record (validated/normalized). */
  upsert(value) {
    const next = normalizeRecord(value)
    if (!next) return null
    const previous = this.records.get(next.id)
    if (previous) next.createdAt = previous.createdAt || next.createdAt
    this.records.set(next.id, next)
    this.scheduleSave()
    return { ...next }
  }

  remove(id) {
    const key = String(id ?? '')
    const record = this.records.get(key) || null
    if (record) {
      this.records.delete(key)
      this.scheduleSave()
    }
    return record ? { ...record } : null
  }

  removeHost(hostId) {
    const wanted = String(hostId ?? '')
    const removed = []
    for (const [id, record] of [...this.records]) {
      if (record.hostId !== wanted) continue
      removed.push({ ...record })
      this.records.delete(id)
    }
    if (removed.length) this.scheduleSave()
    return removed
  }

  /**
   * Drop expired records, records whose host no longer exists (when
   * `hostExists` is given) and the oldest records above the per-host cap.
   * Returns the removed records (copies) for the caller to kill.
   */
  prune(nowMs = this.now(), hostExists = null) {
    const removed = []
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : this.now()
    for (const [id, record] of [...this.records]) {
      const lastUsed = Date.parse(record.lastUsedAt) || 0
      if (now - lastUsed > this.ttlMs) {
        removed.push({ ...record })
        this.records.delete(id)
        continue
      }
      if (typeof hostExists === 'function') {
        let exists = true
        try {
          exists = Boolean(hostExists(record.hostId))
        } catch {
          exists = false
        }
        if (!exists) {
          removed.push({ ...record })
          this.records.delete(id)
        }
      }
    }
    const byHost = new Map()
    for (const record of this.records.values()) {
      const rows = byHost.get(record.hostId) || []
      rows.push(record)
      byHost.set(record.hostId, rows)
    }
    for (const rows of byHost.values()) {
      if (rows.length <= this.maxPerHost) continue
      rows.sort((left, right) => (Date.parse(right.lastUsedAt) || 0) - (Date.parse(left.lastUsedAt) || 0))
      for (const record of rows.slice(this.maxPerHost)) {
        removed.push({ ...record })
        this.records.delete(record.id)
      }
    }
    if (removed.length) this.scheduleSave()
    return removed
  }

  scheduleSave() {
    if (!this.file) return
    this.writeTail = this.writeTail
      .then(() => this.write())
      .catch((error) => {
        this.log('warn', `[ssh-remote] terminal records not saved: ${error?.message || error}`)
      })
  }

  async write() {
    if (!this.file) return
    await this.fs.mkdir(this.root, { recursive: true, mode: 0o700 })
    const body = `${JSON.stringify({ version: TERMINAL_RECORD_VERSION, records: this.list() }, null, 2)}\n`
    const temp = `${this.file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await this.fs.writeFile(temp, body, { encoding: 'utf8', mode: 0o600 })
    await this.fs.rename(temp, this.file)
  }

  /** Wait until every scheduled write has settled. */
  async flush() {
    await this.writeTail
    return this
  }
}
