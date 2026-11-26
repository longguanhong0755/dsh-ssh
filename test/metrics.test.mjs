// Coverage for lib/host-metrics.js and lib/routes/metrics.js (spec G.1/G.2):
// three-platform `key=value` parsing (including missing/garbage fields), the
// 15s cache, `fresh` bypass with in-flight reuse, stale degradation, failure
// codes, platform command dispatch, the undeclared-Windows retry, and the HTTP
// shape/status mapping of GET /ssh-remote/hosts/metrics.

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  METRICS_TTL_MS,
  MetricsCache,
  clearMetricsCache,
  declaredPlatform,
  metricsCommand,
  metricsFieldCount,
  parseMetricsOutput,
  readMetrics
} from '../lib/host-metrics.js'
import { createMetricsRoutes, registerMetricsRoutes } from '../lib/routes/metrics.js'

const LINUX_SAMPLE = `platform=Linux
uptimeSec=345600
load1=0.52
load5=0.61
load15=0.48
cpuCount=8
memTotalBytes=16777216000
memAvailableBytes=6291456000
diskMount=/
diskTotalBytes=53687091200
diskAvailableBytes=32212254720`

const DARWIN_SAMPLE = `platform=Darwin
uptimeSec=864000
load1=2.10
load5=1.90
load15=1.40
cpuCount=10
memTotalBytes=34359738368
memAvailableBytes=17179869184
diskMount=/
diskTotalBytes=494384795648
diskAvailableBytes=123456789012`

const WINDOWS_SAMPLE = `platform=Windows
uptimeSec=172800
cpuCount=12
memTotalBytes=34359738368
memAvailableBytes=17179869184
load1=0.31
load5=
load15=
diskMount=C:
diskTotalBytes=511101108224
diskAvailableBytes=128849018880`

function fakePool(handler) {
  const calls = []
  return {
    calls,
    async exec(host, command, options) {
      calls.push({ host, command, options })
      return await handler({ host, command, options, call: calls.length })
    }
  }
}

function okPool(stdout = LINUX_SAMPLE) {
  return fakePool(async () => ({ code: 0, stdout, stderr: '' }))
}

function metricsHost(overrides = {}) {
  return {
    id: 'h1',
    name: 'dev-1',
    host: '10.0.0.5',
    port: 22,
    username: 'deploy',
    os: 'Linux',
    routes: [{ id: 'r1', host: '10.0.0.5', port: 22, username: 'deploy' }],
    activeRouteId: 'r1',
    ...overrides
  }
}

function fakeStore(hosts = []) {
  const byId = new Map(hosts.map((row) => [row.id, row]))
  return { host: (id) => byId.get(id) || null }
}

function getRequest(url) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = url
  return req
}

function emptyPostRequest(url) {
  const stream = Readable.from([])
  stream.method = 'POST'
  stream.url = url
  return stream
}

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

function routeOf(routes, path) {
  const route = routes.find((row) => row.path === path)
  assert.ok(route, `missing route ${path}`)
  return route
}

function payload(res) {
  return JSON.parse(res.body)
}

test('parses the Linux sample into the G.2 field shape', () => {
  const parsed = parseMetricsOutput(LINUX_SAMPLE)
  assert.equal(parsed.platform, 'Linux')
  assert.equal(parsed.uptimeSec, 345600)
  assert.deepEqual(parsed.cpu, { count: 8, load1: 0.52, load5: 0.61, load15: 0.48 })
  assert.deepEqual(parsed.memory, { totalBytes: 16777216000, availableBytes: 6291456000 })
  assert.deepEqual(parsed.disk, [{ mount: '/', totalBytes: 53687091200, availableBytes: 32212254720 }])
  assert.equal(metricsFieldCount(parsed), 8)
})

test('parses the macOS sample (free+inactive already summed by the command)', () => {
  const parsed = parseMetricsOutput(DARWIN_SAMPLE)
  assert.equal(parsed.platform, 'Darwin')
  assert.equal(parsed.uptimeSec, 864000)
  assert.equal(parsed.cpu.count, 10)
  assert.equal(parsed.cpu.load1, 2.1)
  assert.equal(parsed.memory.availableBytes, 17179869184)
  assert.equal(parsed.disk[0].mount, '/')
})

