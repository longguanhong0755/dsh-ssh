// Local editor bridge for remote files (0.5.0 E chapter).
//
// One session per open file: download the remote bytes into
// `<store.root>/edit/<editId>/<basename>`, hand that path to the user's local
// editor, and push changes back with a temp-file + rename so the remote never
// sees a half-written file. Conflict handling is explicit: when the remote
// moved past the baseline, the session reports `conflict` and only a forced
// upload overwrites it.
//
// The module also exports the SFTP helpers used by `routes/files-extra.js` for
// stat/download, so the file panel and the editor share one transport path.

import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, watch as nodeWatch } from 'node:fs'
import {
  chmod as nodeChmod,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  readdir as nodeReaddir,
  rm as nodeRm,
  stat as nodeStat,
  writeFile as nodeWriteFile
} from 'node:fs/promises'
import { homedir as nodeHomedir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { errorText, nowIso, q, randomId } from './util.js'

export const MAX_EDIT_BYTES = 10 * 1024 * 1024
export const BINARY_SAMPLE_BYTES = 8192
export const EDIT_DIR = 'edit'
export const WATCH_DEBOUNCE_MS = 800
export const POLL_FALLBACK_MS = 1500
export const EDIT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const EDIT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const READ_CHUNK_BYTES = 64 * 1024
const MAX_REMOTE_READ_BYTES = 25 * 1024 * 1024
const DETECT_BUDGET_MS = 2500
const DETECT_STEP_MS = 900
const OPEN_EDITOR_NAMES = [
  ['code', 'code', 'VS Code'],
  ['cursor', 'cursor', 'Cursor']
]

function codedError(code, message, hint = '') {
  const error = new Error(message)
  error.code = code
  if (hint) error.hint = hint
  return error
}

function missingFileError() {
  return codedError('file-missing', '文件不存在或不可读')
}

function directoryError() {
  return codedError('file-is-directory', '该路径是目录，不能用本机编辑器打开')
}

function editMissingError() {
  return codedError('edit-not-found', '编辑会话不存在或已结束')
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function normalizeAttrs(attrs) {
  const size = Number(attrs?.size)
  const mtime = Number(attrs?.mtime)
  const mode = Number(attrs?.mode)
  return {
    size: Number.isFinite(size) ? size : null,
    mtimeMs: Number.isFinite(mtime) && mtime > 0 ? mtime * 1000 : null,
    mode: Number.isFinite(mode) ? mode & 0o777 : 0,
    dir: attrs?.isDirectory?.() === true
  }
}

function sftpCall(target, method, ...args) {
  return new Promise((resolvePromise, reject) => {
    target[method](...args, (error, value) => {
      if (error) reject(error)
      else resolvePromise(value)
    })
  })
}

async function openSftp(ssh, host) {
  const client = await ssh.client(host)
  return await new Promise((resolvePromise, reject) => {
    client.sftp((error, sftp) => {
      if (error) reject(error)
      else resolvePromise(sftp)
    })
  })
}

function closeSftp(sftp) {
  try {
    sftp?.end?.()
  } catch {
    // channel already closed
  }
}

function sftpReadChunk(sftp, handle, buffer, bufferOffset, length, position) {
  return new Promise((resolvePromise, reject) => {
    sftp.read(handle, buffer, bufferOffset, length, position, (error, read) => {
      if (error) reject(error)
      else resolvePromise(Number(read) || 0)
    })
  })
}

/**
 * Read one whole remote file through an open SFTP channel. With a known size the
 * buffer is allocated exactly once; without one the read grows until EOF, capped
 * so an unexpected huge file cannot exhaust this process.
 */
async function readAllSftp(sftp, remotePath, size) {
  const handle = await sftpCall(sftp, 'open', remotePath, 'r')
  try {
    if (Number.isFinite(size) && size >= 0) {
      const total = Buffer.alloc(size)
      let offset = 0
      while (offset < total.length) {
        const length = Math.min(READ_CHUNK_BYTES, total.length - offset)
        const bytesRead = await sftpReadChunk(sftp, handle, total, offset, length, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
      }
      return total.subarray(0, offset)
    }
    const chunks = []
    let total = 0
    let offset = 0
    while (true) {
      const buffer = Buffer.alloc(READ_CHUNK_BYTES)
      const bytesRead = await sftpReadChunk(sftp, handle, buffer, 0, READ_CHUNK_BYTES, offset)
      if (bytesRead <= 0) break
      chunks.push(buffer.subarray(0, bytesRead))
      total += bytesRead
      offset += bytesRead
      if (total > MAX_REMOTE_READ_BYTES) throw codedError('file-too-large', '文件太大，无法通过这个通道读取')
    }
    return Buffer.concat(chunks, total)
  } finally {
    try {
      await sftpCall(sftp, 'close', handle)
    } catch {
      // ignore
    }
  }
}

/** Remote file metadata over SFTP (used by the preview toolbar too). */
export async function statRemoteFile(ssh, host, remotePath) {
  const sftp = await openSftp(ssh, host)
  try {
    const attrs = await sftpCall(sftp, 'stat', String(remotePath))
    return normalizeAttrs(attrs)
  } finally {
    closeSftp(sftp)
  }
}

/** Read a remote file into memory with a hard byte cap for the JSON fallback. */
export async function readRemoteBuffer(ssh, host, remotePath, { maxBytes = MAX_REMOTE_READ_BYTES } = {}) {
  const sftp = await openSftp(ssh, host)
  try {
    const attrs = normalizeAttrs(await sftpCall(sftp, 'stat', String(remotePath)))
    if (attrs.size != null && attrs.size > maxBytes) {
      throw codedError('file-too-large', '文件太大，无法通过这个通道下载')
    }
    const buffer = await readAllSftp(sftp, String(remotePath), attrs.size || 0)
    return { buffer, attrs }
  } finally {
    closeSftp(sftp)
  }
}

/** Open a streaming read for the raw download route; caller must pipe and close. */
export async function openRemoteReadStream(ssh, host, remotePath) {
  const sftp = await openSftp(ssh, host)
  try {
    const attrs = normalizeAttrs(await sftpCall(sftp, 'stat', String(remotePath)))
    const stream = sftp.createReadStream(String(remotePath))
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      try {
        stream.destroy()
      } catch {
        // ignore
      }
      closeSftp(sftp)
    }
    stream.once('error', close)
    stream.once('close', close)
    return { stream, attrs, close }
  } catch (error) {
    closeSftp(sftp)
    throw error
  }
}

function safeBaseName(remotePath) {
  const raw = String(remotePath || '').split('/').filter(Boolean).pop() || 'file'
  const cleaned = raw
    .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]/gu, '_')
    .replace(/^\.+/u, '')
    .slice(0, 96)
  return cleaned || 'file'
}

