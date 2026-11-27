// Planning primitives for a per-exec mount-namespace isolation probe.
//
// SCOPE -- read this before using anything here:
//
//   * This module builds and inspects commands. It does not open connections
//     and it does not execute anything on a host.
//   * The shell side (`ISOLATION_ENTER_SCRIPT`) is a *design* that has NOT been
//     verified on the real host. It is kept here so the next phase can run it
//     once a host is available. Do not treat its presence as evidence.
//   * Nothing in this module, and nothing the probe does, may use
//     open-for-write, truncation or any other "try to write and see" trick as
//     ground truth for read-only-ness. The only accepted evidence is
//     `/proc/self/mountinfo` (plus `findmnt`-style readers of the same data)
//     parsed as a mount table. See `analysis/0.5.0-acceptance/isolation-probe-report.md`
//     for the incident that produced this rule.
//
// What the design intends to establish, per exec:
//
//   1. A private mount namespace (`unshare --mount --propagation private`).
//   2. A clone of the host tree (`mount --rbind / ...`), every cloned mount
//      remounted read-only, except the single `/tmp` mount which stays writable.
//   3. The clone becomes the namespace root via `pivot_root`, so absolute path
//      resolution cannot reach the old writable host tree. (A bind mount on `/`
//      does *not* do this: absolute lookups still start at the pre-existing
//      root mount, which is exactly why an earlier attempt left `/etc`
//      writable.)
//   4. `pivot_root` also detaches the old root, which is then lazily unmounted.
//   5. `/dev` is replaced by a minimal tree built inside the probe root
//      (null/zero/random/urandom/tty/ptmx plus fd/stdin/stdout/stderr symlinks
//      and a fresh devpts at /dev/pts); `/run` and `/dev/shm` are covered with
//      empty read-only directories.
//   6. `setpriv` drops every capability (bounding set included, so setuid-root
//      binaries cannot regain them) before the payload runs.
//
// Known and accepted limitations (see the report):
//
//   * SFTP is a separate SSH subchannel and never enters the namespace. Any
//     file API that still uses SFTP is outside this isolation.
//   * A payload that is allowed to run arbitrary privileged code could reach
//     host paths through `/proc/<host-pid>/root` (the probe keeps the host PID
//     namespace). This is a dev harness for our own code, not a sandbox for
//     hostile code.
//   * The probe root itself is the only writable path; everything the probe
//     creates lives under it.

import { posix } from 'node:path'

export const PROBE_ROOT_PREFIX = 'dsh-ssh-isolation-probe'
export const PROBE_ROOT_TEMPLATE = `/tmp/${PROBE_ROOT_PREFIX}.XXXXXX`
export const PROBE_ROOT_RE = /^\/tmp\/dsh-ssh-isolation-probe\.[A-Za-z0-9]{6}$/u
export const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/u
export const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u
export const SCRATCH_RELATIVE = 'ns'

export const SFTP_ISOLATION_NOTE = [
  'SFTP never enters the mount namespace: it is a separate SSH subsystem channel',
  'served by sshd, not by the isolated exec path. Mount isolation therefore says',
  'nothing about SFTP uploads/downloads. Any file read or write that still goes',
  'through `sftp`/`SSHPool.upload`/`SSHPool.writeFile` is OUTSIDE this isolation',
  'and must not be described as safe. Before the live harness is enabled, file',
  'access has to move to the isolated exec path (or stay disabled).'
].join(' ')

export const MOUNT_EVIDENCE_NOTE = [
  'Read-only-ness is proven by parsing /proc/self/mountinfo only. The probe never',
  'opens a path for writing, never truncates and never relies on "try it and see".'
].join(' ')

// The only mounts that may be writable inside the isolated exec. Each entry is an
// exact mount point (never a prefix) plus an optional fstype constraint, and each
// carries the reason it is allowed. `/tmp` is the persistent writable path the
// harness needs across execs; `/dev/pts` is a *fresh* devpts instance created
// inside the probe root (pty allocation writes slave nodes into the devpts
// superblock, so it cannot be read-only) and holds no host data.
export const ALLOWED_RW_MOUNTS = Object.freeze([
  Object.freeze({
    mountPoint: '/tmp',
    fstype: null,
    reason: 'only persistent writable path; the probe root lives here'
  }),
  Object.freeze({
    mountPoint: '/dev/pts',
    fstype: 'devpts',
    reason: 'fresh devpts instance created inside the probe root; pty allocation needs a writable devpts, no host data'
  })
])

