// Offline unit tests for the isolation probe plumbing.
//
// Nothing here opens a connection or touches a real host. The point is to pin
// down the properties that must hold before any probe is allowed to run:
//
//   * a payload of arbitrary text reaches the remote side as ONE shell-inert
//     argument and is never parsed by an outer shell;
//   * read-only-ness is judged from a parsed mount table, by exact mount point,
//     never by a string prefix and never by "try to write";
//   * the shell design contains the pieces the isolation depends on, and none of
//     the destructive ground-truth patterns that caused the recorded incident.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import {
  ALLOWED_RW_MOUNTS,
  CAP_SYS_ADMIN,
  ISOLATION_ENTER_SCRIPT,
  MOUNT_EVIDENCE_NOTE,
  PROBE_ROOT_RE,
  SFTP_ISOLATION_NOTE,
  analyzeCapabilityDrop,
  analyzeMountTable,
  buildCleanupCommand,
  buildEnterUploadCommand,
  buildExecCommand,
  buildIsolationPlan,
  buildProbePayload,
  buildSshArgs,
  decodeMountField,
  decodePayload,
  encodePayload,
  hasCapability,
  parseCapStatus,
  parseMountInfo,
  parseSingleQuotedCommand,
  reachableMounts,
  resolveMountForPath,
  shSingleQuote
} from '../scripts/e2e-isolation.mjs'
import { evaluate, main, parseArgs, parseProbeOutput } from '../scripts/e2e-isolation-probe.mjs'

const ROOT = '/tmp/dsh-ssh-isolation-probe.AbC123'
const ROOT_PREFIX = 'dsh-ssh-isolation-probe'

const HOSTILE_PAYLOADS = [
  `echo "double quotes" && echo 'single quotes'`,
  'echo "line one\nline two"\nprintf "tab\there\\n"',
  'echo $(id) `id` ${HOME} $((1+2))',
  'echo "; rm -rf /; echo "pwned"; echo \'',
  'echo \\backslash\\ | cat & sleep 0',
  'echo ünïcode �?中文 �?🙂',
  'echo "trailing newline"\n'
]

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/* ------------------------------------------------------------ transport */

test('base64 payload transport round-trips arbitrary text', () => {
  for (const payload of HOSTILE_PAYLOADS) {
    const encoded = encodePayload(payload)
    assert.match(encoded, /^[A-Za-z0-9+/]+={0,2}$/u)
    assert.equal(decodePayload(encoded), payload)
  }
})

test('every hostile payload arrives as exactly one unmodified argument', () => {
  for (const payload of HOSTILE_PAYLOADS) {
    const { command } = buildExecCommand({ root: ROOT, runId: 'probe', payload })
    const argv = parseSingleQuotedCommand(command)
    assert.equal(argv.length, 5, command)
    assert.equal(argv[0], 'sh')
    assert.equal(argv[1], `${ROOT}/enter.sh`)
    assert.equal(decodePayload(argv[2]), payload)
    assert.equal(argv[3], ROOT)
    assert.equal(argv[4], 'probe')
  }
})

test('the raw payload never appears in the command line', () => {
  const payload = 'echo ";" $(touch /etc/passwd) `id`'
  const { command, payloadBase64 } = buildExecCommand({ root: ROOT, runId: 'probe', payload })
  assert.ok(command.includes(payloadBase64))
  for (const fragment of ['$(touch', '`id`', 'echo ";"']) {
    assert.equal(command.includes(fragment), false, `command leaked payload fragment ${fragment}: ${command}`)
  }
  // The whole command is made of inert tokens plus single-quoted literals.
  assert.match(command, /^sh '[^']+' [A-Za-z0-9+\/=]+ '[^']+' '[^']+'$/u)
})

test('detector is not vacuous: a naive interpolation would break the argv shape', () => {
  const payload = `echo '; rm -rf /; echo '`
  const naive = `sh -c 'echo ${payload}'`
  // The injected `;` escapes the intended single argument: the parser must refuse.
  assert.throws(() => parseSingleQuotedCommand(naive), /metacharacter|unquoted-token/u)
  // And the real builder keeps the same payload inside one argument.
  const { command } = buildExecCommand({ root: ROOT, runId: 'probe', payload })
  const argv = parseSingleQuotedCommand(command)
  assert.equal(argv.length, 5)
  assert.equal(decodePayload(argv[2]), payload)
})

test('shell tokens: inert check and single quoting', () => {
  assert.equal(shSingleQuote(`a'b`), `'a'\\''b'`)
  assert.throws(() => shSingleQuote('a\0b'), /NUL/u)
  assert.match(encodePayload('x'), /^[A-Za-z0-9+/]+={0,2}$/u)
})