function randomSuffix(length = 5) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = []
  for (let index = 0; index < length; index += 1) {
    bytes.push(alphabet[Math.floor(Math.random() * alphabet.length)])
  }
  return bytes.join('')
}

function psQuote(value) {
  return `'${String(value).replace(/'/gu, "''")}'`
}

/**
 * EditorManager owns the edit sessions and the temp files behind them.
 *
 * Injectable seams (all optional): `fs` (promise API + `existsSync`/`watch`),
 * `spawn`, `spawnSync`, `now`, `platform`, `env`, `homedir`. The plugin passes
 * none of them; tests pass fakes for the GUI and the clock.
 */
export class EditorManager {
  constructor({ store, targets, ssh, log = () => {}, fs, spawn, spawnSync, now, platform, env, homedir } = {}) {
    this.store = store
    this.targets = targets
    this.ssh = ssh || targets?.ssh
    this.log = typeof log === 'function' ? log : () => {}
    this.fs = {
      chmod: nodeChmod,
      existsSync,
      mkdir: nodeMkdir,
      readFile: nodeReadFile,
      readdir: nodeReaddir,
      rm: nodeRm,
      stat: nodeStat,
      watch: nodeWatch,
      writeFile: nodeWriteFile,
      ...(fs || {})
    }
    this.spawn = spawn || nodeSpawn
    this.spawnSync = spawnSync || nodeSpawnSync
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.platform = platform || process.platform
    this.env = env || process.env
    this.homedir = typeof homedir === 'function' ? homedir : () => nodeHomedir()
    this.edits = new Map()
    this.platformByHost = new Map()
    this.detectedEditor = undefined
    this.detectedFor = ''
    this.disposed = false
    // Stale temp dirs are harmless but never cleaned otherwise (crashes leave
    // them behind), so startup does one pass. Best effort: constructor callers
    // may not have the dir yet.
    void this.cleanup()
  }

