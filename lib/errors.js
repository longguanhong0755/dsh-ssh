// One place that turns a failure into something a person can act on.
//
// The Host already attaches machine codes to the failures it raises
// (`remote-authentication-failed`, `source-server-update-in-progress`, …).

// This module adds the part the raw message never carries: the next action.
// JSON routes keep sending `{ok:false,error,code?,hint?,hintEn?,retryable?}` so
// older clients are unaffected, and the wizard renders `hint` under the reason
// line. A failure that names the part of the chain that broke also gains an
// optional `stage` (spec T) and, when the producer named one, an `action`
// token; `retryable` stays the authority for whether a retry is offered.

/** Known codes: a one-line next action in both UI languages. */
export const ERROR_CATALOG = {
  'remote-authentication-failed': {
    hint: '检查用户名、密码或私钥；确认服务器允许这种登录方式（PasswordAuthentication / PubkeyAuthentication）。',
    hintEn: 'Check the user, password or key, and that the server allows this login method.',
    // Bad credentials need the user (spec T: action `edit-credentials`); a
    // retry button would only repeat the same rejected login.
    retryable: false
  },
  'remote-authentication-unsupported': {
    hint: '服务器只接受交互式二次验证，改用私钥登录，或在服务器上关闭该验证方式。',
    hintEn: 'The server only offers interactive verification; use a private key or disable it on the server.',
    retryable: false
  },
  'remote-authentication-key-missing': {
    hint: '这台设备的凭据没有读到（系统凭据库可能已锁定），重新输入一次密码或私钥口令。',
    hintEn: 'The stored credential could not be read; enter the password or passphrase again.',
    // The next step is re-entering the credential (`edit-credentials`), not a retry.
    retryable: false
  },
  'ssh-agent-unavailable': {
    hint: '没有检测到可用的 ssh-agent。先启动 ssh-agent 并用 ssh-add 加载私钥，再重试；或改用私钥登录。',
    hintEn: 'No ssh-agent was found. Start ssh-agent, add your key with ssh-add, then retry; or sign in with a private key instead.',
    // The fix is to start the agent or change the auth method, not to retry the
    // same attempt: a retry would hit the same missing socket.
    retryable: false
  },
  'remote-connection-timeout': {
    hint: '确认地址和端口正确、sshd 正在监听，并检查本机或云安全组的防火墙。',
    hintEn: 'Check the address and port, that sshd is listening, and any firewall or security group.',
    retryable: true
  },
  'remote-connection-closed': {
    hint: '连接在握手完成前被关闭：多半是端口写错、被防火墙重置，或服务器拒绝了该客户端。',
    hintEn: 'The connection closed before the handshake finished; usually a wrong port, a firewall reset, or a refused client.',
    retryable: true
  },
  'remote-host-key-changed': {
    hint: '主机密钥与上次记录不一致。确认这台机器确实重装过，再在设备详情里更新指纹。',
    hintEn: 'The host key changed. Confirm the machine was reinstalled, then update the fingerprint in the device details.',
    retryable: false
  },
  'known-host-not-found': {
    hint: '这条主机密钥记录已经不存在（可能刚被删除或已过期），刷新列表即可。',
    hintEn: 'This host-key record no longer exists (it may have just been deleted or expired). Refresh the list.',
    retryable: false
  },
  'remote-host-not-found': {
    hint: '主机名解析失败，检查拼写，或直接填 IP 地址。',
    hintEn: 'The host name did not resolve; check the spelling or use an IP address.',
    retryable: true
  },
  'remote-host-unreachable': {
    hint: '网络不通或端口未开放：先在终端试一次 ssh，再检查防火墙和 SSH 服务。',
    hintEn: 'The host is unreachable: try ssh in a terminal, then check the firewall and SSH service.',
    retryable: true
  },
  'source-server-update-in-progress': {
    hint: '另一台桌面正在更新这台设备的远端服务，等它完成后再重试。',
    hintEn: 'Another desktop is updating this device; retry when it finishes.',
    retryable: true
  },
  'preflight-failed': {
    hint: '按上面的检查项处理后再试：换 Linux 目标、清理磁盘、确认主目录可写，或改用「本机下载后上传」。',
    hintEn: 'Fix the failing checks first: a Linux target, free disk, a writable home, or download-locally mode.',
    retryable: true
  },
  'runtime-unsupported-platform': {
    hint: '远端服务依赖 Linux 的 systemd/setsid；请使用 Linux 主机、WSL 或 Docker。',
    hintEn: 'The remote service needs Linux systemd/setsid; use a Linux host, WSL or Docker.',
    retryable: false
  },
  'runtime-node-engine': {
    hint: '远端 Node 版本低于这个 dsh 版本的要求。允许插件安装便携 Node，或先升级远端 Node。',
    hintEn: 'The remote Node is older than this dsh build requires. Allow the portable Node, or upgrade Node on the host.',
    retryable: true
  },
  'runtime-registry-unreachable': {
    hint: '远端访问不了 npm 镜像。把安装方式改成「本机下载后上传」，或换一个镜像地址。',
    hintEn: 'The host cannot reach the npm registry. Switch to download-locally-then-upload, or change the mirror.',
    retryable: true
  },
  'runtime-sudo-required': {
    hint: '安装系统服务需要 root 或 sudo。换用 root 账号，或让插件退回 setsid 方式运行。',
    hintEn: 'Installing the system service needs root or sudo. Use root, or let the plugin fall back to setsid.',
    retryable: true
  },
  'runtime-no-service-manager': {
    hint: '这台机器没有 systemd，服务会用 setsid + crontab 常驻；如果也没装 crontab，重启后需要手动重连。',
    hintEn: 'No systemd here; the service runs under setsid + crontab. Without crontab it must be reconnected after a reboot.',
    retryable: true
  },
  'runtime-disk-low': {
    hint: '远端主目录剩余空间不足（需要约 300 MB）。清理后重试。',
    hintEn: 'The remote home is low on space (about 300 MB needed). Free space and retry.',
    retryable: true
  },
  'runtime-port-in-use': {
    hint: '目标端口已被占用。删掉这个项目后重新创建，插件会换一个空闲端口。',
    hintEn: 'The port is already in use. Recreate the project so the plugin picks a free port.',
    retryable: true
  },
  'runtime-install-failed': {
    hint: '安装 npm 包失败，展开日志看最后几行；常见原因是镜像不可达或磁盘满。',
    hintEn: 'Installing the npm package failed; expand the log for the last lines (registry or disk).',
    retryable: true
  },
  'runtime-permission': {
    hint: '远端目录不可写。确认登录用户对主目录有写权限。',
    hintEn: 'The remote directory is not writable for this user.',
    retryable: false
  },
  'terminal-limit': {
    hint: '同时打开的终端数量已达上限。先关掉不用的终端，等它断开后再开新的。',
    hintEn: 'The open-terminal limit is reached. Close a terminal you no longer use, then open a new one.',
    retryable: true
  },
  'terminal-offline': {
    hint: '终端没能打开远端通道。确认设备在线后点「重新连接」；仍失败就看设备详情里的连接错误。',
    hintEn: 'The terminal could not open a channel to the host. Confirm the device is online and reconnect; if it still fails, read the connection error in the device details.',
    retryable: true
  },
  'terminal-closed': {
    hint: '终端已经关闭（连接断开或会话结束）。需要继续操作就重新打开一个终端；远端正在运行的任务不受影响。',
    hintEn: 'This terminal is already closed (connection dropped or session ended). Open a new terminal to continue; remote tasks are unaffected.',
    retryable: false
  },
  'forward-bind-failed': {
    hint: '本机监听端口被占用。关掉占用它的程序，或让插件换一个空闲的本地端口。',
    hintEn: 'The local listen port is taken. Free it, or let the plugin pick another free local port.',
    retryable: true
  },
  'forward-remote-denied': {
    hint: '远端 sshd 不允许端口转发（AllowTcpForwarding 关闭），或该端口在这个用户下不可绑定。在服务器上放开转发，或换一个端口。',
    hintEn: 'The remote sshd refused the forward (AllowTcpForwarding is off, or the port is not bindable for this user). Enable forwarding on the server, or pick another port.',
    retryable: false
  },
  'file-too-large': {
    hint: '文件超过编辑上限。改用下载，或在远端终端里处理这个文件。',
    hintEn: 'The file is larger than the editor limit. Download it, or work on it from a remote shell.',
    retryable: false
  },
  'file-binary': {
    hint: '这是二进制文件（含 NUL 字节），不能当文本编辑。需要改就先下载，改完再上传。',
    hintEn: 'This is a binary file (contains NUL bytes) and cannot be edited as text. Download it, edit locally, then upload it back.',
    retryable: false
  },
  'file-remote-changed': {
    hint: '保存前发现远端文件已被改过。重新打开或对比差异，确认要覆盖再保存。',
    hintEn: 'The remote file changed since it was opened. Reopen it or review the diff before overwriting it.',
    retryable: true
  },
  'editor-unavailable': {
    hint: '找不到设置里的本机编辑器。到设置里重新选一个可执行文件，或清空这一项改用系统默认程序。',
    hintEn: 'The configured local editor cannot be found. Pick a valid executable in settings, or clear it to use the system default.',
    retryable: true
  },
  'route-none': {
    hint: '这台设备还没有可用线路。到设备设置里加一条（主机、端口、用户名），再试一次。',
    hintEn: 'This device has no usable route. Add one (host, port, user) in the device settings, then retry.',
    retryable: true
  },
  'route-all-failed': {
    hint: '所有线路都连不上。按错误里每条线路给出的原因逐条排查，或先只测一条线路，再决定换主线路。',
    hintEn: 'Every route failed. Work through the reason listed for each route, or test one route at a time before switching the active one.',
    retryable: true
  },
  // 0.6.0 (W3a): the ProxyJump family. Each of these is observed while
  // connecting the target but belongs to the jump device, so the hint always
  // sends the user to the jump — never to the target's address.
  'proxy-hop-failed': {
    hint: '跳板设备没连上，或它没能转发到目标。先测跳板设备的连接；跳板能连、目标仍打不开，就在跳板上确认目标地址和端口可达。',
    hintEn: 'The jump device could not be reached, or it could not forward to the target. Test the jump device first; if it connects, check on the jump that the target address and port are reachable.',
    retryable: true
  },
  'proxy-hop-denied': {
    hint: '跳板上的 sshd 不允许转发（AllowTcpForwarding 关闭，或该地址被拒）。在跳板上放开转发，或把这条线路改成直连。',
    hintEn: 'The jump host refused the forward (AllowTcpForwarding is off, or the destination is not allowed). Enable forwarding on the jump, or make this route direct.',
    retryable: false
  },
  'proxy-hop-loop': {
    hint: '跳板链路形成环或超过 3 跳。把其中一条线路改成直连，或换一个不在同一条链路里的跳板。',
    hintEn: 'The jump chain loops or is longer than 3 hops. Make one of these routes direct, or pick a jump device that is not on the same chain.',
    retryable: false
  },
  'proxy-jump-missing': {
    hint: '这条线路的跳板设备已经不在了（被删除或不是 SSH 设备）。重新选一个跳板，或把这条线路改成直连。',
    hintEn: 'The jump device this route names is gone (deleted, or not an SSH device). Pick another jump device, or make this route direct.',
    retryable: false
  },
  'config-parse-failed': {
    hint: '配置文件解析失败。确认它是有效的 JSON/配置格式，或先从备份恢复。',
    hintEn: 'The config file could not be parsed. Make sure it is valid JSON/config, or restore it from a backup.',
    retryable: false
  },
  'config-write-failed': {
    hint: '配置写不进去。检查配置文件和所在目录的写权限、磁盘空间，再重试。',
    hintEn: 'Writing the config failed. Check the config file and directory permissions and free space, then retry.',
    retryable: true
  }
}

