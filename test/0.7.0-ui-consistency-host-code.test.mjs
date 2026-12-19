import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { deployMethods } from '../lib/remote/deploy.js'
import { statusMethods } from '../lib/remote/status.js'
import { RemoteStore } from '../lib/store.js'
import { publicHost, publicWorkspace } from '../lib/routes/support.js'

const CLIENT_DIR = fileURLToPath(new URL('../lib/client/', import.meta.url))
const STORE = readFileSync(join(CLIENT_DIR, '50-panel-store.js'), 'utf8')
const HOST_ROUTES = readFileSync(new URL('../lib/routes/hosts.js', import.meta.url), 'utf8')

function extractFunction(source, name) {
  const start = source.search(new RegExp(`^[ \\t]*function ${name}\\(`, 'm'))
  assert.notEqual(start, -1, `missing function ${name}`)
  const body = source.indexOf(') {', start)
  assert.notEqual(body, -1, `missing body for ${name}`)
  let depth = 0
  for (let i = body + 2; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`unterminated function ${name}`)
}

const MESSAGES = {
  'panel.attention.reason.connectFailed': '连接失败',
  'panel.attention.reason.serviceError': '服务异常',
  'panel.attention.reason.installing': '正在安装',
  'panel.attention.reason.connecting': '正在连接',
  'panel.attention.reason.stopped': '服务已停止',
  'panel.attention.reason.outdated': '需要更新'
}

