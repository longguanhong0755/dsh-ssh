// Only sanitized numeric observations belong in docs/acceptance/<commit>.
// Reviewers must check their provenance against the private device logs.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePackManifest } from './verify-pack-manifest.mjs'

const NAME = '@looooong/dsh-ssh'
const SHA = /^[0-9a-f]{40}$/u
const DIGEST = /^[0-9a-f]{64}$/u
const core = '(?:0|[1-9][0-9]*)'
const part = `(?:${core}|[0-9]*[A-Za-z-][A-Za-z0-9-]*)`
const versionPattern = new RegExp(`^${core}\\.${core}\\.${core}(?:-${part}(?:\\.${part})*)?(?:\\+[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*)?$`, 'u')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const api = path => JSON.parse(execFileSync('gh', ['api', `repos/{owner}/{repo}/actions/${path}`], { maxBuffer: 8_000_000 }))

function requireThat(ok, message) {
  if (!ok) throw new Error(message)
}

function exact(row, keys, label) {
  requireThat(row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key)), `Invalid ${label} fields`)
}

function checkCommit(value) {
  requireThat(typeof value === 'string' && SHA.test(value) && !/^0+$/u.test(value), 'Expected full lowercase commit SHA')
}

export function checkIdentity({ version, commit }, pkg) {
  checkCommit(commit)
  requireThat(typeof version === 'string' && version.length <= 128 && versionPattern.test(version) &&
    pkg.name === NAME && pkg.version === version, 'Candidate package or exact version mismatch')
}

// A minimum count records observed events. A zero is an exact failure budget.
export const cases = {
  'W.1': { workspaces: 3, anchorFrames: 0, incorrectTitles: 0 },
  'W.2': { connectionsTested: 1, projectsCreated: 1, progressUpdates: 2, cancellations: 1 },
  'W.3': { toolCalls: 1, stoppedTurns: 1, followUps: 1, refreshes: 1, killRecoveries: 1, lostTurns: 0 },
  'W.4': { offlineSeconds: 30, recoveries: 1, recoveredResults: 1, duplicates: 0 },
  'W.5': { echoes: 1, resizes: 1, reconnects: 1, reopens: 1 },
  'W.6': { previews: 1, editsSaved: 1, conflicts: 1, emptyAnchorWrites: 0 },
  'W.7': { localOpened: 1, localClosed: 1, localRecovered: 1, remoteOpened: 1, remoteClosed: 1, remoteRecovered: 1 },
  'W.8': { settingsChanges: 1, configImports: 1, knownHostsChecked: 1, locales: 2 },
  'W.9': { keyboardCreates: 1, keyboardEdits: 1, keyboardDeletes: 1, escapeCloses: 1, focusEscapes: 0 },
  'W.10': { themes: 2, zoom80Checks: 1, zoom200Checks: 1, narrowChecks: 1, layoutErrors: 0 },
  'W.11': { hiddenSeconds: 600, cpuSamples: 2, authLogChecks: 1, refreshes: 1 },
  'W.12': { diagnosticReports: 1, leakedPaths: 0, stagedErrors: 1, actionableHints: 1 },
  soak: { nonAppendedMatches: 0, duplicateSteps: 0, openTurns: 0, openSteps: 0, fullReplays: 0 }
}

function checkTime(text) {
  const ms = Date.parse(text)
  requireThat(typeof text === 'string' && Number.isFinite(ms) && new Date(ms).toISOString() === text, 'Use ISO UTC timestamps with milliseconds')
  return ms
}

function checkSoak(samples, start, end) {
  requireThat(end - start >= 28_800_000 && Array.isArray(samples) && samples.length >= 9, 'Missing eight-hour device samples')
  let previous = start
  for (const sample of samples) {
    exact(sample, ['at', 'rssBytes', 'events'], 'soak sample')
    const at = checkTime(sample.at)
    requireThat((sample === samples[0] ? at === start : at > previous) && at - previous <= 3_600_000 &&
      Number.isSafeInteger(sample.rssBytes) && sample.rssBytes > 0 && Number.isSafeInteger(sample.events) && sample.events > 0,
    'Require active, ordered device samples at least hourly')
    previous = at
  }
  requireThat(previous === end && samples.at(-1).rssBytes / samples[0].rssBytes <= 1.1, 'Incomplete soak or memory growth above 10%')
}

function checkBound(row, candidate) {
  requireThat(row.commit === candidate.commit && row.version === candidate.version && row.sha256 === candidate.sha256,
    'Evidence does not match candidate commit, version and archive SHA-256')
}

