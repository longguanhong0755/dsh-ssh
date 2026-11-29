// Spec T (error contract) + spec F.1 (frozen forward row), M5d.
//
// The HTTP failure body has two halves: the one 0.4.1 already sent
// (`{ok:false,error,code?,hint?,hintEn?,retryable?}`) and the 0.5.0 evidence
// half (`stage`, optional `action`). A failure with no stage evidence must
// still produce the old body byte for byte, so this file pins both halves and
// the frozen GET /ssh-remote/hosts forward row at the same time.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ERROR_ACTION_BY_CODE,
  ERROR_CATALOG,
  ERROR_STAGE_BY_CODE,
  actionForCode,
  describeError,
  enrichFailure,
  isStageValue,
  stageForCode
} from '../lib/errors.js'
import { connectionFailureEvidence } from '../lib/ssh.js'
import { ForwarderPool } from '../lib/forwards.js'
import { PUBLIC_FORWARD_FIELDS, publicHost, sendError } from '../lib/routes/support.js'
import { renderErrorTable } from '../scripts/errors-doc.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

/** Catalog codes that deliberately carry no stage (see ERROR_STAGE_BY_CODE). */
const NO_STAGE_CODES = [
  'config-parse-failed',
  'config-write-failed',
  // 0.6.0 (W3a): a loop or a missing jump device is fixed in the route editor,
  // not on the network, so neither names a connection stage.
  'proxy-hop-loop',
  'proxy-jump-missing',
  'route-none',
  // 0.6.0: a malformed dsh version is refused before any request reaches the
  // host, so the answer is about request input and names no connection stage.
  'runtime-version-invalid',
  'terminal-limit',
  // 0.6.0 (W4a): `transfer-busy` is a local queue/session cap (the same answer
  // `terminal-limit` gives) and `transfer-cancelled` is the user's own action,
  // not a broken step in the chain, so neither names a stage.
  'transfer-busy',
  'transfer-cancelled',
  // 0.6.0 (W4a-3): an unknown or expired transfer id is an answer about the
  // request record, not a step of the chain, so it names no stage either.
  'transfer-not-found'
]

// -- the catalog table -------------------------------------------------------

test('T: every catalog code maps to a spec T stage, except the documented four', () => {
  const unmapped = []
  for (const code of Object.keys(ERROR_CATALOG)) {
    const stage = stageForCode(code)
    if (!stage) {
      unmapped.push(code)
      continue
    }
    assert.ok(isStageValue(stage), `${code} -> ${stage} is not a spec T stage`)
  }
  assert.deepEqual(unmapped.sort(), NO_STAGE_CODES, 'a new catalog code must decide its stage or be listed here')
})

test('T: every mapped stage is one of the spec T words or an in-family subtype', () => {
  const fixed = new Set([
    'ssh/network',
    'ssh/auth',
    'ssh/hostkey',
    'remote/deploy',
    'remote/runtime',
    'bridge/protocol',
    'bridge/disconnected',
    'workspace/anchor-missing'
  ])
  for (const [code, stage] of Object.entries(ERROR_STAGE_BY_CODE)) {
    assert.ok(typeof stage === 'string' && stage.length > 0, `${code} maps to a non-string stage`)
    assert.ok(
      fixed.has(stage) || /^(?:file|forward)\/[a-z][a-z0-9-]*$/u.test(stage),
      `${code} -> ${stage} is outside the spec T vocabulary`
    )
    // The file/forward families must keep the code's own leaf as the subtype:
    // `file-too-large` -> `file/too-large`, and a file-subsystem code without
    // the family prefix (`edit-not-found`) keeps its whole code as the leaf.
    if (/^(?:file|forward)\//u.test(stage)) {
      const [family, leaf] = stage.split('/')
      const codeLeaf = code.startsWith(`${family}-`) ? code.slice(family.length + 1) : code
      assert.equal(codeLeaf, leaf, `${code} and ${stage} must name the same thing`)
    }
  }
  // Producer evidence vocabulary, checked the way a route would use it.
  for (const value of ['ssh/auth', 'workspace/anchor-missing', 'file/too-large', 'forward/bind-failed']) {
    assert.equal(isStageValue(value), true, `${value} must be accepted from a producer`)
  }
  for (const value of ['disconnected', 'reconnecting', 'ssh', 'file/', 'file/Too Large', 'workspace/anchor', '', null]) {
    assert.equal(isStageValue(value), false, `${value} must not pass as a stage`)
  }
})

