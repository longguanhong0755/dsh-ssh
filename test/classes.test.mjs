import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditClasses, stylePartNames } from '../scripts/classes.mjs'

async function fixture(style, parts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-classes-'))
  if (style !== null) await writeFile(join(dir, '30-styles.js'), style, 'utf8')
  for (const [name, source] of Object.entries(parts)) await writeFile(join(dir, name), source, 'utf8')
  return dir
}

test('the stylesheet covers every class the client builds', () => {
  const { used, missing } = auditClasses()
  assert.ok(used.size > 200, `only ${used.size} classes found — did the parts move?`)
  assert.deepEqual(missing, [], `no rule for: ${missing.join(', ')}`)
})

test('a class renamed on one side is reported', async () => {
  const dir = await fixture('.rem-card{padding:0}', {
    '60-part.js': "h('div', { className: 'rem-card rem-card-wide' })"
  })
  const { missing } = auditClasses(dir)
  assert.deepEqual(missing, ['rem-card-wide'])
})

test('template prefixes and non-plugin classes are ignored', async () => {
  const dir = await fixture('.rem-badge{color:red}', {
    '60-part.js': "h('span', { className: `rem-badge rem-badge-${tone} ds-button` })"
  })
  const { missing } = auditClasses(dir)
  assert.deepEqual(missing, [])
})

test('supplemental NN-styles-*.js parts contribute rules too', async () => {
  const dir = await fixture('.rem-card{padding:0}', {
    '32-styles-extra.js': '.rem-badge{padding:0}\n.sshR-tag{color:red}',
    '60-part.js': "h('div', { className: 'rem-card rem-badge sshR-tag' })"
  })
  assert.deepEqual(stylePartNames(dir), ['30-styles.js', '32-styles-extra.js'])
  const { used, missing } = auditClasses(dir)
  assert.deepEqual(missing, [])
  assert.deepEqual([...used.keys()].sort(), ['rem-badge', 'rem-card', 'sshR-tag'])
})

test('the vendored xterm stylesheet is not part of the plugin class contract', async () => {
  const dir = await fixture('.rem-card{padding:0}', {
    '31-styles-vendor.js': '// @vendor-css: @xterm/xterm css/xterm.css\n.xterm-ghost{}\n.rem-ghost{}',
    '60-part.js': "h('div', { className: 'rem-card rem-ghost' })"
  })
  assert.ok(stylePartNames(dir).includes('31-styles-vendor.js'))
  const { used, missing } = auditClasses(dir)
  // rem-ghost is only "styled" by the vendored sheet, so it must still be reported.
  assert.deepEqual(missing, ['rem-ghost'])
  assert.ok(used.has('rem-card'))
})

test('the vendored xterm UMD part has no plugin markup to audit', async () => {
  const dir = await fixture('.rem-card{padding:0}', {
    '05-vendor-xterm.js': "const vendored = 'not part markup' // className: 'rem-from-vendor'",
    '60-part.js': "h('div', { className: 'rem-card' })"
  })
  const { missing } = auditClasses(dir)
  assert.deepEqual(missing, [])
})