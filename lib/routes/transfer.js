// SSH transfer routes (0.6.0 W4a, design §2.3 + §2.9, plan §九). The queue,
// the concurrency gates, the `.part` protocol and the conflict strategies all
// live in lib/transfer.js; these handlers only translate one request into one
// manager call, and one failure into a body that carries no local path.
//
// Wire shapes (frozen for W4b, so response bodies are exact):
//   POST /ssh-remote/transfer/enqueue
//        {hostId, op:'upload', localPaths:[<this machine, absolute>], remoteDir, conflict?}
//        {hostId, op:'download', remotePaths:[<remote>, …], localDir, conflict?}
//        -> {ok:true, task:<snapshot>}
//   GET  /ssh-remote/transfer/status?id=<taskId>  -> {ok:true, task:<snapshot>}   (404 when gone)
//   GET  /ssh-remote/transfer/list                -> {ok:true, tasks:[<snapshot>, …]}
//   POST /ssh-remote/transfer/cancel {id}         -> {ok:true, task:<snapshot>}   (404 when gone)
//   POST /ssh-remote/transfer/retry  {id}         -> {ok:true, task:<snapshot>}   (404 gone, 409 busy)
//
// W4a deliberately shipped no `retry` rather than a half-built one; W4c-2 adds
// it on top of the deterministic `.part` names, so a retry resumes from the
// bytes already on the destination instead of starting at 0 (engine:
// `TransferManager.retry`, panel: `lib/client/83-transfers.js`).
//
// Three boundaries are deliberate:
//   * an upload carries **paths only**. A body that spells file content is
//     refused instead of being quietly ignored, so no client can ever believe
//     its bytes travelled through JSON (plan §九 "不进 JSON/base64 通道").
//   * a snapshot may be shown in the transfer panel, but its `error` text goes
//     through `redactText` first: this machine's absolute path never reaches a
//     hint a user copies into a bug report (plan §九, spec S.8).
//   * validation here stays shallow — shape, absoluteness, device existence.
//     "Does the file exist / is the folder writable" is the manager's answer, so
//     the two layers can never disagree about what an enqueue means.

import { isAbsolute } from 'node:path'
import { errorText, redactText } from '../util.js'
import { readBody, sendError, sendJson } from './support.js'

const PREFIX = '/ssh-remote/transfer'

/** The two directions `enqueue` accepts; anything else is a request error. */
const OPS = Object.freeze(['upload', 'download'])

/**
 * Body keys that would mean "the client is sending file content". Uploads are
 * paths only, so this is checked before the manager runs: a mistaken client gets
 * one clear answer instead of a silent upload of nothing.
 */
const INLINE_KEYS = Object.freeze(['content', 'contents', 'body', 'data', 'base64', 'buffer', 'text'])

/**
 * The code for "the task id this request names is not in the queue". 0.6.0
 * (W4a-3) gives that answer its own code: borrowing the terminal `cancelled`
 * word made the panel show an expired task as "cancelled", which the user never
 * did. The terminal tasks are swept 10 minutes after they end
 * (DEFAULT_TRANSFER_LIMITS), so a 404 always means "that transfer is over and
 * forgotten", and the next step the message names is to enqueue it again.
 */
const TASK_GONE = 'transfer-not-found'

function codedError(code, message, hint = '', hintEn = '') {
  const error = new Error(message || code)
  error.code = code
  if (hint) error.hint = hint
  if (hintEn) error.hintEn = hintEn
  return error
}

function methodNotAllowed(res) {
  return sendJson(res, 405, { ok: false, error: 'method not allowed' })
}

/**
 * One failure body whose readable halves never carry this machine's layout.
 *
 * `context` is either a `RemoteStore` or `{ store, paths }` (both shapes
 * `redactText` already understands). The transfer callers use the second form:
 * the paths named by *this request* are exactly the strings an fs error would
 * echo, so they are masked explicitly instead of relying on the home/drive
 * heuristics alone. `hosts-extra.js` and `ssh-config-routes.js` pass the store
 * directly (the 0.5.x call shape); both forms are equally accepted.
 *
 * This is the single copy for every route module that returns a redacted
 * failure body: `transfer.js` (here), `files.js`, `ssh-config-routes.js` and
 * `hosts-extra.js` all import it. Keeping one implementation is the point --
 * two near-identical copies drift, and the copy that drifts is the one that
 * forgets to redact. It cannot live in `./support.js`: that module belongs to
 * core-foundation (AGENTS §6).
 */
export function sendRedactedError(res, status, error, context) {
  return sendError(res, status, {
    message: redactText(errorText(error), context),
    code: error?.code,
    hint: redactText(error?.hint, context),
    hintEn: redactText(error?.hintEn, context),
    retryable: error?.retryable,
    stage: error?.stage,
    action: error?.action
  })
}