test('T: representative codes map to the stage (and only the evidenced action)', () => {
  const cases = [
    ['remote-authentication-failed', 'ssh/auth', 'edit-credentials'],
    ['remote-authentication-unsupported', 'ssh/auth', 'edit-credentials'],
    ['remote-authentication-key-missing', 'ssh/auth', 'edit-credentials'],
    ['ssh-agent-unavailable', 'ssh/auth', 'edit-credentials'],
    ['remote-host-key-changed', 'ssh/hostkey', 'review-host-key'],
    ['known-host-not-found', 'ssh/hostkey', 'review-host-key'],
    ['remote-connection-timeout', 'ssh/network', 'retry'],
    ['remote-connection-closed', 'ssh/network', 'retry'],
    ['remote-connection-unknown', 'ssh/network', 'retry'],
    ['remote-host-unreachable', 'ssh/network', 'retry'],
    ['remote-host-not-found', 'ssh/network', 'retry'],
    ['route-all-failed', 'ssh/network', ''],
    // 0.6.0 (W3a) ProxyJump: the two hop failures are network evidence, the two
    // configuration ones are not, and only the three fixable ones name a step.
    ['proxy-hop-failed', 'ssh/network', 'edit-jump'],
    ['proxy-hop-denied', 'ssh/network', 'edit-jump'],
    ['proxy-hop-loop', '', ''],
    ['proxy-jump-missing', '', 'edit-jump'],
    ['terminal-offline', 'ssh/network', ''],
    ['terminal-closed', 'ssh/network', ''],
    ['source-server-update-in-progress', 'remote/deploy', ''],
    ['preflight-failed', 'remote/deploy', ''],
    ['runtime-node-engine', 'remote/runtime', ''],
    ['runtime-disk-low', 'remote/runtime', ''],
    ['runtime-permission', 'remote/runtime', ''],
    ['file-too-large', 'file/too-large', ''],
    ['file-binary', 'file/binary', ''],
    ['file-remote-changed', 'file/remote-changed', ''],
    ['editor-unavailable', 'file/editor-unavailable', ''],
    ['file-missing', 'file/missing', ''],
    ['file-is-directory', 'file/is-directory', ''],
    ['edit-not-found', 'file/edit-not-found', ''],
    ['forward-bind-failed', 'forward/bind-failed', ''],
    ['forward-remote-denied', 'forward/remote-denied', ''],
    ['bridge/protocol', 'bridge/protocol', ''],
    ['bridge/generation', 'bridge/protocol', ''],
    ['bridge/transport', 'bridge/disconnected', ''],
    ['bridge/follow-idle', 'bridge/disconnected', '']
  ]
  for (const [code, stage, action] of cases) {
    assert.equal(stageForCode(code), stage, `${code} stage`)
    assert.equal(actionForCode(code), action, `${code} action`)
  }
  // An unknown code keeps no evidence rather than guessing from its shape.
  for (const code of ['weird-failure', 'file', 'file-', 'file/too-large', 'forward-bind', '', null]) {
    assert.equal(stageForCode(code), '', `${String(code)} must not map to a stage`)
    assert.equal(actionForCode(code), '', `${String(code)} must not map to an action`)
  }
})

test('T: action tokens are the ones lib/ssh.js already attaches as evidence', () => {
  assert.deepEqual(Object.keys(ERROR_ACTION_BY_CODE).sort(), [
    'known-host-not-found',
    // 0.6.0 (W3a): the next step for a jump failure lives on the jump device.
    'proxy-hop-denied',
    'proxy-hop-failed',
    'proxy-jump-missing',
    'remote-authentication-failed',
    'remote-authentication-key-missing',
    'remote-authentication-unsupported',
    'remote-connection-closed',
    'remote-connection-timeout',
    'remote-connection-unknown',
    'remote-host-key-changed',
    'remote-host-not-found',
    'remote-host-unreachable',
    'ssh-agent-unavailable'
  ])
  for (const code of Object.keys(ERROR_ACTION_BY_CODE)) {
    const action = actionForCode(code)
    assert.match(action, /^[a-z][a-z0-9-]{0,39}$/u, `${code} action must be a token`)
    // Same code, same next action, whether the route forwards the transport's
    // error object or only its code.
    const evidence = connectionFailureEvidence(Object.assign(new Error(''), { code }))
    assert.equal(evidence.action, action, `lib/ssh.js names ${evidence.action} for ${code}`)
  }
})