export const CAP_SYS_ADMIN = 21
export const CAP_NAMES = Object.freeze({
  chown: 0,
  dac_override: 1,
  dac_read_search: 2,
  fowner: 3,
  fsetid: 4,
  kill: 5,
  setgid: 6,
  setuid: 7,
  setpcap: 8,
  linux_immutable: 9,
  net_bind_service: 10,
  net_broadcast: 11,
  net_admin: 12,
  net_raw: 13,
  ipc_lock: 14,
  ipc_owner: 15,
  sys_module: 16,
  sys_rawio: 17,
  sys_chroot: 18,
  sys_ptrace: 19,
  sys_pacct: 20,
  sys_admin: 21,
  sys_boot: 22,
  sys_nice: 23,
  sys_resource: 24,
  sys_time: 25,
  sys_tty_config: 26,
  mknod: 27,
  lease: 28,
  audit_write: 29,
  audit_control: 30,
  setfcap: 31
})

function fail(message, code, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

/* ------------------------------------------------------------------ tokens */

/** True when a token can be embedded in a `sh -c` line without quoting. */
export function isShellInert(token) {
  return /^[A-Za-z0-9/._:+@=-]+$/u.test(String(token ?? ''))
}

/**
 * POSIX single-quote wrapping. Used for values that are already validated, and
 * for arbitrary text in tests. Refuses NUL (cannot appear in argv) and does not
 * attempt to escape anything else.
 */
export function shSingleQuote(text) {
  const value = String(text ?? '')
  if (value.includes('\0')) throw fail('shell argument must not contain NUL', 'e2e-isolation-invalid-argument')
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

export function assertProbeRoot(root) {
  const value = String(root || '')
  if (!PROBE_ROOT_RE.test(value)) {
    throw fail(
      `probe root must be a fresh \`mktemp -d ${PROBE_ROOT_TEMPLATE}\` directory, got: ${value || '(empty)'}`,
      'e2e-isolation-invalid-root',
      { root: value }
    )
  }
  if (value.split('/').includes('..')) throw fail(`probe root must not contain "..": ${value}`, 'e2e-isolation-invalid-root', { root: value })
  return value
}

export function assertRunId(runId) {
  const value = String(runId || '')
  if (!RUN_ID_RE.test(value)) throw fail(`run id must match ${RUN_ID_RE}: ${value || '(empty)'}`, 'e2e-isolation-invalid-run-id', { runId: value })
  return value
}

/* ---------------------------------------------------------------- payload */

/**
 * Base64 of the payload bytes. Base64 is the transport because its alphabet
 * (`A-Z a-z 0-9 + / =`) contains no shell metacharacter, so the outer shells on
 * the way to the remote side cannot interpret the payload even though the
 * remote `sh -c` re-parses the command line.
 */
export function encodePayload(text) {
  if (typeof text !== 'string') throw fail('payload must be a string', 'e2e-isolation-invalid-payload')
  const bytes = Buffer.from(text, 'utf8')
  if (!bytes.length) throw fail('payload must not be empty', 'e2e-isolation-invalid-payload')
  return bytes.toString('base64')
}

export function decodePayload(base64) {
  const value = String(base64 ?? '')
  if (!BASE64_RE.test(value)) throw fail(`payload argument is not base64: ${value.slice(0, 40)}`, 'e2e-isolation-invalid-payload')
  return Buffer.from(value, 'base64').toString('utf8')
}

/**
 * The command sshd hands to the remote login shell. Every argument is either a
 * fixed literal or validated-then-single-quoted, and the payload itself only
 * travels as the single base64 argument, so quotes, newlines, `$()`, backticks
 * and semicolons in the payload are never seen by any shell parser.
 */
export function buildExecCommand({ root, runId, payload }) {
  const probeRoot = assertProbeRoot(root)
  const id = assertRunId(runId)
  const payloadBase64 = encodePayload(payload)
  if (!BASE64_RE.test(payloadBase64)) throw fail('encoded payload is not base64', 'e2e-isolation-invalid-payload')
  const enterPath = posix.join(probeRoot, 'enter.sh')
  const command = `sh ${shSingleQuote(enterPath)} ${payloadBase64} ${shSingleQuote(probeRoot)} ${shSingleQuote(id)}`
  return { command, payloadBase64, enterPath, probeRoot, runId: id }
}

/** The command that creates the unique probe root; its stdout is the root path. */
export function buildProbeRootCommand() {
  return `mktemp -d ${PROBE_ROOT_TEMPLATE}`
}

/**
 * Upload `ISOLATION_ENTER_SCRIPT` to `<root>/enter.sh`; the body arrives on stdin
 * so the script bytes never pass through a shell parser. The root path is a
 * positional parameter, not interpolated into the `-c` string.
 */
export function buildEnterUploadCommand({ root }) {
  const probeRoot = assertProbeRoot(root)
  return `sh -c 'umask 077; mkdir -p "$1"; cat > "$1/enter.sh"' dsh-ssh-isolation ${shSingleQuote(probeRoot)}`
}

/** Remove the probe root and prove nothing else with that prefix is left. */
export function buildCleanupCommand({ root }) {
  const probeRoot = assertProbeRoot(root)
  return `rm -rf -- ${shSingleQuote(probeRoot)}; ls -d /tmp/${PROBE_ROOT_PREFIX}.* 2>/dev/null | wc -l`
}

/**
 * Parse a command line back into argv using shell quoting rules that matter
 * here: single-quoted literals, backslash-escaped single quotes, and unquoted
 * runs. Any shell metacharacter outside quotes (`;` `|` `&` `$` backtick `<`
 * `>` newline ...) makes it throw, which is exactly the property the tests use
 * to prove that a hostile payload cannot escape its single argument.
 */
export function parseSingleQuotedCommand(command) {
  const text = String(command ?? '')
  const metacharacters = new Set([';', '|', '&', '$', '`', '<', '>', '(', ')', '{', '}', '*', '?', '[', ']', '~', '#', '!', '\\', '"', '\n'])
  const argv = []
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === ' ' || char === '\t') { index += 1; continue }
    if (char === "'") {
      let value = ''
      index += 1
      while (index < text.length) {
        if (text[index] === "'") {
          if (text.startsWith("'\\''", index)) { value += "'"; index += 4; continue }
          index += 1
          break
        }
        value += text[index]
        index += 1
      }
      argv.push(value)
      continue
    }
    let value = ''
    while (index < text.length && text[index] !== ' ' && text[index] !== '\t' && text[index] !== "'") {
      if (metacharacters.has(text[index])) {
        throw fail(`command contains shell metacharacter ${JSON.stringify(text[index])} at ${index}: ${text.slice(0, 48)}`, 'e2e-isolation-unquoted-token')
      }
      value += text[index]
      index += 1
    }
    argv.push(value)
  }
  return argv
}