export function checkEvidence(candidate, read, now = Date.now(), preparedAt = 0) {
  checkIdentity(candidate, { name: NAME, version: candidate.version })
  requireThat(typeof candidate.sha256 === 'string' && DIGEST.test(candidate.sha256), 'Invalid archive SHA-256')
  const index = JSON.parse(read('index.json'))
  const binding = ['version', 'commit', 'sha256']
  exact(index, [...binding, 'records'], 'index')
  checkBound(index, candidate)
  const missing = new Set(Object.keys(cases))
  requireThat(Array.isArray(index.records) && index.records.length === missing.size, 'Require twelve device reports and soak')
  for (const entry of index.records) {
    exact(entry, ['id', 'path', 'sha256'], 'record reference')
    const { id, path } = entry
    requireThat(missing.delete(id) && path === `${id}.json`, 'Unexpected, repeated or misnamed device report')
    const bytes = read(path)
    requireThat(digest(bytes) === entry.sha256, `Evidence digest mismatch for ${id}`)
    const row = JSON.parse(bytes)
    exact(row, [...binding, 'id', 'source', 'result', 'startedAt', 'endedAt', 'metrics', ...(id === 'soak' ? ['samples'] : [])], id)
    checkBound(row, candidate)
    requireThat(row.id === id && row.source === 'real-device' && row.result === 'pass', `Missing real-device pass for ${id}`)
    const start = checkTime(row.startedAt)
    const end = checkTime(row.endedAt)
    requireThat(preparedAt <= start && start < end && end <= now, `Invalid device times for ${id}`)
    exact(row.metrics, Object.keys(cases[id]), `${id} observations`)
    for (const [key, minimum] of Object.entries(cases[id])) {
      const count = row.metrics[key]
      requireThat(Number.isSafeInteger(count) && (minimum ? count >= minimum : count === 0), `Failed ${id} observation ${key}`)
    }
    requireThat((row.metrics.hiddenSeconds ?? row.metrics.offlineSeconds ?? 0) * 1000 <= end - start, `Duration mismatch for ${id}`)
    if (id === 'soak') checkSoak(row.samples, start, end)
  }
}

const evidenceRoot = commit => `docs/acceptance/${commit}/`

function checkRevision({ commit, evidence }) {
  checkCommit(commit)
  checkCommit(evidence)
  requireThat(evidence !== commit, 'Evidence requires a subsequent commit')
  git('merge-base', '--is-ancestor', commit, evidence)
  git('merge-base', '--is-ancestor', evidence, 'refs/remotes/origin/main')
  const files = new Set(['index', ...Object.keys(cases)].map(id => `${evidenceRoot(commit)}${id}.json`))
  for (const path of git('diff', '--name-only', '--no-renames', commit, evidence).split('\n')) {
    requireThat(files.delete(path), 'Changes outside the candidate evidence set require a new candidate')
    requireThat(git('ls-tree', evidence, '--', path).startsWith('100644 blob '), 'Evidence must be a plain Git file')
  }
  requireThat(!files.size, 'Incomplete evidence commit')
}

function checkArchive(candidate, archive, preparedAt) {
  requireThat(lstatSync(archive).isFile(), 'Missing candidate archive')
  const pkg = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json']))
  checkIdentity(candidate, pkg)
  const sha256 = digest(readFileSync(archive))
  if (candidate.evidence) {
    checkEvidence({ ...candidate, sha256 }, path => execFileSync('git', ['show', `${candidate.evidence}:${evidenceRoot(candidate.commit)}${path}`]), Date.now(), preparedAt)
  }
  console.log(`Archive ${candidate.version} at ${candidate.commit} SHA-256 ${sha256}`)
  return sha256
}

export function checkRun(run, { commit, evidence, version }, repository) {
  requireThat(run?.path === '.github/workflows/candidate.yml' && run.event === 'workflow_dispatch' &&
    run.head_branch === 'main' && run.head_sha === (evidence || commit) && run.head_repository?.full_name === repository &&
    run.display_title === `candidate ${commit} ${version} ${evidence || 'prepare'}` && run.status === 'completed' && run.conclusion === 'success' &&
    Number.isSafeInteger(run.id) && run.id > 0 && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0,
  'Latest candidate verification is missing, incomplete or unsuccessful')
}

export function checkJobs({ jobs, total_count }) {
  const expected = new Set(['ubuntu-latest node 22', 'ubuntu-latest node 24', 'windows-latest node 22',
    'windows-latest node 24', 'macos-latest node 22', 'package'].map(name => `candidate ${name}`))
  requireThat(total_count === expected.size && jobs.length === expected.size, 'Require a complete candidate matrix and package job in the same attempt')
  for (const job of jobs) {
    requireThat(expected.delete(job.name) && job.status === 'completed' && job.conclusion === 'success', 'Missing or unsuccessful candidate job')
    const steps = job.name === 'candidate package'
      ? ['Package audit', 'Archive and evidence', 'Save candidate']
      : ['Verify', 'Loopback SSH', 'Sandbox lifecycle']
    for (const name of ['Candidate checkout', 'Locked install', ...steps]) {
      const matches = job.steps?.filter(step => step.name === name)
      requireThat(matches?.length === 1 && matches[0].conclusion === 'success', `Required step did not pass: ${name}`)
    }
  }
}

function download(candidate, env, folder) {
  const sha = candidate.evidence || candidate.commit
  const { workflow_runs: [run] } = api(`workflows/candidate.yml/runs?event=workflow_dispatch&branch=main&head_sha=${sha}&per_page=1`)
  checkRun(run, candidate, env.GITHUB_REPOSITORY)
  checkJobs(api(`runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`))
  execFileSync('gh', ['run', 'download', String(run.id), '--name', `candidate-${run.run_attempt}`, '--dir', folder])
  return Date.parse(run.updated_at)
}

