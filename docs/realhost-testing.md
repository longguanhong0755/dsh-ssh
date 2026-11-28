# 真机测试档（real-host profile）

本文说明「真机档」的安全外壳：它是什么、怎么开、挡住什么、挡不住什么。
实现见 `scripts/realhost-guard.mjs`，接入点是 `scripts/e2e-live.mjs`。

> 背景：2026-11-27 的真机隔离实验里，一条 `exec 7>/etc/passwd` 的「只读性探针」
> 把目标机的 `/etc/passwd` 截断成 0 字节。事故复盘见
> `analysis/0.5.0-acceptance/isolation-probe-report.md` §0。本档就是针对这一类
> 破坏性写操作的直接补救，也是此后每次真机测试的第一道闸。

## 1. 定位

- 真机档用于在**一台一次性的、专用的测试服务器**上验收插件，不是给生产机用的。
- 它**默认关闭**：不写白名单、不开开关时，`e2e-live.mjs` 的 `--execute` 一律拒绝。
- `--dry-run` 永远离线：只打印计划，不解析主机、不建任何连接、退出码 0。
- 它是一层**静态的、尽力而为的防护**，不是沙箱。它的目标是「把上次那类事故挡在
  连接之前」，而不是「允许运行任意远程代码」。

## 2. 双开关：缺一不可

真机执行（非 `--dry-run`）必须**同时**满足：

1. 存在白名单文件 `analysis/live-host.json`（见 §3）；
2. 进程环境变量 `DSH_ALLOW_REALHOST=1`（必须是字符串 `1`，`true`/`yes` 都不算）。

任何一条缺失都 `exit 1`，且不会创建 `analysis/live-runs/` 等本地产物。

此外还有两条执行前断言（见 §4、§5）：本地身份必须隔离，目标必须逐字命中白名单。

## 3. 白名单文件形状

`analysis/live-host.json`（已在 `.gitignore` 里，不会进 npm 包、不要提交）。
文件不存在 = 永久拒绝（fail-closed）。示例用文档保留地址，**不要填真实 IP**：

```json
{
  "host": "203.0.113.10",
  "port": 2222,
  "user": "ops",
  "identityFile": "C:/Users/you/.ssh/id_ed25519_testserver",
  "allowedRoots": ["/srv/dsh-ssh-e2e"],
  "note": "one-off 2C2G test server, destroyed after acceptance"
}
```

字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `host` | 是 | 目标主机，**逐字精确**、大小写敏感，不许通配符、不许 IP 别名 |
| `port` | 否（默认 22） | 目标端口，必须与运行时的端口一致 |
| `user` | 否 | 远程登录用户；用于推导 `<remoteHome>`（`root`→`/root`，其它→`/home/<user>`） |
| `identityFile` | 否 | 私钥路径，仅作记录，供人工核对 |
| `allowedRoots` | 否 | 额外允许写的远程根目录（绝对路径）；见 §6 |
| `note` | 否 | 任意备注，写进审计 |

可选 `remoteHome` 字段可覆盖自动推导的远程家目录。

## 4. 本地身份隔离

执行前断言下列都不指向真家目录：

- `DSH_HOME` 必须已设置、存在、且位于临时目录下（默认 `os.tmpdir()`），并且不等于
  真实 `~/.dsh`；
- `HOME`、`USERPROFILE`、`os.homedir()` 都不能等于真家目录。

「真家目录」优先取 `DSH_REAL_HOME`；Linux/macOS 下回退到 `os.userInfo().homedir`；
Windows 下回退到 `HOMEDRIVE + HOMEPATH`。取不到时**拒绝执行**（fail-closed），
并提示设置 `DSH_REAL_HOME`。

推荐做法：用临时目录当 `DSH_HOME` 启动，并把 `DSH_REAL_HOME` 指到真实家目录以便核对。

## 5. 目标白名单（逐字）

连接前检查：`host` 必须与白名单**逐字相等**（大小写敏感），`port` 必须相等。
- 不做 DNS 解析后再比较；
- 不允许通配；
- 不允许 IP 别名 / 大小写变体。

`localhost`、`127.0.0.1`、另一个 IP、末尾多一个空格的同一个 IP，都会被判为不匹配。

## 6. 危险操作黑名单（静态）

任何要发到远端的命令/路径先过 `inspectLiveCommand` / `assertRemoteWritePath`。
命中即拒绝，**`--allow-remote-write` 也不可豁免**：

- **系统路径写入/截断**：`/etc/**`、`/boot/**`、`/var/lib/**`、`/usr/**`、`/lib/**`、
  `/lib64/**`、`/sbin/**`、`/bin/**`，以及 `/` 本身。判定在 `realpath` 之后进行。