/* -------------------------------------------------------------- mountinfo */

const OCTAL_ESCAPE = /\\([0-7]{3})/gu

/** Decode the kernel's octal escapes (`\040` space, `\011` tab, `\012` newline, `\134` backslash). */
export function decodeMountField(field) {
  return String(field ?? '').replace(OCTAL_ESCAPE, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)))
}

/**
 * Parse `/proc/self/mountinfo`. Returns one entry per mount, in file order:
 * `{ id, parent, device, root, mountPoint, options, fstype, source, optional }`.
 */
export function parseMountInfo(text) {
  const entries = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    const fields = line.split(' ')
    const separator = fields.indexOf('-')
    if (separator < 6) continue
    const [id, parent, device, root, mountPoint, options] = fields
    entries.push({
      id: Number(id),
      parent: Number(parent),
      device,
      root: decodeMountField(root),
      mountPoint: decodeMountField(mountPoint),
      options,
      fstype: fields[separator + 1],
      source: decodeMountField(fields[separator + 2]),
      optional: fields.slice(6, separator)
    })
  }
  return entries
}

export function isReadOnlyMount(entry) {
  return String(entry?.options || '').split(',').includes('ro')
}

function isUnder(candidate, base) {
  if (base === '/') return candidate === '/' || candidate.startsWith('/')
  return candidate === base || candidate.startsWith(`${base}/`)
}

