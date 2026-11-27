#!/usr/bin/env node
// Real-host isolation probe -- PLANNER BY DEFAULT.
//
// This script never opens a connection unless you pass BOTH `--execute` and
// `--allow-remote-write`. Without `--execute` it prints the exact ssh commands
// (and the exact bytes that would be written) and exits 0. That is the mode
// every automated gate uses.
//
// It only ever writes inside the one `mktemp -d /tmp/dsh-ssh-isolation-probe.XXXXXX`
// directory it creates, and read-only-ness is judged from `/proc/self/mountinfo`
// alone -- never by trying to write a path outside the probe root.
//
// Exit codes: 0 = plan/verification passed, 1 = a required property failed (the
// live harness must stay disabled), 2 = usage/local error, 3 = ssh transport
// error.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import {
  ISOLATION_ENTER_SCRIPT,
  MOUNT_EVIDENCE_NOTE,
  PROBE_ROOT_RE,
  PROBE_ROOT_TEMPLATE,
  SFTP_ISOLATION_NOTE,
  analyzeCapabilityDrop,
  analyzeMountTable,
  buildCleanupCommand,
  buildEnterUploadCommand,
  buildExecCommand,
  buildIsolationPlan,
  buildProbePayload,
  buildProbeRootCommand,
  buildSshArgs,
  resolveMountForPath
} from './e2e-isolation.mjs'

const USAGE = `usage: node scripts/e2e-isolation-probe.mjs --host <addr> [options]

Planner (default, no network):
  --host <addr>            host to plan for (required)
  --user <name>            ssh user (default: root)
  --port <n>               ssh port (default: 22)
  --root <path>            fixed probe root (default: the mktemp template)
  --run-id <id>            run id used in remote paths (default: probe)
  --payload-file <path>    payload to prove transport fidelity (default: built-in probe)
  --out <path>             also write the plan/evidence JSON here

Execution (must be explicit; the harness keeps isolation disabled until it passes):
  --execute --allow-remote-write   run the probe against --host

Notes:
  * Read-only evidence comes from /proc/self/mountinfo only.
  * ${SFTP_ISOLATION_NOTE}
`

const DEFAULT_RUN_ID = 'probe'

