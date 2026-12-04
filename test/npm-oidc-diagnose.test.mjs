// Offline request-shape, event-isolation and credential-leak regression tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { diagnose } from '../scripts/npm-oidc-diagnose.mjs'

const REQUEST_SECRET = 'request-secret-do-not-print'
const EXCHANGE_SECRET = 'exchange-secret-do-not-print'
const BODY_SECRET = 'arbitrary-body-secret-do-not-print'
const endpoint = 'https://token.actions.githubusercontent.com/oidc/idtoken?api-version=2.0&secret=query-secret-do-not-print'
const env = { GITHUB_ACTIONS: 'true', ACTIONS_ID_TOKEN_REQUEST_URL: endpoint, ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_SECRET }
const identity = {
  repository: 'longguanhong0755/dsh-ssh',
  ref: 'refs/heads/main',
  workflow_ref: 'longguanhong0755/dsh-ssh/.github/workflows/publish.yml@refs/heads/main',
  environment: 'production',
  runner_environment: 'github-hosted',
  aud: 'npm:registry.npmjs.org',
  sub: BODY_SECRET,
  unknown: BODY_SECRET
}
const jwt = claims => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature-do-not-print`
const ID_SECRET = jwt(identity)
const response = (status, body) => ({ status, async json() { return body } })

async function run(responses, options = {}) {
  const calls = []
  const lines = []
  const result = await diagnose({
    env,
    emit: line => lines.push(line),
    fetchImpl: async (url, opts) => {
      calls.push({ url: String(url), opts })
      const item = responses.shift()
      if (item instanceof Error) throw item
      return typeof item === 'function' ? item(url, opts) : item
    },
    ...options
  })
  const text = lines.join('\n')
  for (const secret of [REQUEST_SECRET, EXCHANGE_SECRET, BODY_SECRET, ID_SECRET, 'query-secret-do-not-print']) {
    assert.ok(!text.includes(secret), `output leaked ${secret.slice(0, 12)}`)
  }
  return { result, calls, lines, text }
}

const goodGithub = () => response(200, { value: ID_SECRET, message: BODY_SECRET })
const goodExchange = () => response(201, { token: EXCHANGE_SECRET, token_type: 'oidc', message: BODY_SECRET })

test('success uses exactly GET identity then bodyless POST exchange, never a package upload', async () => {
  const probe = await run([goodGithub(), goodExchange()])
  assert.equal(probe.result, true)
  assert.equal(probe.calls.length, 2)
  const [get, post] = probe.calls
  assert.equal(get.opts.method, 'GET')
  assert.equal(new URL(get.url).searchParams.get('audience'), 'npm:registry.npmjs.org')
  assert.equal(get.opts.headers.Authorization, `Bearer ${REQUEST_SECRET}`)
  assert.equal(post.url, 'https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@looooong%2fdsh-ssh')
  assert.equal(post.opts.method, 'POST')
  assert.equal(post.opts.headers.Authorization, `Bearer ${ID_SECRET}`)
  for (const { url, opts } of probe.calls) {
    assert.equal(opts.redirect, 'error')
    assert.ok(opts.signal instanceof AbortSignal)
    assert.equal('body' in opts, false)
    assert.equal('command' in opts, false)
    assert.equal('retry' in opts, false)
    assert.notEqual(opts.method, 'PUT')
    assert.ok(!url.includes('/-/stage/') && !url.includes('discovery'))
  }
  assert.match(probe.text, /exchange-succeeded/u)
  assert.match(probe.text, /exchange-only-not-publish-permission-or-first-publish-validation/u)
  assert.match(probe.text, /"uploads":0/u)
  assert.match(probe.text, /"ref":"refs\/heads\/main"/u)
  assert.doesNotMatch(probe.text, /"(?:sub|unknown|token|message)":/u)
})

for (const status of [400, 401, 403, 404, 429, 500]) {
  for (const step of ['github', 'exchange']) {
    test(`${step} HTTP ${status} prints status/classification without reading error body`, async () => {
      const failure = { status, async json() { throw new Error(`should not read ${BODY_SECRET}`) } }
      const probe = await run(step === 'github' ? [failure] : [goodGithub(), failure])
      assert.equal(probe.result, false)
      assert.equal(probe.calls.length, step === 'github' ? 1 : 2)
      assert.match(probe.text, new RegExp(`"status":${status}`, 'u'))
      assert.match(probe.text, /::error title=npm OIDC exchange-only::/u)
    })
  }
}

for (const step of ['github', 'exchange']) {
  test(`${step} exception cannot leak URL, body, JWT, request secret or stack`, async () => {
    const error = new Error([endpoint, REQUEST_SECRET, EXCHANGE_SECRET, ID_SECRET, BODY_SECRET].join(' '))
    error.body = { token: EXCHANGE_SECRET, message: BODY_SECRET }
    const probe = await run(step === 'github' ? [error] : [goodGithub(), error])
    assert.equal(probe.result, false)
    assert.match(probe.text, /network-or-invalid-response/u)
  })

  test(`${step} timeout aborts request and remains bounded even when fetch ignores abort`, async () => {
    const never = () => new Promise(() => {})
    const probe = await run(step === 'github' ? [never] : [goodGithub(), never], { timeoutMs: 5 })
    assert.equal(probe.result, false)
    assert.equal(probe.calls.at(-1).opts.signal.aborted, true)
    assert.match(probe.text, /"category":"timeout"/u)
  })
}

test('response body parsing is also within timeout', async () => {
  const probe = await run([{ status: 200, json: () => new Promise(() => {}) }], { timeoutMs: 5 })
  assert.equal(probe.result, false)
  assert.match(probe.text, /timeout/u)
})

for (const badEnv of [
  {},
  { ...env, GITHUB_ACTIONS: 'false' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: '' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' },
  { ...env, NPM_ID_TOKEN: ID_SECRET },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'not a URL' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'http://token.actions.githubusercontent.com/oidc/idtoken' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.githubusercontent.com.evil.example/idtoken' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://evil.example/idtoken' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com:444/idtoken' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://user:pass@token.actions.githubusercontent.com/idtoken' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/idtoken#fragment' },
  { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/other' }
]) {
  test('untrusted or unavailable OIDC preflight never forwards a credential', async () => {
    const probe = await run([], { env: badEnv })
    assert.equal(probe.result, false)
    assert.equal(probe.calls.length, 0)
  })
}

test('nested GitHub-hosted endpoint is allowed; redirects are never followed', async () => {
  const probe = await run([goodGithub(), goodExchange()], {
    env: { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://run-123.vstoken.actions.githubusercontent.com/_apis/idtoken?api-version=2.0' }
  })
  assert.equal(probe.result, true)
  assert.equal(probe.calls[0].opts.redirect, 'error')
})

test('unknown endpoint emits DNS-safe metadata only and never forwards a credential', async () => {
  const host = 'new-service.example.com'
  const privatePath = 'private-path-do-not-print'
  const probe = await run([], { env: { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: `https://${host}/${privatePath}/token?secret=${BODY_SECRET}` } })
  assert.equal(probe.result, false)
  assert.equal(probe.calls.length, 0)
  assert.match(probe.text, /"step":"endpoint-shape"/u)
  assert.match(probe.text, /"hostname":"new-service.example.com"/u)
  assert.match(probe.text, /"pathType":"ends-token"/u)
  assert.match(probe.text, /untrusted-oidc-endpoint/u)
  assert.ok(!probe.text.includes(privatePath))
  assert.ok(!probe.text.includes('https://'))
})