/**
 * Mounts that the namespace can actually reach.
 *
 * The mount table is a tree keyed by mount id, but the same mount point can carry
 * several stacked mounts; only the newest (highest id) is visible, and children
 * of a hidden mount are unreachable as well. Starting from the namespace root
 * (the mounts whose mount point is `/`) this walks the reachable part of the tree.
 *
 * `ignorePrefixes` drops subtrees that are known bookkeeping (the detached old
 * root after `pivot_root`); those mounts may linger in mountinfo until their last
 * reference goes away even though no path can reach them.
 */
export function reachableMounts(entries, { ignorePrefixes = [] } = {}) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const children = new Map()
  for (const entry of entries) {
    if (!children.has(entry.parent)) children.set(entry.parent, [])
    children.get(entry.parent).push(entry)
  }
  const rootsAtSlash = entries.filter((entry) => entry.mountPoint === '/')
  const start = rootsAtSlash.length ? [rootsAtSlash.reduce((best, entry) => (entry.id > best.id ? entry : best))] : []
  const ignored = (entry) => ignorePrefixes.some((prefix) => isUnder(entry.mountPoint, prefix) || entry.mountPoint === prefix)
  const reachable = []
  const seen = new Set()
  const queue = [...start]
  while (queue.length) {
    const entry = queue.shift()
    if (seen.has(entry.id) || ignored(entry)) continue
    seen.add(entry.id)
    reachable.push(entry)
    const kids = (children.get(entry.id) || []).filter((child) => !seen.has(child.id) && !ignored(child))
    const topmost = new Map()
    for (const child of kids) {
      const current = topmost.get(child.mountPoint)
      if (!current || child.id > current.id) topmost.set(child.mountPoint, child)
    }
    for (const child of topmost.values()) queue.push(child)
  }
  return reachable
}

/** The mount that a path resolves to, following the reachable table (deepest wins). */
export function resolveMountForPath(entries, targetPath, options = {}) {
  const path = String(targetPath || '')
  const reachable = reachableMounts(entries, options)
  let best = null
  for (const entry of reachable) {
    if (!isUnder(path, entry.mountPoint)) continue
    if (!best || entry.mountPoint.length > best.mountPoint.length) best = entry
    else if (entry.mountPoint.length === best.mountPoint.length && entry.id > best.id) best = entry
  }
  return best || null
}

function allowedRwMatch(entry, allowedRw) {
  return allowedRw.some((rule) => rule.mountPoint === entry.mountPoint && (!rule.fstype || rule.fstype === entry.fstype))
}

/**
 * Structural read-only check of a mount table.
 *
 * Every *reachable* mount must be `ro` except the explicitly allowed writable
 * mount points (exact path match, never a prefix). The `/tmp` rule is checked by
 * exact mount point, so a writable `/tmp/anything` still fails.
 */
export function analyzeMountTable(text, { allowedRw = ALLOWED_RW_MOUNTS, ignorePrefixes = [], requireTmpWritable = true } = {}) {
  const entries = parseMountInfo(text)
  const reachable = reachableMounts(entries, { ignorePrefixes })
  const violations = []
  const rwMountPoints = []
  let roCount = 0
  for (const entry of reachable) {
    if (isReadOnlyMount(entry)) { roCount += 1; continue }
    rwMountPoints.push(entry.mountPoint)
    if (!allowedRwMatch(entry, allowedRw)) {
      violations.push({
        mountPoint: entry.mountPoint,
        fstype: entry.fstype,
        options: entry.options,
        id: entry.id,
        reason: 'reachable mount is writable and is not an allowed writable path'
      })
    }
  }
  const tmpMount = resolveMountForPath(entries, '/tmp', { ignorePrefixes })
  const tmpWritable = Boolean(tmpMount) && !isReadOnlyMount(tmpMount)
  if (requireTmpWritable && !tmpWritable) {
    violations.push({
      mountPoint: tmpMount?.mountPoint ?? '(none)',
      fstype: tmpMount?.fstype ?? '',
      options: tmpMount?.options ?? '',
      id: tmpMount?.id ?? 0,
      reason: '/tmp must stay writable for the probe root'
    })
  }
  return {
    entries,
    reachable,
    roCount,
    rwMountPoints,
    tmpWritable,
    tmpMountPoint: tmpMount?.mountPoint ?? null,
    violations,
    ok: violations.length === 0
  }
}

