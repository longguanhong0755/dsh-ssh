// Part of lib/routes.js. Route bodies moved verbatim; this module registers
// one group and shares the request helpers through ./support.js.
// job list, remote and local directory browsing
import { mkdir, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { errorText } from '../util.js'
import {
  expandLocal,
  localListing,
  readBody,
  sendJson
} from './support.js'
import { sendRedactedError } from './transfer.js'

/**
 * Every "that local folder is not usable" answer uses the file panel's existing
 * code (`file-missing`, thrown for the same family in ./files-extra.js), so the
 * 0.6.0 upload picker adds no code of its own. None of these messages ever spell
 * the requested path: see the catch block below.
 */
function listFilesError(message, hint, hintEn) {
  const error = new Error(message)
  error.code = 'file-missing'
  error.hint = hint
  error.hintEn = hintEn
  return error
}

/** The folder itself could not be read: name the reason, never the path. */
function listFilesOpenError(error) {
  const code = String(error?.code || '')
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return listFilesError(
      '这个本机目录不存在或不可读',
      '确认路径拼写，或从本机文件浏览器重新选择目录。',
      'Check the spelling, or pick the folder again from the local file browser.'
    )
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return listFilesError(
      '没有权限读取这个本机目录',
      '换一个有读权限的目录，或在系统里给它授权。',
      'Choose a folder you can read, or grant this app access to it.'
    )
  }
  return error
}

function isoOrNull(value) {
  const ms = Number(value)
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

export function registerFileRoutes({ route, ctx, store, pool, manager, jobs, bridge, log }) {
  route('/ssh-remote/jobs', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    const url = new URL(req.url, 'http://localhost')
    const job = jobs.get(url.searchParams.get('id') || '')
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' })
    return sendJson(res, 200, { ok: true, job: jobs.snapshot(job) })
  })

  route('/ssh-remote/remote/list', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const url = new URL(req.url, 'http://localhost')
      const host = store.host(url.searchParams.get('hostId') || '')
      if (!host) throw new Error('host not found')
      const listing = await manager.listRemoteDirs(host, url.searchParams.get('path') || '~')
      return sendJson(res, 200, { ok: true, ...listing })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  })

  route('/ssh-remote/remote/read', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const url = new URL(req.url, 'http://localhost')
      const host = store.host(url.searchParams.get('hostId') || '')
      if (!host) throw new Error('host not found')
      const file = await manager.readRemoteFile(host, url.searchParams.get('path') || '', url.searchParams.get('maxBytes'))
      return sendJson(res, 200, { ok: true, ...file })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  })

  route('/ssh-remote/remote/mkdir', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const host = store.host(String(body.hostId || ''))
      if (!host) throw new Error('host not found')
      const target = await manager.makeRemoteDir(host, String(body.path || '~'), String(body.name || ''))
      return sendJson(res, 200, { ok: true, path: target })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  })

  route('/ssh-remote/local/pick', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const picker = typeof ctx.get === 'function' ? ctx.get('directoryPicker') : null
      if (picker && typeof picker.capability === 'function') {
        const capability = await picker.capability()
        if (capability?.kind === 'native' && typeof capability.pick === 'function') {
          try {
            // `DirectoryPickerNativeCapability.pick` requires a real
            // AbortSignal; null throws before the OS dialog can open.
            const path = await capability.pick(new AbortController().signal)
            if (path) return sendJson(res, 200, { ok: true, path })
            return sendJson(res, 200, { ok: true, cancelled: true })
          } catch (error) {
            // The Host has no usable OS chooser; `browse` is a successful
            // answer to "which picking interaction is available?", so the
            // client can fall back instead of showing an error.
            return sendJson(res, 200, { ok: true, kind: 'browse', reason: errorText(error) })
          }
        }
      }
      return sendJson(res, 200, { ok: true, kind: 'browse' })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  })

  route('/ssh-remote/local/list', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const url = new URL(req.url, 'http://localhost')
      const listing = await localListing(url.searchParams.get('path') || '')
      return sendJson(res, 200, { ok: true, ...listing })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  })

  // 0.6.0 W4a (design §2.9, B-01): the upload panel picks **files** from this
  // machine. `/local/list` walks folders only, so this sibling lists one
  // folder's plain files — name, absolute path, size, mtime — and nothing else:
  // no subdirectories, no recursion, no content. It is the one route whose body
  // may carry this machine's absolute paths, because those paths are exactly
  // what the user is about to upload (plan §九). Failures, hints and logs never
  // do: they leave through `sendRedactedError`.
  route('/ssh-remote/local/list-files', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    let target = ''
    try {
      const url = new URL(req.url, 'http://localhost')
      const raw = String(url.searchParams.get('path') || '').trim()
      if (!raw) {
        throw listFilesError(
          '缺少目录路径 path',
          '先选一个本机目录。',
          'Pick a local folder first.'
        )
      }
      if (!isAbsolute(raw)) {
        throw listFilesError(
          '只能列出本机的绝对路径目录',
          '用本机文件浏览器或选择器给出的绝对路径。',
          'Use an absolute path from the local file browser or the native picker.'
        )
      }
      target = resolve(raw)
      let rows = []
      try {
        rows = await readdir(target, { withFileTypes: true })
      } catch (error) {
        throw listFilesOpenError(error)
      }
      const entries = []
      for (const row of rows) {
        if (row.isDirectory()) continue
        const child = join(target, row.name)
        // `stat` follows a link, so a symlink to a file is a file here while a
        // link to a folder stays out (only plain files belong in this list).
        // A row that vanished between readdir and stat is skipped, not fatal:
        // one busy folder must not fail the whole picker.
        const stats = await stat(child).catch(() => null)
        if (!stats?.isFile()) continue
        entries.push({
          name: row.name,
          path: child,
          size: Number(stats.size) || 0,
          mtime: isoOrNull(stats.mtimeMs)
        })
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      return sendJson(res, 200, { ok: true, path: target, entries })
    } catch (error) {
      // The requested folder is the very string an fs error echoes, so it is
      // masked explicitly as well as by the store/home heuristics.
      return sendRedactedError(res, 400, error, { store, paths: target ? [target] : [] })
    }
  })

  route('/ssh-remote/local/mkdir', async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const base = expandLocal(String(body.path || ''))
      const name = String(body.name || '').trim().replace(/[\\/]+/gu, '')
      if (!name || name === '.' || name === '..') throw new Error('目录名不合法')
      const target = join(base, name)
      await mkdir(target, { recursive: false })
      return sendJson(res, 200, { ok: true, path: target })
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  })

}