/**
 * The frozen snapshot, minus anything readable that could name this machine's
 * layout. `project()` already promises path-free `error` text, so this is the
 * second belt for a failure that slipped through classification: the panel reads
 * local paths from its own path fields, never from a hint.
 */
function redactTask(task, context) {
  if (!task || typeof task !== 'object') return task
  const failure = task.error && typeof task.error === 'object' ? task.error : null
  if (!failure) return task
  return {
    ...task,
    error: {
      ...failure,
      message: redactText(failure.message, context),
      hint: redactText(failure.hint, context),
      hintEn: redactText(failure.hintEn, context)
    }
  }
}

/** A non-empty list of strings; a lone string is refused (the contract is an array). */
function stringList(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是字符串数组`)
  const rows = []
  for (const row of value) {
    if (typeof row !== 'string') throw new Error(`${label} 里每一项都必须是字符串`)
    const text = row.trim()
    if (text) rows.push(text)
  }
  return rows
}

/**
 * Upload sources: this machine's absolute paths and nothing else. The manager
 * stats them as-is (no `~` expansion), so a relative spelling would fail there
 * as a bare ENOENT and point the user at the wrong fix; it is refused here with
 * the same code the manager would have used.
 */
function absolutePathList(value) {
  const rows = stringList(value, 'localPaths')
  for (const path of rows) {
    if (isAbsolute(path)) continue
    throw codedError(
      'transfer-source-missing',
      '上传只接受本机的绝对路径',
      '上传源用本机文件浏览器或选择器给出的绝对路径，不要写相对路径或 ~。',
      'Pass an absolute path from the local file browser or the native picker; relative paths and ~ cannot be uploaded.'
    )
  }
  return rows
}

function hasContent(value) {
  if (value === undefined || value === null || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

function assertNoInlineContent(body) {
  const value = body && typeof body === 'object' ? body : {}
  const rows = [value, ...(Array.isArray(value.files) ? value.files : [])]
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    for (const key of INLINE_KEYS) {
      if (!hasContent(row[key])) continue
      throw new Error('上传只接受本机路径，不接受文件内容（字节由 Host 侧流式读取）')
    }
  }
}

/** 404 only for "the record this request names is gone"; every other failure is 400. */
function statusForError(error) {
  const code = String(error?.code || '')
  if (code === 'host-not-found') return 404
  if (code === TASK_GONE) return 404
  // W4c-2: a retry of a task that is still moving (or a queue that is full)
  // is a conflict with the queue's current state, not a bad request: the same
  // request works once the task ends, so 409 keeps `retry` idempotent for a UI
  // that retries on click.
  if (code === 'transfer-busy') return 409
  return 400
}

function goneError() {
  return codedError(
    TASK_GONE,
    '传输任务不存在或已过期',
    '终态任务只保留 10 分钟。需要的话重新入队；还在传的任务刷新列表即可。',
    'A finished transfer is only kept for 10 minutes. Enqueue it again if you still need it; refresh the list for a task that is still running.'
  )
}

/**
 * @param {object} options
 * @param {object} options.transfer  TransferManager instance (required)
 * @param {object} [options.store]   RemoteStore, for device lookup + redaction
 * @param {Function} [options.log]
 * @returns {Array<{kind: 'exact', path: string, methods: string[], handler: Function}>}
 */
export function createTransferRoutes({ transfer, store, log = () => {} } = {}) {
  if (!transfer || typeof transfer.enqueueUpload !== 'function' || typeof transfer.enqueueDownload !== 'function') {
    throw new Error('dsh-ssh-remote: expected a TransferManager for the transfer routes')
  }

  // This machine's layout as the store knows it (root, anchors, local homes);
  // each call adds the paths its own request named.
  const baseContext = { store }

  const respond = (res, task, context) => sendJson(res, 200, { ok: true, task: redactTask(task, context) })

  const routes = [
    {
      path: `${PREFIX}/enqueue`,
      methods: ['POST'],
      handler: async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        let context = baseContext
        try {
          const body = await readBody(req)
          const hostId = String(body?.hostId || '').trim()
          if (!hostId) throw codedError('missing-host-id', '缺少设备 id')
          const host = store?.host?.(hostId) || null
          if (!host) throw codedError('host-not-found', '设备不存在或已被删除')
          const op = String(body?.op || '').trim()
          if (!OPS.includes(op)) throw new Error('op 只能是 upload 或 download')
          // An unknown strategy is not a request error: the manager normalizes it
          // to `rename` (lib/transfer.js normalizeConflict). That decision belongs
          // to the manager, so the route only forwards a string.
          const conflict = typeof body?.conflict === 'string' ? body.conflict.trim() : ''
          if (op === 'upload') {
            assertNoInlineContent(body)
            const localPaths = absolutePathList(body?.localPaths)
            context = { store, paths: localPaths }
            const task = await transfer.enqueueUpload({
              host,
              hostId,
              localPaths,
              remoteDir: String(body?.remoteDir || '').trim(),
              conflict
            })
            return respond(res, task, context)
          }
          const remotePaths = stringList(body?.remotePaths, 'remotePaths')
          const localDir = String(body?.localDir || '').trim()
          // A remote path is the other machine's layout and stays readable; only
          // this machine's download folder is masked in a failure.
          context = { store, paths: localDir ? [localDir] : [] }
          const task = await transfer.enqueueDownload({ host, hostId, remotePaths, localDir, conflict })
          return respond(res, task, context)
        } catch (error) {
          log('warn', redactText(`transfer enqueue failed: ${error?.code || 'no code'} ${errorText(error)}`, context))
          return sendRedactedError(res, statusForError(error), error, context)
        }
      }
    },
    {
      path: `${PREFIX}/status`,
      methods: ['GET'],
      handler: async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res)
        try {
          const url = new URL(req.url || '/', 'http://localhost')
          const id = String(url.searchParams.get('id') || '').trim()
          if (!id) throw new Error('缺少任务 id')
          const task = transfer.snapshot(id)
          if (!task) throw goneError()
          return respond(res, task, baseContext)
        } catch (error) {
          return sendRedactedError(res, statusForError(error), error, baseContext)
        }
      }
    },
    {
      path: `${PREFIX}/list`,
      methods: ['GET'],
      handler: async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res)
        try {
          const url = new URL(req.url || '/', 'http://localhost')
          // Optional `?hostId=` (design §2.3): the panel shows the whole queue, a
          // per-device section shows one host. Filtering is presentation, so it
          // stays here instead of becoming a `list()` argument the manager does
          // not need.
          const hostId = String(url.searchParams.get('hostId') || '').trim()
          const tasks = transfer.list()
          const rows = Array.isArray(tasks) ? tasks : []
          const picked = hostId ? rows.filter((task) => task?.hostId === hostId) : rows
          return sendJson(res, 200, {
            ok: true,
            tasks: picked.map((task) => redactTask(task, baseContext))
          })
        } catch (error) {
          return sendRedactedError(res, 400, error, baseContext)
        }
      }
    },
    {
      path: `${PREFIX}/cancel`,
      methods: ['POST'],
      handler: async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        try {
          const body = await readBody(req)
          const id = String(body?.id || '').trim()
          if (!id) throw new Error('缺少任务 id')
          const task = transfer.cancel(id)
          if (!task) throw goneError()
          return respond(res, task, baseContext)
        } catch (error) {
          return sendRedactedError(res, statusForError(error), error, baseContext)
        }
      }
    },
    {
      // W4c-2 retry: `{id}` -> `{ok:true, task:<snapshot of the NEW task>}`, and
      // the snapshot key is `task` (same as enqueue/status), never `job`.
      //
      // The four answers, all decided in `TransferManager.retry()`:
      //   * 200 + new snapshot — the task failed or was cancelled and still owns
      //     uncommitted items; the new record resumes each one from its `.part`.
      //   * 200 + the *original* snapshot — the task is `done` (or has nothing
      //     left to resume). A no-op, the same shape `cancel` answers a terminal
      //     task with, so a double click cannot fork a second task.
      //   * 404 `transfer-not-found` — an unknown or expired id; the one hint
      //     name is "enqueue it again" (`goneError`, shared with status/cancel).
      //   * 409 `transfer-busy` — the task is still `queued`/`running` (wait for
      //     it or cancel it first), or the queue is at `maxTasks`. No new code:
      //     both mean "the queue says not now".
      // A body without `id` stays a 400 request error, as in `cancel`.
      path: `${PREFIX}/retry`,
      methods: ['POST'],
      handler: async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        try {
          const body = await readBody(req)
          const id = String(body?.id || '').trim()
          if (!id) throw new Error('缺少任务 id')
          const task = await transfer.retry(id)
          if (!task) throw goneError()
          return respond(res, task, baseContext)
        } catch (error) {
          return sendRedactedError(res, statusForError(error), error, baseContext)
        }
      }
    }
  ]
  return routes.map(({ path, methods, handler }) => ({ kind: 'exact', path, methods, handler }))
}

/**
 * Convenience adapter for lib/routes.js, matching the other route modules:
 * `registerTransferRoutes({ ...register, transfer })`. The declared `methods`
 * are forwarded as the third argument so both carriers keep the exact GET/POST
 * surface; the handlers answer 405 for a wrong verb either way.
 */
export function registerTransferRoutes(register = {}) {
  const routes = createTransferRoutes(register)
  if (typeof register.route === 'function') {
    for (const item of routes) register.route(item.path, item.handler, item.methods)
  }
  return routes
}