const PATTERNS = [
  // 0.6.0 ssh-agent: the host asked for agent auth but this process has no
  // SSH_AUTH_SOCK. Matched first so "ssh-agent" never falls through to a
  // generic connection failure.
  [/ssh[ -]?agent|SSH_AUTH_SOCK|ssh-agent/iu, 'ssh-agent-unavailable'],
  // 0.5.0 transport / terminal / file-panel / forwarding codes. These are
  // checked before the older broad patterns (notably the generic timeout and
  // EADDRINUSE ones) so a coded failure keeps its specific next step.
  [/route-all-failed|所有线路.*失败|all routes failed|every route failed/iu, 'route-all-failed'],
  // 0.6.0 (W3a) ProxyJump. Same order and wording as design §7: the pattern
  // stays Chinese-anchored on 「跳板」 (plus the English "jump host"/"proxyjump"
  // spellings) so a stray "jump" in someone's shell output is never
  // re-classified — the `known-host-not-found` note below is the same lesson.
  [/jump host|proxyjump|跳板.*(?:连不上|不可达|连接失败|无法转发|转发.*(?:失败|超时)|时限已用完)/iu, 'proxy-hop-failed'],
  [/(?:jump|proxy).*(?:denied|not permitted|forwarding disabled)|跳板.*(?:拒绝|不允许).*(?:转发|连接)/iu, 'proxy-hop-denied'],
  [/jump (?:loop|cycle)|跳板.*(?:成环|环路|循环|形成环)|proxy.*(?:loop|cycle)/iu, 'proxy-hop-loop'],
  [/(?:jump|proxy).*(?:device|host).*(?:missing|deleted|not found)|跳板设备.*(?:不存在|已删除|未找到|找不到|已不可用)/iu, 'proxy-jump-missing'],
  [/forward.*(?:denied|refused|not permitted|failed to (?:bind|listen))|远端.*(?:拒绝|不允许).*(?:转发|监听)|tcpip_forward/iu, 'forward-remote-denied'],
  [/local.*(?:bind|listen).*(?:failed|in use)|(?:bind|forward).*本地端口|(?:本地|本机).*(?:监听|转发).*端口.*(?:占用|失败|无法)/iu, 'forward-bind-failed'],
  [/terminal.*(?:closed|already closed)|终端.*(?:已经?关闭|已结束|已断开)/iu, 'terminal-closed'],
  [/terminal (?:limit|limit reached)|too many terminals|终端.*(?:上限|数量已达|数量超过)/iu, 'terminal-limit'],
  [/terminal offline|terminal (?:connection )?(?:failed|unavailable)|终端.*(?:离线|未连接|连接失败|无法打开)/iu, 'terminal-offline'],
  [/binary file|contains NUL|二进制文件|含\s*NUL/iu, 'file-binary'],
  [/(?:file|文件).*(?:too large|exceeds? .*(?:size|limit)|过大|太大|超过.*(?:上限|大小))/iu, 'file-too-large'],
  [/file.*(?:changed|modified).*(?:remote|since opened)|remote file.*(?:changed|modified)|远端文件.*(?:变更|修改|改过)/iu, 'file-remote-changed'],
  [/editor.*(?:not found|unavailable|missing)|找不到.*编辑器|编辑器.*(?:不可用|未找到|未安装)/iu, 'editor-unavailable'],
  [/no routes? (?:configured|available)|route[ -]none|没有可用线路|未配置线路|没有线路/iu, 'route-none'],
  [/config.*(?:parse|invalid)|parse.*config|配置文件.*解析.*失败|解析配置.*失败/iu, 'config-parse-failed'],
  [/config.*(?:write|save|persist).*failed|failed to (?:write|save) config|写入.*配置.*失败|配置.*(?:写入|保存).*失败/iu, 'config-write-failed'],
  [/EACCES|permission denied|权限不够/iu, 'runtime-permission'],
  [/ENOSPC|no space left|磁盘空间/iu, 'runtime-disk-low'],
  [/npm ERR!|npm error/iu, 'runtime-install-failed'],
  [/EADDRINUSE|address already in use|端口.*占用/iu, 'runtime-port-in-use'],
  [/requires? (?:root|sudo)|root privileges|must be run as root/iu, 'runtime-sudo-required'],
  [/ETIMEDOUT|timed out|timeout|超时/iu, 'remote-connection-timeout'],
  // A known-hosts record that vanished between listing and forgetting it. This
  // is the narrowest rule here and deliberately last: it only matches the
  // "record no longer exists" wording, so host-key mismatch text ("host key
  // changed", "Host key verification failed") keeps remote-host-key-changed
  // from lib/ssh/helpers.js and is never re-classified by this fallback.
  [/(?:no (?:known[ _-]host|host[ _-]key) (?:entry|record)|no entry for (?:known[ _-]host|host[ _-]key)|known[ _-]hosts?[^\n]{0,32}key not found|(?:known[ _-]host|host[ _-]key)[^,;。\n]{0,24}(?:not found|no entry)|unknown host key|没有找到.*已知主机|已知主机.*(?:不存在|没有找到|未找到)|主机密钥记录.*(?:不存在|没有找到|未找到))/iu, 'known-host-not-found']
]