test('T: credential and host-key failures never offer a retry, catalog and transport agree', () => {
  // M5e: the catalog used to say an auth failure was retryable, so the UI
  // showed a retry button that repeated the same rejected login. Both sides
  // now carry the same verdict: the user has to change the credential or
  // review the fingerprint.
  const noRetry = [
    ['remote-authentication-failed', 'edit-credentials'],
    ['remote-authentication-unsupported', 'edit-credentials'],
    ['remote-authentication-key-missing', 'edit-credentials'],
    ['ssh-agent-unavailable', 'edit-credentials'],
    ['remote-host-key-changed', 'review-host-key'],
    ['known-host-not-found', 'review-host-key'],
    // 0.6.0 (W3a): a jump that refuses forwarding, or that no longer exists, is
    // a configuration answer — retrying the same chain cannot help.
    ['proxy-hop-denied', 'edit-jump'],
    ['proxy-jump-missing', 'edit-jump']
  ]
  for (const [code, action] of noRetry) {
    assert.equal(ERROR_CATALOG[code].retryable, false, `${code} must not offer a retry`)
    const evidence = connectionFailureEvidence(Object.assign(new Error(''), { code }))
    assert.equal(evidence.retryable, false, `lib/ssh.js must agree that ${code} is not retryable`)
    assert.equal(evidence.action, action, `lib/ssh.js names ${action} for ${code}`)
    const described = describeError(Object.assign(new Error('x'), { code }))
    assert.equal(described.retryable, false, `${code} keeps the catalog verdict`)
    assert.equal(described.action, action)
  }
  // Retrying is still offered where it can actually help.
  for (const code of ['remote-connection-timeout', 'remote-connection-closed', 'remote-host-unreachable', 'remote-host-not-found']) {
    assert.equal(ERROR_CATALOG[code].retryable, true, `${code} stays retryable`)
  }
  // `remote-connection-unknown` comes from the transport, not the catalog, and
  // is still a network failure: the retry path stays open.
  assert.equal(connectionFailureEvidence({ code: 'remote-connection-unknown' }).retryable, true)
})

test('T: describeError keeps the producer evidence that already speaks the vocabulary', () => {
  // lib/ssh.js M3 writes the connection-state word (`disconnected`), which is
  // not an error stage: the stage is derived from the code instead.
  const sshAuth = Object.assign(new Error('SSH 认证失败'), {
    code: 'remote-authentication-failed',
    stage: 'disconnected',
    action: 'edit-credentials',
    retryable: false
  })
  const auth = describeError(sshAuth)
  assert.equal(auth.stage, 'ssh/auth')
  assert.equal(auth.action, 'edit-credentials')
  assert.equal(auth.retryable, false, 'retryable stays authoritative')

  // A producer that names a spec stage or a token keeps it verbatim.
  const named = describeError(Object.assign(new Error('x'), { code: 'custom-code', stage: 'workspace/anchor-missing', action: 'reopen-workspace' }))
  assert.equal(named.stage, 'workspace/anchor-missing')
  assert.equal(named.action, 'reopen-workspace')

  // A sentence is not an action token; the evidenced one is used instead.
  const chatty = describeError(Object.assign(new Error('认证失败'), { code: 'remote-authentication-failed', action: '请检查用户名' }))
  assert.equal(chatty.action, 'edit-credentials')

  // Unknown failures stay bare: no invented stage and no invented hint.
  const unknown = describeError(Object.assign(new Error('something odd happened'), { code: 'weird-failure' }))
  assert.equal(unknown.stage, '')
  assert.equal(unknown.action, '')
  assert.equal(unknown.hint, '')
  assert.equal(unknown.retryable, false)
  assert.equal(describeError('裸字符串失败').stage, '')
})

// -- the HTTP contract -------------------------------------------------------

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(text) {
      this.body = String(text ?? '')
    }
  }
}

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