test('probe root and run id validation reject escapes and wrong shapes', () => {
  for (const bad of [
    '/tmp/not-the-probe-root',
    '/tmp/dsh-ssh-isolation-probe.short',
    '/tmp/dsh-ssh-isolation-probe.toolongvalue',
    '/etc/dsh-ssh-isolation-probe.AbC123',
    '/tmp/dsh-ssh-isolation-probe.AbC123/../../etc',
    ''
  ]) {
    assert.throws(() => buildExecCommand({ root: bad, runId: 'probe', payload: 'x' }), /probe root|invalid-root/u, bad)
  }
  assert.match(ROOT, PROBE_ROOT_RE)
  for (const bad of ['', 'UPPER', 'with space', 'a/b', '../x']) {
    assert.throws(() => buildExecCommand({ root: ROOT, runId: bad, payload: 'x' }), /run id/u, bad)
  }
})

test('upload command puts the script on stdin and keeps the path positional', () => {
  const command = buildEnterUploadCommand({ root: ROOT })
  assert.equal(command.includes('enter.sh'), true)
  assert.ok(command.includes(`'${ROOT}'`))
  assert.equal(command.includes(ISOLATION_ENTER_SCRIPT.slice(0, 20)), false)
  const argv = parseSingleQuotedCommand(command)
  assert.equal(argv[0], 'sh')
  assert.equal(argv[1], '-c')
  assert.equal(argv[3], 'dsh-ssh-isolation')
  assert.equal(argv[4], ROOT)
})

test('cleanup command removes only the probe root and counts leftovers', () => {
  const command = buildCleanupCommand({ root: ROOT })
  assert.ok(command.includes(`rm -rf -- '${ROOT}'`))
  assert.ok(command.includes(`/tmp/${ROOT_PREFIX}.*`))
  assert.throws(() => buildCleanupCommand({ root: '/tmp' }), /probe root/u)
})

test('plan is ordered and every step carries a runnable command', () => {
  const plan = buildIsolationPlan({ root: ROOT, runId: 'probe', payload: 'echo hi' })
  assert.deepEqual(plan.map((step) => step.id), ['create-root', 'upload-enter', 'exec-isolated', 'cleanup'])
  assert.equal(plan[1].stdin, ISOLATION_ENTER_SCRIPT)
  for (const step of plan) assert.ok(step.command.length > 0)
})

test('ssh argv keeps the remote command as a single element', () => {
  const { file, argv } = buildSshArgs({ target: 'root@example', port: 2222, command: 'echo hi' })
  assert.equal(file, 'ssh')
  assert.equal(argv.at(-1), 'echo hi')
  assert.equal(argv.at(-2), 'root@example')
  assert.ok(argv.includes('-p') && argv.includes('2222'))
  assert.throws(() => buildSshArgs({ target: 'root@host; rm -rf /', command: 'x' }), /invalid ssh target/u)
})

/* --------------------------------------------------------- shell design */

test('enter script contains the isolation checklist', () => {
  const required = [
    'mount --make-rprivate /',
    'mount --bind /tmp /tmp',
    'mount -o remount,bind,rw /tmp',
    'mknod "$scratch/dev/null" c 1 3',
    'ln -s pts/ptmx "$scratch/dev/ptmx"',
    'ln -s /proc/self/fd "$scratch/dev/fd"',
    'newinstance,ptmxmode=0666',
    'mount --rbind / "$new_root"',
    'mount --make-rprivate "$new_root"',
    'mount -o remount,bind,ro "$mount_point"',
    'mount --rbind "$scratch/dev" "$new_root/dev"',
    'mount --bind "$scratch/empty-run" "$new_root/run"',
    'pivot_root "$new_root" "$new_root/.dsh-old-root"',
    'umount -l /.dsh-old-root',
    'setpriv --reuid=0 --regid=0 --clear-groups',
    '--bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs',
    '/bin/sh "$payload"'
  ]
  for (const fragment of required) assert.ok(ISOLATION_ENTER_SCRIPT.includes(fragment), `missing: ${fragment}`)
  assert.ok(ISOLATION_ENTER_SCRIPT.includes('/bin/sh "$payload"'))
  // The old root must be detached, so absolute paths cannot reach the host tree.
  assert.ok(ISOLATION_ENTER_SCRIPT.indexOf('pivot_root') < ISOLATION_ENTER_SCRIPT.indexOf('exec setpriv'))
})