/** Best-effort code for a message that arrived without one. */
export function classifyMessage(message) {
  const text = String(message || '')
  for (const [pattern, code] of PATTERNS) {
    if (pattern.test(text)) return code
  }
  return ''
}

/**
 * Spec T: the stage of the chain a failure belongs to. A code is mapped only
 * when the evidence is unambiguous — its catalog text, the producer that raises
 * it, or its code family — and anything else keeps no stage instead of
 * guessing. The `file/*` and `forward/*` families use the code's own leaf as
 * the subtype (`file-too-large` -> `file/too-large`) so the two names always
 * correspond.
 *
 * Deliberately without a stage: request/record validation (`host-not-found`,
 * `missing-host-id`, `missing-route-id`, `unknown-route-op`), local config
 * writes (`config-parse-failed`, `config-write-failed`), a device without a
 * route (`route-none`), the local terminal cap (`terminal-limit`), a jump chain
 * that loops or names a device that is gone (`proxy-hop-loop`,
 * `proxy-jump-missing` — the fix is in the route editor, not on the network)
 * and every code not listed here. `workspace/anchor-missing` is part of the
 * vocabulary and accepted from a producer, but no code emits it yet.
 */
export const ERROR_STAGE_BY_CODE = Object.freeze({
  // ssh/*: the connection or a channel on it.
  'remote-authentication-failed': 'ssh/auth',
  'remote-authentication-unsupported': 'ssh/auth',
  'remote-authentication-key-missing': 'ssh/auth',
  'ssh-agent-unavailable': 'ssh/auth',
  'remote-host-key-changed': 'ssh/hostkey',
  'known-host-not-found': 'ssh/hostkey',
  'remote-connection-timeout': 'ssh/network',
  'remote-connection-closed': 'ssh/network',
  'remote-connection-unknown': 'ssh/network',
  'remote-host-unreachable': 'ssh/network',
  'remote-host-not-found': 'ssh/network',
  'route-all-failed': 'ssh/network',
  // 0.6.0 (W3a): a hop that is unreachable or refuses forwarding is still a
  // network/channel problem on the SSH side. `proxy-hop-loop` and
  // `proxy-jump-missing` are configuration decisions, so they carry no stage —
  // a stage would point at the network while the fix is in the route editor.
  'proxy-hop-failed': 'ssh/network',
  'proxy-hop-denied': 'ssh/network',
  'terminal-offline': 'ssh/network',
  'terminal-closed': 'ssh/network',
  // remote/*: installing or starting the runtime on the host.
  'source-server-update-in-progress': 'remote/deploy',
  'preflight-failed': 'remote/deploy',
  'runtime-unsupported-platform': 'remote/runtime',
  'runtime-node-engine': 'remote/runtime',
  'runtime-registry-unreachable': 'remote/runtime',
  'runtime-sudo-required': 'remote/runtime',
  'runtime-no-service-manager': 'remote/runtime',
  'runtime-disk-low': 'remote/runtime',
  'runtime-port-in-use': 'remote/runtime',
  'runtime-install-failed': 'remote/runtime',
  'runtime-permission': 'remote/runtime',
  // file/*: preview, editor and save paths (the code's leaf names the subtype).
  'file-too-large': 'file/too-large',
  'file-binary': 'file/binary',
  'file-remote-changed': 'file/remote-changed',
  'file-missing': 'file/missing',
  'file-is-directory': 'file/is-directory',
  'edit-not-found': 'file/edit-not-found',
  'editor-unavailable': 'file/editor-unavailable',
  // forward/*: binding a listener or asking the host to listen.
  'forward-bind-failed': 'forward/bind-failed',
  'forward-remote-denied': 'forward/remote-denied',
  // bridge/*: the bridge protocol itself. These codes come from
  // lib/bridge/follow.js and stay host-internal today, but they already name
  // the stage a future route would report.
  'bridge/protocol': 'bridge/protocol',
  'bridge/invariant': 'bridge/protocol',
  'bridge/generation': 'bridge/protocol',
  'bridge/follow-busy': 'bridge/protocol',
  'bridge/poll-concurrent': 'bridge/protocol',
  'bridge/transport': 'bridge/disconnected',
  'bridge/follow-ended': 'bridge/disconnected',
  'bridge/follow-idle': 'bridge/disconnected'
})

