import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHealth, redactDiagnosticText } from '../lib/health.js'
import { registerHostExtraRoutes } from '../lib/routes/hosts-extra.js'
import { registerMiscRoutes } from '../lib/routes/misc.js'

const root = '/home/test/.dsh/ssh-remote'
const anchor = `${root}/anchors/ws-example-123456`
const winAnchor = 'C:\\Users\\test\\.dsh\\ssh-remote\\anchors\\ws-example-123456'
const workspace = { id: 'ws-example-123456', hostId: 'h1', name: 'project', remotePath: '/opt/project', nativePath: anchor }
const host = { id: 'h1', name: 'host' }
const store = { root, hosts: [host], workspaces: [workspace], settings: {}, host: () => host }

function routesFor(manager) {
  const routes = new Map()
  const common = { route: (path, fn) => routes.set(path, fn), store, manager, ctx: {}, pool: { hostKeyFor: () => 'fingerprint' }, jobs: {}, log: () => {} }
  registerHostExtraRoutes(common)
  registerMiscRoutes(common)
  return routes
}

async function get(routes, url) {
  const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
  await routes.get(url.split('?')[0])({ method: 'GET', url }, res)
  return res.body
}

test('redaction handles relative anchors without swallowing unrelated paths or prefixes', () => {
  assert.equal(redactDiagnosticText('failed anchors/ws-abc-123', store), 'failed [local path]')
  assert.equal(redactDiagnosticText(`remote /opt/project failed ${winAnchor} retry later`, store), 'remote /opt/project failed [local path] retry later')
  assert.equal(redactDiagnosticText(`${root}-backup`, store), `${root}-backup`)
  assert.equal(redactDiagnosticText(`remote /opt/project; failed ${anchor}`, store), 'remote /opt/project; failed [local path]')
})

test('health deep errors redact local anchors while retaining useful messages', async () => {
  const manager = { status: async () => { throw new Error(`EACCES: ${anchor}; retry later`) } }
  const report = await buildHealth({ store, manager, deep: true })
  const error = report.checks.find((item) => item.id === 'runtime').workspaces[0].error
  assert.match(error, /EACCES.*retry later/u)
  assert.doesNotMatch(error, /anchors|ws-example|\/home\/test/u)
  const api = await get(routesFor(manager), '/ssh-remote/health?deep=1')
  assert.doesNotMatch(JSON.stringify(api.checks), /anchors|\/home\/test/u)
})

test('diagnostics sanitizes preflight, logs, status and copied JSON', async () => {
  const manager = {
    preflight: async () => ({ checks: [{ id: 'transport', detail: `EACCES ${winAnchor}`, detailEn: `EACCES ${anchor}` }] }),
    status: async () => ({ active: false, error: `failed ${anchor}` }),
    logs: async () => `remote /opt/project\nfailed ${winAnchor}`
  }
  const answer = await get(routesFor(manager), '/ssh-remote/diagnostics?id=h1')
  const copied = JSON.stringify([answer.diagnostics])
  assert.doesNotMatch(copied, /anchors|\/home\/test|C:\\\\Users/u)
  assert.match(copied, /EACCES/u)
  assert.match(copied, /\/opt\/project/u)
})

test('diagnostics preserves ordinary failures and redacts thrown errors', async () => {
  for (const [message, expected] of [['ssh handshake failed', 'ssh handshake failed'], [`EACCES ${anchor}`, 'EACCES']]) {
    const manager = { preflight: async () => { throw new Error(message) }, status: async () => null, logs: async () => '' }
    const answer = await get(routesFor(manager), '/ssh-remote/diagnostics?id=h1')
    const error = answer.diagnostics.preflight.error
    assert.match(error, new RegExp(expected, 'u'))
    assert.doesNotMatch(error, /anchors|ws-example|\/home\/test/u)
  }
})
