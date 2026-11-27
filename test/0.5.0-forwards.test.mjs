// 0.5.0 functional acceptance: port forwarding manager (spec F.1-F.5, P.2 item 8).
//
// Real loopback listeners and real sockets are used for the local half (-L),
// while the SSH transport is a stub that behaves like `pool.forwardOut` (a
// duplex channel) and `pool.forwardIn` (a remote listener handle). That keeps
// the bind/release/shift behaviour honest without needing a live sshd, and it
// lets the test drive the remote-drop path deterministically.
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import {
  ForwarderPool,
  LOCAL_PORT_RANGE,
  DISCONNECTED_MESSAGE,
  canBindPort,
  parseSsListen,
  parseNetstatListen
} from '../lib/forwards.js'

// The automatic-forwarding range 39400-39800 is shared with the other
// forwarding test files, which `node --test` runs in parallel with this one. A
// *requested* port must therefore come from the OS ephemeral pool (always well
// outside that range), otherwise a parallel file can grab the probed port
// between `canBindPort()` and `manager.start()` and the tunnel legitimately
// shifts away (spec F.2) — that is product contract, not a bug, but it would
// make the "binds the requested port" assertion flap. Auto-port behaviour
// inside 39400-39800 is covered by the auto phase below and the shift test.
function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

// Bind a port inside 39400-39800 in one step (listen, not probe-then-listen), so
// the occupier in the "shift" test cannot lose the port to a parallel file
// between the free check and the listen.
async function occupyRangePort() {
  for (let port = LOCAL_PORT_RANGE[0]; port <= LOCAL_PORT_RANGE[1]; port += 1) {
    const server = net.createServer()
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', resolve)
      })
      return { server, port }
    } catch {
      await closeServer(server)
    }
  }
  throw new Error('no free port in the forwarding range')
}

function echoServer() {
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.on('data', (chunk) => socket.write(chunk))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

function closeServer(server) {
  return new Promise((resolve) => {
    try { server.close(() => resolve()) } catch { resolve() }
  })
}

function roundtrip(port, payload = 'ping') {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let received = ''
    socket.setTimeout(4000, () => {
      socket.destroy()
      reject(new Error(`timeout talking to 127.0.0.1:${port}`))
    })
    socket.on('error', reject)
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8')
      if (received.length >= payload.length) {
        socket.end()
        resolve(received)
      }
    })
  })
}