  /** Root of every local edit temp directory. */
  get editRoot() {
    return join(this.store.root, EDIT_DIR)
  }

  get settings() {
    return this.store.settings || {}
  }

  // ── public API ─────────────────────────────────────────────────────────

  /**
   * Download one remote file, open the local editor, and start watching.
   * Rejects with `editor-unavailable`/`file-too-large`/`file-binary` or the
   * internal `file-missing`/`file-is-directory` (routes map those to plain
   * 404/400 answers, per E.2).
   */
  async openLocal(host, inputPath) {
    if (this.disposed) throw codedError('editor-unavailable', '本机编辑器服务已停止')
    const remotePath = String(inputPath || '').trim()
    if (!host || !remotePath) throw missingFileError()
    if (this.targets?.kind?.(host) !== 'ssh') {
      throw codedError('editor-unavailable', '只有 SSH 设备支持用本机编辑器打开文件', '本机编辑器只适用于 SSH 设备；WSL/Docker 设备请直接下载文件。')
    }
    await this.cleanup()
    const source = await this.readRemoteForEdit(host, remotePath)
    const editId = randomId('edit')
    const localDir = join(this.editRoot, editId)
    const name = safeBaseName(remotePath)
    const localPath = join(localDir, name)
    let record = null
    try {
      await this.fs.mkdir(localDir, { recursive: true, mode: 0o700 })
      await this.chmodIgnore(localDir, 0o700)
      await this.fs.writeFile(localPath, source.buffer, { mode: 0o600 })
      await this.chmodIgnore(localPath, 0o600)
      const localStat = await this.fs.stat(localPath)
      const editor = this.detectEditor()
      const baseline = {
        sha256: sha256(source.buffer),
        localMtimeMs: Number(localStat.mtimeMs) || this.now(),
        localSize: source.buffer.length,
        remoteMtimeMs: source.attrs.mtimeMs,
        remoteSize: source.attrs.size != null ? source.attrs.size : source.buffer.length,
        remoteMode: source.attrs.mode || 0
      }
      record = {
        editId,
        hostId: String(host.id || ''),
        host,
        remotePath,
        localDir,
        localPath,
        name,
        editor,
        baseline,
        state: 'clean',
        message: '',
        lastSyncedAt: nowIso(),
        conflict: null,
        pending: Promise.resolve(),
        watcher: null,
        pollTimer: null,
        debounceTimer: null,
        suppress: null,
        closed: false
      }
    } catch (error) {
      await this.removeLocalDir(localDir)
      throw error
    }
    this.edits.set(editId, record)
    this.watchLocal(record)
    this.launch(record)
    this.log('info', `editor: open editId=${editId} hostId=${record.hostId} remotePath=${remotePath} size=${record.baseline.localSize} state=clean`)
    return this.openResult(record)
  }

  /** Read-only status snapshot; never touches the network. */
  status(editId) {
    const record = this.requireEdit(editId)
    return this.publicStatus(record)
  }

  /**
   * Push the local file to the remote. `force` overwrites a concurrently
   * changed remote; without it the call fails with `file-remote-changed`.
   */
  async upload(editId, force = false) {
    const record = this.requireEdit(editId)
    await this.runSync(record, { force: force === true })
    if (record.state === 'conflict') {
      const info = record.conflict || {}
      const error = codedError('file-remote-changed', '远端文件已变化，未覆盖')
      error.localSha256 = String(info.localSha256 || record.baseline.sha256 || '')
      error.remoteMtimeMs = info.remoteMtimeMs ?? record.baseline.remoteMtimeMs
      error.remoteSize = info.remoteSize ?? record.baseline.remoteSize
      throw error
    }
    if (record.state === 'error') {
      const error = record.lastError instanceof Error ? record.lastError : codedError('', record.message)
      if (!error.code) error.code = ''
      throw error
    }
    return {
      sha256: record.baseline.sha256,
      bytes: record.baseline.localSize,
      savedAt: record.lastSyncedAt,
      remoteMtimeMs: record.baseline.remoteMtimeMs,
      state: record.state
    }
  }