/**
 * Spec T: `action` names what the user can do next. These are the tokens
 * `lib/ssh.js` already attaches as connection evidence (`edit-credentials`,
 * `review-host-key`, `retry`), so a failure answers the same way whether the
 * route forwards the transport's error object or only its code. `retryable`
 * still decides whether a retry button appears; codes without a concrete
 * action keep no `action` field.
 */
export const ERROR_ACTION_BY_CODE = Object.freeze({
  'remote-authentication-failed': 'edit-credentials',
  'remote-authentication-unsupported': 'edit-credentials',
  'remote-authentication-key-missing': 'edit-credentials',
  'ssh-agent-unavailable': 'edit-credentials',
  'remote-host-key-changed': 'review-host-key',
  'known-host-not-found': 'review-host-key',
  'remote-connection-timeout': 'retry',
  'remote-connection-closed': 'retry',
  'remote-connection-unknown': 'retry',
  'remote-host-unreachable': 'retry',
  'remote-host-not-found': 'retry',
  // 0.6.0 (W3a): a jump failure is edited where the jump is configured, not at
  // the target's address (see `connectionFailureEvidence` in lib/ssh.js).
  // `proxy-hop-loop` deliberately names no action: the fix depends on which
  // route the user wanted the chain to take.
  'proxy-hop-failed': 'edit-jump',
  'proxy-hop-denied': 'edit-jump',
  'proxy-jump-missing': 'edit-jump'
})

