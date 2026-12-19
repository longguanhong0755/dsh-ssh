// Terminal routes (spec D.3): list / open / resume / read / input / resize /
// snapshot / close, as Node-style `(req, res)` handlers. `createTerminalRoutes()` returns
// route definitions for the integrator; `registerTerminalRoutes(register)` is
// the drop-in adapter for `lib/routes.js`.
//
// Wire protocol (exact shapes, spec D.3): GET list, read, snapshot; POST open,
// input, resize, close, plus 0.7.0 `resume` (re-attach a tmux-backed terminal
// that is not in memory, e.g. after a DSH restart). `input` takes
// `{id, data, channelGeneration?}` and answers `{ok}`; open/read/snapshot
// answer the fields the client polls.
//
// Status codes: only 400/404/405. A missing/recycled session on read/snapshot
// is 404 `terminal-closed`; every other terminal failure is 400. The read
// route long-polls until output, session end, `waitMs` expiry or client
// disconnect (`req` 'close' aborts the waiter and clears its timer).

import { readBody, sendJson } from './support.js'
import { sendRedactedError } from './transfer.js'

const PREFIX = '/ssh-remote/terminal'

/** Route-level bounds from D.3; the manager clamps the PTY geometry as well. */
export const TERMINAL_ROUTE_LIMITS = Object.freeze({
  waitMs: 15000,
  maxWaitMs: 15000,
  // One request = one whole input batch (client backlog); the manager writes it
  // in one synchronous stream.write. 128 KiB base64 JSON (~171 KiB) fits 1 MiB.
  inputBytes: 128 * 1024,
  minSize: 2,
  maxSize: 500,
  defaultCols: 80,
  defaultRows: 24
})

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function methodNotAllowed(res) {
  return sendJson(res, 405, { ok: false, error: 'method not allowed' })
}

function statusForError(routeName, error) {
  const code = String(error?.code || '')
  // `terminal-closed` is "gone" (404) only for read/snapshot; a refused write is a plain 400.
  if (code === 'terminal-closed') return routeName === 'read' || routeName === 'snapshot' ? 404 : 400
  return 400
}

/** D.3: cols/rows default to 80x24 and are clamped into 2..500. */
function geometryValue(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(TERMINAL_ROUTE_LIMITS.minSize, Math.min(TERMINAL_ROUTE_LIMITS.maxSize, Math.round(number)))
}

