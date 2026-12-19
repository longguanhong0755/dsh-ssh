# dsh-ssh

[![npm](https://img.shields.io/npm/v/@looooong/dsh-ssh?style=flat-square&logo=npm&color=4D6BFE)](https://www.npmjs.com/package/@looooong/dsh-ssh)
[![CI](https://github.com/longguanhong0755/dsh-ssh/actions/workflows/ci.yml/badge.svg)](https://github.com/longguanhong0755/dsh-ssh/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-4D6BFE?style=flat-square)](LICENSE)
[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

**Bring remote machines into DeepSeek Harness: SSH, WSL and Docker are all devices, and a remote folder becomes a workspace.**

[简体中文](README.md) · [English](README.en.md)

A long-running dsh lives on the remote machine; the local app only picks folders, chats and shows state. Quit the local app and the remote agent keeps working — terminals, files and port forwards all stay inside the local dsh.

> **Current state (`0.7.0` GA, released 2026-12-19; not accepted on real devices)**: the npm `latest` tag now points to `0.7.0`. Local automation passes, but **0.7.0 has not been accepted on real devices**: real SSH hosts, the 8-hour soak and a manual pass in the real DSH window have not been run, and real-profile activation of the split packages is still unverified. The maintainer explicitly decided to release this version without that real-device acceptance and to skip the repository's real-device evidence gate. See "What's new in 0.7.0 (released, not device-accepted)" below for the changes and "Install" for installation and interrupted-setup recovery.
>
> For DeepSeek Harness Desktop 0.2.x (local Node ≥ 22). The remote dsh version follows the one installed locally; you do not pick a version per host.
>
> Repository `dsh-ssh`, npm package `@looooong/dsh-ssh` (the plugin ID matches the package name).

---

## What it solves

- **Heavy work on a stronger machine.** Long jobs that a laptop cannot carry run on a 32-core server while the interface stays next to you and answers still stream in word by word.
- **Closing the window is not stopping.** The remote side is a persistent service. Shut the laptop, quit dsh, and compilation and generation continue; open it later and pick up where you left.
- **One machine is not enough.** A home server, a work box, WSL distributions and containers all live in one device list, with the device name next to each workspace.

---

## Screenshots

Screenshots come from a real running dsh and real SSH hosts; device names and IPs are documentation addresses. They were taken on beta.1, so a few labels still use the old term (project); the current build uses device / workspace.

### Devices

![Remote device management](docs/demo-devices.png)

One row per device: kind icon, `root@host:22`, last seen, workspace count. The search box filters by device name, address or workspace. Offline, needs-update and installing each have their own state; a device with a problem shows up first in a "Needs attention" area at the top of the list with a single action (retry the connection, update the service, …).

### Device menu

![Device row menu](docs/demo-device-menu.png)

The `...` menu on a device row and the menu on the device detail page offer: edit, connect / disconnect, reinstall / restart / stop the remote service, copy the device ID and delete the device; the detail page also has "Run diagnostics". Disconnecting only drops the local connection; remote tasks keep running.

### New connection

![New connection](docs/demo-new-connection.png)

One entry point for SSH, WSL and Docker, with import from `~/.ssh/config`. The address is checked before it is saved: resolution, port, and login all get an answer up front. The first connection shows the host key fingerprint and remembers it once confirmed. No WSL entry on macOS.

### Create a workspace

![Create workspace](docs/demo-create-project.png)

Workspace name, device, folder. The first device in the list is "This computer", followed by saved remote devices; a new device can be added from the same form.

### Pick a remote folder

![Remote folder browser](docs/demo-folder-picker.png)

A remote host has no local paths to browse, so there is an embedded folder browser: type a path, show hidden directories, walk down level by level. SSH devices use SFTP; WSL and Docker use local commands.

### Remote workspaces in the native sidebar

![Remote workspace row](docs/demo-workspace-row.png)

Remote workspaces show up in the native sidebar: the title is "device · directory", followed by status — a green marker while online, and text such as connecting / stopped / disconnected otherwise. Hover and copy expose the remote path; the local anchor never appears.

![Remote workspace menu](docs/demo-workspace-menu.png)

The `...` menu opens a terminal, starts a task, browses files, opens device settings, copies the remote path, renames, pins, hides from the sidebar or deletes the local record. Terminal, new task and files appear only while the device is online; copying the remote path works offline. Deletion clears the local projection and the remote service only — **the remote folder stays** — and a deletion sticks: the projection only rebuilds workspaces that still exist. To tidy the sidebar without touching the remote service, use "Hide from sidebar"; "Show in sidebar" on the SSH Remote panel brings it back.

### Streaming conversation

![Streaming remote conversation](docs/demo-streaming.png)

The answer is generated remotely and appears locally word by word, as smooth as a local session. The agent process, tool calls and file access all happen on the remote device.

---

## What's new in 0.7.0 (released, not device-accepted)

> 0.7.0 was released on 2026-12-19 but has not been accepted on real devices; the full list is in the 0.7.0 section at the top of [`CHANGELOG.md`](CHANGELOG.md). Below are the changes users feel most directly, and every one of them is already in the code with local automated tests. The full `npm run verify` passed locally after round 3 (3458 tests / 3457 pass / 1 skip / 0 fail); the round-2 figures are kept only as a historical snapshot. That is local automation only, not real-device or cloud acceptance; package-size and artifact figures are in the 0.7.0 section of CHANGELOG.

- **Safer install, upgrade and uninstall**: the installer now writes as one journaled transaction — either the new install takes effect or the previous state comes back. If the process is closed, loses power or is killed halfway, rerun the same command with the same `--profile` plus `--recover` to finish or roll back; recovery never starts a new install or uninstall on its own. The old `dsh-ssh-remote` ID is cleaned up together with its link. Installs the installer did not create, incomplete packages and invalid profile names are refused without touching the manifest. See "Install" below. If Node runs under its permission model (`--permission`, which disables the forced `fsync` disk flush), the installer refuses before writing any file, because the installation record could be lost on power loss; only an explicit `--allow-weak-durability` continues, with one warning that power-loss durability is weaker.
- **Each route can have its own sign-in credentials**: a device's routes (the address/account entries tried in order) now have a "Credential source": the default "Use device credentials" works as before (change the device password and the route uses the new one too), or "Set separately" gives that route its own password, private key (optionally with a passphrase) or ssh-agent without touching other routes. Secrets stay on this machine; when an OS credential store is available each route gets its own entry (`route:<hostId>:<routeId>`) and never overwrites the device's credentials, and switching back to "Use device credentials" removes only the route's own entry. The page only says which method is used and whether a secret is saved; passwords and passphrases are never sent back to the page. A jump device always uses its own credentials.
- **Stricter portable Node versions**: dsh's `engines` is evaluated as a full version range (`||`, `^`, `~`, `>=` and so on, for example `^24.22.3 || >=26.13.1`). System Node, cached portable Node and the version chosen for download all use the same range; when the requirement cannot be read or understood, the plugin no longer guesses. A portable Node version you pin must be a complete release version (such as `24.22.3`) and satisfy the range.
- **Reinstalling the remote service switches as one transaction (in the code, not yet accepted on a real host)**: the plugin first prepares and verifies portable Node (against the actual Node version, platform and the target dsh `engines`) and dsh in a staging directory on the same host; a failed check stops there and leaves the old deployment untouched. Before switching it confirms every workspace state (any unknown state stops the operation), stops only the workspaces that were running, swaps in the new directory, and starts only those workspaces again. The old runtime directory is kept as `.old-<random suffix>` and is not deleted automatically. A failure rolls back once from the saved record; when an outcome cannot be confirmed, a `recovery-required` record is kept, later installs or reinstalls are refused, and someone must inspect the remote runtime and workspace configuration first. Nothing is cleaned up or replayed automatically.
- **Terminal reconnects no longer replay keystrokes, and input is sent in order within the Host's limit**: an SSH blip still keeps the screen and reconnects the same session, but input is refused while the replacement channel is opening. When a send fails or the connection drops, buffered keystrokes are discarded: they are neither retried nor sent to a new shell. If reconnecting still fails after the configured attempts, the session is marked as a lost connection (the screen stays readable, and it was not a remote process exit). Input has a 128 KiB per-request ceiling (UTF-8 bytes; the pending-buffer budget is also 128 KiB, and new keystrokes beyond it are dropped whole, not truncated): a pending buffer at or below the ceiling goes to the Host in one POST; a larger one is cut at character boundaries into slices of at most that size, and each slice is acknowledged before the next is posted. A new client talking to an older Host that does not advertise its ceiling assumes 64 KiB and slices the same way, so it is no longer rejected as one oversized batch. A failed or timed-out slice is never retried: the rest is dropped and the view shows "Only part of your input was sent: the earlier part reached the remote shell and the rest was not sent. Check the screen before typing again." Sliced input is not guaranteed to arrive whole or take effect atomically: if a later slice fails, earlier slices may already have reached and run in the shell.
- **Terminals can survive a DSH restart (aggregate plugin only, and only when the remote already has tmux)**: when tmux is available on the remote, an aggregate-plugin terminal runs in its own tmux session `dsh-ssh-<terminal id>`; reloading the page, losing the connection or quitting DSH only detaches the client, so the shell and its screen stay alive and reopening the same terminal reattaches to it. The plugin ends its own tmux session — by exact session name — only when you explicitly close the terminal tab, delete the device, leave it unused for 7 days or exceed 8 records for one device; it never ends the whole tmux server (`kill-server` is never run). Without tmux it does not install anything and falls back to a plain terminal with the notice "This terminal is not backed by remote tmux, so it won't be kept after DSH restarts." A remote reboot still ends the session. The split terminal package has no persistence (it still has seven routes and no resume endpoint).
- **A failed terminal engine load retries once automatically**: the first terminal tab downloads the ~290 KB terminal engine (xterm) on demand. If that load fails or does not return within 20 seconds, the view tries once more automatically after 800 ms; only when that retry also fails does it show "Terminal engine failed to load" with the hint and two buttons, "Retry now" and "Refresh page". A page refresh happens only when you click it — the plugin never reloads the page by itself; if another terminal tab loads the engine during the wait or retry, this tab recovers on its own.
- **Transfers check content**: uploads, downloads and resumed transfers verify content (SHA-256), not just size; a mismatch leaves the existing target untouched. On POSIX, "rename, no overwrite" now creates the target atomically (`ln -T`) and decides ownership by same-device/same-inode: a successful link whose temp-name cleanup fails is no longer reported as failure, and a retry after a lost response does not resend bytes. When another process creates the same name first, the commit fails and keeps the other writer's file. Windows still uses a single atomic move.
- **Transfer receipts: a commit can be claimed again after a restart**: after a successful upload or download commit the plugin writes a small receipt in its own state directory on this machine (at most 512 receipts, expiring after 7 days, in a directory only the current user can read). On a later transfer or retry it claims the commit only while the target is still the same file (same device, inode and size, with matching content recomputed); it then retries removing the plugin's own leftover `.part` temp name. If the target was replaced or its content changed, the receipt is dropped and neither the target nor the temp name is touched. A receipt only ever authorises deleting the plugin's own temp name, never the target file. On a Windows remote, where no reliable file identity is available, receipts are not claimed and the retry falls back to normal rules. This is covered only by local automated tests and a fake SSH, not yet by a real remote filesystem.
- **More reliable port-forward stopping**: a manual stop wins over a reconnect or auto-restore happening at the same time, so a stopped rule is not reopened and no orphan listener is left behind. Editing only a label or the autostart flag no longer interrupts live traffic, and a port conflict keeps the requested port and explains why. When a stop overlaps a start, it waits at most a 1000 ms grace period: a start that settles inside the grace period is still cleaned up and the stop is confirmed. If the grace period runs out, the plugin no longer claims the rule stopped: it keeps a "Stop not confirmed" state (the panel shows those words). While in that state the rule cannot be started, edited or deleted, auto-start will not reopen it either, and the Host answers 409 to edits and deletes with a "try again shortly" hint. A late listener or remote-registration handle is still closed as soon as it arrives, and only after that closes does the rule become stopped and the panel get notified. An underlying call that never returns still cannot be reclaimed.
- **Clearer results for workspace service actions**: connect, stop and restart report each workspace separately; one failure marks the failed items and a retry touches only those, leaving services that already succeeded alone. A stop whose state cannot be probed is recorded as unconfirmed, not as stopped. Disconnecting never starts or stops a workspace.
- **Diagnostics copy is a summary only**: the button is now "Copy diagnostic summary" and copies only the check time, versions, Node range, check IDs and states, whether the service is running and the HTTP status. Device names, accounts, fingerprints, workspaces, paths, logs and PIDs are not included. Diagnostic text and preflight responses also mask local paths and credentials, and an incomplete check is no longer shown as all clear.
- **Steadier UI state**: refreshing a device keeps its header and previous logs, switching devices no longer flashes the previous device's data, and late responses no longer scramble a closed or switched file editor. Large folders draw in batches; a missing job record no longer claims the remote task failed; overlapping sidebar syncs no longer displace each other or mistake a shared workspace ID for a deletion.
- **More accurate conversation resume after a drop or an interruption**: resuming a stream neither repeats, skips nor reorders records, and output that arrives late from the old channel is not mixed into the new one. When cleaning up after an interrupted process, the plugin closes the turn and step that are actually still open in the local conversation log, using that log's own numbers, so turns stay correctly paired.
- **Split packages follow the UI language**: the files and terminal split packages now pick their language and error hints the same way as the aggregate plugin, following the DSH UI language and the plugin's own language setting.
- **Final fixes**: during a runtime switch, other lifecycle actions return 400 ("A runtime switch is in progress; try again shortly.") and reinstalls queue per host; a stop counts only when three independent facts all say stopped. Those checks and side effects now happen inside the host lock, so a request no longer writes an attempt log before the job takes the lock; two concurrent requests carrying the same retry range — the second now returns 202 first, then fails inside the job with the existing "retry range is no longer valid" error (previously the request returned 400 directly). Terminal input carries a channel generation, so stale input never reaches a new shell; SFTP downloads no longer end on legal short reads or out-of-order EOF; the device page shows a "checking again" status hint while a background job lookup fails transiently, and an unconfirmed job as an error, with the retry button "Retry failed and unconfirmed workspaces"; the forward panel isolates late responses by `hostRef` and clears loading when switching devices; split-package language is read on each lookup. See CHANGELOG for the full list.
- **Consistent wording and error codes**: the UI now says "workspace" everywhere (no more "project"), and destructive actions say "Delete device" and "Delete workspace"; only "Remove folder" keeps "Remove" (it drops the folder from this selection without deleting anything on disk). Real connection failures and "Needs attention" entries show their error code as one shared chip: the machine code itself, ellipsized on one line when long, with the full value on hover and "Error code: …" for screen readers; old data or plain-text errors without a code no longer get a made-up one.
- **Candidate verification gate for releases (0.7.0 is the explicit one-time exception)**: before publishing, the manually triggered Candidate workflow must verify a candidate in the cloud and produce an archive; real-device acceptance then submits 13 redacted-number records (`W.1`–`W.12` and an 8-hour soak) in a fixed format, and the publish workflow checks them before publishing that accepted archive itself. The rules are in [`docs/release.md`](docs/release.md). The first Candidate run for 0.7.0 (run `50500999050`, commit `00261d6`) failed two transfer-receipt tests on Ubuntu for both Node 22 and 24 because the tests wrongly assumed a deleted and recreated file must get a new file identity, while Linux reuses inodes; the tests were fixed, but the full Candidate was not rerun on that commit. The maintainer explicitly authorized v0.7.0 as the only exception to skip the real-device evidence gate and publish directly from the tag source; it still has no device records. Later versions remain subject to the original gate.

> **In the code, but not yet accepted on a real host**: reinstalling the remote service now prepares and verifies Node and dsh in a staging directory, then switches in the order described above. A failure is rolled back once; when an outcome cannot be confirmed, the plugin writes `recovery-required`, keeps the scene, and requires a manual inspection. These paths have only been exercised by local automated tests with fake environments; reinstalling on a real SSH host, the 30-second disconnect recovery and the 8-hour soak have not been run. See "Limitations".

---

## What changed in 0.5.0

- **Remote terminal**: a terminal tab from the workspace row or sidebar, with vim support. An SSH blip keeps the screen and the session reconnects in place; a page refresh restores the screen. (In 0.5.0 pending keystrokes were buffered and flushed after reconnect; since 0.7.0 they are neither cached nor replayed — see above.)
- **Files page**: browse, preview, upload, download and edit text in place. A save reports either "not executed" or "unknown"; an unknown result is never retried blindly and asks you to check the remote side first.
- **Port forwarding**: `-L` / `-R` rules per device, loopback only; optional autostart restores only the rules that were really running.
- **Quick connect**: opened from the search icon in the sidebar title row; it searches devices, workspaces, forwards and common commands, and remembers recent picks. The command is `sshRemote.quickConnect` in the command palette and **ships with no default keybinding** (bind it in the DSH shortcut settings if you want one).
- **Import and multiple routes**: search, preview and multi-select from `~/.ssh/config`; one device can keep several address/account routes and fail over in order.
- **Native integration**: sidebar title, hover, copy and aria all carry the remote path; the workspace menu is a native menu, and native rename and delete still work.
- **Errors and diagnostics**: connection failures carry a stage and a next action; diagnostics read environment, runtime, service, host key fingerprint and the last 40 lines of the remote service log without writing anything; the device page can also expand **recent logs**, the on-host event ring the plugin keeps (up to 20 lines, redacted).
- **Stability (beta.2)**: the bridge has a single reader and a sequence watermark; a killed process settles an open turn within a second; a transport drop no longer fails the turn; polling stops while the page is hidden.

---

## Capabilities

| | |
|---|---|
| Targets | SSH (password / private key / ssh-agent), WSL distributions on Windows, local Docker containers |
| Add a device | Connection wizard: test before save, host key fingerprint confirmation, SSH config import |
| Create a workspace | One form: name, device, folder; native dialog locally, embedded browser remotely |
| Native integration | Remote workspaces projected into the native sidebar with "device · directory" title, native hover / copy / menu / rename |
| Conversations | Streaming from the remote side, thinking, tool calls, cancel; closing the local app does not stop it |
| Terminal | A real PTY inside the workspace, vim works; reconnects keep the screen and refresh restores it; input is refused during reconnect, and keystrokes from the dropped connection are neither buffered nor replayed |
| Files | Browse, preview (256 KiB), upload and download (content is verified after transfer), text edit (up to 10 MB); SSH devices can open in the local editor |
| Port forwarding | `-L` / `-R`, loopback only, autostart, remote listener re-confirmed after a reconnect |
| Status | Uptime, load, memory, disk, round-trip latency; service state (PID and HTTP code) on the diagnostics page |
| Diagnostics | One page per device: environment checks, runtime, service, host key fingerprint, last 40 log lines; a copy button shares only a summary of checks and versions |
| Deployment | Installs Node and dsh, syncs model credentials, registers a systemd (or setsid) service |
| Platforms | No WSL entry on macOS |

---

## Install

> **About the version first**: `0.7.0` was released to npm on 2026-12-19, so option 2 below now installs it. 0.7.0 has not been accepted on real devices (see the top of this file).

**Option 1: clone and install (recommended, easy to update; this gives you the `0.7.0` code in the repository)**

```bash
git clone https://github.com/longguanhong0755/dsh-ssh
cd dsh-ssh
node bin/install.mjs --profile desktop
```

**Option 2: from npm (currently installs the GA release `0.6.0`)**

```bash
npm i -g @looooong/dsh-ssh
dsh-ssh-install --profile desktop
```

> `npm i -g @looooong/dsh-ssh` installs `latest`, which is now `0.7.0` (2026-12-19). Only pick the earlier prerelease on the legacy `next` channel explicitly:

```bash
npm i -g @looooong/dsh-ssh@next
dsh-ssh-install --profile desktop
```

> The `next` channel holds `0.6.0-next.6`, which is behind the GA release; use the default install for the GA release. Real-host disconnect/recovery and the 8-hour soak are still unaccepted.

Then **fully quit and restart** DeepSeek Harness (quit the process, not the window). An "SSH Remote" panel in the sidebar means it loaded. The installer only edits one profile: the `link:` entry in `dependencies` and the enabled entry in `dsh.profile.bundles` of its `package.json`, plus the directory link at `node_modules/@looooong/dsh-ssh` under that profile. Other dependencies, other enabled plugins and custom fields stay as they are. It never connects to or changes any remote server.

If the installer says the profile is missing, start DeepSeek Harness once so it creates `~/.dsh/profiles/desktop`, then rerun the installer.

**Options**

- `--profile <name>`: which profile to change, `desktop` by default. The profile directory is `<root>/profiles/<name>`, where `<root>` is the `DSH_HOME` environment variable when it is non-empty after trimming, otherwise `~/.dsh`. Names containing path separators, `..` or invalid characters are refused.
- `--package <dir>`: install only; the plugin directory to install. Defaults to the parent of the installer's directory (the repository root, or the global npm package directory). It must be a complete `@looooong/dsh-ssh` package: a version, `cordis.patch.yml`, `lib/index.js`, `lib/client.js`, and `lib/client.xterm.js` when `lib/client.js` uses the on-demand chunk. It cannot point at the link already installed in the profile.
- `--recover`: only finish or roll back the last interrupted operation (see "If it was interrupted" below). It cannot be combined with `--package`.
- `--allow-weak-durability`: install and uninstall only. When Node runs under its permission model (`--permission`), the system disables `fsync` (forcing data to disk). The installer then refuses before writing any file, because the installation record could be lost on power loss. Passing this flag explicitly is the only way to continue; it warns once on startup that power-loss durability is weaker. Normal runs (without `--permission`) are unaffected and still force the flush.

**Upgrade and downgrade**: for option 1, `git pull` in the repository and rerun `node bin/install.mjs --profile desktop`; for option 2, `npm i -g @looooong/dsh-ssh@latest` and rerun `dsh-ssh-install --profile desktop`. You can also point `--package` at another prepared plugin directory to upgrade or downgrade. Rerunning the installer only replaces the plugin's link and manifest entry; unrelated settings are kept.

**Uninstall**: `node bin/uninstall.mjs --profile desktop` (`dsh-ssh-uninstall --profile desktop` for the npm install). It removes only the plugin link and manifest entry from the local profile; services on remote servers are left alone. Delete the workspaces in the UI first.

**What the installer refuses** (nothing is written when it refuses): missing arguments; a source directory that is not this plugin, an incomplete package, or an installed link used as its own replacement; a target that is not a link, a manifest entry that is not a `link:` install created by this installer (for example one installed in another form by the DSH plugin manager), or a link that does not point where the manifest says; a malformed profile `package.json`; Node's permission model is active and `--allow-weak-durability` was not passed (this one is checked before any file is written). When the manifest entry is managed externally, keep using the DSH plugin manager.

**If it was interrupted**

If an install or uninstall is cut short by a closed window, power loss or a killed process, the profile keeps a `.dsh-ssh-setup` directory as the recovery journal. **Do not delete it by hand.**

- Rerunning install or uninstall directly is refused and tells you to use `--recover` with the same `--profile`.
- Rerun the same command with `--recover`: for an interrupted install, `node bin/install.mjs --profile desktop --recover` (or `dsh-ssh-install --profile desktop --recover`); for an interrupted uninstall, `node bin/uninstall.mjs --profile desktop --recover` (or `dsh-ssh-uninstall --profile desktop --recover`). `--recover` only handles the interrupted operation; it never starts a new install or uninstall.
- If the previous operation was already past its commit point (the new `package.json` was in place), recovery keeps the new install and prints `Kept the committed changes.` If it was not, recovery restores the previous link and puts `package.json` back byte for byte, printing `Restored the previous installation.`
- If recovery itself is interrupted, run `--recover` again. When there is nothing to recover, it prints `No interrupted setup to recover.`
- If another setup process is still running, it prints `Another setup process is running. Wait for it to finish.` — wait for it; the installer never displaces a running process.
- After recovery finishes, rerun install or uninstall as usual.

---

## First five minutes

1. **Add a device**: Settings → Remote devices → New connection. Address, user, authentication, then "Test connection" — only a passing target is saved, and the host key fingerprint is confirmed once.
2. **Create a workspace**: New workspace on the main screen → device → folder → confirm trust. The first one installs dsh on that machine (Node download + npm install, usually a minute or two); later workspaces reuse it.
3. **Chat**: click the remote workspace in the sidebar. Answers stream from the remote side; closing the window does not stop them.
4. **When something is off**: open the device detail page → `...` → Run diagnostics. One page shows environment, service, host key fingerprint and logs; "Copy diagnostic summary" at the bottom copies only checks and versions, without device names, paths or logs.

The "SSH Remote" panel manages devices only; workspaces are created in the main window. The New connection button sits in the device list header; while the list is still empty, a dismissible three-step card explains the flow and offers an import button and a close button. Closing it hides it for good.

### SSH devices

- The remote target needs Linux and password, private-key or ssh-agent login. Windows is not supported as an SSH target; use its WSL distribution or a container instead.
- The remote Node must satisfy the local dsh's `engines` requirement. That requirement is a version range (for example `^24.22.3 || >=26.13.1`), and system Node, a cached portable Node and the portable Node chosen for download are all checked against the same range. When the requirement cannot be read or understood, the plugin does not guess: Node counts as incompatible and the environment check shows the range dsh supports. If the system Node does not fit, the plugin can install a portable Node; a portable Node version you pin yourself must be a complete release version (such as `24.22.3`) and satisfy the range, otherwise it is refused. The host also needs npm registry access, or use "download locally and upload".
- The host key fingerprint is remembered after the first confirmation; a changed host key fingerprint refuses to connect.

### WSL devices (Windows only)

- Needs Windows 10/11 with WSL2 enabled and at least one distribution. No WSL entry on macOS.
- Runs through `wsl.exe`: no sshd and no port needed.
- "Run as root" makes the remote host, agent and terminal all run as root; avoid it unless you need it.
- The distribution still needs Node and dsh; the first deployment prepares the runtime.

### Docker devices (local containers)

- The container must be running; the plugin enters it with `docker exec` and needs no published port.
- It needs a POSIX shell and Node; the first deployment prepares the runtime.

---

## Diagnostics, logs and troubleshooting

**Diagnostics page**: Settings → Remote devices → open a device → `...` → Run diagnostics. The report is read-only: it runs the same environment checks as the wizard and lists the runtime version and the Node range dsh supports, service state (with PID and HTTP code), host key fingerprint and the last 40 service log lines, with a next action. Local paths (including paths with spaces) and credentials (passwords, tokens, keys) are masked in the report and in the connection wizard, while remote paths and ordinary hints stay readable. An incomplete check says the environment check did not finish and is never shown as all clear.

The button at the bottom is "Copy diagnostic summary". It copies only the check time, versions, the Node range, check IDs and states, whether the service is active and the HTTP status. It contains **no** device names, accounts, host key fingerprints, workspaces, paths, logs, PIDs or free text. When the clipboard is unavailable it only asks you to allow clipboard access and retry. The detailed log on screen comes from the remote service; check it yourself for tokens or internal addresses before pasting it into a public issue, and do not paste it whole.

**Error codes**: failure responses normally carry `code`, `error`, `hint` and `retryable` (connection failures also carry `stage` and `action`); the few plain-text 404s required by spec E.2 (missing file, expired edit session) deliberately carry no `code`. The full table is [docs/errors.md](docs/errors.md) (generated from `lib/errors.js`; refresh with `npm run docs:errors`). Common ones:

| Code | Meaning | Next step |
|---|---|---|
| `remote-authentication-failed` | Wrong user, password or key | Re-enter it; check that sshd allows this login method |
| `remote-host-key-changed` | Host key fingerprint differs from the recorded one | Confirm the machine was reinstalled, then update the host key fingerprint |
| `remote-host-not-found` | The hostname cannot be resolved | Check the spelling, or use the IP address directly |
| `preflight-failed` | The remote preflight did not pass (system, disk, home directory or npm registry) | Work through the failed checks in diagnostics; for the registry, switch to "download locally and upload" |
| `terminal-offline` | The terminal could not open a remote channel | Confirm the device is online and reconnect |

The old `runtime-*` deployment codes are superseded by the structured checks behind `preflight-failed`; [docs/errors.md](docs/errors.md) remains the full list.

**Logs**:

- Local plugin logs go to the DSH process console with the `[ssh-remote]` prefix; bridge details start with `bridge:`.
- The remote service log lives on the host; the diagnostics page reads its last 40 lines. Reinstall, restart or stop the service from the device menu after investigating.
- When a local session file is broken (a session disappears from the sidebar or will not open), `node scripts/session-scan.mjs` scans local session logs read-only and reports the problem.

---

## FAQ

**Does the remote have to be Linux?**
Yes. The remote service runs persistently under systemd when available, otherwise setsid; both are Linux. For a Windows host use its WSL distribution, or run the environment in a container.

**Does the remote need Node installed first?**
Not necessarily, but it must satisfy dsh's `engines` version range. That range can be a floor or several branches joined with `||` (for example `^24.22.3 || >=26.13.1`); system Node and portable Node are checked against the same range. When the requirement cannot be read or understood the plugin does not guess: Node counts as incompatible and the environment check shows the range dsh supports. When the system Node does not fit, the first deployment downloads a portable Node (about 30 MB, verified and unpacked, used only by dsh) without touching the system. You can also pin a portable Node version yourself; it must be a complete release version (such as `24.22.3`) and satisfy the range. The environment check tells you beforehand.

**Will remote sessions stop if I quit the local app?**
No. The remote side is an independent service and the local app only attaches to it. State converges when you reopen; if a device cannot be reached at startup, a banner explains it and offers a retry.

**Where is the password stored?**
Preferably in the system credential store (Windows Credential Manager / macOS Keychain / Linux libsecret), with only a backend marker in `state.json`. Without a usable store it falls back to a 0600 file and the self-check warns. Credentials follow the OS account, so a new machine needs them again.

**Does the remote dsh expose itself to the LAN?**
No. The remote dsh listens on `127.0.0.1`; cross-machine access goes through SSH, and the plugin's port forwards bind loopback addresses only, never an external interface.

**The SSH Remote panel returns nothing / 403 when the DSH panel is reached through a custom domain or reverse proxy?**
The plugin checks the Host of every request locally: `localhost`, `127.0.0.1`, `[::1]` and any IP literal (such as `192.168.1.5`) are accepted, other domain names get a 403 by default — reads included, because this is the DNS-rebinding fence. When you serve the panel through a domain or proxy, declare the trusted host explicitly: the `DSH_SSH_TRUSTED_HOSTS` environment variable (comma-separated bare `host` or `host:port`), or `dsh web --trusted-host <name>` when starting DSH; the plugin merges those two per request, and both the aggregate plugin and the split plugin packages honour them. The `trustedHosts` plugin option exists only for programmatic integrations and tests — it is not a user-facing setting (the plugin entry takes no plugin configuration). The desktop app and `127.0.0.1`/`localhost` access are unaffected.

**Does deleting a workspace delete remote code?**
No. Deletion clears the local projection and the remote service; the workspace folder stays untouched.

**What if the remote already runs another dsh version?**
The plugin manages versions: when the remote is behind, the device row shows "Update vX→vY" and the "needs attention" area at the top of the list offers "Remote service is outdated · Update service"; one click installs the new version and restarts the service. Reinstall, restart and stop are also in the device menu. A reinstall first prepares portable Node (when needed) and dsh in the same-host staging directory `.stage-<random suffix>`, and verifies them against the actual Node version, platform and the target dsh `engines`; a failed check stops and leaves the old deployment and running workspaces untouched. Once verified, it probes every workspace on that host (any unknown state stops there), saves a switch record, stops the workspaces that were running, moves the old `dsh-<version>` aside to `.old-<random suffix>` (kept, never removed automatically), moves the staged directory into place, rewrites workspace runtime paths and start/stop configuration, and finally starts only the workspaces that were running; workspaces that were not running stay stopped. A failed switch rolls back once from the record and starts only the previously running workspaces; the record is deleted only after everything is confirmed restored. If any outcome cannot be confirmed, the record becomes `recovery-required` and the scene is kept: later installs or reinstalls are refused until someone inspects the remote runtime and workspace configuration, and nothing is cleaned up or replayed automatically. A successful switch record stays on the host only as an audit snapshot and is not exposed in the device list or detail views. **These paths are in the code and covered by local automated tests, but have not been accepted on a real SSH host.**

**Why does the first workspace take a minute or two?**
The first deployment uploads the dsh package, prepares the runtime, registers the service and starts the process. The progress bar shows a percentage and an estimate; later workspaces only start a process.

**npm blocked the `ssh2` install script — is that a problem?**
That is ssh2's optional native accelerator. Connections work without it over the pure-JS implementation. Allow the script and reinstall if you want it; doing nothing is fine.

**What if an install or uninstall was interrupted?**
Do not delete the `.dsh-ssh-setup` directory under the profile by hand, and do not keep rerunning the command bare. Rerun the same command with `--recover` and the same `--profile`: for an interrupted install, `node bin/install.mjs --profile desktop --recover` (or `dsh-ssh-install --profile desktop --recover`); for an interrupted uninstall, `node bin/uninstall.mjs --profile desktop --recover` (or `dsh-ssh-uninstall --profile desktop --recover`). It only finishes or rolls back the interrupted operation and never starts a new install or uninstall; rerun normally once recovery is done. See "If it was interrupted" under "Install" for details.

**Is 0.7.0 released? Can I install it?**
Yes, it is published and installable from npm: since 2026-12-19 `latest` points to `0.7.0`, while `next` is still the older `0.6.0-next.6`. But 0.7.0 has not been accepted on real hosts, in the 8-hour soak or in the real DSH window, and has no acceptance records; it was released under the maintainer's explicit authorization as the only exception to the real-device evidence gate. See [docs/release.md](docs/release.md).

**And the name `dsh-ssh-remote`?**
That npm package belongs to someone else. This project is `@looooong/dsh-ssh`, and the plugin ID matches it. Upgrading from an old install or uninstalling, the installer removes the old `dsh-ssh-remote` ID entry together with its old link, as part of the same recoverable write.

---

## Data and security

- Devices and settings live in the local `$DSH_HOME/ssh-remote/state.json` (0600 on POSIX; the user profile ACL on Windows) and are never written to the remote;
- SSH passwords and key passphrases go to the system credential store first; `state.json` keeps only the `auth.secretBackend` marker. Without a usable store it falls back to a 0600 `state.json` and the self-check warns;
- The remote dsh listens on `127.0.0.1` only and is not exposed;
- The local panel API checks the Host of every request (loopback and IP literals are trusted by default, other domain names get 403 as a DNS-rebinding fence); custom-domain / reverse-proxy deployments must declare the trusted host with the `DSH_SSH_TRUSTED_HOSTS` environment variable or `dsh web --trusted-host` (see the FAQ);
- The first connection records the host key fingerprint; a later change refuses to connect;
- "Copy diagnostic summary" on the diagnostics page copies only the check time, versions, the Node range, check states, whether the service is active and the HTTP status. It contains no device names, accounts, fingerprints, workspaces, paths, logs or PIDs. Diagnostic text and preflight responses also mask local paths and credentials, but the detailed log on screen still needs your own review before you share it;
- Local model credentials are synced to the remote workspace with 0600 permissions by default; this can be turned off in settings;
- The plugin itself collects no usage data, reports no telemetry, and contacts no network beyond the devices you configure.

---

## Limitations

- The remote target needs Linux, a Node that satisfies the local dsh's `engines` version range (or permission to install a portable Node that satisfies it) and npm registry access or a local upload;
- Windows is not supported as an SSH target; WSL is visible only on Windows;
- Login is password, private key (with passphrase), or ssh-agent. Agent auth uses the `SSH_AUTH_SOCK` of the **local DSH process** (`\\.\pipe\openssh-ssh-agent`-style named pipe on Windows): the plugin only borrows a signature from the key already loaded in the agent, and never reads or stores the key or passphrase. When `SSH_AUTH_SOCK` is unset it does not degrade to a password retry — it reports `ssh-agent-unavailable` and tells you to start the agent and run `ssh-add`. **Agent forwarding (`-A`) is not supported**; the agent only authenticates the local-to-remote hop;
- The first prompt in a session pays one cold runner boot (4-5 s); an idle workspace prewarms the next turn, so follow-ups are effectively immediate. A warm runner holds about 200 MB RSS on the target and only the two most recently used workspaces stay warm; the rest cold-start;
- No local mirror of remote files — the agent and tools run inside the target;
- Text editing is capped at 10 MB and preview at 256 KiB; anything larger is download-only. The local editor is SSH-only;
- The terminal needs a POSIX shell on the remote, and `-R` forwarding needs `AllowTcpForwarding` in sshd;
- Port forwards bind loopback only and never `0.0.0.0`;
- **0.7.0 is released but not accepted on real devices**: real-host 30-second network-drop recovery and the 8-hour soak and a manual pass in the real DSH window are still unfinished, and the split packages still have no real-profile activation acceptance (B-45/B-49/B-63). None of the 13 device records the repository's original release gate requires (`W.1`–`W.12` and the 8-hour soak) exists; the maintainer explicitly decided to skip that gate and release anyway. The automated gates and soak do not check idle CPU ≤2% (they sample duration, sample count and relative memory growth, etc.); macOS/Linux/WSL/Docker and real old/new DSH windows are unverified too.
- **Reinstalling the remote service is not yet accepted on a real host in 0.7.0**: staging and verification, the switch, the single controlled rollback and interrupted-switch recovery are implemented and covered by local automated tests; reinstalling on a real SSH host, the 30-second disconnect recovery and the 8-hour soak have not been run. After a successful switch the old runtime directory stays on the remote host as `.old-<random suffix>` and is not removed automatically. If a record is `recovery-required`, keep the scene and inspect the remote runtime and workspace configuration before doing anything else; do not keep repeating the reinstall.
- **Honest boundaries after round 3 of 0.7.0**: transfer receipts and the temp-name cleanup are covered only by unit tests and a fake SSH, not by a real remote POSIX filesystem; on a Windows remote without a reliable file identity receipts are not claimed. Terminal persistence depends on tmux already being installed on the remote (nothing is installed automatically) and is covered only by local automation and a fake environment, not by a real tmux host; a remote reboot still ends the session, and the split terminal package has no persistence. Per-route credentials have not been tested against a real OS credential store. A forward stop still cannot reclaim an underlying call that never returns; it only bounds the wait, shows "Stop not confirmed" truthfully and closes late handles — real platform faults and real SSH are untested. An in-flight HTTP input request still cannot be withdrawn, and sliced input is not guaranteed to arrive whole or take effect atomically; on failure the view only says "Only part of your input was sent". Under Node's permission model the installer refuses to write by default (only an explicit `--allow-weak-durability` continues, with one warning); Node 22 has not been tested. The error-code chip and the "workspace / Delete device" wording have not had a real-browser visual pass.

---

## Development

```bash
git clone https://github.com/longguanhong0755/dsh-ssh
cd dsh-ssh
npm run check     # repository-wide syntax gate (split packages and test/gate-*.test.mjs included), faster than verify
npm test          # unit and regression tests, plain node:test, no framework
npm run verify    # what CI runs: 10 gates (syntax, error table, styles, two client artifacts + package freshness/budgets, fire-and-forget, timers, tests with anti-fake-green floors, tarball)
npm run e2e:fake  # hermetic fake-SSH end-to-end, 15 scenarios, no real host
```

The UI is split into part files under `lib/client/` that are concatenated in filename order into `lib/client.js` (a classic script, no bundler). After editing any part, run `npm run build:client` before committing; `npm run verify` fails and restores the file when the bundle is stale. The first line of every part is always `// part: <name> -- <what it owns>`.

The terminal xterm vendor is not in the first-screen bundle: the build moves the vendor bodies claimed by `05-vendor-xterm.js` into a separate chunk `lib/client.xterm.js` (about 292 KB next to the 880 KB bundle) that is downloaded the first time a terminal tab opens. Total bytes are essentially unchanged; what is saved is downloading/parsing those ~290 KB on every startup, and users who never open a terminal never fetch the chunk at all. Each load waits at most 20 seconds: a timeout or failure triggers one automatic retry after 800 ms, and only when that retry also fails does the view show "Terminal engine failed to load" with a "Retry now" button and a click-only "Refresh page" button; a failed tab still recovers automatically when another terminal tab on the same page succeeds or a retry works, and the rest of the plugin keeps working. The aggregate `packages/client` build still inlines xterm as a compatibility form (it keeps working and makes no chunk request).

The repository also contains the split plugin packages under `packages/` (core, terminal, files). Their Host/Client sources live in the package directories and each generated `client.js` is rebuilt by the package-local build script and has a size cap; `npm run verify` rebuilds every package bundle into a temp directory and byte-compares it.

Three rules the scripts enforce: a new error code must be regenerated into `docs/errors.md` with `npm run docs:errors`; a new style class must actually exist in a style part (`npm run styles` checks both directions, including dead selectors); and a new UI string must be added in both languages (the i18n parity and client-key coverage tests), without editing the base dictionary shards directly.

**Candidate verification and release**: starting with 0.7.0, a release starts with a manual run of the `Candidate` workflow (`.github/workflows/candidate.yml`) on GitHub Actions, which verifies the candidate commit on `main` and produces a candidate archive for testing. After real-device acceptance, the 13 records containing only redacted numbers (`W.1`–`W.12` and an 8-hour soak) plus `index.json` go into `docs/acceptance/<candidate commit>/` in one separate commit that adds only those 14 files; a second run with the evidence commit then verifies the archive. Before staging or publishing, `publish.yml` runs `node scripts/candidate-check.mjs release`, which checks the tag, the evidence and the successful candidate run, and then publishes that accepted archive itself instead of repacking. Fields, minimum observation counts and step-by-step instructions are in [docs/release.md](docs/release.md) and [docs/release-automation.md](docs/release-automation.md). This flow first ran for 0.7.0 in Candidate run `50500999050`; its Ubuntu legs failed on two test-portability issues, and the full Candidate was not rerun after the test fix. v0.7.0 is the maintainer's explicit one-time exception: it skipped the real-device evidence gate and was published from the tag source (publish run `50505907733` passed the Ubuntu `npm run verify`), without acceptance evidence or a successful Candidate. Other versions must still follow this flow; the real-device gate has not been removed.

---

## License

MIT

## Community

This open-source project is linked with, and endorses, the [LINUX DO](https://linux.do/) community.