function t(key, vars = {}) {
  let text = MESSAGES[key] ?? key
  for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const panelAttentionForHost = new Function(
  't', 'panelVersionState',
  [
    extractFunction(STORE, 'panelAttentionForHost'),
    'return panelAttentionForHost'
  ].join('\n')
)(t, () => ({ needsUpdate: false }))

const failedHost = (overrides = {}) => ({
  id: 'host-1',
  connState: 'unreachable',
  connError: 'SSH 连接超时',
  connErrorCode: 'remote-connection-timeout',
  serviceState: 'running',
  ...overrides
})

test('host connection failure stores its stable code and recovery clears it', async () => {
  let saves = 0
  const ctx = { store: { save: async () => { saves += 1 } } }
  const host = { id: 'host-1', connState: 'connected', connError: '', connErrorCode: '' }
  const error = Object.assign(new Error('SSH 连接超时（ops@example:22）'), {
    code: 'remote-connection-timeout'
  })

  await deployMethods.markHostUnreachable.call(ctx, host, error)
  assert.equal(host.connState, 'unreachable')
  assert.equal(host.connError, 'SSH 连接超时（ops@example:22）')
  assert.equal(host.connErrorCode, 'remote-connection-timeout')
  assert.equal(saves, 1)

  await deployMethods.markHostConnected.call(ctx, host)
  assert.equal(host.connState, 'connected')
  assert.equal(host.connError, '')
  assert.equal(host.connErrorCode, '')
  assert.equal(saves, 2)
})

test('host connection code falls back to the message classifier, not raw error text', async () => {
  const ctx = { store: { save: async () => {} } }

  const classified = {}
  await deployMethods.markHostUnreachable.call(ctx, classified, new Error('SSH 连接超时（ops@example:22）'))
  assert.equal(classified.connErrorCode, 'remote-connection-timeout')

  const invalid = {}
  await deployMethods.markHostUnreachable.call(ctx, invalid, Object.assign(
    new Error('SSH 连接超时（ops@example:22）'),
    { code: '/home/ops/.ssh/id_ed25519 is not a code' }
  ))
  assert.equal(invalid.connErrorCode, 'remote-connection-timeout')

  const unknown = {}
  await deployMethods.markHostUnreachable.call(ctx, unknown, Object.assign(
    new Error('plain failure'),
    { code: 'secret token with spaces' }
  ))
  assert.equal(unknown.connErrorCode, '')
})

test('workspace unreachable status carries the same safe code and publicWorkspace passes it through', () => {
  const workspace = { id: 'ws-1', hostId: 'host-1' }
  const error = Object.assign(new Error('SSH 连接超时（ops@example:22）'), {
    code: 'remote-connection-timeout'
  })
  const status = statusMethods.unreachableStatus.call({}, workspace, error)
  assert.equal(status.state, 'unreachable')
  assert.equal(status.errorCode, 'remote-connection-timeout')
  assert.equal(workspace.lastStatus, status)

  const view = publicWorkspace(workspace)
  assert.equal(view.status.errorCode, 'remote-connection-timeout')
  assert.equal(view.status.tokenUrl, undefined)

  const fallback = statusMethods.unreachableStatus.call({}, { id: 'ws-2' }, new Error('SSH 连接超时（ops@example:22）'))
  assert.equal(fallback.errorCode, 'remote-connection-timeout')

  const nodeCode = statusMethods.unreachableStatus.call({}, { id: 'ws-3' }, Object.assign(
    new Error('connect ECONNREFUSED 192.0.2.10:22'),
    { code: 'ECONNREFUSED' }
  ))
  assert.equal(nodeCode.errorCode, 'ECONNREFUSED')

  const unsafe = statusMethods.unreachableStatus.call({}, { id: 'ws-4' }, Object.assign(
    new Error('plain failure'),
    { code: 'secret token with spaces' }
  ))
  assert.equal(unsafe.errorCode, '')
  assert.equal(JSON.stringify(unsafe).includes('secret token'), false)
})

test('publicHost exposes only a safe connErrorCode and keeps old data code-less', () => {
  const host = {
    id: 'host-1',
    name: 'dev',
    host: 'example',
    username: 'ops',
    port: 22,
    connState: 'unreachable',
    connError: 'SSH 连接超时',
    connErrorCode: 'remote-connection-timeout'
  }
  const view = publicHost(host)
  assert.equal(view.connErrorCode, 'remote-connection-timeout')
  assert.equal(typeof view.connErrorCode, 'string')

  const legacy = publicHost({ ...host, connErrorCode: undefined })
  assert.equal(legacy.connErrorCode, '')

  const settled = publicHost({ ...host, connState: 'connecting', connError: '' })
  assert.equal(settled.connErrorCode, '')
  const recovered = publicHost({ ...host, connState: 'connected', connError: '' })
  assert.equal(recovered.connErrorCode, '')

  const unsafe = publicHost({ ...host, connErrorCode: 'secret token with spaces' })
  assert.equal(unsafe.connErrorCode, '')
  assert.equal(JSON.stringify(unsafe).includes('secret token'), false)
})

test('connection probe state, including the code, is derived and never written to disk', () => {
  const store = Object.create(RemoteStore.prototype)
  store.secretStore = null
  store.state = {
    hosts: [
      {
        id: 'host-1',
        connState: 'unreachable',
        connCheckedAt: '2026-12-18T13:32:00.000Z',
        connError: 'SSH 连接超时',
        connErrorCode: 'remote-connection-timeout'
      },
      { id: 'host-2', connErrorCode: 'remote-host-unreachable' }
    ],
    workspaces: [
      {
        id: 'ws-1',
        lastStatus: { state: 'unreachable', errorCode: 'remote-connection-timeout' },
        lastStatusAt: 123
      }
    ]
  }

  const disk = store.stateForDisk()
  for (const host of disk.hosts) {
    assert.equal('connState' in host, false)
    assert.equal('connCheckedAt' in host, false)
    assert.equal('connError' in host, false)
    assert.equal('connErrorCode' in host, false)
  }
  assert.equal('lastStatus' in disk.workspaces[0], false)
  assert.equal('lastStatusAt' in disk.workspaces[0], false)
  assert.equal(JSON.stringify(disk).includes('remote-connection-timeout'), false)

  assert.equal(store.state.hosts[0].connErrorCode, 'remote-connection-timeout')
  assert.equal(store.state.hosts[1].connErrorCode, 'remote-host-unreachable')
  assert.equal(store.state.workspaces[0].lastStatus.errorCode, 'remote-connection-timeout')
})

test('every host route recovery that clears connError also clears connErrorCode', () => {
  const lines = HOST_ROUTES.split(/\r?\n/u)
  let clears = 0
  lines.forEach((line, index) => {
    if (!line.includes("connError = ''")) return
    clears += 1
    assert.match(lines[index + 1] || '', /connErrorCode = ''/u, `line ${index + 1} must clear the code too`)
  })
  assert.equal(clears, 4)
})

test('attention connectFailed carries the host code and serviceError carries the workspace code', () => {
  const connect = panelAttentionForHost(failedHost(), [], '')
  assert.equal(connect.reason, '连接失败')
  assert.equal(connect.code, 'remote-connection-timeout')
  assert.equal(connect.action, 'retry')

  const service = panelAttentionForHost(
    failedHost({ connState: 'connected', connError: '', connErrorCode: '', serviceState: 'error' }),
    [{ hostId: 'host-1', status: { state: 'error', errorText: 'service is not running', errorCode: 'runtime-permission' } }],
    ''
  )
  assert.equal(service.reason, '服务异常')
  assert.equal(service.code, 'runtime-permission')
  assert.equal(service.action, 'logs')
})

test('attention items do not invent a code for legacy data or turn error text into a code', () => {
  const connect = panelAttentionForHost(failedHost({ connErrorCode: undefined }), [], '')
  assert.equal(connect.reason, '连接失败')
  assert.equal(connect.code, '')

  const noCodeInMessage = panelAttentionForHost(failedHost({
    connError: 'SSH 连接超时 remote-connection-timeout',
    connErrorCode: undefined
  }), [], '')
  assert.equal(noCodeInMessage.code, '')

  const service = panelAttentionForHost(
    failedHost({ connState: 'connected', connError: '', connErrorCode: '', serviceState: 'error' }),
    [{ hostId: 'host-1', status: { state: 'error', errorText: 'service is not running' } }],
    ''
  )
  assert.equal(service.reason, '服务异常')
  assert.equal(service.code, '')
})