test('parses the Windows sample and keeps empty load fields null', () => {
  const parsed = parseMetricsOutput(WINDOWS_SAMPLE)
  assert.equal(parsed.platform, 'Windows')
  assert.equal(parsed.uptimeSec, 172800)
  assert.equal(parsed.cpu.count, 12)
  assert.equal(parsed.cpu.load1, 0.31)
  assert.equal(parsed.cpu.load5, null)
  assert.equal(parsed.cpu.load15, null)
  assert.deepEqual(parsed.disk, [{ mount: 'C:', totalBytes: 511101108224, availableBytes: 128849018880 }])
  assert.equal(metricsFieldCount(parsed), 6)
})

test('tolerant parser: missing and garbage fields degrade instead of throwing', () => {
  const parsed = parseMetricsOutput('garbage line\nload1=1.25\nmemTotalBytes=not-a-number\n=3\ncpuCount=abc\nmemAvailableBytes=\n')
  assert.equal(parsed.uptimeSec, null)
  assert.equal(parsed.cpu.count, null)
  assert.equal(parsed.cpu.load1, 1.25)
  assert.deepEqual(parsed.memory, {})
  assert.deepEqual(parsed.disk, [])
  assert.equal(parsed.platform, '')
  assert.ok(metricsFieldCount(parsed) >= 1)
  assert.equal(metricsFieldCount(parseMetricsOutput('')), 0)
  assert.equal(metricsFieldCount(parseMetricsOutput('no equals signs here')), 0)
})

test('disk keeps only the fields that were actually sampled', () => {
  const parsed = parseMetricsOutput('diskMount=/\ndiskTotalBytes=1024\n')
  assert.deepEqual(parsed.disk, [{ mount: '/', totalBytes: 1024 }])
})

test('one command per platform; posix covers Linux and macOS in one exec', () => {
  assert.match(metricsCommand('linux'), /\/proc\/meminfo/u)
  assert.match(metricsCommand('darwin'), /vm_stat/u)
  assert.match(metricsCommand('windows'), /powershell\.exe -NoProfile/u)
  const posix = metricsCommand('posix')
  assert.match(posix, /uname -s/u)
  assert.match(posix, /\/proc\/meminfo/u)
  assert.match(posix, /vm_stat/u)
})

test('declaredPlatform reads the saved host without probing', () => {
  assert.equal(declaredPlatform({ os: 'Linux 6.8' }), 'linux')
  assert.equal(declaredPlatform({ platform: 'Darwin' }), 'darwin')
  assert.equal(declaredPlatform({ info: { os: 'Windows 11' } }), 'windows')
  assert.equal(declaredPlatform({}), '')
})

test('15s cache avoids a second exec; fresh re-runs the command', async () => {
  const pool = okPool()
  const cache = new MetricsCache({ pool })
  const host = metricsHost()
  const first = await cache.read(host)
  assert.equal(first.stale, false)
  assert.equal(first.cpu.count, 8)
  assert.ok(Number.isInteger(first.latencyMs))
  assert.ok(Date.parse(first.at))
  const second = await cache.read(host)
  assert.equal(pool.calls.length, 1)
  assert.equal(second.at, first.at)
  await cache.read(host, { fresh: true })
  assert.equal(pool.calls.length, 2)
  assert.equal(cache.ttlMs, METRICS_TTL_MS)
})

test('fresh joins an in-flight request instead of running a second exec', async () => {
  const pool = fakePool(async () => {
    await delay(20)
    return { code: 0, stdout: LINUX_SAMPLE, stderr: '' }
  })
  const cache = new MetricsCache({ pool })
  const host = metricsHost()
  const [first, second] = await Promise.all([cache.read(host), cache.read(host, { fresh: true })])
  assert.equal(pool.calls.length, 1)
  assert.deepEqual(first, second)
})