  /**
   * Replace the local copy with the current remote bytes (conflict 放弃本地).
   * The resulting write is ignored once by the watcher so it does not count as
   * a local edit.
   */
  async discardLocal(editId) {
    const record = this.requireEdit(editId)
    let attrs = null
    let buffer = null
    try {
      const source = await this.readRemoteForEdit(record.host, record.remotePath)
      attrs = source.attrs
      buffer = source.buffer
      await this.fs.writeFile(record.localPath, buffer, { mode: 0o600 })
      await this.chmodIgnore(record.localPath, 0o600)
      const localStat = await this.fs.stat(record.localPath)
      record.baseline = {
        sha256: sha256(buffer),
        localMtimeMs: Number(localStat.mtimeMs) || this.now(),
        localSize: buffer.length,
        remoteMtimeMs: attrs.mtimeMs,
        remoteSize: attrs.size != null ? attrs.size : buffer.length,
        remoteMode: attrs.mode || record.baseline.remoteMode || 0
      }
      record.suppress = {
        mtimeMs: Number(localStat.mtimeMs) || this.now(),
        size: buffer.length
      }
      record.state = 'clean'
      record.conflict = null
      record.message = ''
      record.lastSyncedAt = nowIso()
      this.log('info', `editor: discard-local editId=${editId} hostId=${record.hostId} remotePath=${record.remotePath} size=${buffer.length} state=clean`)
      return this.publicStatus(record)
    } catch (error) {
      this.markError(record, error)
      throw error
    }
  }

  /** Stop one session, close its watcher, and drop the temp directory. */
  async stop(editId) {
    const id = String(editId || '')
    if (!EDIT_ID_RE.test(id)) return { stopped: true }
    const record = this.edits.get(id)
    if (!record) return { stopped: true }
    this.edits.delete(id)
    this.stopTimers(record)
    await this.removeLocalDir(record.localDir)
    this.log('info', `editor: stop editId=${id} hostId=${record.hostId} remotePath=${record.remotePath}`)
    return { stopped: true }
  }

  /** Delete edit directories older than the 7-day TTL; never touches other paths. */
  async cleanup() {
    const root = this.editRoot
    let rows = []
    try {
      rows = await this.fs.readdir(root, { withFileTypes: true })
    } catch {
      return { removed: 0 }
    }
    const cutoff = this.now() - EDIT_TTL_MS
    let removed = 0
    for (const row of rows) {
      if (row?.isDirectory?.() !== true) continue
      if (!EDIT_ID_RE.test(String(row.name))) continue
      if (this.edits.has(String(row.name))) continue
      const target = join(root, String(row.name))
      if (!this.isInsideEditRoot(target)) continue
      try {
        const info = await this.fs.stat(target)
        if (Number(info.mtimeMs) >= cutoff) continue
        await this.fs.rm(target, { recursive: true, force: true })
        removed += 1
      } catch {
        // racing writer or already gone; nothing to clean here
      }
    }
    if (removed > 0) this.log('info', `editor: cleanup removed ${removed} stale edit dir(s)`)
    return { removed }
  }

  /** Stop every session (plugin dispose). */
  async dispose() {
    this.disposed = true
    for (const record of [...this.edits.values()]) {
      await this.stop(record.editId)
    }
  }

  // ── remote reads ───────────────────────────────────────────────────────

  async readRemoteForEdit(host, remotePath) {
    const sftp = await openSftp(this.ssh, host)
    try {
      let attrs = null
      try {
        attrs = await sftpCall(sftp, 'stat', remotePath)
      } catch (error) {
        throw missingFileError()
      }
      const normalized = normalizeAttrs(attrs)
      if (normalized.dir) throw directoryError()
      const size = normalized.size != null ? normalized.size : 0
      if (size > MAX_EDIT_BYTES) {
        throw codedError('file-too-large', `文件超过 ${Math.round(MAX_EDIT_BYTES / 1024 / 1024)} MB，无法用本机编辑器打开`)
      }
      let buffer = null
      try {
        buffer = await readAllSftp(sftp, remotePath, size)
      } catch (error) {
        throw missingFileError()
      }
      if (buffer.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) {
        throw codedError('file-binary', '这是二进制文件（含 NUL 字节），不能当文本编辑')
      }
      return { buffer, attrs: normalized }
    } finally {
      closeSftp(sftp)
    }
  }