/** Stage values from spec T that are one fixed word, not a family. */
const FIXED_STAGES = new Set([
  'ssh/network',
  'ssh/auth',
  'ssh/hostkey',
  'remote/deploy',
  'remote/runtime',
  'bridge/protocol',
  'bridge/disconnected',
  'workspace/anchor-missing'
])

/** Spec T stage families: `file/<subtype>` and `forward/<subtype>`. */
const FAMILY_STAGE = /^(?:file|forward)\/[a-z][a-z0-9-]*$/u
/** Producer actions are short lowercase tokens, never a sentence. */
const ACTION_TOKEN = /^[a-z][a-z0-9-]{0,39}$/u

/** Is this value a stage from the spec T vocabulary? */
export function isStageValue(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return false
  return FIXED_STAGES.has(text) || FAMILY_STAGE.test(text)
}

/** Spec T stage for a code; '' when the code carries no stage evidence. */
export function stageForCode(code) {
  const stage = ERROR_STAGE_BY_CODE[String(code || '').trim()]
  return typeof stage === 'string' ? stage : ''
}

/** Producer action (spec T) for a code; '' when no evidence names one. */
export function actionForCode(code) {
  const action = ERROR_ACTION_BY_CODE[String(code || '').trim()]
  return typeof action === 'string' ? action : ''
}