function parseArgs(argv) {
  const options = {
    host: '',
    user: 'root',
    port: 22,
    root: '',
    runId: DEFAULT_RUN_ID,
    payloadFile: '',
    out: '',
    execute: false,
    allowRemoteWrite: false,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      index += 1
      return value
    }
    switch (arg) {
      case '--host': options.host = next(); break
      case '--user': options.user = next(); break
      case '--port': options.port = Number(next()); break
      case '--root': options.root = next(); break
      case '--run-id': options.runId = next(); break
      case '--payload-file': options.payloadFile = next(); break
      case '--out': options.out = next(); break
      case '--execute': options.execute = true; break
      case '--allow-remote-write': options.allowRemoteWrite = true; break
      case '-h': case '--help': options.help = true; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function loadPayload(options) {
  if (options.payloadFile) return readFileSync(options.payloadFile, 'utf8')
  return buildProbePayload({ runId: options.runId })
}

function runSsh({ target, port, command, stdin = '' }) {
  const { file, argv } = buildSshArgs({ target, port, command })
  const result = spawnSync(file, argv, { input: stdin, encoding: 'utf8', timeout: 60_000 })
  if (result.error) {
    const error = new Error(`ssh failed to start: ${result.error.message}`)
    error.exitCode = 3
    throw error
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/* ------------------------------------------------------------ plan output */

function printPlan({ options, payload, root }) {
  const plan = buildIsolationPlan({ root, runId: options.runId, payload })
  const target = `${options.user}@${options.host}`
  const lines = []
  lines.push('[e2e:isolation] plan only -- no connection opened, nothing executed')
  lines.push(`  target      ${target}:${options.port}`)
  lines.push(`  probe root  ${options.root || `${PROBE_ROOT_TEMPLATE} (created by step 1)`}`)
  lines.push(`  run id      ${options.runId}`)
  lines.push(`  payload     ${Buffer.byteLength(payload, 'utf8')} bytes, sha256 ${sha256(payload)}`)
  lines.push('')
  plan.forEach((step, index) => {
    const { argv } = buildSshArgs({ target, port: options.port, command: step.command })
    const rendered = argv.map((part) => (part.includes(' ') || part === '' ? JSON.stringify(part) : part)).join(' ')
    const shown = rendered.length > 160 ? `${rendered.slice(0, 157)}...` : rendered
    lines.push(`  ${index + 1}. ${step.title}`)
    lines.push(`     ssh ${shown}`)
    if (step.stdin) lines.push(`     stdin: ${Buffer.byteLength(step.stdin, 'utf8')} bytes (${step.id === 'upload-enter' ? 'enter script' : 'payload script'})`)
    lines.push(`     note: ${step.note}`)
    lines.push('')
  })
  lines.push(`  evidence rule: ${MOUNT_EVIDENCE_NOTE}`)
  lines.push('')
  lines.push(`  caveat: ${SFTP_ISOLATION_NOTE}`)
  process.stdout.write(`${lines.join('\n')}\n`)
  return { plan, target }
}

/* -------------------------------------------------------- execute + check */

const DEV_ALLOWED = ['fd', 'null', 'ptmx', 'pts', 'random', 'shm', 'stderr', 'stdin', 'stdout', 'tty', 'urandom', 'zero']

function parseProbeOutput(text) {
  const values = {}
  const body = String(text || '')
  const begin = body.indexOf('PROBE_BEGIN')
  const end = body.indexOf('PROBE_END')
  if (begin < 0 || end < 0 || end < begin) return { complete: false, values }
  for (const line of body.slice(begin, end).split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0 && !line.includes(' ')) values[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return { complete: true, values }
}

function checkProperty(id, title, ok, detail) {
  return { id, title, ok, detail }
}

function evaluate({ first, second, cleanupCount, payload, payloadSha256 }) {
  const checks = []
  const table = analyzeMountTable(first.mountinfo, { ignorePrefixes: ['/.dsh-old-root'] })
  const caps = analyzeCapabilityDrop(first.capStatus)
  const devEntries = String(first.devEntries || '').split(/\s+/u).filter(Boolean).sort()
  const missingDevices = DEV_ALLOWED.filter((name) => !devEntries.includes(name))
  const extraDevices = devEntries.filter((name) => !DEV_ALLOWED.includes(name))

  checks.push(checkProperty('p1-namespace', 'each exec runs in its own private mount namespace',
    Boolean(first.mntNs) && Boolean(second.mntNs) && first.mntNs !== second.mntNs,
    `ns1=${first.mntNs || '(none)'} ns2=${second.mntNs || '(none)'}`))

  checks.push(checkProperty('p2-root-ro', 'every reachable mount is read-only except the allowed writable paths',
    table.ok,
    table.ok
      ? `${table.roCount} read-only mounts, writable: ${table.rwMountPoints.join(', ') || '(none)'}`
      : table.violations.map((violation) => `${violation.mountPoint} ${violation.options}`).join('; ')))

  checks.push(checkProperty('p2b-tmp-rw', '/tmp is the one persistent writable path',
    table.tmpWritable,
    `resolved /tmp -> ${table.tmpMountPoint}`))

  checks.push(checkProperty('p3-critical-ro', '/etc, /root, /boot and /var/lib/docker resolve to read-only mounts',
    ['/etc', '/root', '/boot', '/var/lib/docker'].every((path) => {
      const mount = resolveMountForPath(table.entries, path, { ignorePrefixes: ['/.dsh-old-root'] })
      return Boolean(mount) && String(mount.options).split(',').includes('ro')
    }),
    ['/etc', '/root', '/boot', '/var/lib/docker']
      .map((path) => `${path}=${resolveMountForPath(table.entries, path, { ignorePrefixes: ['/.dsh-old-root'] })?.options ?? '(none)'}`)
      .join(' ')))

  checks.push(checkProperty('p4-dev-minimal', '/dev exposes only the minimal device set and /run is masked',
    missingDevices.length === 0 && extraDevices.length === 0 && first.runEntries === '' && first.shmEntries === '',
    `dev=[${devEntries.join(' ')}] missing=[${missingDevices.join(' ')}] extra=[${extraDevices.join(' ')}] run=[${first.runEntries}] shm=[${first.shmEntries}] pts=[${first.devPtsEntries}]`))

  checks.push(checkProperty('p5-caps-dropped', 'payload runs with no capabilities (CAP_SYS_ADMIN gone)',
    caps.ok,
    caps.ok ? `caps=${first.capStatus.replace(/\s+/gu, ' ').trim()}` : caps.problems.join('; ')))

  checks.push(checkProperty('p5b-remount-blocked', 'payload cannot mount (expected EPERM)',
    first.capMountAttempt === 'EPERM(expected)',
    `cap_mount_attempt=${first.capMountAttempt}`))

  checks.push(checkProperty('p6-payload-fidelity', 'payload bytes arrive unchanged as one inert argument',
    first.payloadSha256 === payloadSha256 && first.payloadBytes === String(Buffer.byteLength(payload, 'utf8')),
    `sha256=${first.payloadSha256} bytes=${first.payloadBytes}`))

  checks.push(checkProperty('p7-cleanup', 'probe root removed, no residue',
    cleanupCount === 0,
    `leftover probe roots: ${cleanupCount}`))

  return checks
}

function execute({ options, payload, root }) {
  const target = `${options.user}@${options.host}`
  const payloadSha256 = sha256(payload)

  const create = runSsh({ target, port: options.port, command: buildProbeRootCommand() })
  if (create.status !== 0) throw Object.assign(new Error(`create-root failed: ${create.stderr.trim()}`), { exitCode: 3 })
  const probeRoot = create.stdout.trim().split('\n').pop() ?? ''
  if (!PROBE_ROOT_RE.test(probeRoot)) {
    throw Object.assign(new Error(`create-root returned an unexpected path: ${JSON.stringify(probeRoot)}`), { exitCode: 3 })
  }

  const upload = runSsh({ target, port: options.port, command: buildEnterUploadCommand({ root: probeRoot }), stdin: ISOLATION_ENTER_SCRIPT })
  if (upload.status !== 0) throw Object.assign(new Error(`upload failed: ${upload.stderr.trim()}`), { exitCode: 3 })

  const exec = buildExecCommand({ root: probeRoot, runId: options.runId, payload })
  const runOnce = () => {
    const result = runSsh({ target, port: options.port, command: exec.command })
    const parsed = parseProbeOutput(result.stdout)
    if (result.status !== 0 || !parsed.complete) {
      throw Object.assign(new Error(`isolated exec failed (${result.status}): ${(result.stderr || result.stdout).trim().slice(0, 800)}`), { exitCode: 1 })
    }
    return {
      mntNs: parsed.values.mnt_ns,
      capStatus: parsed.values.caps,
      mountinfo: Buffer.from(parsed.values.mountinfo_b64 || '', 'base64').toString('utf8'),
      devEntries: parsed.values.dev_entries,
      devPtsEntries: parsed.values.dev_pts_entries,
      runEntries: parsed.values.run_entries,
      shmEntries: parsed.values.shm_entries,
      payloadSha256: parsed.values.payload_sha256,
      payloadBytes: parsed.values.payload_bytes,
      capMountAttempt: parsed.values.cap_mount_attempt
    }
  }

  const first = runOnce()
  const second = runOnce()

  const cleanup = runSsh({ target, port: options.port, command: buildCleanupCommand({ root: probeRoot }) })
  const cleanupCount = Number((cleanup.stdout.trim().split('\n').pop() ?? 'NaN').trim())
  if (!Number.isFinite(cleanupCount)) {
    throw Object.assign(new Error(`cleanup did not report a leftover count: ${cleanup.stdout.trim()}`), { exitCode: 3 })
  }

  const checks = evaluate({ first, second, cleanupCount, payload, payloadSha256 })
  return { probeRoot, checks, first }
}

/* -------------------------------------------------------------------- main */

function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`[e2e:isolation] ${error.message}\n\n${USAGE}`)
    return 2
  }
  if (options.help) { process.stdout.write(USAGE); return 0 }
  if (!options.host) { process.stderr.write(`[e2e:isolation] --host is required\n\n${USAGE}`); return 2 }

  let payload
  try {
    payload = loadPayload(options)
  } catch (error) {
    process.stderr.write(`[e2e:isolation] cannot load payload: ${error.message}\n`)
    return 2
  }

  const root = options.root || '/tmp/dsh-ssh-isolation-probe.PLAN00'

  if (!options.execute) {
    const { plan } = printPlan({ options, payload, root })
    if (options.out) writeFileSync(options.out, `${JSON.stringify({ mode: 'plan', options, steps: plan.map(({ id, title, command }) => ({ id, title, command })) }, null, 2)}\n`)
    return 0
  }

  if (!options.allowRemoteWrite) {
    process.stderr.write(
      '[e2e:isolation] refusing to execute: remote isolation is not verified.\n' +
      '  Pass --allow-remote-write only after a host is available and you explicitly want\n' +
      '  the probe to create its single mktemp root under /tmp on that host.\n' +
      '  The live harness stays disabled until this probe reports PASS.\n'
    )
    return 1
  }

  let result
  try {
    result = execute({ options, payload, root })
  } catch (error) {
    process.stderr.write(`[e2e:isolation] ${error.message}\n`)
    if (error.exitCode === 3) return 3
    process.stdout.write('[e2e:isolation] RESULT: FAIL (isolation not established; live harness stays disabled)\n')
    return 1
  }

  const failed = result.checks.filter((check) => !check.ok)
  const lines = [`[e2e:isolation] probe root ${result.probeRoot}`]
  for (const check of result.checks) lines.push(`  ${check.ok ? 'PASS' : 'FAIL'} ${check.id} ${check.title} -- ${check.detail}`)
  lines.push(`[e2e:isolation] RESULT: ${failed.length === 0 ? 'PASS' : 'FAIL (live harness stays disabled)'}`)
  lines.push(`[e2e:isolation] caveat: ${SFTP_ISOLATION_NOTE}`)
  process.stdout.write(`${lines.join('\n')}\n`)
  if (options.out) writeFileSync(options.out, `${JSON.stringify({ mode: 'execute', probeRoot: result.probeRoot, checks: result.checks }, null, 2)}\n`)
  return failed.length === 0 ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}

export { evaluate, main, parseArgs, parseProbeOutput }