test('failure with an older sample returns stale:true + error (no blank dashboard)', async () => {
  let fail = false
  const pool = fakePool(async () => {
    if (fail) throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:22'), { code: 'ECONNREFUSED' })
    return { code: 0, stdout: LINUX_SAMPLE, stderr: '' }
  })
  const cache = new MetricsCache({ pool, ttlMs: 0 })
  const host = metricsHost()
  const first = await cache.read(host)
  fail = true
  const stale = await cache.read(host)
  assert.equal(stale.stale, true)
  assert.match(stale.error, /ECONNREFUSED/u)
  assert.equal(stale.at, first.at)
  assert.equal(stale.memory.totalBytes, 16777216000)
  // Two execs per read (retry once): 1 for the good read, 2 for the failed one.
  assert.equal(pool.calls.length, 3)
})

test('no older sample maps the failure to a catalogued code', async () => {
  const failing = fakePool(async () => {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  })
  const routed = new MetricsCache({ pool: failing })
  await assert.rejects(() => routed.read(metricsHost()), (error) => error.code === 'terminal-offline')
  const bare = new MetricsCache({ pool: failing })
  await assert.rejects(
    () => bare.read(metricsHost({ id: 'h2', routes: [], activeRouteId: '' })),
    (error) => error.code === 'route-none'
  )
})

test('a route-all-failed transport error keeps its own code', async () => {
  const failing = fakePool(async () => {
    throw Object.assign(new Error('所有线路都连接失败'), { code: 'route-all-failed' })
  })
  const cache = new MetricsCache({ pool: failing })
  await assert.rejects(() => cache.read(metricsHost()), (error) => error.code === 'route-all-failed')
})

test('one transient failure is retried once (8s command, retry)', async () => {
  let attempt = 0
  const pool = fakePool(async () => {
    attempt += 1
    if (attempt === 1) throw new Error('remote command timed out')
    return { code: 0, stdout: LINUX_SAMPLE, stderr: '' }
  })
  const cache = new MetricsCache({ pool })
  const sample = await cache.read(metricsHost())
  assert.equal(sample.cpu.count, 8)
  assert.equal(pool.calls.length, 2)
  assert.equal(pool.calls[0].options.timeoutMs, 8000)
  assert.equal(pool.calls[0].options.connectTimeoutMs, 8000)
})

test('declared Windows uses PowerShell on the first attempt (12s)', async () => {
  const pool = okPool(WINDOWS_SAMPLE)
  const cache = new MetricsCache({ pool })
  const sample = await cache.read(metricsHost({ os: 'Windows 11' }))
  assert.equal(sample.cpu.count, 12)
  assert.match(pool.calls[0].command, /powershell\.exe/u)
  assert.equal(pool.calls[0].options.timeoutMs, 12000)
})

test('an undeclared Windows shell switches the retry to PowerShell', async () => {
  const pool = fakePool(async ({ call }) => {
    if (call === 1) {
      return {
        code: 1,
        stdout: '',
        stderr: "'printf' is not recognized as an internal or external command,\r\noperable program or batch file."
      }
    }
    return { code: 0, stdout: WINDOWS_SAMPLE, stderr: '' }
  })
  const cache = new MetricsCache({ pool })
  const sample = await cache.read(metricsHost({ os: '', platform: '' }))
  assert.equal(sample.memory.totalBytes, 34359738368)
  assert.equal(pool.calls.length, 2)
  assert.match(pool.calls[0].command, /uname -s/u)
  assert.match(pool.calls[1].command, /powershell\.exe/u)
  // The discovered platform is remembered, so the next sample needs one exec.
  const nextPool = pool
  await cache.read(metricsHost({ os: '', platform: '' }), { fresh: true })
  assert.match(nextPool.calls[2].command, /powershell\.exe/u)
})

test('readMetrics keeps the process-wide 15s cache', async () => {
  clearMetricsCache()
  const pool = okPool()
  const host = metricsHost({ id: 'default-cache-host' })
  const first = await readMetrics(host, { pool })
  const second = await readMetrics(host, { pool })
  assert.equal(pool.calls.length, 1)
  assert.equal(second.at, first.at)
  await readMetrics(host, { pool, fresh: true })
  assert.equal(pool.calls.length, 2)
  clearMetricsCache()
})

