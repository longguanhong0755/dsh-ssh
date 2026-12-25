import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareRemoteCredentials } from '../lib/credentials.js'
import { RemoteManager } from '../lib/remote.js'

const LOCAL_DOCUMENT = [
  'version: "1"',
  'refs:',
  '  DEEPSEEK_API_KEY: sk-local',
  'records:',
  '  client-connection/browser-session:',
  '    kind: grant',
  '    payload:',
  '      version: "1"',
  '      secret: abc',
  '  model/default:',
  '    kind: api-key',
  '    key: sk-record',
  ''
].join('\n')

const ACCOUNT_DOCUMENT = [
  'version: "1"',
  'refs:',
  '  DEEPSEEK_API_KEY: sk-local',
  'records:',
  '  client-connection/browser-session:',
  '    kind: grant',
  '    payload:',
  '      version: "1"',
  '      secret: abc',
  '  client-remote-connection/browser-session:',
  '    kind: grant',
  '    payload:',
  '      version: "1"',
  '      secret: def',
  '  deepseek-account-platform/default:',
  '    kind: grant',
  '    payload:',
  '      token: account-token',
  '      issuer: https://example.invalid',
  '      version: "1"',
  '  deepseek-account-platform/device:',
  '    kind: grant',
  '    payload:',
  '      id: device-id',
  '  model/default:',
  '    kind: api-key',
  '    key: sk-record',
  ''
].join('\n')

test('quotes around the document version are removed', () => {
  const { text } = prepareRemoteCredentials('version: "1"\nrefs:\n  A: b\n')
  assert.ok(text.startsWith('version: 1\n'))
})

test('local browser-session grant records are dropped', () => {
  const { text, droppedRecords } = prepareRemoteCredentials(LOCAL_DOCUMENT)
  assert.equal(droppedRecords, 1)
  assert.match(text, /kind: api-key/u)
  assert.doesNotMatch(text, /browser-session/u)
  assert.doesNotMatch(text, /kind: grant/u)
})

test('DeepSeek account grants survive while local browser-session grants are dropped', () => {
  const { text, droppedRecords } = prepareRemoteCredentials(ACCOUNT_DOCUMENT)
  assert.equal(droppedRecords, 2)
  assert.match(text, /^version: 1$/mu)
  assert.match(text, /^refs:\n {2}DEEPSEEK_API_KEY: sk-local$/mu)
  assert.match(
    text,
    /^ {2}deepseek-account-platform\/default:\n {4}kind: grant\n {4}payload:\n {6}token: account-token\n {6}issuer: https:\/\/example\.invalid\n {6}version: "1"$/mu
  )
  assert.match(
    text,
    /^ {2}deepseek-account-platform\/device:\n {4}kind: grant\n {4}payload:\n {6}id: device-id$/mu
  )
  assert.match(text, /^ {2}model\/default:\n {4}kind: api-key\n {4}key: sk-record$/mu)
  assert.doesNotMatch(text, /browser-session/u)
  assert.doesNotMatch(text, /client-remote-connection/u)
})

test('a document with only DeepSeek account grants keeps the records section unchanged', () => {
  const source = [
    'version: 1',
    'records:',
    '  deepseek-account-platform/default:',
    '    kind: grant',
    '    payload:',
    '      token: account-token',
    '  deepseek-account-platform/device:',
    '    kind: grant',
    '    payload:',
    '      id: device-id',
    ''
  ].join('\n')
  const { text, droppedRecords } = prepareRemoteCredentials(source)
  assert.equal(droppedRecords, 0)
  assert.equal(text, source)
  assert.match(text, /^records:$/mu)
  assert.match(text, /^ {2}deepseek-account-platform\/default:$/mu)
  assert.match(text, /^ {2}deepseek-account-platform\/device:$/mu)
})

test('account grant filtering needs both the account prefix and kind grant', () => {
  const source = [
    'version: 1',
    'records:',
    '  deepseek-account-platform/default:',
    '    kind: session',
    '    payload:',
    '      id: dropped-wrong-kind',
    '  other/account:',
    '    kind: grant',
    '    payload:',
    '      id: dropped-wrong-prefix',
    '  deepseek-account-platform/device:',
    '    kind: grant',
    '    payload:',
    '      id: kept-device',
    ''
  ].join('\n')
  const { text, droppedRecords } = prepareRemoteCredentials(source)
  assert.equal(droppedRecords, 2)
  assert.match(text, /^ {2}deepseek-account-platform\/device:$/mu)
  assert.doesNotMatch(text, /deepseek-account-platform\/default/u)
  assert.doesNotMatch(text, /other\/account/u)
  assert.doesNotMatch(text, /dropped-wrong-kind/u)
  assert.doesNotMatch(text, /dropped-wrong-prefix/u)
})

test('refs and api-key records survive unchanged', () => {
  const { text } = prepareRemoteCredentials(LOCAL_DOCUMENT)
  assert.match(text, /refs:\n {2}DEEPSEEK_API_KEY: sk-local/u)
  assert.match(text, / {2}model\/default:\n {4}kind: api-key\n {4}key: sk-record/u)
})

test('a document with only unsupported records loses the empty section', () => {
  const { text, droppedRecords } = prepareRemoteCredentials([
    'version: "1"',
    'refs:',
    '  A: b',
    'records:',
    '  client-connection/browser-session:',
    '    kind: grant',
    ''
  ].join('\n'))
  assert.equal(droppedRecords, 1)
  assert.doesNotMatch(text, /^records:/mu)
})

test('a document the remote build already accepts is left alone', () => {
  const source = 'version: 1\nrefs:\n  A: b\nrecords:\n  default:\n    kind: api-key\n    key: k\n'
  const prepared = prepareRemoteCredentials(source)
  assert.equal(prepared.text, source)
  assert.equal(prepared.droppedRecords, 0)
})

test('an empty document stays empty', () => {
  assert.deepEqual(prepareRemoteCredentials(''), { text: '', droppedRecords: 0 })
  assert.deepEqual(prepareRemoteCredentials(undefined), { text: '', droppedRecords: 0 })
})

test('syncCredentials uploads the prepared account document to the remote home', async () => {
  const localHome = await mkdtemp(join(tmpdir(), 'dsh-ssh-cred-test-'))
  const uploads = []
  const commands = []
  try {
    await writeFile(join(localHome, '.credentials.yaml'), ACCOUNT_DOCUMENT, 'utf8')
    const pool = {
      async upload(_host, local, remote) {
        uploads.push({ local, remote, text: await readFile(local, 'utf8') })
      },
      async run(_host, command) {
        commands.push(command)
        return { stdout: '', stderr: '', code: 0 }
      }
    }
    const manager = new RemoteManager({ dshHome: localHome, pool, store: { settings: {} }, log: () => {} })
    manager.ensureRemoteDir = async () => {}
    const result = await manager.syncCredentials({ id: 'h1' }, '/remote/home')
    assert.equal(result.synced, true)
    assert.equal(result.droppedRecords, 2)
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].remote, '/remote/home/.credentials.yaml')
    assert.match(uploads[0].text, /^version: 1$/mu)
    assert.match(uploads[0].text, /^ {2}deepseek-account-platform\/default:$/mu)
    assert.match(uploads[0].text, /^ {2}deepseek-account-platform\/device:$/mu)
    assert.doesNotMatch(uploads[0].text, /browser-session/u)
    assert.equal(commands.length, 1)
    assert.match(commands[0], /chmod 600/u)
  } finally {
    await rm(localHome, { recursive: true, force: true })
  }
})