function cursorValue(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return 0
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function waitMsValue(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return TERMINAL_ROUTE_LIMITS.waitMs
  const value = Number(raw)
  if (!Number.isFinite(value)) return TERMINAL_ROUTE_LIMITS.waitMs
  return Math.max(0, Math.min(TERMINAL_ROUTE_LIMITS.maxWaitMs, Math.floor(value)))
}

function removeRequestListener(req, event, handler) {
  if (!req || typeof req.on !== 'function') return
  if (typeof req.off === 'function') req.off(event, handler)
  else if (typeof req.removeListener === 'function') req.removeListener(event, handler)
}

/** Strict base64 round-trip: `Buffer.from` is lenient, and junk must not reach the remote PTY. */
function inputDataValue(raw) {
  if (typeof raw !== 'string') throw new Error('data 必须是 base64 字符串')
  if (raw === '') return { data: '', bytes: 0 }
  if (raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(raw)) {
    throw new Error('data 必须是 base64 字符串')
  }
  const decoded = Buffer.from(raw, 'base64')
  if (decoded.toString('base64') !== raw) throw new Error('data 必须是 base64 字符串')
  return { data: raw, bytes: decoded.length }
}

/** Build the route definitions. `terminal` is required; `store` only masks local paths in failure text. */
export function createTerminalRoutes({ terminal, store = null } = {}) {
  if (!terminal || typeof terminal.open !== 'function' || typeof terminal.read !== 'function') {
    throw new Error('dsh-ssh-remote: expected a TerminalManager for the terminal routes')
  }

  const guarded = (name, run) => async (req, res) => {
    try {
      return await run(req, res)
    } catch (error) {
      // H-4: mask local layout fragments in failure text before it becomes the 400 body.
      return sendRedactedError(res, statusForError(name, error), error, store)
    }
  }

  const routes = [
    {
      path: `${PREFIX}/list`,
      methods: ['GET'],
      handler: guarded('list', async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res)
        const url = new URL(req.url || '/', 'http://localhost')
        const hostId = String(url.searchParams.get('hostId') || '')
        return sendJson(res, 200, { ok: true, terminals: terminal.list(hostId) })
      })
    },
    {
      path: `${PREFIX}/open`,
      methods: ['POST'],
      handler: guarded('open', async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        const body = await readBody(req)
        const hostId = String(body.hostId || '').trim()
        if (!hostId) throw codedError('terminal-offline', '缺少设备参数 hostId')
        const opened = await terminal.open(hostId, {
          cwd: typeof body.cwd === 'string' ? body.cwd : '',
          cols: geometryValue(body.cols, TERMINAL_ROUTE_LIMITS.defaultCols),
          rows: geometryValue(body.rows, TERMINAL_ROUTE_LIMITS.defaultRows)
        })
        return sendJson(res, 200, { ok: true, ...opened })
      })
    },
    {
      path: `${PREFIX}/resume`,
      methods: ['POST'],
      handler: guarded('resume', async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        const body = await readBody(req)
        const id = String(body.id || '').trim()
        if (!id) throw codedError('terminal-closed', '会话不存在或已被回收，请重新打开终端')
        if (typeof terminal.resume !== 'function') throw codedError('terminal-closed', '会话不存在或已被回收，请重新打开终端')
        const resumed = await terminal.resume(id, {
          cols: geometryValue(body.cols, TERMINAL_ROUTE_LIMITS.defaultCols),
          rows: geometryValue(body.rows, TERMINAL_ROUTE_LIMITS.defaultRows)
        })
        return sendJson(res, 200, { ok: true, ...resumed })
      })
    },
    {
      path: `${PREFIX}/read`,
      methods: ['GET'],
      handler: guarded('read', async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res)
        const url = new URL(req.url || '/', 'http://localhost')
        const id = String(url.searchParams.get('id') || '')
        const cursor = cursorValue(url.searchParams.get('cursor'))
        const waitMs = waitMsValue(url.searchParams.get('waitMs'))
        const controller = new AbortController()
        const onClose = () => controller.abort()
        req.on?.('close', onClose)
        try {
          const result = await terminal.read(id, { cursor, waitMs, signal: controller.signal })
          return sendJson(res, 200, { ok: true, ...result })
        } finally {
          removeRequestListener(req, 'close', onClose)
        }
      })
    },
    {
      path: `${PREFIX}/input`,
      methods: ['POST'],
      handler: guarded('input', async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        const body = await readBody(req)
        const id = String(body.id || '')
        const input = inputDataValue(body.data)
        if (input.bytes > TERMINAL_ROUTE_LIMITS.inputBytes) {
          throw new Error(`终端输入过大（单次最多 ${Math.floor(TERMINAL_ROUTE_LIMITS.inputBytes / 1024)} KB）`)
        }
        // `channelGeneration` is optional (older clients omit it); when present, the manager validates it.
        const generation = body.channelGeneration
        if (generation === undefined) terminal.input(id, input.data)
        else terminal.input(id, input.data, { channelGeneration: generation })
        return sendJson(res, 200, { ok: true })
      })
    },
    {
      path: `${PREFIX}/resize`,
      methods: ['POST'],
      handler: guarded('resize', async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        const body = await readBody(req)
        const id = String(body.id || '')
        const resized = terminal.resize(id, body.cols, body.rows)
        return sendJson(res, 200, { ok: true, cols: resized.cols, rows: resized.rows })
      })
    },
    {
      path: `${PREFIX}/snapshot`,
      methods: ['GET'],
      handler: guarded('snapshot', async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res)
        const url = new URL(req.url || '/', 'http://localhost')
        const id = String(url.searchParams.get('id') || '')
        const snapshot = await terminal.snapshot(id)
        return sendJson(res, 200, { ok: true, ...snapshot })
      })
    },
    {
      path: `${PREFIX}/close`,
      methods: ['POST'],
      handler: guarded('close', async (req, res) => {
        if (req.method !== 'POST') return methodNotAllowed(res)
        const body = await readBody(req)
        terminal.close(String(body.id || ''))
        return sendJson(res, 200, { ok: true, state: 'closed' })
      })
    }
  ]
  return routes.map(({ path, methods, handler }) => ({ kind: 'exact', path, methods, handler }))
}

/** Adapter for `lib/routes.js`: forwards path, handler and declared methods (wrong verbs get 405). */
export function registerTerminalRoutes(register = {}) {
  const routes = createTerminalRoutes(register)
  if (typeof register.route === 'function') {
    for (const item of routes) register.route(item.path, item.handler, item.methods)
  }
  return routes
}