test('GET /ssh-remote/hosts/metrics returns the G.2 body', async () => {
  const pool = okPool()
  const metrics = new MetricsCache({ pool })
  const routes = createMetricsRoutes({ store: fakeStore([metricsHost()]), metrics })
  const route = routeOf(routes, '/ssh-remote/hosts/metrics')
  assert.deepEqual(route.methods, ['GET'])
  const res = fakeResponse()
  await route.handler(getRequest('/ssh-remote/hosts/metrics?id=h1'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  const body = payload(res)
  assert.equal(body.ok, true)
  assert.equal(body.uptimeSec, 345600)
  assert.deepEqual(body.cpu, { count: 8, load1: 0.52, load5: 0.61, load15: 0.48 })
  assert.deepEqual(body.memory, { totalBytes: 16777216000, availableBytes: 6291456000 })
  assert.deepEqual(body.disk, [{ mount: '/', totalBytes: 53687091200, availableBytes: 32212254720 }])
  assert.equal(body.stale, false)
  assert.ok(Number.isInteger(body.latencyMs))
  assert.ok(Date.parse(body.at))
})

test('GET metrics: fresh=1 bypasses the cache, plain GET does not', async () => {
  const pool = okPool()
  const metrics = new MetricsCache({ pool })
  const routes = createMetricsRoutes({ store: fakeStore([metricsHost()]), metrics })
  const route = routeOf(routes, '/ssh-remote/hosts/metrics')
  const call = async (url) => {
    const res = fakeResponse()
    await route.handler(getRequest(url), res)
    assert.equal(res.statusCode, 200)
    return payload(res)
  }
  await call('/ssh-remote/hosts/metrics?id=h1')
  await call('/ssh-remote/hosts/metrics?id=h1')
  assert.equal(pool.calls.length, 1)
  await call('/ssh-remote/hosts/metrics?id=h1&fresh=1')
  assert.equal(pool.calls.length, 2)
})

test('GET metrics: 404 for an unknown device, 400 for a missing id', async () => {
  const metrics = new MetricsCache({ pool: okPool() })
  const routes = createMetricsRoutes({ store: fakeStore([metricsHost()]), metrics })
  const route = routeOf(routes, '/ssh-remote/hosts/metrics')

  const missing = fakeResponse()
  await route.handler(getRequest('/ssh-remote/hosts/metrics?id=nope'), missing)
  assert.equal(missing.statusCode, 404)
  assert.equal(payload(missing).code, 'host-not-found')

  const noId = fakeResponse()
  await route.handler(getRequest('/ssh-remote/hosts/metrics'), noId)
  assert.equal(noId.statusCode, 400)
  assert.equal(payload(noId).code, 'missing-host-id')
})

test('GET metrics: offline device without a sample is 400 with a hint', async () => {
  const failing = fakePool(async () => {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  })
  const metrics = new MetricsCache({ pool: failing })
  const routes = createMetricsRoutes({ store: fakeStore([metricsHost()]), metrics })
  const res = fakeResponse()
  await routeOf(routes, '/ssh-remote/hosts/metrics').handler(getRequest('/ssh-remote/hosts/metrics?id=h1'), res)
  assert.equal(res.statusCode, 400)
  const body = payload(res)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'terminal-offline')
  assert.match(body.error, /ECONNREFUSED/u)
  assert.ok(body.hint)
})

test('GET metrics: wrong verb is 405', async () => {
  const routes = createMetricsRoutes({ store: fakeStore([metricsHost()]), metrics: new MetricsCache({ pool: okPool() }) })
  const res = fakeResponse()
  await routeOf(routes, '/ssh-remote/hosts/metrics').handler(emptyPostRequest('/ssh-remote/hosts/metrics'), res)
  assert.equal(res.statusCode, 405)
})

test('registerMetricsRoutes splices the exact route into the table', () => {
  const registered = []
  const returned = registerMetricsRoutes({
    store: fakeStore([metricsHost()]),
    pool: okPool(),
    route: (path, handler, methods) => registered.push({ path, handler, methods })
  })
  assert.equal(returned.length, 1)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].path, '/ssh-remote/hosts/metrics')
  assert.deepEqual(registered[0].methods, ['GET'])
  assert.equal(registered[0].handler, returned[0].handler)
})