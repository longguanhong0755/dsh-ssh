import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { buildIndex, cases, checkEvidence, checkIdentity, checkJobs, checkRun } from '../scripts/candidate-check.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const candidate = { version: '0.7.0', commit: 'a'.repeat(40), sha256: hash('sample package') }
const evidence = 'b'.repeat(40)
const repository = 'fixture/test'
const start = Date.UTC(2026, 0, 1)
const hour = 3_600_000
const at = index => new Date(start + index * hour).toISOString()
const read = file => readFileSync(new URL(`../.github/workflows/${file}.yml`, import.meta.url), 'utf8')

function records(changeRow = () => {}, changeIndex = () => {}) {
  const files = new Map()
  const index = { ...candidate, records: [] }
  for (const [id, metrics] of Object.entries(cases)) {
    const row = { ...candidate, id, source: 'real-device', result: 'pass', startedAt: at(0), endedAt: at(8), metrics: { ...metrics } }
    if (id === 'soak') row.samples = Array.from({ length: 9 }, (_, i) => ({ at: at(i), rssBytes: 100 + i, events: 2 }))
    changeRow(row)
    const bytes = Buffer.from(JSON.stringify(row))
    const path = `${id}.json`
    index.records.push({ id, path, sha256: hash(bytes) })
    files.set(path, bytes)
  }
  changeIndex(index, files)
  files.set('index.json', Buffer.from(JSON.stringify(index)))
  return path => files.get(path)
}

test('full SHA, exact manifest and strict versions only', () => {
  const pkg = { name: '@looooong/dsh-ssh', version: candidate.version }
  for (const version of ['0.7.0', '0.7.0-next.0', '1.2.3-rc.2+test']) {
    assert.doesNotThrow(() => checkIdentity({ ...candidate, version }, { ...pkg, version }))
  }
  for (const version of ['0.07.0', '0.7.0-next.01', 'v0.7.0', '0.7.0\n', '0.7.0+', '0.7.0/branch', '--help']) {
    assert.throws(() => checkIdentity({ ...candidate, version }, { ...pkg, version }))
  }
  for (const commit of ['main', 'c'.repeat(12), '0'.repeat(40), 'a'.repeat(40) + '\n']) {
    assert.throws(() => checkIdentity({ ...candidate, commit }, pkg))
  }
  assert.throws(() => checkIdentity(candidate, { ...pkg, name: 'another' }))
  assert.throws(() => checkIdentity(candidate, { ...pkg, version: '0.7.1' }))
})

test('the two immutable inputs are the archive bytes and 13 exact, content-addressed device reports', () => {
  assert.deepEqual(Object.keys(cases), [...Array.from({ length: 12 }, (_, i) => `W.${i + 1}`), 'soak'])
  assert.doesNotThrow(() => checkEvidence(candidate, records(), start + hour * 9, start))
  assert.throws(() => checkEvidence({ ...candidate, sha256: hash('changed package') }, records()))
  assert.throws(() => checkEvidence(candidate, records(), start))
  assert.throws(() => checkEvidence(candidate, records(), start + hour * 9, start + 1))
  for (const change of [
    i => i.records.pop(), i => { i.records[0] = i.records[1] }, i => { i.records[2].path = '../outside' },
    i => { i.commit = evidence }, i => { i.version = '0.6.0' }, i => { i.green = true },
    (i, files) => files.delete('W.10.json'), (i, files) => files.set('W.3.json', Buffer.from('{}'))
  ]) assert.throws(() => checkEvidence(candidate, records(undefined, change)))
})

test('the local indexer only hashes actual complete records, with the bytes Git will retain', () => {
  const readRow = records()
  assert.deepEqual(JSON.parse(buildIndex(candidate, readRow)), JSON.parse(readRow('index.json')))
  assert.throws(() => buildIndex(candidate, path => Buffer.concat([readRow(path), Buffer.from('\r\n')])), /LF line endings/u)
  assert.throws(() => buildIndex(candidate, records(row => { row.result = 'skip' })))
  assert.throws(() => buildIndex(candidate, () => Buffer.from('{"pass":true}')))
})

test('even rehashed skips, placeholders, foreign candidate records or invalid measurements must fail', () => {
  for (const id of Object.keys(cases)) {
    for (const change of [
      r => { r.result = 'skip' }, r => { r.source = 'sandbox' }, r => { r.metrics = {} },
      r => { r.commit = evidence }, r => { r.sha256 = hash('different') }, r => { r.version = '0.7.0-next.0' },
      r => { r.endedAt = r.startedAt }, r => { r.startedAt = '2026-02-30T00:00:00.000Z' }, r => { r.extra = 'private' }
    ]) assert.throws(() => checkEvidence(candidate, records(row => { if (row.id === id) change(row) })))
    for (const [key, minimum] of Object.entries(cases[id])) {
      assert.throws(() => checkEvidence(candidate, records(r => { if (r.id === id) r.metrics[key] = minimum ? minimum - 1 : 1 })))
    }
  }
})

