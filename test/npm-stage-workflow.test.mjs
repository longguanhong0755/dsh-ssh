// Offline tests execute the workflow validation snippets with mocked git/pkg.
// They never invoke npm, checkout, a network endpoint, or a real git command.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8')
const diagnostics = workflow.split('\n  diagnostics:')[1].split('\n  stage:')[0]
const stage = workflow.split('\n  stage:')[1].split('\n  publish:')[0]
const publish = workflow.split('\n  publish:')[1]
const APPROVED_SHA = '9f207f7f7877d6777d67dd5608718a3f599fbfeb'
const OTHER_SHA = 'a'.repeat(40)

function snippet(name) {
  const step = stage.split(`      - name: ${name}\n`)[1].split('\n      - ')[0]
  const match = /node -e '\n([\s\S]*?)\n          '/u.exec(step)
  assert.ok(match, `missing executable validation ${name}`)
  return match[1]
}
const inputScript = snippet('validate next release tag input')
const candidateScript = snippet('validate immutable tagged candidate')

function validateInput(tag) {
  const lines = []
  runInNewContext(inputScript, { process: { env: { RELEASE_TAG: tag } }, console: { log: line => lines.push(line) } })
  return lines
}

function validateCandidate({ tag = 'v0.6.0-next.6', commit = APPROVED_SHA, head = commit, ancestor = true, name = '@looooong/dsh-ssh', version = tag.slice(1) } = {}) {
  const calls = []
  const lines = []
  runInNewContext(candidateScript, {
    process: { env: { RELEASE_TAG: tag } },
    console: { log: line => lines.push(line) },
    require(spec) {
      if (spec === './package.json') return { name, version }
      assert.equal(spec, 'node:child_process')
      return {
        execFileSync(file, args, opts) {
          calls.push({ file, args: Array.from(args), opts })
          assert.equal(file, 'git')
          if (args[0] === 'rev-parse' && args[2] === 'HEAD') return head + '\n'
          if (args[0] === 'rev-parse') return commit + '\n'
          assert.deepEqual(Array.from(args), ['merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main'])
          if (!ancestor) throw new Error('candidate is not an ancestor of remote main')
          return ''
        }
      }
    }
  })
  return { calls, lines }
}

function predicate(job) {
  const expression = /^    if: (.+)$/mu.exec(job)[1]
  return context => runInNewContext(expression.replaceAll('startsWith(', 'startsWith('), {
    ...context,
    startsWith: (value, prefix) => value.startsWith(prefix)
  })
}

const stageAllowed = predicate(stage)
const diagnosticsAllowed = predicate(diagnostics)
const publishAllowed = predicate(publish)

for (const event of ['push', 'workflow_dispatch', 'pull_request', 'schedule']) {
  for (const ref of ['refs/heads/main', 'refs/heads/other', 'refs/tags/v0.6.0-next.6']) {
    for (const mode of ['diagnostics', 'stage', 'unknown']) {
      test(`job isolation ${event} ${ref} ${mode}`, () => {
        const context = { github: { event_name: event, ref }, inputs: { mode } }
        assert.equal(stageAllowed(context), event === 'workflow_dispatch' && mode === 'stage' && ref === 'refs/heads/main')
        assert.equal(diagnosticsAllowed(context), (event === 'workflow_dispatch' && mode === 'diagnostics') || (event === 'push' && ref === 'refs/heads/main'))
        assert.equal(publishAllowed(context), event === 'push' && ref.startsWith('refs/tags/v'))
        if (stageAllowed(context)) {
          assert.equal(diagnosticsAllowed(context), false)
          assert.equal(publishAllowed(context), false)
        }
      })
    }
  }
}

test('manual input defaults to diagnostics and the unchanged next.6 tag', () => {
  const inputs = workflow.split('  workflow_dispatch:')[1].split('\npermissions:')[0]
  assert.match(inputs, /mode:\s*\n\s*description:[^\n]+\n\s*type: choice\s*\n\s*required: true\s*\n\s*default: diagnostics\s*\n\s*options: \[diagnostics, stage\]/u)
  assert.match(inputs, /release_tag:[\s\S]*type: string[\s\S]*default: v0\.6\.0-next\.6/u)
  assert.doesNotMatch(inputs, /token|secret|password|otp/iu)
})

for (const tag of ['v0.6.0-next.6', 'v0.6.0-next', 'v1.2.3-next.0', 'v10.20.30-next.alpha-1.2']) {
  test(`accept strict next prerelease ${tag}`, () => {
    assert.equal(validateInput(tag).length, 1)
  })
}

