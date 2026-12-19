// tmux-backed terminal persistence helpers (0.7.0, aggregate Host only).
//
// A persistent terminal is a detached tmux session named `dsh-ssh-<term id>`
// on the remote host. The PTY channel the user types into is only a *client*
// attached to that session: closing the channel, reloading the page or
// restarting DSH leaves the tmux session (and the shell inside it) alive.
//
// Safety rules encoded here:
//   * only ids produced by randomId('term') are accepted; the tmux name is
//     always derived from a validated id and never from user input;
//   * kill-session is only ever built for an exact `=name` match of an owned
//     `dsh-ssh-` name; `kill-server` is never produced;
//   * every interpolated value is single-quoted for POSIX sh.
//
// The functions are pure (no I/O) so they can be unit-tested and reused.

export const TERMINAL_TMUX_PREFIX = 'dsh-ssh-'

/** `randomId('term')` → `term-<base36 time>-<6 hex>`; only this shape is ours. */
const TERMINAL_TMUX_ID_RE = /^term-[a-z0-9]{1,16}-[a-f0-9]{6,32}$/u

/** True when `id` is a terminal id this plugin could have generated. */
export function terminalIsTmuxId(id) {
  return typeof id === 'string' && TERMINAL_TMUX_ID_RE.test(id)
}

/** tmux session name for a validated terminal id. Throws for anything else. */
export function terminalTmuxName(id) {
  if (!terminalIsTmuxId(id)) throw new Error('invalid terminal id')
  return `${TERMINAL_TMUX_PREFIX}${id}`
}

/** POSIX single-quote a value for sh. */
export function terminalShellQuote(value) {
  return `'${String(value ?? '').replace(/'/gu, "'\\''")}'`
}

/** Probe command: exit 0 + `tmux N.N` on stdout only when tmux is installed. */
export function terminalTmuxProbeCommand() {
  return 'command -v tmux >/dev/null 2>&1 && tmux -V'
}

/**
 * Create a detached tmux session. `cwd` is only passed when it is a real path
 * (empty or `~` means "start in the login shell's home").
 */
export function terminalTmuxNewSessionCommand(name, cwd = '') {
  const target = terminalShellQuote(name)
  const dir = typeof cwd === 'string' ? cwd : ''
  const base = `tmux new-session -d -s ${target}`
  if (!dir || dir === '~') return base
  return `${base} -c ${terminalShellQuote(dir)}`
}

/** Command typed into the fresh login shell to attach to the session. */
export function terminalTmuxAttachCommand(name) {
  return `exec tmux attach-session -t ${terminalShellQuote(`=${name}`)}`
}

/** Bytes written to the PTY stream: the attach command plus Enter (CR). */
export function terminalTmuxAttachInput(name) {
  return `${terminalTmuxAttachCommand(name)}\r`
}

export function terminalTmuxHasSessionCommand(name) {
  return `tmux has-session -t ${terminalShellQuote(`=${name}`)}`
}

export function terminalTmuxKillSessionCommand(name) {
  return `tmux kill-session -t ${terminalShellQuote(`=${name}`)}`
}

export function terminalTmuxListSessionsCommand() {
  return "tmux list-sessions -F '#{session_name}'"
}

/** Terminal ids from `tmux list-sessions` output; foreign sessions are ignored. */
export function terminalTmuxIdsFromList(stdout) {
  const ids = []
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const name = line.trim()
    if (!name.startsWith(TERMINAL_TMUX_PREFIX)) continue
    const id = name.slice(TERMINAL_TMUX_PREFIX.length)
    if (terminalIsTmuxId(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}