- **shell 重定向到文件**：`>`、`>>`、`>|`、`<>`、`exec N>`（`/dev/null` 等安全汇点除外）。
- **破坏性/提权命令**：`tee`、`truncate`、`dd of=`、`mkfs*`、`mkswap`、`wipefs`、
  `fdisk`、`parted`、`useradd`/`usermod`/`userdel`、`passwd`/`chpasswd`、`visudo`、
  `shutdown`/`reboot`/`halt`/`poweroff`、`rm -rf /`。
- **服务管理**：`systemctl` 只允许 `status`、`get-properties`，其余（`restart`、
  `enable`、`daemon-reload`…）一律拒绝。
- **对这些系统路径的** `chmod`/`chown`/`chgrp`、`cp`/`mv` 的目的地、`sed -i` 等，
  同样按系统路径拒绝。

允许写的**唯一**位置是白名单的 `allowedRoots`，默认包含：

- `<remoteHome>/dsh-ssh-e2e/`
- `/tmp/<tag>/`（`tag` 是本次运行唯一标识）

写入目标必须是绝对路径、不含 `..`，且（尽力做）`realpath` 后仍落在 `allowedRoots` 内。

默认模式下真机运行是**只读**的：即使目标在 `allowedRoots` 内，也需要显式
`--allow-remote-write` 才允许写。系统路径这条线无论是否有该开关都不可越过。

## 7. 审计产物

每次真机执行，先落计划、后落结果：

- `analysis/live-runs/<tag>/plan.json`：连接**之前**写。含 `tag`、`host`、`port`、
  `user`、`at`（时间）、`allowedRoots`、`commands`（计划命令清单）、`note`。
- `analysis/live-runs/<tag>/result.json`：结束后写。含 `exitCode`、`elapsedMs`、
  `stdoutTail`、`wrotePaths`（本次写过的远端路径去重）、`error`。

`analysis/` 整体 gitignore；这些文件只在本机留证。失败也写 `result.json`，不留
「不知道做了什么」。

## 8. 命令行

```bash
# 离线看计划（永远不连接）
node scripts/e2e-live.mjs --dry-run --hosts <本地 host 记录名>

# 真机执行（需 §2 双开关 + §4 身份隔离都满足）
DSH_ALLOW_REALHOST=1 DSH_HOME=/tmp/dsh-home DSH_REAL_HOME=$HOME \
  node scripts/e2e-live.mjs --hosts <name> --allow-remote-write \
  --live-host-file analysis/live-host.json --live-runs analysis/live-runs
```

`--live-host-file` 默认 `analysis/live-host.json`；`--live-runs` 默认
`analysis/live-runs`。

## 9. 这套闸**不能**保证什么

诚实清单——真机测试仍然需要人盯着：

1. **挡不住用户自己手敲命令。** 它只约束 `e2e-live.mjs` 经过 `pool.exec`/`writeFile`
   等封装的路径；你直接 `ssh` 上去敲 `rm`/`>`，它看不到。
2. **挡不住远端已有的 rootkit / 被替换的工具。** 它做的是本地静态字符串判断，
   不校验远端二进制、不读远端 mount 表；远端 `rm` 被换成别的东西也可能绕过。
3. **静态字符串分析有盲区。** 它不认识 `sh -c "$(...)"`、base64 payload、脚本文件
   内容、变量展开、别名、`busybox` 多调用名等；一段把写入藏在运行时拼出来的命令里
   的调用可能被放行。黑名单是下限，不是证明。
4. **`realpath` 是尽力而为。** 本地无法对远端做 `realpath()`；只有调用方显式注入
   `realpath` 钩子时才按解析结果判定，否则只看词法规范化后的路径。远端符号链接
   可能把写入指到 `allowedRoots` 之外。
5. **`allowedRoots` 默认根之一在远程家目录下。** 若 `<remoteHome>` 下有别的软链或
   共享目录，写入仍可能影响该用户其它数据；一次性测试机请整体销毁。
6. **身份隔离依赖 `DSH_REAL_HOME`。** 若启动进程前环境已被抹掉家目录，且未提供
   `DSH_REAL_HOME`，闸会保守地拒绝（宁可拒绝，不放行）。
7. **它不是运行时沙箱。** 不提供 mount namespace、不限制子进程、不限制 SFTP 之外
   的旁路（见 `scripts/e2e-isolation.mjs` 的说明）；真正的隔离是另一件事，尚未在
   真机验证。

因此：真机档只应跑在一次性、专用、可随时销毁的机器上；验收完成后立刻销毁，
不要在它上面放任何长期数据。