test('no destructive write-based ground truth anywhere in the shipped sources', () => {
  const sources = [
    ['enter script', ISOLATION_ENTER_SCRIPT],
    ['probe payload', buildProbePayload({ runId: 'probe' })],
    ['probe module', readFileSync(new URL('../scripts/e2e-isolation.mjs', import.meta.url), 'utf8')],
    ['probe cli', readFileSync(new URL('../scripts/e2e-isolation-probe.mjs', import.meta.url), 'utf8')]
  ]
  for (const [name, source] of sources) {
    // The incident pattern: `exec 7>/path`, `exec 7<>/path` and bare `> /abs/path`
    // open-with-truncate checks against non-probe paths.
    assert.equal(new RegExp('exec\\s+\\d+\\s*>\\s*\\S', 'u').test(source), false, `${name} uses an exec-N> write probe`)
    assert.equal(new RegExp('exec\\s+\\d+\\s*<>\\s*/', 'u').test(source), false, `${name} uses an exec-N<> write probe`)
    assert.equal(new RegExp(':\\s*>\\s*/(?!tmp\\/dsh-ssh-isolation-probe|dev\\/)', 'u').test(source), false, `${name} truncates a path outside the probe root`)
  }
  // The probe must not reach for SFTP at all (no ssh2 import, no sftp channel).
  assert.equal(/from\s+['"]ssh2['"]/u.test(sources[3][1]), false)
  assert.equal(new RegExp(String.raw`\.sftp\b|sftp\s*\(|['"]sftp['"]`, 'u').test(sources[3][1]), false)
})

test('the design documents the SFTP gap and the evidence rule', () => {
  assert.match(SFTP_ISOLATION_NOTE, /SFTP/u)
  assert.match(SFTP_ISOLATION_NOTE, /namespace/u)
  assert.match(MOUNT_EVIDENCE_NOTE, /mountinfo/u)
  assert.match(MOUNT_EVIDENCE_NOTE, /never opens a path for writing/u)
})

/* ------------------------------------------------------------ mount table */

function mountLine({ id, parent, root = '/', mountPoint, options, fstype = 'xfs', source = '/dev/mapper/vg-root', superOptions = 'rw' }) {
  return [id, parent, '253:0', root, mountPoint, options, '-', fstype, source, superOptions].join(' ')
}

const HEALTHY_TABLE = [
  mountLine({ id: 1, parent: 0, mountPoint: '/', options: 'ro,relatime' }),
  mountLine({ id: 2, parent: 1, mountPoint: '/tmp', options: 'rw,relatime' }),
  mountLine({ id: 3, parent: 1, mountPoint: '/proc', options: 'ro,relatime', fstype: 'proc', source: 'proc' }),
  mountLine({ id: 4, parent: 1, mountPoint: '/dev', options: 'ro,nosuid', fstype: 'tmpfs', source: 'devtmpfs' }),
  mountLine({ id: 5, parent: 4, mountPoint: '/dev/pts', options: 'rw,relatime', fstype: 'devpts', source: 'devpts' }),
  mountLine({ id: 6, parent: 1, mountPoint: '/run', options: 'ro,nosuid,nodev', fstype: 'tmpfs', source: 'tmpfs' }),
  mountLine({ id: 7, parent: 1, mountPoint: '/boot', options: 'ro,relatime' })
].join('\n')

test('mountinfo parsing decodes octal escapes and keeps the fields', () => {
  const entries = parseMountInfo(mountLine({ id: 9, parent: 1, mountPoint: '/var/lib/docker/rootfs/overlayfs\\040abc', options: 'ro', fstype: 'overlay', source: 'overlay' }))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].mountPoint, '/var/lib/docker/rootfs/overlayfs abc')
  assert.equal(entries[0].fstype, 'overlay')
  assert.equal(decodeMountField('a\\134b'), 'a\\b')
})

test('a healthy table has no violations and /tmp is the writable path', () => {
  const report = analyzeMountTable(HEALTHY_TABLE)
  assert.deepEqual(report.violations, [])
  assert.equal(report.ok, true)
  assert.equal(report.tmpWritable, true)
  assert.deepEqual([...report.rwMountPoints].sort(), ['/dev/pts', '/tmp'])
  assert.equal(report.roCount, 5)
})

test('a writable reachable mount is a violation', () => {
  const table = HEALTHY_TABLE.replace('ro,relatime\n'.concat(''), '') + '\n' + mountLine({ id: 8, parent: 1, mountPoint: '/srv', options: 'rw,relatime' })
  const report = analyzeMountTable(table)
  assert.equal(report.ok, false)
  assert.deepEqual(report.violations.map((violation) => violation.mountPoint), ['/srv'])
})