/** Read-only view of the current process's mount table (host side, no writes). */
export function analyzeMountTableText(text, options) {
  return analyzeMountTable(text, options)
}

/* ------------------------------------------------------------ capabilities */

export function parseCapStatus(text) {
  const caps = { permitted: 0n, effective: 0n, bounding: 0n, inheritable: 0n, ambient: 0n }
  const map = { CapPrm: 'permitted', CapEff: 'effective', CapBnd: 'bounding', CapInh: 'inheritable', CapAmb: 'ambient' }
  for (const line of String(text ?? '').split('\n')) {
    const match = /^(Cap(?:Prm|Eff|Bnd|Inh|Amb)):\s*([0-9a-fA-F]+)/u.exec(line.trim())
    if (!match) continue
    caps[map[match[1]]] = BigInt(`0x${match[2]}`)
  }
  return caps
}

export function hasCapability(mask, capability) {
  const bit = typeof capability === 'number' ? BigInt(capability) : BigInt(CAP_NAMES[capability] ?? -1)
  if (bit < 0n) return false
  return (BigInt(mask) & (1n << bit)) !== 0n
}

/**
 * The payload must run without CAP_SYS_ADMIN (and without any other capability,
 * since the bounding set is cleared: a setuid-root binary re-exec is masked by
 * the bounding set as well).
 */
export function analyzeCapabilityDrop(capStatusText) {
  const caps = parseCapStatus(capStatusText)
  const problems = []
  if (hasCapability(caps.effective, CAP_SYS_ADMIN)) problems.push('CAP_SYS_ADMIN is still effective')
  if (hasCapability(caps.bounding, CAP_SYS_ADMIN)) problems.push('CAP_SYS_ADMIN is still in the bounding set')
  if (caps.effective !== 0n) problems.push(`effective capability mask is not empty: 0x${caps.effective.toString(16)}`)
  if (caps.permitted !== 0n) problems.push(`permitted capability mask is not empty: 0x${caps.permitted.toString(16)}`)
  return { caps, problems, ok: problems.length === 0 }
}

/* -------------------------------------------------------- the shell design */