function tick(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Bounded poll for a state that settles a moment after it is observed (a dropped
// transport flips the row to `error` before its listener close callback fires).
// The assertion is unchanged — the port must become bindable — this only lets
// the kernel finish handing it back under parallel full-suite load.
async function waitFor(predicate, timeoutMs = 2000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await tick(intervalMs)
  }
}

function makePool({ targetPort = 0, forwardIn = null } = {}) {
  const client = new EventEmitter()
  const calls = { forwardOut: 0, forwardIn: 0 }
  return {
    client,
    calls,
    resolve: {
      client: async () => client,
      forwardOut: async () => {
        calls.forwardOut += 1
        return net.connect({ host: '127.0.0.1', port: targetPort })
      },
      forwardIn: async (...args) => {
        calls.forwardIn += 1
        if (forwardIn) return forwardIn(...args)
        return { address: '127.0.0.1', port: 0, close: async () => {} }
      },
      exec: async () => ({ code: 0, stdout: '', stderr: '' })
    }
  }
}

function rule(id, patch = {}) {
  return {
    id,
    direction: 'local',
    localPort: 0,
    remoteHost: '127.0.0.1',
    remotePort: 0,
    label: id,
    autoStart: false,
    ...patch
  }
}

test('P.2-8 (-L): binds the requested loopback port, tunnels, and releases it on stop', async (t) => {
  const echo = await echoServer()
  const forwarded = makePool({ targetPort: echo.port })
  const manager = new ForwarderPool({ pool: forwarded.resolve })
  t.after(async () => {
    await manager.dispose()
    await closeServer(echo.server)
  })
  const port = await freeLoopbackPort()
  const host = { id: 'host-l', name: 'home130' }
  const row = rule('fw-1', { localPort: port, remotePort: echo.port })

  const started = await manager.start(host, row)
  assert.equal(started.state, 'listening')
  assert.equal(started.boundPort, port)
  assert.equal(manager.isRunning('host-l', 'fw-1'), true)
  assert.equal(await roundtrip(started.boundPort, 'ping-L'), 'ping-L')
  // list() merges the persisted rule with the runtime row.
  assert.equal(manager.list({ ...host, forwards: [row] })[0].state, 'listening')

  const stopped = await manager.stop(host, row)
  assert.equal(stopped.state, 'stopped')
  assert.equal(manager.isRunning('host-l', 'fw-1'), false)
  assert.equal(await canBindPort(port), true, 'the local port must be released')

  // localPort 0 asks for an automatic port inside 39400-39800 (spec F.2).
  const auto = await manager.start(host, rule('fw-auto', { localPort: 0, remotePort: echo.port }))
  assert.equal(auto.state, 'listening')
  assert.ok(auto.boundPort >= LOCAL_PORT_RANGE[0] && auto.boundPort <= LOCAL_PORT_RANGE[1])
  assert.equal(await roundtrip(auto.boundPort, 'auto'), 'auto')
  await manager.stop(host, rule('fw-auto'))
})

test('P.2-8 (-L): a busy requested port shifts inside 39400-39800 instead of failing', async (t) => {
  const echo = await echoServer()
  const forwarded = makePool({ targetPort: echo.port })
  const manager = new ForwarderPool({ pool: forwarded.resolve })
  const { server: occupier, port: busyPort } = await occupyRangePort()
  t.after(async () => {
    await manager.dispose()
    await closeServer(occupier)
    await closeServer(echo.server)
  })
  const host = { id: 'host-shift', name: 'home130' }
  const row = rule('fw-shift', { localPort: busyPort, remotePort: echo.port })
  const started = await manager.start(host, row)
  assert.equal(started.state, 'listening')
  assert.notEqual(started.boundPort, busyPort)
  assert.ok(started.boundPort >= LOCAL_PORT_RANGE[0] && started.boundPort <= LOCAL_PORT_RANGE[1])
  assert.equal(started.error, '')
  assert.equal(await roundtrip(started.boundPort, 'shifted'), 'shifted')
  await manager.stop(host, row)
})

test('P.2-8 (-R): asks the remote side to listen and pipes an incoming channel to the local service', async (t) => {
  const local = await echoServer()
  let handleClosed = false
  let captured = null
  let inbound = null
  const forwardIn = async (host, address, port, options) => {
    captured = options.onConnection
    inbound = net.createServer((socket) => captured(socket, { destPort: port }))
    await new Promise((resolve) => inbound.listen(0, '127.0.0.1', resolve))
    return {
      address: '127.0.0.1',
      port,
      close: async () => {
        handleClosed = true
        await closeServer(inbound)
      }
    }
  }
  const forwarded = makePool({ forwardIn })
  const manager = new ForwarderPool({ pool: forwarded.resolve })
  t.after(async () => {
    await manager.dispose()
    await closeServer(local.server)
    if (inbound) await closeServer(inbound)
  })
  const host = { id: 'host-r', name: 'home130' }
  const row = rule('fw-R', { direction: 'remote', localPort: local.port, remotePort: 2222 })
  const started = await manager.start(host, row)
  assert.equal(started.state, 'listening')
  assert.equal(started.boundPort, 2222)
  assert.equal(forwarded.calls.forwardIn, 1)

  // Simulate sshd delivering one forwarded-tcpip channel: the manager connects
  // it to 127.0.0.1:<localPort> and pipes both directions.
  const remoteListener = inbound
  const channel = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: remoteListener.address().port })
    socket.on('error', reject)
    socket.on('connect', () => resolve(socket))
  })
  channel.write('ping-R')
  const received = await new Promise((resolve, reject) => {
    channel.setTimeout(4000, () => reject(new Error('no answer through the reverse tunnel')))
    channel.on('data', (chunk) => resolve(chunk.toString('utf8')))
  })
  assert.equal(received, 'ping-R')
  channel.destroy()

  const stopped = await manager.stop(host, row)
  assert.equal(stopped.state, 'stopped')
  assert.equal(handleClosed, true, 'the remote listener handle must be closed on stop')
})