for (const tag of [
  '', 'main', 'refs/heads/main', 'refs/tags/v0.6.0-next.6', '0.6.0-next.6',
  'v0.6.0', 'v0.6.0-1', 'v0.6.0-rc.1', 'v0.6.0-latest.1', 'v0.6.0-next2.1',
  'v00.6.0-next.6', 'v0.06.0-next.6', 'v0.6.00-next.6', 'v0.6.0-next.06',
  'v0.6.0-next..6', 'v0.6.0-next.6+build', 'v0.6.0-next.6^{}', 'v0.6.0-next.6/branch',
  'v0.6.0-next.6\n', 'v0.6.0-next.6\r', 'v0.6.0-next.6\r\n', 'v0.6.0-next.6\u0000',
  'v0.6.0-next.6;echo injected', 'v0.6.0-next.6$(echo injected)',
  'v0.6.0-next.6"', "v0.6.0-next.6'", 'v0.6.0-next.' + 'x'.repeat(130)
]) {
  test(`reject branch/stable/invalid/injected release tag ${JSON.stringify(tag).slice(0, 65)}`, () => {
    assert.throws(() => validateInput(tag), /release_tag must be a strict/u)
  })
}

test('checkout runs only after input validation and uses explicit refs/tags without credentials', () => {
  assert.ok(stage.indexOf('validate next release tag input') < stage.indexOf('uses: actions/checkout'))
  assert.match(stage, /ref: refs\/tags\/\$\{\{ inputs\.release_tag \}\}/u)
  assert.match(stage, /fetch-depth: 0/u)
  assert.match(stage, /persist-credentials: false/u)
  for (const code of [inputScript, candidateScript]) assert.doesNotMatch(code, /\$\{\{ inputs\./u)
  assert.equal((stage.match(/RELEASE_TAG: \$\{\{ inputs\.release_tag \}\}/gu) || []).length, 2)
})

test('next.6 candidate resolves approved tag commit and verifies remote main ancestry', () => {
  const candidate = validateCandidate()
  assert.deepEqual(candidate.calls.map(call => call.args), [
    ['rev-parse', '--verify', 'refs/tags/v0.6.0-next.6^{commit}'],
    ['rev-parse', '--verify', 'HEAD'],
    ['merge-base', '--is-ancestor', APPROVED_SHA, 'refs/remotes/origin/main']
  ])
  assert.match(candidate.lines.join('\n'), /@looooong\/dsh-ssh@0\.6\.0-next\.6/u)
  assert.throws(() => validateCandidate({ commit: OTHER_SHA }), /approved immutable candidate/u)
})

test('other strict next versions do not inherit next.6 hardlock', () => {
  validateInput('v0.6.0-next.7')
  assert.equal(validateCandidate({ tag: 'v0.6.0-next.7', commit: OTHER_SHA }).calls.length, 3)
})

test('candidate rejects wrong checkout commit, nonancestor, package name or version', () => {
  assert.throws(() => validateCandidate({ head: OTHER_SHA }), /checkout HEAD/u)
  assert.throws(() => validateCandidate({ commit: 'not-a-commit' }), /checkout HEAD/u)
  assert.throws(() => validateCandidate({ ancestor: false }), /not an ancestor/u)
  assert.throws(() => validateCandidate({ name: '@other/package' }), /package name\/version/u)
  assert.throws(() => validateCandidate({ version: '0.6.0-next.7' }), /package name\/version/u)
})

test('stage upload stays explicit next and follows validation/ci/verify/pack gates', () => {
  const ordered = [
    'validate immutable tagged candidate',
    'npm install --global npm@latest',
    'npm ci',
    'npm run verify',
    'npm run pack:check',
    'npm stage publish --access public --tag next'
  ]
  let last = -1
  for (const item of ordered) {
    const index = stage.indexOf(item)
    assert.ok(index > last, `${item} must follow the previous gate`)
    last = index
  }
  assert.match(stage, /node-version: 24/u)
  assert.match(stage, /runs-on: ubuntu-latest/u)
  assert.match(stage, /id-token: write/u)
  assert.doesNotMatch(stage, /registry-url|npm publish|--dry-run|--otp|npm logout|continue-on-error|upload-artifact|npm version/u)
  assert.equal((stage.match(/run: npm stage publish/gu) || []).length, 1)
  assert.match(publish, /npm publish --access public --tag "\$DIST_TAG"/u)
})