for (const [url, hostname, pathType] of [
  [`https://${REQUEST_SECRET}.example.com/private`, 'suppressed', 'other'],
  ['https://bad_label.example.com/', 'suppressed', 'root'],
  [`https://${'a'.repeat(64)}.example.com/path`, 'suppressed', 'other'],
  ['https://user:password@unknown.example.com:444/private/path/idtoken?secret=query-secret-do-not-print#private-fragment', 'unknown.example.com', 'ends-idtoken'],
  ['https://unknown.example.com/private/path', 'unknown.example.com', 'other'],
  ['not a URL', undefined, undefined]
]) {
  test('endpoint metadata suppresses credential copies, invalid DNS and private URL components', async () => {
    const probe = await run([], { env: { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: url } })
    assert.equal(probe.result, false)
    assert.equal(probe.calls.length, 0)
    const shape = JSON.parse(probe.lines.find(line => line.includes('"step":"endpoint-shape"')).split('::').at(-1))
    assert.equal(shape.hostname, hostname)
    assert.equal(shape.pathType, pathType)
    assert.ok(!probe.text.includes('password') && !probe.text.includes('private/path') && !probe.text.includes('private-fragment'))
  })
}

test('HTTP redirect only prints status, not location or body', async () => {
  const probe = await run([response(302, { location: endpoint, message: BODY_SECRET })])
  assert.equal(probe.result, false)
  assert.equal(probe.calls.length, 1)
  assert.match(probe.text, /"status":302/u)
})