test('the /tmp exception is an exact mount point, not a path prefix', () => {
  const report = analyzeMountTable(`${HEALTHY_TABLE}\n${mountLine({ id: 10, parent: 1, mountPoint: '/tmp/evil', options: 'rw,relatime' })}`)
  assert.equal(report.ok, false)
  assert.deepEqual(report.violations.map((violation) => violation.mountPoint), ['/tmp/evil'])
})

test('an allowed writable path still needs the right fstype', () => {
  const report = analyzeMountTable(`${HEALTHY_TABLE}\n${mountLine({ id: 11, parent: 1, mountPoint: '/dev/shm', options: 'rw', fstype: 'tmpfs', source: 'tmpfs' })}`)
  // /dev/shm is not in the allow list at all -> violation
  assert.equal(report.ok, false)
  const wrongType = HEALTHY_TABLE.replace(
    mountLine({ id: 5, parent: 4, mountPoint: '/dev/pts', options: 'rw,relatime', fstype: 'devpts', source: 'devpts' }),
    mountLine({ id: 5, parent: 4, mountPoint: '/dev/pts', options: 'rw,relatime', fstype: 'tmpfs', source: 'tmpfs' })
  )
  assert.equal(analyzeMountTable(wrongType).ok, false)
})

test('a read-only /tmp is a violation because the probe root must be writable', () => {
  const table = HEALTHY_TABLE.replace('2 1 253:0 / /tmp rw,relatime', '2 1 253:0 / /tmp ro,relatime')
  const report = analyzeMountTable(table)
  assert.equal(report.tmpWritable, false)
  assert.equal(report.ok, false)
})

test('occluded and stacked mounts follow reachability, not raw mountinfo order', () => {
  // Two mounts stacked on "/": the newer (id 21) is visible, the older (id 20) is hidden.
  // A writable child hanging off the hidden mount is unreachable and must not be a violation.
  const table = [
    mountLine({ id: 20, parent: 0, mountPoint: '/', options: 'rw,relatime' }),
    mountLine({ id: 21, parent: 20, mountPoint: '/', options: 'ro,relatime' }),
    mountLine({ id: 22, parent: 21, mountPoint: '/tmp', options: 'rw,relatime' }),
    mountLine({ id: 23, parent: 20, mountPoint: '/hidden', options: 'rw,relatime' })
  ].join('\n')
  const entries = parseMountInfo(table)
  const reachable = reachableMounts(entries).map((entry) => entry.id)
  assert.deepEqual(reachable, [21, 22])
  const report = analyzeMountTable(table)
  assert.equal(report.ok, true, JSON.stringify(report.violations))
})

test('ignorePrefixes drops the detached old root but keeps real mounts', () => {
  const table = `${HEALTHY_TABLE}\n${mountLine({ id: 30, parent: 1, mountPoint: '/.dsh-old-root', options: 'rw,relatime' })}\n${mountLine({ id: 31, parent: 30, mountPoint: '/.dsh-old-root/etc', options: 'rw,relatime' })}`
  assert.equal(analyzeMountTable(table).ok, false)
  const report = analyzeMountTable(table, { ignorePrefixes: ['/.dsh-old-root'] })
  assert.equal(report.ok, true, JSON.stringify(report.violations))
})

test('resolveMountForPath picks the deepest reachable mount', () => {
  const entries = parseMountInfo(HEALTHY_TABLE)
  assert.equal(resolveMountForPath(entries, '/etc/passwd').mountPoint, '/')
  assert.equal(resolveMountForPath(entries, '/tmp/x').mountPoint, '/tmp')
  assert.equal(resolveMountForPath(entries, '/dev/pts/0').mountPoint, '/dev/pts')
  assert.equal(resolveMountForPath(entries, '/boot/grub2/grub.cfg').mountPoint, '/boot')
})

/* ---------------------------------------------------------- capabilities */

test('capability parsing and drop analysis', () => {
  const dropped = ['CapInh: 0000000000000000', 'CapPrm: 0000000000000000', 'CapEff: 0000000000000000', 'CapBnd: 0000000000000000'].join('\n')
  assert.equal(analyzeCapabilityDrop(dropped).ok, true)
  const sysAdmin = (1n << BigInt(CAP_SYS_ADMIN)).toString(16).padStart(16, '0')
  const kept = `CapEff: ${sysAdmin}\nCapBnd: ${sysAdmin}\nCapPrm: ${sysAdmin}`
  const analysis = analyzeCapabilityDrop(kept)
  assert.equal(analysis.ok, false)
  assert.ok(analysis.problems.some((problem) => problem.includes('CAP_SYS_ADMIN')))
  assert.equal(hasCapability(parseCapStatus(kept).effective, 'sys_admin'), true)
  assert.equal(hasCapability(parseCapStatus(kept).effective, 20), false)
})

