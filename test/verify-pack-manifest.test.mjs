import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePackManifest } from '../scripts/verify-pack-manifest.mjs'

const expectedName = '@looooong/dsh-ssh'
const files = [{ path: 'package.json' }, { path: 'lib/index.js' }]

// npm 11's `npm pack --dry-run --json` output is an array with one manifest.
test('parsePackManifest accepts the npm 11 one-item array format', () => {
  const manifest = { name: expectedName, version: '0.6.0-next.2', files }
  assert.deepEqual(parsePackManifest(JSON.stringify([manifest]), expectedName), manifest)
})

// npm 12 emits a package-name-keyed object instead of the historical array.
test('parsePackManifest accepts the npm 12 package-name-keyed object format', () => {
  const manifest = { version: '0.6.0-next.2', files }
  const parsed = parsePackManifest(JSON.stringify({ [expectedName]: manifest }), expectedName)
  assert.equal(parsed.name, expectedName)
  assert.equal(parsed.version, manifest.version)
  assert.deepEqual(parsed.files, files)
})

test('parsePackManifest rejects ambiguous or invalid npm pack output', () => {
  assert.throws(() => parsePackManifest('[]', expectedName), /exactly one package manifest/u)
  assert.throws(() => parsePackManifest(JSON.stringify({ other: { files } }), expectedName), /package name/u)
  assert.throws(() => parsePackManifest(JSON.stringify([{ name: expectedName }]), expectedName), /files array/u)
  assert.throws(() => parsePackManifest('{ invalid', expectedName), /invalid JSON/u)
})