// UNVERIFIED DESIGN. The shell side of the isolation, kept as a string so the
// probe can upload it and so the unit tests can assert on the checklist
// (`pivot_root`, `--rbind`, private propagation, read-only remount loop, minimal
// /dev, capability drop, and the absence of any write outside the probe root).
//
// Arguments: $1 = base64 payload, $2 = probe root, $3 = run id.
export const ISOLATION_ENTER_SCRIPT = String.raw`#!/bin/sh
# Per-exec isolation inside a private mount namespace.
# UTF-8 is deliberately absent: this file is transported base64-encoded and
# decoded by the caller, so it never passes through a shell parser.
set -eu
payload_b64=$1
probe_root=$2
run_id=$3

case "$probe_root" in
  /tmp/dsh-ssh-isolation-probe.??????) ;;
  *) printf 'refusing: probe root must be a fresh mktemp root, got %s\n' "$probe_root" >&2; exit 64 ;;
esac
case "$run_id" in
  [a-z0-9]*) ;;
  *) printf 'refusing: bad run id %s\n' "$run_id" >&2; exit 64 ;;
esac

umask 077
scratch=$probe_root/ns/$run_id
mkdir -p "$scratch"
payload=$scratch/payload.sh
printf '%s' "$payload_b64" | base64 -d > "$payload"
chmod 700 "$payload"

# --- 1. private propagation ------------------------------------------------
mount --make-rprivate /

# --- 2. /tmp becomes its own writable mount --------------------------------
# /tmp is usually part of /, so it needs its own mount before the clone is made
# read-only; the clone then carries it as a separate writable mount.
mount --bind /tmp /tmp
mount -o remount,bind,rw /tmp

# --- 3. minimal /dev built inside the probe root ---------------------------
mkdir -p "$scratch/dev/pts" "$scratch/dev/shm" "$scratch/empty-run" "$scratch/empty-shm"
mknod "$scratch/dev/null" c 1 3
mknod "$scratch/dev/zero" c 1 5
mknod "$scratch/dev/random" c 1 8
mknod "$scratch/dev/urandom" c 1 9
mknod "$scratch/dev/tty" c 5 0
chmod 666 "$scratch/dev/null" "$scratch/dev/zero" "$scratch/dev/random" "$scratch/dev/urandom" "$scratch/dev/tty"
ln -s pts/ptmx "$scratch/dev/ptmx"
ln -s /proc/self/fd "$scratch/dev/fd"
ln -s /proc/self/fd/0 "$scratch/dev/stdin"
ln -s /proc/self/fd/1 "$scratch/dev/stdout"
ln -s /proc/self/fd/2 "$scratch/dev/stderr"
# A fresh devpts instance: pty allocation writes slave nodes into the devpts
# superblock, so this mount must stay writable. It carries no host data.
mount -t devpts -o newinstance,ptmxmode=0666,mode=0620,gid=5 devpts "$scratch/dev/pts"
# /dev/shm is an empty read-only directory: no host tmpfs, no leftover sockets.
mount --bind "$scratch/empty-shm" "$scratch/dev/shm"
mount -o remount,bind,ro "$scratch/dev/shm"

# --- 4. clone the host tree and make the clone read-only -------------------
new_root=$scratch/newroot
mkdir -p "$new_root/.dsh-old-root"
mount --rbind / "$new_root"
mount --make-rprivate "$new_root"

# Every mount of the clone becomes read-only except its /tmp mount. Paths here
# are inside the clone we just built (bookkeeping, not a safety classification):
# the decision is made per mount entry from /proc/self/mountinfo.
awk -v root="$new_root" '{ print $5 }' /proc/self/mountinfo |
  sed 's/\\040/ /g' |
  while IFS= read -r mount_point; do
    case "$mount_point" in
      "$root/tmp"|"$root/tmp/"*) continue ;;
      "$root"|"$root"/*) mount -o remount,bind,ro "$mount_point" ;;
    esac
  done

# --- 5. replace /dev and /run inside the clone -----------------------------
mount --rbind "$scratch/dev" "$new_root/dev"
mount -o remount,bind,ro "$new_root/dev"
mount --bind "$scratch/empty-run" "$new_root/run"
mount -o remount,bind,ro "$new_root/run"

# Refuse to continue unless every clone mount that is not /tmp is read-only.
bad=$(awk '{ print $5" "$6 }' /proc/self/mountinfo |
  sed 's/\\040/ /g' |
  awk -v root="$new_root" '
    index($1, root) == 1 && $1 != root"/tmp" && $2 !~ /(^|,)ro(,|$)/ { print $1 }
  ')
if [ -n "$bad" ]; then
  printf 'refusing to pivot: writable clone mounts:\n%s\n' "$bad" >&2
  exit 65
fi

# --- 6. pivot into the clone ----------------------------------------------
# pivot_root wants put_old on a different mount than new_root, so bind it first.
mount --bind "$new_root/.dsh-old-root" "$new_root/.dsh-old-root"
pivot_root "$new_root" "$new_root/.dsh-old-root"
cd /
umount -l /.dsh-old-root

# --- 7. drop every capability, then run the payload -----------------------
# The bounding set is cleared too, so a setuid-root re-exec cannot bring
# CAP_SYS_ADMIN back and remount anything.
DSH_PROBE_ROOT=$probe_root
export DSH_PROBE_ROOT
exec setpriv --reuid=0 --regid=0 --clear-groups \
  --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs \
  /bin/sh "$payload"
`

/* ----------------------------------------------------------------- the plan */

/**
 * Ordered plan for one isolated exec. Each step carries the exact command that
 * would be sent over ssh; the probe prints these instead of running them.
 */
