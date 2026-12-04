// Exchange-only probe matching npm/cli v12.2.3 lib/utils/oidc.js:122-200.
// https://github.com/npm/cli/blob/v12.2.3/lib/utils/oidc.js#L122-L200
// Publish and stage use this same bodyless exchange; their package uploads differ.
// No npm config, package tarball, lifecycle script, disk token, or upload is used.
import { pathToFileURL } from 'node:url'

const AUDIENCE = 'npm:registry.npmjs.org'
const EXCHANGE_URL = 'https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@looooong%2fdsh-ssh'
const CLAIM_RULES = {
  repository: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u,
  ref: /^refs\/(?:heads|tags)\/[A-Za-z0-9_./-]+$/u,
  workflow_ref: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml@refs\/(?:heads|tags)\/[A-Za-z0-9_./-]+$/u,
  environment: /^[A-Za-z0-9_ .-]+$/u,
  runner_environment: /^(?:github-hosted|self-hosted)$/u
}

function endpointShape(value, credentials) {
  try {
    const url = new URL(value)
    const hostname = url.hostname
    const safeDns = hostname.length <= 253 && hostname.includes('.') &&
      hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) &&
      !credentials.some(secret => secret && hostname.includes(secret.toLowerCase()))
    return {
      hostname: safeDns ? hostname : 'suppressed',
      pathType: url.pathname === '/' ? 'root' : /\/idtoken$/iu.test(url.pathname) ? 'ends-idtoken' : /\/token$/iu.test(url.pathname) ? 'ends-token' : 'other',
      https: url.protocol === 'https:',
      portPresent: Boolean(url.port),
      userinfoPresent: Boolean(url.username || url.password),
      fragmentPresent: Boolean(url.hash)
    }
  } catch {
    return { category: 'invalid-url' }
  }
}

function trustedRequestUrl(value) {
  try {
    const url = new URL(value)
    // GitHub-hosted Actions endpoints are below actions.githubusercontent.com.
    // Reject redirects, userinfo, alternate ports, fragments, and other hosts
    // before forwarding the request credential. Never print the URL/query.
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.actions\.githubusercontent\.com$/u.test(url.hostname) ||
        !/\/idtoken$/iu.test(url.pathname)) return null
    url.searchParams.set('audience', AUDIENCE)
    return url
  } catch {
    return null
  }
}

function safeClaims(token, credentials) {
  try {
    const parts = token.split('.')
    if (parts.length !== 3 || parts[1].length > 24000) return {}
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    const allowed = {}
    for (const [key, rule] of Object.entries(CLAIM_RULES)) {
      const value = claims?.[key]
      if (typeof value === 'string' && value.length <= 300 && rule.test(value) &&
          !credentials.some(secret => secret && value.includes(secret))) allowed[key] = value
    }
    // Decoding is for diagnostics only, not local signature validation.
    return allowed
  } catch {
    return {}
  }
}

function httpCategory(status) {
  if (status === 400) return 'bad-request'
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not-found'
  if (status === 429) return 'rate-limited'
  if (status >= 500) return 'server-error'
  return 'unexpected-http-status'
}

async function requestJson(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController()
  let timer
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { ...options, redirect: 'error', signal: controller.signal })
        const status = response.status
        if (!Number.isInteger(status) || status < 100 || status > 599) return { category: 'invalid-response' }
        if (status < 200 || status >= 300) {
          // Do not read arbitrary error bodies/messages; status is sufficient.
          await response.body?.cancel?.()
          return { status, category: httpCategory(status) }
        }
        const body = await response.json()
        return { status, body }
      })(),
      new Promise(resolve => {
        timer = setTimeout(() => {
          controller.abort()
          resolve({ category: 'timeout' })
        }, timeoutMs)
      })
    ])
  } catch {
    // Exceptions can include request URLs, headers, bodies, JWTs or tokens.
    // Never serialize the exception, including its message, name or stack.
    return { category: controller.signal.aborted ? 'timeout' : 'network-or-invalid-response' }
  } finally {
    clearTimeout(timer)
  }
}

export async function diagnose({ env = process.env, fetchImpl = globalThis.fetch, emit = console.log, timeoutMs = 15000 } = {}) {
  const report = (step, result, ok = false) => {
    emit(`::${ok ? 'notice' : 'error'} title=npm OIDC exchange-only::${JSON.stringify({ step, ...result })}`)
  }
  if (env.GITHUB_ACTIONS !== 'true') {
    report('preflight', { category: 'not-github-actions' })
    return false
  }
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    report('preflight', { category: 'missing-oidc-endpoint-or-permission' })
    return false
  }
  if (env.NPM_ID_TOKEN) {
    // npm would prefer this override to GitHub token acquisition. Do not use it
    // in this dedicated request-based probe or claim it matches the CLI path.
    report('preflight', { category: 'unexpected-id-token-override' })
    return false
  }
  // Metadata is observational only: a syntactically safe unknown hostname does
  // not become trusted. Never emit the URL, path, query, userinfo or exception.
  report('endpoint-shape', endpointShape(env.ACTIONS_ID_TOKEN_REQUEST_URL, [env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, env.NPM_ID_TOKEN]), true)
  const url = trustedRequestUrl(env.ACTIONS_ID_TOKEN_REQUEST_URL)
  if (!url) {
    report('preflight', { category: 'untrusted-oidc-endpoint' })
    return false
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
    report('preflight', { category: 'invalid-timeout' })
    return false
  }
  const github = await requestJson(fetchImpl, url, {
    method: 'GET',
    headers: { Accept: 'application/json', Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }
  }, timeoutMs)
  if (github.category || typeof github.body?.value !== 'string' || !github.body.value) {
    report('github-id-token', { status: github.status, category: github.category || 'missing-id-token' })
    return false
  }
  let idToken = github.body.value
  github.body = undefined
  report('github-id-token', { status: github.status, category: 'id-token-received', audience: AUDIENCE }, true)

  const exchange = await requestJson(fetchImpl, EXCHANGE_URL, {
    method: 'POST',
    headers: { Accept: 'application/json', Authorization: `Bearer ${idToken}` }
    // npm v12.2.3 has no body/command/discovery in this exchange request.
  }, timeoutMs)
  const exchangedToken = typeof exchange.body?.token === 'string' ? exchange.body.token : ''
  report('identity', { claims: safeClaims(idToken, [idToken, env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, exchangedToken]) }, true)
  idToken = undefined
  exchange.body = undefined
  if (exchange.category || !exchangedToken) {
    report('npm-token-exchange', { status: exchange.status, category: exchange.category || 'missing-exchange-token' })
    return false
  }
  report('npm-token-exchange', {
    status: exchange.status,
    category: 'exchange-succeeded',
    tokenPresent: true,
    package: '@looooong/dsh-ssh',
    scope: 'exchange-only-not-publish-permission-or-first-publish-validation',
    uploads: 0
  }, true)
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  diagnose().then(ok => { process.exitCode = ok ? 0 : 1 }).catch(() => {
    console.error('::error title=npm OIDC exchange-only::{"step":"probe","category":"unexpected-failure"}')
    process.exitCode = 1
  })
}