  async statRemote(host, remotePath) {
    return await statRemoteFile(this.ssh, host, remotePath)
  }

  // ── editor detection + launch ──────────────────────────────────────────

  /**
   * Detection order: settings.localEditor (whole string is the command, no
   * argument splitting) → `code` → `cursor` → platform default. Bounded by a
   * small budget so a missing PATH tool cannot stall the request.
   */
  detectEditor() {
    const configured = String(this.settings.localEditor || '').trim()
    if (this.detectedEditor !== undefined && this.detectedFor === configured) return this.detectedEditor
    const editor = this.detectEditorUncached(configured)
    this.detectedFor = configured
    this.detectedEditor = editor
    return editor
  }

  detectEditorUncached(configured) {
    const deadline = this.now() + DETECT_BUDGET_MS
    if (configured) {
      if (this.commandExists(configured, deadline)) {
        return { kind: 'system', command: configured, name: basename(configured) || configured, custom: true }
      }
      throw codedError(
        'editor-unavailable',
        `设置里的本机编辑器不可用：${configured}`,
        '到设置里把本机编辑器改成一个可执行文件路径（例如 code 或 C:\\Program Files\\...\\cursor.exe），或清空这一项改用系统默认程序。'
      )
    }
    for (const [command, kind, name] of OPEN_EDITOR_NAMES) {
      if (this.commandExists(command, deadline)) return { kind, command, name, custom: false }
    }
    if (this.platform === 'win32') {
      if (this.commandExists('notepad', deadline)) return { kind: 'system', command: 'notepad', name: '记事本', custom: false }
    } else if (this.platform === 'darwin') {
      if (this.commandExists('open', deadline)) return { kind: 'system', command: 'open', name: '文本编辑', custom: false }
    } else if (this.commandExists('xdg-open', deadline)) {
      return { kind: 'system', command: 'xdg-open', name: '默认编辑器', custom: false }
    }
    throw codedError(
      'editor-unavailable',
      '没有找到可用的本机编辑器',
      '安装 VS Code/Cursor，或在设置里把本机编辑器填成一个可执行文件路径（例如 code）。'
    )
  }

  /** Existence probe for a whole command string (path or bare command name). */
  commandExists(command, deadline = 0) {
    const text = String(command || '').trim()
    if (!text) return false
    const pathLike = /[\\/]/u.test(text) || /^[A-Za-z]:/u.test(text) || text.startsWith('.')
    if (pathLike) {
      try {
        return this.fs.existsSync(text) === true
      } catch {
        return false
      }
    }
    if (deadline && this.now() >= deadline) return false
    return this.boundedProbe(this.platform === 'win32' ? 'where' : 'which', [text])
  }

  boundedProbe(command, args) {
    try {
      const result = this.spawnSync(command, args, {
        timeout: DETECT_STEP_MS,
        windowsHide: true,
        stdio: 'ignore'
      })
      if (result?.error) return false
      return result?.status === 0
    } catch {
      return false
    }
  }