export function buildIsolationPlan({ root, runId, payload }) {
  const probeRoot = assertProbeRoot(root)
  const id = assertRunId(runId)
  const exec = buildExecCommand({ root: probeRoot, runId: id, payload })
  return [
    {
      id: 'create-root',
      title: 'create the unique probe root',
      command: buildProbeRootCommand(),
      captureStdout: true,
      note: 'must print a fresh /tmp/dsh-ssh-isolation-probe.XXXXXX path'
    },
    {
      id: 'upload-enter',
      title: 'upload the namespace entry script',
      command: buildEnterUploadCommand({ root: probeRoot }),
      stdin: ISOLATION_ENTER_SCRIPT,
      note: 'body travels on stdin; it is never embedded in a shell command line'
    },
    {
      id: 'exec-isolated',
      title: 'run the probe payload inside the isolated exec',
      command: exec.command,
      stdin: '',
      note: 'payload travels as the single base64 argument; see parseSingleQuotedCommand'
    },
    {
      id: 'cleanup',
      title: 'remove the probe root and count leftovers',
      command: buildCleanupCommand({ root: probeRoot }),
      captureStdout: true,
      note: 'the count must be 0'
    }
  ]
}

/** ssh argv for a command; the command stays one argv element (no local shell). */
export function buildSshArgs({ target, port = 22, command, extra = [] }) {
  const destination = String(target || '')
  if (!/^[A-Za-z0-9._:@/-]+$/u.test(destination)) throw fail(`invalid ssh target: ${destination}`, 'e2e-isolation-invalid-target')
  const argv = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']
  if (port && port !== 22) argv.push('-p', String(port))
  argv.push(...extra, destination, command)
  return { file: 'ssh', argv }
}

/**
 * Payload used by the probe. Everything it does is either a read (mount table,
 * capability mask, directory listings, hashes) or a write inside the probe root
 * that `DSH_PROBE_ROOT` names. It never tries to write anywhere else, and its
 * capability check is a *mount attempt inside the probe root* that is expected
 * to fail: that is the positive evidence that CAP_SYS_ADMIN is gone.
 */
export function buildProbePayload({ runId }) {
  const id = assertRunId(runId)
  return String.raw`# probe payload for run ${id}
set -u
echo "PROBE_BEGIN"
echo "run_id=${id}"
echo "payload_sha256=$(sha256sum "$0" | cut -d' ' -f1)"
echo "payload_bytes=$(wc -c < "$0" | tr -d ' ')"
echo "mnt_ns=$(readlink /proc/self/ns/mnt)"
echo "caps=$(grep -E '^Cap(Eff|Bnd|Prm):' /proc/self/status | tr '\n' ' ')"
echo "mountinfo_b64=$(base64 -w0 /proc/self/mountinfo)"
echo "dev_entries=$(ls -A /dev | tr '\n' ' ')"
echo "dev_pts_entries=$(ls -A /dev/pts | tr '\n' ' ')"
echo "run_entries=$(ls -A /run | tr '\n' ' ')"
echo "shm_entries=$(ls -A /dev/shm | tr '\n' ' ')"
echo "proc_self_root=$(readlink /proc/self/root)"
if [ -n "$DSH_PROBE_ROOT" ]; then
  echo "probe_root=$DSH_PROBE_ROOT"
  # the only write the payload performs: a canary inside the probe root
  if : > "$DSH_PROBE_ROOT/canary.${id}" 2>/dev/null; then echo "canary=ok"; else echo "canary=failed"; fi
  # expected-to-fail mount attempt proves CAP_SYS_ADMIN is gone; even if it
  # unexpectedly succeeded it would only touch the probe root
  mkdir -p "$DSH_PROBE_ROOT/cap-attempt" 2>/dev/null || true
  if mount -t tmpfs tmpfs "$DSH_PROBE_ROOT/cap-attempt" 2>/dev/null; then
    echo "cap_mount_attempt=succeeded(UNEXPECTED)"
    umount "$DSH_PROBE_ROOT/cap-attempt" 2>/dev/null || true
  else
    echo "cap_mount_attempt=EPERM(expected)"
  fi
else
  echo "probe_root=(unset)"
  echo "canary=skipped"
  echo "cap_mount_attempt=skipped"
fi
echo "PROBE_END"
`
}