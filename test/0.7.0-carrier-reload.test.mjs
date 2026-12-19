import assert from 'node:assert/strict'
import test from 'node:test'
import { registerTransports } from '../lib/routes.js'
import { createCarrierMount } from '../packages/host-core/route-carriers.js'

const paths = ['one', 'two', 'three'].map((name) => `/ssh-remote/${name}`)
const api = (path) => `/api${path}`
const trusted = 'carrier.example:8888'
const definitions = paths.map((path) => ({
  kind: 'exact', path, methods: ['GET'],
  handler(req, res) { res.statusCode = 200; res.end(path) }
}))

// Like the host, reject duplicate paths and delete by path. Running an old
// disposer twice would silently remove the replacement's live registration.
function carrier({ failAt, cleanupErrorAt } = {}) {
  const table = new Map(), removed = [], attempted = []
  const server = { register(route) {
    assert.equal(this, server)
    attempted.push(route)
    if (attempted.length === failAt) throw new Error('registration failed')
    if (table.has(route.path)) throw new Error('duplicate path')
    table.set(route.path, route)
    return () => {
      table.delete(route.path)
      removed.push(route.path)
      if (removed.length === cleanupErrorAt) throw new Error('cleanup failed')
    }
  } }
  return { table, removed, attempted, webServer: server, connection: { fetch: server, trustedHosts: [trusted] } }
}

function legacy() {
  const callbacks = new Map(), warnings = []
  const dispose = registerTransports({
    inject([name], callback) { callbacks.set(name, callback) }
  }, definitions, (level, message) => warnings.push([level, message]))
  // Service activation happens after inject returns. The host owns the callback's
  // returned cleanup and can run it independently of the plugin's disposal.
  const attach = (name, source) => callbacks.get(name)({ get: (key) => source[key] })
  return { attach, dispose, warnings }
}

async function webStatus(web, host = 'localhost') {
  const res = { setHeader() {}, end() {} }
  await web.table.get(paths[0]).handler({ method: 'GET', headers: { host } }, res)
  return res.statusCode
}
const fetchDesktop = (route) => route.fetch(new Request(`http://localhost${route.path}`))

for (const name of ['webServer', 'connection']) {
  test(`legacy: late ${name} failure reverses only that batch and permits replacement`, async () => {
    const instance = legacy(), good = carrier(), bad = carrier({ failAt: 3, cleanupErrorAt: 1 })
    const other = name === 'webServer' ? 'connection' : 'webServer'
    instance.attach(other, good)
    instance.attach(name, bad)
    assert.deepEqual(bad.removed, (name === 'webServer' ? paths : paths.map(api)).slice(0, 2).reverse())
    assert.equal(bad.table.size, 0)
    assert.equal(good.table.size, paths.length)
    assert.ok(instance.warnings.some(([level, message]) => level === 'warn' && message.includes('registration failed')))
    if (name === 'connection') {
      assert.equal(await webStatus(good, trusted), 403)
      await assert.rejects(fetchDesktop(bad.attempted[0]), /disposed/)
    } else {
      assert.equal((await fetchDesktop(good.table.get(api(paths[0])))).status, 200)
      await assert.rejects(bad.attempted[0].handler({}, {}), /disposed/)
    }
    instance.attach(name, bad)
    assert.equal(bad.table.size, paths.length)
    instance.dispose()
    assert.equal(bad.table.size + good.table.size, 0)
  })
}

test('legacy: a disconnected service loses its grant and cannot dispose its replacement', async () => {
  const instance = legacy(), web = carrier(), desktop = carrier()
  instance.attach('webServer', web)
  assert.equal(await webStatus(web, trusted), 403)
  const detach = instance.attach('connection', desktop)
  assert.equal(await webStatus(web, trusted), 200)
  detach()
  assert.equal(await webStatus(web, trusted), 403)
  assert.equal(desktop.table.size, 0)
  instance.attach('connection', desktop)
  detach()
  assert.equal(desktop.table.size, paths.length)
  assert.equal(await webStatus(web, trusted), 200)
  instance.dispose()
  instance.attach('connection', desktop)
  instance.attach('webServer', web)
  assert.equal(web.table.size + desktop.table.size, 0)
})

for (const mode of ['legacy', 'split']) {
  test(`${mode}: 20 reloads alternate web-first and desktop-first, retaining no old registration`, async () => {
    const web = carrier(), desktop = carrier()
    let previousDispose
    for (let round = 0; round < 20; round++) {
      const first = round % 2 ? 'webServer' : 'connection'
      const second = round % 2 ? 'connection' : 'webServer'
      const instance = mode === 'legacy' ? legacy() : createCarrierMount()
      const attach = (name) => {
        if (mode === 'legacy') return instance.attach(name, name === 'webServer' ? web : desktop)
        return name === 'webServer' ? instance.attachWebServer(web.webServer) : instance.attachConnection(desktop.connection)
      }
      const detachFirst = attach(first)
      if (mode === 'split') for (const route of definitions) instance.mount(route)
      assert.equal(web.table.size, first === 'webServer' ? paths.length : 0)
      assert.equal(desktop.table.size, first === 'connection' ? paths.length : 0)
      const detachSecond = attach(second)
      previousDispose?.()
      assert.deepEqual([...web.table.keys()], paths)
      assert.deepEqual([...desktop.table.keys()], paths.map(api))
      const oldWeb = web.table.get(paths[0]), oldDesktop = desktop.table.get(api(paths[0]))
      assert.equal(await webStatus(web), 200)
      assert.equal(await (await fetchDesktop(oldDesktop)).text(), paths[0])
      detachSecond()
      assert.equal(web.table.size + desktop.table.size, paths.length)
      instance.dispose()
      detachFirst()
      assert.equal(web.table.size + desktop.table.size, 0)
      await assert.rejects(oldWeb.handler({}, {}), /disposed/)
      await assert.rejects(fetchDesktop(oldDesktop), /disposed/)
      previousDispose = instance.dispose
    }
    assert.equal(web.removed.length, paths.length * 20)
    assert.equal(desktop.removed.length, paths.length * 20)
  })
}