test('T: sendError sends the old body plus stage/action where the code has evidence', () => {
  // What lib/ssh.js actually throws: the code, its retryable verdict and the
  // action it derived from the connection failure.
  const sshError = Object.assign(new Error('SSH 认证失败（dev@10.0.0.1:22）'), {
    code: 'remote-authentication-failed',
    retryable: false,
    action: 'edit-credentials'
  })
  const res = fakeResponse()
  sendError(res, 400, sshError)
  assert.equal(res.statusCode, 400)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  const body = JSON.parse(res.body)
  assert.deepEqual(Object.keys(body).sort(), ['action', 'code', 'error', 'hint', 'hintEn', 'ok', 'retryable', 'stage'])
  assert.deepEqual(body, {
    ok: false,
    error: 'SSH 认证失败（dev@10.0.0.1:22）',
    code: 'remote-authentication-failed',
    hint: ERROR_CATALOG['remote-authentication-failed'].hint,
    hintEn: ERROR_CATALOG['remote-authentication-failed'].hintEn,
    retryable: false,
    stage: 'ssh/auth',
    action: 'edit-credentials'
  })

  // A bare coded error keeps the catalog's retryable verdict — the 0.4.1 body
  // fields do not change just because the stage was added.
  const bare = fakeResponse()
  sendError(bare, 500, codedError('runtime-disk-low', '远端主目录空间不足'))
  const bareBody = JSON.parse(bare.body)
  assert.equal(bareBody.retryable, true)
  assert.equal(bareBody.stage, 'remote/runtime')
  assert.equal('action' in bareBody, false)
  assert.equal(bareBody.hint, ERROR_CATALOG['runtime-disk-low'].hint)

  // M5e: auth is the reverse — even a caller that throws only the code stops
  // offering the useless retry and points at the credential instead.
  const auth = fakeResponse()
  sendError(auth, 400, codedError('remote-authentication-failed', '认证失败'))
  const authBody = JSON.parse(auth.body)
  assert.equal(authBody.retryable, false)
  assert.equal(authBody.stage, 'ssh/auth')
  assert.equal(authBody.action, 'edit-credentials')
})

test('T: a failure without stage evidence keeps the exact 0.4.1 body', () => {
  const res = fakeResponse()
  sendError(res, 500, new Error('something odd happened'))
  const body = JSON.parse(res.body)
  assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'hint', 'hintEn', 'ok', 'retryable'])
  assert.equal('stage' in body, false)
  assert.equal('action' in body, false)
  assert.equal(body.code, '', 'an unclassified failure still sends the empty code')
  assert.equal(body.error, 'something odd happened')
})

test('T: a route-supplied field still wins and does not lose the stage', () => {
  const res = fakeResponse()
  // lib/routes/files-extra.js answers a 409 with `outcome` next to the code.
  sendError(res, 409, codedError('file-remote-changed', '远端文件已变化，未覆盖'), { outcome: 'conflict' })
  const body = JSON.parse(res.body)
  assert.equal(body.outcome, 'conflict')
  assert.equal(body.code, 'file-remote-changed')
  assert.equal(body.stage, 'file/remote-changed')
  assert.equal(body.retryable, true)
})

test('T: sendJson failures gain the same contract through enrichFailure', () => {
  // An explicit code (most routes) gains hint + stage, no invented action.
  const explicit = enrichFailure({ ok: false, error: '远端主目录空间不足', code: 'runtime-disk-low' })
  assert.equal(explicit.stage, 'remote/runtime')
  assert.equal(explicit.retryable, true)
  assert.equal('action' in explicit, false)
  assert.equal(explicit.hint, ERROR_CATALOG['runtime-disk-low'].hint)

  // A message-only failure is classified as before, then gets the stage.
  const classified = enrichFailure({ ok: false, error: 'ENOSPC: no space left on device' })
  assert.equal(classified.code, 'runtime-disk-low')
  assert.equal(classified.stage, 'remote/runtime')

  // The aggregated route failure names the network stage; its producer leaves
  // no action, so none is invented.
  const routes = enrichFailure({ ok: false, error: '设备的所有线路均连接失败' })
  assert.equal(routes.code, 'route-all-failed')
  assert.equal(routes.stage, 'ssh/network')
  assert.equal('action' in routes, false)

  // Payloads that already carry evidence are left alone.
  const own = enrichFailure({ ok: false, error: 'x', code: 'file-too-large', stage: 'workspace/anchor-missing', action: 'download-file' })
  assert.equal(own.stage, 'workspace/anchor-missing')
  assert.equal(own.action, 'download-file')

  // No evidence, no change (the exact payload older routes send today).
  const unknown = enrichFailure({ ok: false, error: 'weird' })
  assert.deepEqual(Object.keys(unknown).sort(), ['error', 'ok'])
  // Success payloads are untouched.
  const ok = enrichFailure({ ok: true, hosts: [] })
  assert.equal(ok.stage, undefined)
  assert.deepEqual(Object.keys(ok).sort(), ['hosts', 'ok'])
})