  launch(record) {
    const editor = record.editor
    let args = [record.localPath]
    if (this.platform === 'darwin' && editor.command === 'open') args = ['-t', record.localPath]
    let child = null
    try {
      child = this.spawn(editor.command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      })
    } catch (error) {
      this.abortOpen(record, codedError('editor-unavailable', `打开本机编辑器失败：${errorText(error)}`))
      return
    }
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => {
        this.log('warn', `editor: launch error editId=${record.editId} hostId=${record.hostId} reason=${errorText(error).slice(0, 80)}`)
      })
    }
    if (child && typeof child.unref === 'function') child.unref()
    // A dead-on-arrival process (ENOENT raced the probe) surfaces asynchronously;
    // the session stays usable, the UI shows the sync bar and 停止编辑 works.
  }

  abortOpen(record, error) {
    this.edits.delete(record.editId)
    this.stopTimers(record)
    void this.removeLocalDir(record.localDir)
    throw error
  }

  // ── watching + sync ────────────────────────────────────────────────────

  watchLocal(record) {
    const startWatch = () => {
      if (this.disposed || record.closed) return
      try {
        const watcher = this.fs.watch(record.localDir, { persistent: false }, (_event, filename) => {
          if (filename && String(filename) !== record.name) return
          this.scheduleSync(record)
        })
        if (watcher && typeof watcher.on === 'function') {
          watcher.on('error', () => {
            // The poll fallback below still sees the change; drop the watcher.
            try {
              watcher.close()
            } catch {
              // ignore
            }
            record.watcher = null
          })
        }
        record.watcher = watcher
      } catch {
        record.watcher = null
      }
    }
    startWatch()
    const timer = setInterval(() => {
      void this.pollLocal(record)
    }, POLL_FALLBACK_MS)
    if (typeof timer.unref === 'function') timer.unref()
    record.pollTimer = timer
  }

  async pollLocal(record) {
    if (record.closed || record.debounceTimer) return
    let info = null
    try {
      info = await this.fs.stat(record.localPath)
    } catch {
      return
    }
    const mtimeMs = Number(info.mtimeMs) || 0
    const size = Number(info.size) || 0
    if (mtimeMs === record.baseline.localMtimeMs && size === record.baseline.localSize) return
    this.scheduleSync(record)
  }

  scheduleSync(record) {
    if (record.closed || this.disposed) return
    if (record.debounceTimer) clearTimeout(record.debounceTimer)
    const timer = setTimeout(() => {
      record.debounceTimer = null
      void this.runSync(record, { fromWatcher: true }).catch((error) => {
        this.markError(record, error)
      })
    }, WATCH_DEBOUNCE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    record.debounceTimer = timer
  }

  runSync(record, options) {
    const run = record.pending.then(() => this.syncRecord(record, options))
    record.pending = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * One sync pass: local change detection, remote change detection, then either
   * a clean no-op, a conflict, or a temp-file + rename upload.
   */
  async syncRecord(record, { force = false, fromWatcher = false } = {}) {
    if (record.closed || !this.edits.has(record.editId)) return null
    if (record.suppress && fromWatcher) {
      // The watcher/poll also fires for the write discardLocal just made. Only
      // that exact write is swallowed; a real edit that landed in between still
      // syncs normally.
      const expected = record.suppress
      record.suppress = null
      let current = null
      try {
        current = await this.fs.stat(record.localPath)
      } catch {
        current = null
      }
      if (current
        && Number(current.mtimeMs) === expected.mtimeMs
        && Number(current.size) === expected.size) {
        await this.refreshLocalBaseline(record)
        return record
      }
    }
    let local = null
    try {
      local = await this.readLocal(record)
    } catch (error) {
      this.markError(record, error)
      return record
    }
    if (local.sha256 === record.baseline.sha256 && !force && record.state !== 'error') {
      // Metadata drift only (touch/save without content change): adopt it, but
      // there is nothing to push.
      record.baseline.localMtimeMs = local.mtimeMs
      record.baseline.localSize = local.size
      if (record.state !== 'saved' && record.state !== 'conflict') {
        record.state = 'clean'
        record.message = ''
      }
      return record
    }
    let attrs = null
    try {
      attrs = await this.statRemote(record.host, record.remotePath)
    } catch (error) {
      this.markError(record, error)
      return record
    }
    const remoteMtimeMs = attrs.mtimeMs != null ? attrs.mtimeMs : null
    const remoteSize = attrs.size != null ? attrs.size : null
    const remoteChanged = remoteMtimeMs !== record.baseline.remoteMtimeMs || remoteSize !== record.baseline.remoteSize
    if (!remoteChanged) {
      if (local.sha256 === record.baseline.sha256) {
        record.baseline.localMtimeMs = local.mtimeMs
        record.baseline.localSize = local.size
        // A retry that reached the remote again and found no content to push
        // clears the transient failure instead of staying red forever.
        if (record.state === 'error') {
          record.state = 'clean'
          record.message = ''
          record.lastError = null
        }
        return record
      }
      return await this.writeRemote(record, local)
    }
    // Remote moved: compare content sha before declaring a conflict.
    let remoteSha = ''
    try {
      const current = await this.readRemoteForEdit(record.host, record.remotePath)
      remoteSha = sha256(current.buffer)
    } catch (error) {
      this.markError(record, error)
      return record
    }
    if (remoteSha === local.sha256) {
      // Someone wrote the same bytes (or the user's own earlier push landed).
      record.baseline = {
        ...record.baseline,
        sha256: local.sha256,
        localMtimeMs: local.mtimeMs,
        localSize: local.size,
        remoteMtimeMs: remoteMtimeMs,
        remoteSize: remoteSize,
        remoteMode: attrs.mode || record.baseline.remoteMode
      }
      record.state = 'clean'
      record.conflict = null
      record.message = ''
      return record
    }
    record.conflict = {
      localSha256: local.sha256,
      localSize: local.size,
      remoteSha256: remoteSha,
      remoteMtimeMs,
      remoteSize
    }
    if (!force) {
      record.state = 'conflict'
      record.message = '远端文件已变化，未覆盖'
      return record
    }
    return await this.writeRemote(record, local)
  }

  async refreshLocalBaseline(record) {
    try {
      const stat = await this.fs.stat(record.localPath)
      record.baseline.localMtimeMs = Number(stat.mtimeMs) || record.baseline.localMtimeMs
      record.baseline.localSize = Number(stat.size) || record.baseline.localSize
    } catch {
      // keep the previous baseline
    }
  }

  async readLocal(record) {
    let info = null
    try {
      info = await this.fs.stat(record.localPath)
    } catch (error) {
      throw codedError('editor-unavailable', `本地临时文件已不存在：${errorText(error)}`)
    }
    const mtimeMs = Number(info.mtimeMs) || 0
    const size = Number(info.size) || 0
    if (mtimeMs === record.baseline.localMtimeMs && size === record.baseline.localSize) {
      return { mtimeMs, size, sha256: record.baseline.sha256, buffer: null }
    }
    const buffer = await this.fs.readFile(record.localPath)
    return { mtimeMs, size: buffer.length, sha256: sha256(buffer), buffer }
  }

  async writeRemote(record, local) {
    const buffer = local.buffer || await this.fs.readFile(record.localPath)
    const tempPath = `${record.remotePath}.dsh-ssh-edit-${randomSuffix(5)}`
    let committed = false
    try {
      await this.writeRemoteBuffer(record.host, tempPath, buffer, 0o600)
      await this.moveRemoteIntoPlace(record.host, tempPath, record.remotePath)
      committed = true
      const mode = record.baseline.remoteMode
      if (mode > 0) await this.chmodRemote(record.host, record.remotePath, mode)
      const attrs = await this.statRemote(record.host, record.remotePath)
      record.baseline = {
        ...record.baseline,
        sha256: local.sha256,
        localMtimeMs: local.mtimeMs,
        localSize: local.size,
        remoteMtimeMs: attrs.mtimeMs,
        remoteSize: attrs.size != null ? attrs.size : local.size,
        remoteMode: attrs.mode || mode || 0
      }
      record.state = 'saved'
      record.conflict = null
      record.message = ''
      record.lastSyncedAt = nowIso()
      this.log('info', `editor: saved editId=${record.editId} hostId=${record.hostId} remotePath=${record.remotePath} size=${local.size} state=saved`)
      return record
    } catch (error) {
      if (!committed) await this.unlinkRemote(record.host, tempPath)
      this.markError(record, error)
      return record
    }
  }

  markError(record, error) {
    record.state = 'error'
    record.lastError = error
    const code = String(error?.code || '')
    const text = errorText(error)
    record.message = code ? `${text}（${code}）` : text
    this.log('warn', `editor: sync failed editId=${record.editId} hostId=${record.hostId} remotePath=${record.remotePath} reason=${text.slice(0, 120)}`)
  }

  // ── SFTP writes + remote move ──────────────────────────────────────────

  async writeRemoteBuffer(host, remotePath, buffer, mode = 0o600) {
    const sftp = await openSftp(this.ssh, host)
    try {
      await sftpCall(sftp, 'writeFile', remotePath, buffer, { mode })
    } finally {
      closeSftp(sftp)
    }
  }

  async chmodRemote(host, remotePath, mode) {
    const sftp = await openSftp(this.ssh, host)
    try {
      await sftpCall(sftp, 'chmod', remotePath, mode)
    } finally {
      closeSftp(sftp)
    }
  }

  async unlinkRemote(host, remotePath) {
    try {
      const sftp = await openSftp(this.ssh, host)
      try {
        await sftpCall(sftp, 'unlink', remotePath)
      } finally {
        closeSftp(sftp)
      }
    } catch {
      // best effort: never fail the sync because the temp file was already gone
    }
  }

  async moveRemoteIntoPlace(host, from, to) {
    const platform = await this.remotePlatform(host)
    const command = platform === 'windows'
      ? `powershell -NoProfile -NonInteractive -Command "Move-Item -Force -LiteralPath ${psQuote(from)} -Destination ${psQuote(to)}"`
      : `mv -f ${q(from)} ${q(to)}`
    const result = await this.targets.exec(host, command, { timeoutMs: 20000 })
    if (result?.code !== 0) {
      const detail = String(result?.stderr || result?.stdout || '').trim()
      throw new Error(detail || `远端文件替换失败（exit ${result?.code ?? '?'}）`)
    }
  }

  async remotePlatform(host) {
    const key = String(host?.id || host?.deviceId || host?.host || '') || 'host'
    if (this.platformByHost.has(key)) return this.platformByHost.get(key)
    let platform = 'posix'
    try {
      const uname = await this.targets.exec(host, 'uname -s', { timeoutMs: 5000 })
      const text = String(uname?.stdout || '').toLowerCase()
      if (/mingw|msys|windows|cygwin/u.test(text)) platform = 'windows'
    } catch {
      platform = 'posix'
    }
    if (platform === 'posix') {
      try {
        const ver = await this.targets.exec(host, 'cmd /c ver', { timeoutMs: 3000 })
        if (ver?.code === 0 && /windows/iu.test(String(ver.stdout || ''))) platform = 'windows'
      } catch {
        // not a Windows remote
      }
    }
    this.platformByHost.set(key, platform)
    return platform
  }

  // ── status projection ──────────────────────────────────────────────────

  publicStatus(record) {
    return {
      state: record.state,
      localMtimeMs: record.baseline.localMtimeMs,
      remoteMtimeMs: record.baseline.remoteMtimeMs,
      message: record.message || '',
      lastSyncedAt: record.lastSyncedAt || '',
      baseline: {
        mtimeMs: record.baseline.remoteMtimeMs,
        size: record.baseline.remoteSize,
        sha256: record.baseline.sha256
      },
      // Extra (additive) detail for the conflict summary in the preview bar; the
      // E.2 shape above stays exactly as specified.
      conflict: record.conflict
        ? {
            localSha256: record.conflict.localSha256,
            localSize: record.conflict.localSize,
            remoteSha256: record.conflict.remoteSha256,
            remoteMtimeMs: record.conflict.remoteMtimeMs,
            remoteSize: record.conflict.remoteSize
          }
        : null
    }
  }

  openResult(record) {
    return {
      editId: record.editId,
      localPath: record.localPath,
      editor: { kind: record.editor.kind, command: record.editor.command, name: record.editor.name },
      baseline: {
        mtimeMs: record.baseline.remoteMtimeMs,
        size: record.baseline.remoteSize,
        sha256: record.baseline.sha256
      },
      size: record.baseline.remoteSize,
      mtime: record.baseline.remoteMtimeMs
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────

  requireEdit(editId) {
    const id = String(editId || '')
    if (!EDIT_ID_RE.test(id)) throw editMissingError()
    const record = this.edits.get(id)
    if (!record) throw editMissingError()
    return record
  }

  stopTimers(record) {
    record.closed = true
    if (record.debounceTimer) {
      clearTimeout(record.debounceTimer)
      record.debounceTimer = null
    }
    if (record.pollTimer) {
      clearInterval(record.pollTimer)
      record.pollTimer = null
    }
    if (record.watcher) {
      try {
        record.watcher.close()
      } catch {
        // already closed
      }
      record.watcher = null
    }
  }

  async chmodIgnore(target, mode) {
    try {
      await this.fs.chmod(target, mode)
    } catch {
      // Windows only toggles the write bit; the mode constant is best effort
    }
  }

  isInsideEditRoot(target) {
    const root = this.editRoot.endsWith(sep) ? this.editRoot : `${this.editRoot}${sep}`
    return String(target).startsWith(root)
  }

  async removeLocalDir(localDir) {
    const target = String(localDir || '')
    if (!target || !this.isInsideEditRoot(target)) return
    try {
      await this.fs.rm(target, { recursive: true, force: true })
    } catch {
      // ignore: stale cleanup catches it after the TTL
    }
  }
}