function release(env) {
  const pkg = JSON.parse(readFileSync('package.json'))
  const commit = git('rev-parse', '--verify', 'HEAD')
  const version = pkg.version
  checkIdentity({ commit, version }, pkg)
  requireThat(env.CANDIDATE_TAG === `v${version}` && git('rev-parse', '--verify', `refs/tags/v${version}^{commit}`) === commit,
    'Checkout must match the exact candidate tag')
  const evidence = git('log', '--first-parent', '-1', '--format=%H', 'refs/remotes/origin/main', '--', evidenceRoot(commit))
  const candidate = { commit, evidence, version }
  checkRevision(candidate)
  const folder = join(env.RUNNER_TEMP, 'accepted')
  download(candidate, env, folder)
  checkArchive(candidate, join(folder, 'candidate.tgz'))
}

// Local helper. Never synthesize device outcomes or sign off on missing rows.
export function buildIndex(candidate, read) {
  const records = Object.keys(cases).map(id => {
    const path = `${id}.json`
    const bytes = read(path)
    requireThat(!bytes.includes(13), `Save ${path} with LF line endings before hashing`)
    return { id, path, sha256: digest(bytes) }
  })
  const json = JSON.stringify({ ...candidate, records }, null, 2) + '\n'
  checkEvidence(candidate, path => path === 'index.json' ? json : read(path))
  return json
}

function indexArchive(commit, archive) {
  checkCommit(commit)
  requireThat(git('rev-parse', '--verify', `${commit}^{commit}`) === commit, 'Missing candidate commit')
  const pkg = JSON.parse(git('show', `${commit}:package.json`))
  const candidate = { version: pkg.version, commit }
  checkIdentity(candidate, pkg)
  const sha256 = checkArchive(candidate, resolve(archive))
  const root = evidenceRoot(commit)
  const json = buildIndex({ ...candidate, sha256 }, path => readFileSync(join(root, path)))
  writeFileSync(join(root, 'index.json'), json, { flag: 'wx' })
  console.log('Indexed device observations. GitHub checks and maintainer review pending.')
}

function main(command, env) {
  if (command === 'index') return indexArchive(process.argv[3], process.argv[4])
  if (command === '--help') {
    console.log(`node scripts/candidate-check.mjs index <commit> <path/to/candidate.tgz>
Read docs/acceptance/<commit>/{W.1,...,W.12,soak}.json and create index.json once.
Use LF line endings. Keep raw logs and screenshots private. For each sanitized record supply
version, commit, sha256 (archive), id, source (real-device), result, startedAt and endedAt
(ISO UTC with milliseconds), and numeric metrics. Only pass is releasable.
For soak include samples [{at, rssBytes, events}] from start through end, at least hourly.
Metric minimums (0 means exactly zero):\n${JSON.stringify(cases, null, 2)}`)
    return
  }
  if (command === 'release') return release(env)
  const { CANDIDATE_COMMIT: commit, CANDIDATE_VERSION: version, EVIDENCE_COMMIT: evidence } = env
  const candidate = { commit, version, evidence }
  checkIdentity(candidate, JSON.parse(readFileSync('package.json')))
  requireThat(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_SHA === (evidence || commit), 'Dispatch on main at the indicated candidate or evidence commit')
  if (evidence) checkRevision(candidate)
  if (command === 'checkout') {
    requireThat(git('rev-parse', 'HEAD') === env.GITHUB_SHA, 'Unexpected workflow checkout')
    git('checkout', '--quiet', '--detach', commit)
    requireThat(git('rev-parse', 'HEAD') === commit, 'Unexpected candidate checkout')
    return
  }
  requireThat(command === 'pack' && git('rev-parse', 'HEAD') === commit && !git('status', '--porcelain'), 'Require a clean candidate checkout')
  const archive = join(env.RUNNER_TEMP, 'candidate.tgz')
  let preparedAt
  if (evidence) {
    // Preserve the exact bytes measured on the devices across npm/runner upgrades.
    const folder = join(env.RUNNER_TEMP, 'prepared')
    preparedAt = download({ commit, version }, env, folder)
    copyFileSync(join(folder, 'candidate.tgz'), archive)
  } else {
    const output = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', env.RUNNER_TEMP])
    const manifest = parsePackManifest(output, NAME)
    const file = `${NAME.slice(1).replace('/', '-')}-${version}.tgz`
    requireThat(manifest.filename === file, 'Unexpected npm archive filename')
    copyFileSync(join(env.RUNNER_TEMP, file), archive)
  }
  const sha256 = checkArchive(candidate, archive, preparedAt)
  const state = evidence ? `Evidence verified at ${evidence}` : 'Preparation only. Device acceptance pending. Not releasable.'
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${state}\n\n${version} / ${commit} / SHA-256 ${sha256}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2], process.env)