// -- the frozen forward row (spec F.1) ---------------------------------------

const WIRE_ROW_KEYS = ['boundPort', 'createdAt', 'direction', 'error', 'errorCode', 'hostId', 'id', 'label', 'localPort', 'remoteHost', 'remotePort', 'autoStart', 'state']

function hostFixture() {
  return {
    id: 'host-1',
    kind: 'ssh',
    name: '开发机',
    host: '10.0.0.1',
    port: 22,
    username: 'dev',
    auth: { kind: 'password', password: 'hunter2' },
    routes: [{ id: 'r1', name: '默认', host: '10.0.0.1', port: 22, username: 'dev' }],
    forwards: [
      {
        id: 'fw-canonical',
        direction: 'remote',
        localPort: 5432,
        remoteHost: '127.0.0.1',
        remotePort: 39400,
        autoStart: true,
        label: 'db',
        createdAt: '2026-11-01T00:00:00.000Z',
        // F.5 autostart evidence: host-side only.
        lastActive: '2026-11-26T09:00:00.000Z',
        // Secrets must never reach a renderer, whatever a future writer adds.
        password: 'hunter2',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
        passphrase: 'p',
        secret: 's',
        token: 't'
      },
      // A 0.4.1 rule still on disk: legacy internal fields only.
      { id: 'fw-legacy', bindHost: '127.0.0.1', bindPort: 8080, targetHost: '127.0.0.1', targetPort: 3000 }
    ]
  }
}

test('F: publicHost exposes only the frozen forward fields', () => {
  const host = hostFixture()
  const publicRow = publicHost(host)
  const [canonical, legacy] = publicRow.forwards

  assert.deepEqual(Object.keys(canonical).sort(), [...PUBLIC_FORWARD_FIELDS].sort())
  assert.deepEqual(canonical, {
    id: 'fw-canonical',
    direction: 'remote',
    localPort: 5432,
    remoteHost: '127.0.0.1',
    remotePort: 39400,
    autoStart: true,
    label: 'db',
    createdAt: '2026-11-01T00:00:00.000Z'
  })
  // A legacy rule is projected into the same shape instead of leaking bind*/target*.
  assert.deepEqual(legacy, {
    id: 'fw-legacy',
    direction: 'local',
    localPort: 0,
    remoteHost: '127.0.0.1',
    remotePort: 0,
    autoStart: false,
    label: '',
    createdAt: ''
  })

  const wire = JSON.stringify(publicRow.forwards)
  for (const internal of ['lastActive', 'bindHost', 'bindPort', 'targetHost', 'targetPort', 'password', 'privateKey', 'passphrase']) {
    assert.equal(wire.includes(internal), false, `GET /hosts must not leak ${internal}`)
  }
  // The projection is a copy: host-side evidence stays on the record.
  assert.equal(host.forwards[0].lastActive, '2026-11-26T09:00:00.000Z')
  assert.equal(publicRow.routes.length, 1, 'the rest of the host projection is unchanged')
  assert.equal(publicRow.auth.hasPassword, true)
})

test('F: the frozen set is exactly the forwards wire row minus its runtime fields', () => {
  const rule = hostFixture().forwards[0]
  const pool = new ForwarderPool({ pool: { forwardOut() {} } })
  const described = pool.describe('host-1', rule)
  assert.deepEqual(Object.keys(described).sort(), [...WIRE_ROW_KEYS].sort())
  const runtimeFields = ['hostId', 'state', 'boundPort', 'error', 'errorCode']
  const frozen = Object.keys(described).filter((key) => !runtimeFields.includes(key)).sort()
  assert.deepEqual(frozen, [...PUBLIC_FORWARD_FIELDS].sort(), 'the projection must keep every configured field')
  const projected = publicHost({ ...hostFixture(), forwards: [rule] }).forwards[0]
  assert.deepEqual(Object.keys(projected).sort(), frozen)
})

// -- documentation gate ------------------------------------------------------

test('docs/errors.md stays the generated table after the contract change', async () => {
  const current = await readFile(join(root, 'docs', 'errors.md'), 'utf8')
  assert.equal(current, renderErrorTable(), 'run `npm run docs:errors`')
})