test('reject short, idle, gapped, unordered, leaking and failed eight-hour soaks', () => {
  for (const change of [
    r => { r.endedAt = at(7) }, r => { r.endedAt = at(9) }, r => { r.samples[4].events = 0 },
    r => { r.samples[3].at = at(2) }, r => { r.samples[8].rssBytes = 111 }, r => { r.samples = [] },
    r => { r.samples[3].at = at(3.1) }, r => { r.metrics.fullReplays = 1 }, r => { r.metrics.duplicateSteps = 1 }
  ]) assert.throws(() => checkEvidence(candidate, records(r => { if (r.id === 'soak') change(r) })))
})

test('GitHub must report success on the main evidence commit for this workflow and candidate', () => {
  const run = { id: 4, run_attempt: 1, path: '.github/workflows/candidate.yml', event: 'workflow_dispatch',
    head_branch: 'main', head_sha: evidence, head_repository: { full_name: repository },
    display_title: `candidate ${candidate.commit} ${candidate.version} ${evidence}`, status: 'completed', conclusion: 'success' }
  const check = overrides => checkRun({ ...run, ...overrides }, { ...candidate, evidence }, repository)
  assert.doesNotThrow(() => check({}))
  assert.doesNotThrow(() => checkRun({ ...run, head_sha: candidate.commit,
    display_title: `candidate ${candidate.commit} ${candidate.version} prepare` }, candidate, repository))
  for (const override of [
    { run_attempt: 0 }, { id: '../' }, { head_branch: 'feature' }, { head_sha: candidate.commit }, { event: 'push' },
    { path: '.github/workflows/ci.yml' }, { head_repository: { full_name: 'foreign/test' } },
    { display_title: 'green' }, { conclusion: 'skipped' }, { status: 'in_progress' }, { conclusion: 'failure' }
  ]) assert.throws(() => check(override))
})

test('six successful jobs and their active gates must come from a complete attempt', () => {
  const workflow = read('candidate')
  const names = job => Array.from(workflow.split(`\n  ${job}:`)[1].split(/\n  \w+:/u)[0].matchAll(/^      - name: (.+)$/gmu), match => match[1])
  const jobs = ['ubuntu-latest node 22', 'ubuntu-latest node 24', 'windows-latest node 22', 'windows-latest node 24',
    'macos-latest node 22', 'package'].map(name => ({ name: `candidate ${name}`, status: 'completed', conclusion: 'success',
    steps: names(name === 'package' ? 'package' : 'verify').map(step => ({ name: step, conclusion: 'success' })) }))
  const check = list => checkJobs({ total_count: list.length, jobs: list })
  assert.doesNotThrow(() => check(jobs))
  assert.throws(() => check(jobs.slice(1)))
  assert.throws(() => check([...jobs.slice(0, 5), jobs[1]]))
  for (const job of jobs) {
    job.conclusion = 'skipped'
    assert.throws(() => check(jobs))
    job.conclusion = 'success'
    for (const step of job.steps) {
      step.conclusion = 'skipped'
      assert.throws(() => check(jobs))
      step.conclusion = 'success'
    }
  }
})

test('dispatch is read-only, macOS is included, staging and non-0.7.0 tags consume the accepted archive', () => {
  const workflow = read('candidate')
  assert.match(workflow, /on:\s+workflow_dispatch:/u)
  assert.doesNotMatch(workflow, /push:|pull_request:|schedule:|id-token:|: write|continue-on-error|npm (?:stage|publish)|\$\{\{ secrets\./u)
  assert.match(workflow, /os: \[ubuntu-latest, windows-latest\]\s+node: \[22, 24\]\s+include:\s+- os: macos-latest\s+node: 22/u)
  assert.match(workflow, /needs: verify/u)
  for (const command of ['npm ci', 'npm run verify', 'npm run e2e:fake', 'npm run sandbox:soak', 'npm run pack:check',
    'node scripts/candidate-check.mjs checkout', 'node scripts/candidate-check.mjs pack']) assert.ok(workflow.includes(`run: ${command}\n`))
  assert.match(workflow, /group: candidate-\$\{\{ github\.run_id \}\}/u)
  assert.match(workflow, /path: \$\{\{ runner\.temp \}\}\/candidate\.tgz/u)
  const publish = read('publish')
  // The maintainer explicitly approved v0.7.0 as the sole exception: that tag
  // publishes the checked-out source because the real-device evidence gate was
  // deliberately waived. Every other tag still has to consume the accepted archive.
  assert.match(publish, /if: github\.ref_name != 'v0\.7\.0'[\s\S]*candidate-check\.mjs release\s+- if: github\.ref_name != 'v0\.7\.0'\s+run: npm publish .*"\$RUNNER_TEMP\/accepted\/candidate\.tgz"/u)
  assert.match(publish, /if: github\.ref_name == 'v0\.7\.0'\s+run: npm publish --access public --tag "\$DIST_TAG"\s*$/mu)
  assert.equal((publish.match(/github\.ref_name == 'v0\.7\.0'/gu) || []).length, 1)
  assert.match(publish, /if: inputs.release_tag != 'v0\.6\.0-next\.6'[\s\S]*candidate-check\.mjs release[\s\S]*npm stage publish .*"\$PACKAGE"/u)
  assert.doesNotMatch(publish, /continue-on-error/u)
})
