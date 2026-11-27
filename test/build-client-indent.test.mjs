// `node --test test/build-client-indent.test.mjs`
//
// scripts/build-client.mjs trims the leading indentation of code lines in
// lib/client/*.js (bundle budget: ~164 KiB of the 1.2 MiB cap). The transform is
// safe only because every part is first scanned for a literal that spans lines:
// a template holding CSS/HTML/text, or a line-continued string, keeps its bytes
// and that whole part is skipped. These fixtures pin the scanner's decisions and
// the transform's self-checks without rebuilding the real bundle.
import assert from 'node:assert/strict'
import test from 'node:test'
import { stripCodeIndent, stripWholeLineComments } from '../scripts/build-client.mjs'

test('strips leading spaces and tabs from ordinary code lines', () => {
  const part = ['    function add(a, b) {', '\t  return a + b', '    }', '    const list = [1, 2]'].join('\n')
  const result = stripCodeIndent(part, 'fixture-code.js')

  assert.equal(
    result.text,
    ['function add(a, b) {', 'return a + b', '}', 'const list = [1, 2]'].join('\n')
  )
  assert.equal(result.strippedLines, 4)
  assert.equal(result.strippedBytes, 4 + 3 + 4 + 4)
  assert.equal(result.skipped, null)
})

test('keeps whitespace that lives inside a single-line string', () => {
  const part = [
    "    const label = '  two spaces kept  '",
    '    const parts = [',
    "      '    keep this indent',",
    '    ]',
    '    const empty = "   "'
  ].join('\n')
  const result = stripCodeIndent(part, 'fixture-string.js')

  assert.equal(
    result.text,
    [
      "const label = '  two spaces kept  '",
      'const parts = [',
      "'    keep this indent',",
      ']',
      'const empty = "   "'
    ].join('\n')
  )
  assert.equal(result.skipped, null)
})

test('leaves a part with a multi-line template literal byte-for-byte intact', () => {
  const block = [
    '    const css = `',
    '      .sshR-panel {',
    '        color: var(--dsw-alias-text);',
    '      }',
    '    `',
    '    const after = 1'
  ].join('\n')
  const blockResult = stripCodeIndent(block, 'fixture-template.js')
  assert.equal(blockResult.text, block)
  assert.equal(blockResult.strippedBytes, 0)
  assert.equal(blockResult.strippedLines, 0)
  assert.match(blockResult.skipped, /multi-line template literal/u)

  const inline = ['    const html = `<div>', '      <span>hi</span>', '    </div>`'].join('\n')
  const inlineResult = stripCodeIndent(inline, 'fixture-inline-template.js')
  assert.equal(inlineResult.text, inline)
  assert.match(inlineResult.skipped, /multi-line template literal/u)
})

test('strips lines whose single-line template carries substitutions', () => {
  const part = [
    '    const id = `node-${index}`',
    '    const total = `${count} item${count === 1 ? "" : "s"}`',
    '    const nested = `${`inner-${n}`}`'
  ].join('\n')
  const result = stripCodeIndent(part, 'fixture-interpolation.js')

  assert.equal(result.text, part.split('\n').map((line) => line.replace(/^[ \t]+/u, '')).join('\n'))
  assert.equal(result.strippedLines, 3)
  assert.equal(result.skipped, null)
})

test('does not let regex literals confuse the scanner or the comment stripper', () => {
  const part = [
    '    const quoted = /["\']/u',
    '    const slashes = /[//]/u',
    '    const divided = total / 2',
    '    const path = /a\\/b/u',
    '    const after = 1'
  ].join('\n')
  const result = stripCodeIndent(part, 'fixture-regex.js')

  // Quotes and `//` inside the regexes are literal text, and the division on the
  // `divided` line must not be mistaken for a regex (which would swallow code).
  assert.equal(result.text, part.split('\n').map((line) => line.replace(/^[ \t]+/u, '')).join('\n'))
  assert.equal(result.skipped, null)
  assert.equal(result.strippedLines, 5)

  const withComment = ['    const slashes = /[//]/u', '    // a real comment', '    const after = 1'].join('\n')
  assert.equal(
    stripWholeLineComments(withComment, 'fixture-regex-comment.js'),
    ['    const slashes = /[//]/u', '    const after = 1'].join('\n')
  )
})

test('keeps a part intact when the scanner gives up', () => {
  const continued = String.raw`    const text = 'line one\
      line two'
    const after = 1`
  const continuedResult = stripCodeIndent(continued, 'fixture-continued.js')
  assert.equal(continuedResult.text, continued)
  assert.equal(continuedResult.strippedLines, 0)
  assert.match(continuedResult.skipped, /line-continued string literal/u)

  const truncated = ['    const css = `', '      .x {', '    '].join('\n')
  const truncatedResult = stripCodeIndent(truncated, 'fixture-truncated.js')
  assert.equal(truncatedResult.text, truncated)
  assert.match(truncatedResult.skipped, /template/u)
})

test('is idempotent: stripping already stripped source changes nothing', () => {
  const part = [
    '    // fixture comment',
    "    const label = '  keep  '",
    '    const id = `node-${index}`',
    '    if (ready) {',
    '      go(id)',
    '    }'
  ].join('\n')
  const first = stripCodeIndent(part, 'fixture-idempotent.js')
  assert.ok(first.strippedBytes > 0)

  const second = stripCodeIndent(first.text, 'fixture-idempotent.js')
  assert.equal(second.text, first.text)
  assert.equal(second.strippedBytes, 0)
  assert.equal(second.strippedLines, 0)
})

test('strips indentation inside multi-line block comments too', () => {
  const part = ['    /**', "     * don't lose the apostrophe", '     */', '    const x = 1'].join('\n')
  const result = stripCodeIndent(part, 'fixture-block-comment.js')

  assert.equal(result.text, ['/**', "* don't lose the apostrophe", '*/', 'const x = 1'].join('\n'))
  assert.equal(result.skipped, null)
})