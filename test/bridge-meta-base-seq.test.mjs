// Cross-generation meta high-water mark (Stage B1, P0).
//
// The v1 writer never updates meta.lastSeq, so rollSdkGeneration must count the
// previous generation's physical lines on the host and fold that into the new
// baseSeq. This keeps seq monotonic across restarts without a remote producer.

import test from 'node:test'
import assert from 'node:assert/strict'

import { sdkCoreMethods } from '../lib/bridge/sdk-core.js'
import { LegacyLineAdapter } from '../lib/bridge/legacy-adapter.js'

function createBridge({ meta = null, lineCount = 0, countError = null } = {}) {
  const commands = []
  const writes = []
  const bridge = {
    commands,
    writes,
    pool: {
      async exec(host, command) {
        commands.push(command)
        if (String(command).includes('meta.json')) {
          return { stdout: meta ? `${JSON.stringify(meta)}\n` : '', stderr: '', code: 0 }
        }
        if (String(command).includes('wc -l')) {
          if (countError) throw countError
          return { stdout: `${lineCount}\n`, stderr: '', code: 0 }
        }
        return { stdout: '', stderr: '', code: 0 }
      },
      async writeFile(host, path, content) {
        writes.push({ host, path, content })
        return true
      }
    },
    log: () => {},
    ...sdkCoreMethods
  }
  return bridge
}

function createState() {
  return {
    localSessionId: 'local-1',
    remoteSessionId: 'session-remote',
    host: 'host-1',
    workspace: { wsRoot: '/ws', id: 'workspace-1', dshVersion: '2.0.24' }
  }
}

test('meta: previous file lines advance baseSeq even when meta.lastSeq is stale', async () => {
  const bridge = createBridge({
    meta: {
      protocolVersion: 2,
      generation: 2,
      baseSeq: 10,
      lastSeq: 10,
      sessionId: 'session-remote',
      workspaceId: 'workspace-1',
      dshVersion: '2.0.24',
      createdAt: '2026-11-26T00:00:00.000Z'
    },
    lineCount: 3
  })
  const state = createState()
  const sdk = bridge.sdkPaths(state)

  const generation = await bridge.rollSdkGeneration(state, sdk)
  assert.equal(generation, 3)
  assert.equal(sdk.baseSeq, 13)
  assert.equal(sdk.lastSeq, 13)
  assert.match(sdk.outFile, /\/sdk\/out\.3\.jsonl$/u)

  const meta = JSON.parse(bridge.writes[0].content)
  assert.equal(meta.generation, 3)
  assert.equal(meta.baseSeq, 13)
  assert.equal(meta.lastSeq, 13)

  // The next physical line is seq 14, so the adapter continues monotonically.
  const adapter = new LegacyLineAdapter({ sessionId: 'session-remote', generation, baseSeq: sdk.baseSeq })
  const first = adapter.adaptDetailed({ type: 'event', payload: { value: 1 } })
  assert.equal(first.seq, 14)
  assert.equal(first.envelope.eventId, '3:14')

  // The count must read the previous generation, never the new empty one.
  const wc = bridge.commands.find((command) => command.includes('wc -l'))
  assert.match(wc, /out\.2\.jsonl/u)
  assert.doesNotMatch(wc, /out\.3\.jsonl/u)
})

test('meta: a previous file longer than meta.lastSeq wins the max', async () => {
  const bridge = createBridge({
    meta: {
      protocolVersion: 2,
      generation: 4,
      baseSeq: 10,
      lastSeq: 11,
      sessionId: 'session-remote',
      workspaceId: 'workspace-1',
      dshVersion: '2.0.24',
      createdAt: '2026-11-26T00:00:00.000Z'
    },
    lineCount: 5
  })
  const state = createState()
  const sdk = bridge.sdkPaths(state)

  await bridge.rollSdkGeneration(state, sdk)
  assert.equal(sdk.generation, 5)
  assert.equal(sdk.baseSeq, 15)
  assert.equal(sdk.lastSeq, 15)
})

test('meta: an unreadable line count falls back to meta without failing the roll', async () => {
  const bridge = createBridge({
    meta: {
      protocolVersion: 2,
      generation: 1,
      baseSeq: 4,
      lastSeq: 40,
      sessionId: 'session-remote',
      workspaceId: 'workspace-1',
      dshVersion: '2.0.24',
      createdAt: '2026-11-26T00:00:00.000Z'
    },
    countError: new Error('ssh offline')
  })
  const state = createState()
  const sdk = bridge.sdkPaths(state)

  await bridge.rollSdkGeneration(state, sdk)
  assert.equal(sdk.baseSeq, 40)
  assert.equal(sdk.lastSeq, 40)
})