/* -------------------------------------------------------- probe wrapper */

test('probe payload only writes inside DSH_PROBE_ROOT', () => {
  const payload = buildProbePayload({ runId: 'probe' })
  const absoluteWrites = payload.match(/>\s*"[^"]*"/gu) ?? []
  for (const write of absoluteWrites) assert.ok(write.includes('DSH_PROBE_ROOT'), write)
  assert.ok(payload.includes('PROBE_BEGIN') && payload.includes('PROBE_END'))
  assert.ok(payload.includes('mountinfo_b64='))
})

test('probe output parser reads the key=value block', () => {
  const fake = [
    'some banner',
    'PROBE_BEGIN',
    'run_id=probe',
    'mnt_ns=mnt:[4026532571]',
    'mountinfo_b64=MS4gMCAyNTM6MCAvIC8gcm8gLcKg',
    'cap_mount_attempt=EPERM(expected)',
    'PROBE_END',
    'trailing'
  ].join('\n')
  const parsed = parseProbeOutput(fake)
  assert.equal(parsed.complete, true)
  assert.equal(parsed.values.mnt_ns, 'mnt:[4026532571]')
  assert.equal(parsed.values.cap_mount_attempt, 'EPERM(expected)')
  assert.equal(parseProbeOutput('no markers').complete, false)
})

test('dry-run is the default, needs --host, and --execute refuses without opt-in', () => {
  assert.equal(main(['--help']), 0)
  assert.equal(main([]), 2)
  assert.equal(main(['--host', 'example.invalid', '--execute']), 1)
  const options = parseArgs(['--host', 'example.invalid', '--root', ROOT])
  assert.equal(options.execute, false)
  assert.equal(options.allowRemoteWrite, false)
  assert.throws(() => parseArgs(['--nope']), /unknown argument/u)
  assert.throws(() => parseArgs(['--host']), /missing value/u)
})

/* ----------------------------------------------------------- evaluation */

function evidence(overrides = {}) {
  const base = {
    mntNs: 'mnt:[4026532571]',
    capStatus: 'CapPrm: 0000000000000000 CapEff: 0000000000000000 CapBnd: 0000000000000000',
    mountinfo: HEALTHY_TABLE,
    devEntries: 'fd null ptmx pts random shm stderr stdin stdout tty urandom zero',
    devPtsEntries: 'ptmx',
    runEntries: '',
    shmEntries: '',
    payloadSha256: '',
    payloadBytes: '',
    capMountAttempt: 'EPERM(expected)'
  }
  return { ...base, ...overrides }
}

test('evaluate passes a fully isolated run and fails each broken property', () => {
  const payload = buildProbePayload({ runId: 'probe' })
  const good = evidence({ payloadSha256: sha256(payload), payloadBytes: String(Buffer.byteLength(payload, 'utf8')) })
  const second = evidence({ mntNs: 'mnt:[4026539999]' })
  const passing = evaluate({ first: good, second, cleanupCount: 0, payload, payloadSha256: sha256(payload) })
  assert.deepEqual(passing.filter((check) => !check.ok).map((check) => check.id), [], JSON.stringify(passing, null, 2))

  const failing = evaluate({
    first: evidence({
      mntNs: 'mnt:[1]',
      capStatus: 'CapEff: 0000000000200000',
      mountinfo: HEALTHY_TABLE.replace('ro,relatime', 'rw,relatime'),
      devEntries: 'null pts',
      runEntries: 'docker.sock',
      payloadSha256: 'deadbeef',
      payloadBytes: '1',
      capMountAttempt: 'succeeded(UNEXPECTED)'
    }),
    second: evidence({ mntNs: 'mnt:[1]' }),
    cleanupCount: 2,
    payload,
    payloadSha256: sha256(payload)
  })
  const failedIds = failing.filter((check) => !check.ok).map((check) => check.id)
  for (const id of ['p1-namespace', 'p2-root-ro', 'p3-critical-ro', 'p4-dev-minimal', 'p5-caps-dropped', 'p5b-remount-blocked', 'p6-payload-fidelity', 'p7-cleanup']) {
    assert.ok(failedIds.includes(id), `expected ${id} to fail, got ${failedIds.join(',')}`)
  }
})

test('allow list is exact mount points with reasons', () => {
  assert.deepEqual(ALLOWED_RW_MOUNTS.map((rule) => rule.mountPoint), ['/tmp', '/dev/pts'])
  for (const rule of ALLOWED_RW_MOUNTS) assert.ok(rule.reason.length > 10)
})