test('P.2-8: a refused remote listener keeps the transport error code and leaves an error row', async (t) => {
  const forwardIn = async () => {
    const error = new Error('远端端口被占用')
    error.code = 'forward-remote-denied'
    throw error
  }
  const manager = new ForwarderPool({ pool: makePool({ forwardIn }).resolve })
  t.after(() => manager.dispose())
  const host = { id: 'host-denied', name: 'home130' }
  const row = rule('fw-denied', { direction: 'remote', localPort: 3000, remotePort: 2223 })
  await assert.rejects(() => manager.start(host, row), (error) => error.code === 'forward-remote-denied')
  const described = manager.list({ ...host, forwards: [row] })[0]
  assert.equal(described.state, 'error')
  assert.equal(described.errorCode, 'forward-remote-denied')
  assert.match(described.error, /占用/u)
})

test('P.2-8: a dropped SSH connection marks running rules as error and frees the local port', async (t) => {
  const echo = await echoServer()
  const forwarded = makePool({ targetPort: echo.port })
  const manager = new ForwarderPool({ pool: forwarded.resolve })
  t.after(async () => {
    await manager.dispose()
    await closeServer(echo.server)
  })
  const host = { id: 'host-drop', name: 'home130' }
  const auto = rule('fw-auto', { localPort: 0, remotePort: echo.port, autoStart: true })
  const manual = rule('fw-manual', { localPort: 0, remotePort: echo.port })
  const started = await manager.start(host, auto)
  assert.equal(started.state, 'listening')
  const bound = started.boundPort

  forwarded.client.emit('close')
  for (let i = 0; i < 50; i += 1) {
    if (manager.list({ ...host, forwards: [auto] })[0].state === 'error') break
    await tick(10)
  }
  const row = manager.list({ ...host, forwards: [auto] })[0]
  assert.equal(row.state, 'error')
  assert.equal(row.errorCode, 'terminal-offline')
  assert.equal(row.error, DISCONNECTED_MESSAGE)
  assert.equal(await waitFor(() => canBindPort(bound)), true, 'a dropped transport must release the listener')

  // Reconnect path: only autoStart rules restart, as the caller does after a
  // successful reconnect (spec F.5).
  const rows = await manager.startAll({ ...host, forwards: [auto, manual] }, { autoOnly: true })
  assert.equal(rows.length, 1, 'autoOnly must skip rules without autoStart')
  assert.equal(rows.find((entry) => entry.id === 'fw-auto').state, 'listening')
  assert.equal(manager.describe(host, manual).state, 'stopped')
  await manager.stopAll(host, [auto, manual])
})

test('P.2-8: discovery scans both sides with a 5s cache and parses ss/netstat', async () => {
  let scans = 0
  const manager = new ForwarderPool({
    pool: makePool().resolve,
    localScan: async () => {
      scans += 1
      return [
        { port: 39400, address: '127.0.0.1' },
        { port: 22, address: '0.0.0.0' },
        { port: 39400, address: '127.0.0.1' },
        { port: 8080, address: '0.0.0.0' }
      ]
    }
  })
  const host = { id: 'host-discover', name: 'home130' }
  const hostWithPorts = { ...host, os: 'Linux', info: { os: 'Linux' } }
  const first = await manager.discover(hostWithPorts, { direction: 'local' })
  assert.deepEqual(first.local.map((row) => row.port).sort((a, b) => a - b), [22, 8080, 39400])
  assert.equal(scans, 1)
  await manager.discover(hostWithPorts, { direction: 'local' })
  assert.equal(scans, 1, 'second call inside the TTL must use the cache')
  await manager.discover(hostWithPorts, { direction: 'local', fresh: true })
  assert.equal(scans, 2)
  await manager.dispose()

  const ss = parseSsListen('LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\nLISTEN 0 128 127.0.0.1:39400 0.0.0.0:*\n')
  assert.deepEqual(ss.map((row) => row.port).sort((a, b) => a - b), [22, 39400])
  assert.deepEqual(ss.map((row) => row.address).sort(), ['0.0.0.0', '127.0.0.1'])
  const netstat = [
    '  TCP    0.0.0.0:22             0.0.0.0:0              LISTENING',
    '  TCP    127.0.0.1:39400        0.0.0.0:0              LISTENING',
    '  TCP    127.0.0.1:50000        127.0.0.1:22           ESTABLISHED'
  ].join('\n')
  assert.deepEqual(parseNetstatListen(netstat).map((row) => row.port).sort((a, b) => a - b), [22, 39400])
})