test('missing token and malformed JSON do not dump the response', async () => {
  for (const responses of [
    [response(200, { message: BODY_SECRET })],
    [goodGithub(), response(201, { message: BODY_SECRET })],
    [{ status: 200, async json() { throw new Error(BODY_SECRET) } }],
    [goodGithub(), { status: 201, async json() { throw new Error(EXCHANGE_SECRET) } }]
  ]) {
    assert.equal((await run(responses)).result, false)
  }
})

test('claims only expose allowlisted bounded strings and suppress credential copies', async () => {
  const claims = { ...identity, environment: REQUEST_SECRET, repository: '::error\n' + BODY_SECRET, ref: 'refs/heads/' + 'x'.repeat(400), runner_environment: BODY_SECRET }
  const token = jwt(claims)
  const probe = await run([response(200, { value: token }), goodExchange()])
  assert.equal(probe.result, true)
  assert.ok(!probe.text.includes(token))
  assert.doesNotMatch(probe.text, /"(?:environment|repository|ref|runner_environment)":/u)
  assert.match(probe.text, /"workflow_ref":/u)
})

test('probe has no filesystem/npm config access, subprocess, publish or stage command', () => {
  const source = readFileSync(new URL('../scripts/npm-oidc-diagnose.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /node:(?:fs|child_process)|writeFile|appendFile|execSync|spawn|npmrc|GITHUB_ENV|GITHUB_OUTPUT/u)
  assert.doesNotMatch(source, /npm (?:publish|stage)\b/u)
})

test('registered workflow probes manual diagnostics only; real release stays v-tag push only', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(workflow, /branches:|paths:/u)
  assert.match(workflow, /workflow_dispatch:/u)
  const diagnostics = workflow.split('  diagnostics:')[1].split('\n  stage:')[0]
  const publish = workflow.split('\n  publish:')[1]
  assert.match(diagnostics, /if: github\.event_name == 'workflow_dispatch' && inputs\.mode == 'diagnostics'/u)
  assert.doesNotMatch(diagnostics, /github\.event_name == 'push'/u)
  assert.match(diagnostics, /id-token: write/u)
  assert.match(diagnostics, /run: node scripts\/npm-oidc-diagnose\.mjs/u)
  assert.doesNotMatch(diagnostics, /npm (?:publish|stage|ci|install|run)|pack:check|upload-artifact/u)
  assert.match(publish, /if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/u)
  const allowed = (event, ref) => event === 'push' && ref.startsWith('refs/tags/v')
  assert.equal(allowed('workflow_dispatch', 'refs/tags/v0.6.0-next.6'), false)
  assert.equal(allowed('push', 'refs/heads/main'), false)
  assert.equal(allowed('push', 'refs/tags/v0.6.0-next.6'), true)
})