/**
 * Normalize any thrown value into
 * `{code, message, hint, hintEn, retryable, stage, action}`. Unknown failures
 * keep their original message and carry no hint, stage or action.
 */
export function describeError(error) {
  const message = typeof error === 'string' ? error : (error?.message || String(error ?? ''))
  const code = String(error?.code || '').trim() || classifyMessage(message)
  const entry = code ? ERROR_CATALOG[code] : null
  const hint = String(error?.hint || entry?.hint || '')
  const hintEn = String(error?.hintEn || entry?.hintEn || '')
  const retryable = typeof error?.retryable === 'boolean' ? error.retryable : Boolean(entry?.retryable)
  // T: retryable stays authoritative. A producer that already names a spec
  // stage wins; a connection-state word (e.g. `disconnected`) is not an error
  // stage, so an unrecognised value is ignored rather than sent as a bogus one.
  const stage = isStageValue(error?.stage) ? String(error.stage).trim() : stageForCode(code)
  const namedAction = String(error?.action || '').trim()
  const action = ACTION_TOKEN.test(namedAction) ? namedAction : actionForCode(code)
  return { code, message, hint, hintEn, retryable, stage, action }
}

/**
 * Add `code`/`hint`/`retryable` (and, when the code names them, `stage`/
 * `action`) to a failed JSON payload. Called from `sendJson` so every existing
 * route gains the actionable half without being rewritten, and an explicit
 * `code` from the thrown error always wins.
 */
export function enrichFailure(payload) {
  if (!payload || payload.ok !== false) return payload
  let code = payload.code ? String(payload.code) : ''
  if (!code) {
    code = classifyMessage(payload.error)
    if (!code) return payload
    payload.code = code
  }
  const entry = ERROR_CATALOG[code]
  if (entry) {
    if (!payload.hint) payload.hint = entry.hint
    if (!payload.hintEn) payload.hintEn = entry.hintEn
    if (payload.retryable === undefined) payload.retryable = entry.retryable
  }
  // A payload that already carries its own evidence is left alone.
  if (payload.stage === undefined) {
    const stage = stageForCode(code)
    if (stage) payload.stage = stage
  }
  if (payload.action === undefined) {
    const action = actionForCode(code)
    if (action) payload.action = action
  }
  return payload
}
