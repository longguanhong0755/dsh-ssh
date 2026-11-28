# 虚拟环境测试（一条命令跑完）

> 一句话：`node scripts/sandbox.mjs` 证明「插件在**完全虚拟的 dsh home** 里，能被假 DSH 宿主
> 用真 `apply()` 启动、72 条路由真的走 loopback 应答、并发洪泛下无 5xx / 无 fatal / 无竞态、
> 反复 Apply/Close 不泄漏、跑完开发机的真 `~/.dsh` 一个字节没变」；它**不证明**客户端渲染、
> 真机 SSH、DSH 真实事件顺序，也**不是** OS 级沙箱。

## 1. 证明什么 / 不证明什么

证明：

- 真 `apply(ctx)` 能在沙箱 env 里跑起来，且 `import` 时读到的 `DSH_HOME` 就是沙箱（启动日志里的
  dsh home 会被断言成沙箱路径）。
- web 载体登记了 **72** 条路由，其中 **63** 条可 GET 的走真 `http`（`127.0.0.1`，系统分配端口）
  应答，**没有 5xx**。
- 同一批路由再用桌面载体（`connection.fetch`，进程内 `Request`/`Response`）打一遍，状态码相同。
- **并发洪泛无 5xx / 无 fatal / 无竞态**：把 63 条 GET 路由按 `--load-concurrency`（默认 8，
  上限 32）连打 `--load-rounds`（默认 3）轮（默认 189 次路由命中），每轮每条路由的状态码与
  `sweep` 基线**逐条一致**（同一路由不同轮给不同答案就是竞态证据）；其中最后一轮**同时**用
  web（`fetch`）与桌面（`connection.fetch`）两个载体并发打同一批路由，断言两侧状态码一致。
- **注册/注销竞态**：5 轮 `apply` → 立刻并发打 5 条 → `close` → 再打同 5 条；断言无 fatal、
  无 `transportErrors`，关闭后只接受**连接被拒/404**（500 或挂起都算失败，挂起由 2s 超时兜底
  并标 `closed-hang`）。
- 反复 `apply()` → 发请求 → `close()`（默认 10 轮，`--soak=30` 可加压）之后，活动句柄
  （`process.getActiveResourcesInfo()` 里的 `Timeout`/`TCPServerWrap`/`TCPSocketWrap` 等）
  回到基线 **±1**，且注册数 == 释放数（`close()` 后路由镜像归零、`ctx.effect` 全部 disposed）。
- 静置 1.5s 后没有任何进程级 `fatal`（`unhandledRejection`/`uncaughtException`/监听器抛错）
  与 `transportErrors`。
- 跑完真 `~/.dsh/ssh-remote` 零改动（见 §4），失败就红，不会 skip。

不证明（这些必须由别的门禁/人工覆盖）：

- **不证明客户端渲染**：浏览器半、DOM、样式、i18n、交互都没有跑，这里只有宿主半。
- **不证明真机 SSH / 真 DSH 运行时**：除了 loopback 没有出站连接，不装 DSH、连不上任何设备；
  SSH 拒绝/超时/主机指纹等真实错误路径不在本命令里。
- **不证明 DSH 真实事件顺序**：`agents`/`llm`/`sessions` 等默认是 `null`，跑的是**降级路径**；
  真 DSH 的 service 就绪顺序、compose 生命周期都比假宿主复杂。
- **不是 OS 级沙箱**：没有容器/虚拟机/ACL 隔离。同用户下的其它进程、`ssh`/`git` 等外部命令
  看到的仍是真文件系统；网络也不隔离。
- 不覆盖非 GET 路由的写语义（当前 9 条 POST-only 路由被跳过，见 §6）。

## 2. 怎么跑

| 命令 | 用途 |
| --- | --- |
| `node scripts/sandbox.mjs` / `npm run sandbox` | 全套八个 phase，人读输出（stdout 是报告） |
| `node scripts/sandbox.mjs --json` | stdout **恰好一行** JSON，给 CI 解析；诊断信息全走 stderr |
| `npm run sandbox:soak` | `--soak=30 --json`，加压版 |
| `node scripts/sandbox.mjs --keep` | 保留沙箱目录，路径回在结果 `keptAt`，排查完手动删 |
| `node scripts/sandbox.mjs --only=boot,sweep` | 只跑选中的 phase（env/teardown 会自动带上） |
| `node scripts/sandbox.mjs --soak=30` | soak 轮数，1..200，默认 10 |
| `node scripts/sandbox.mjs --load-concurrency=16 --load-rounds=5` | load 加压：16 并发 × 5 轮（并发 1..32，轮数 1..200） |
| `npm run sandbox:stress` | 压力档：`--soak=200 --load-concurrency=32 --load-rounds=5 --json`（见 §2.1） |

退出码：**0** 全过；**1** 有断言失败（5xx、双载体不一致、泄漏、fatal、真环境被改）；
**2** 环境或前置失败 —— fail-closed：`createSandbox`/`installEnv`/`assertIsolated()` 抛错、
参数错误、插件 import 失败、假宿主 listen 失败都算，**不会**带着没证明的隔离继续跑。

`--json` 顶层字段：`ok`、`exitCode`、`durationMs`、`sandboxRoot`、`phases[{name,status,ms,detail}]`、
`sweep{total,requests,ok,fail,statuses,results,skipped}`、`parity{checked,mismatched}`、
`load{requests,concurrency,rounds,statuses,mixedParityMismatched,closedHang,races}`、
`soak{cycles,baseline,leaks,release,sequence}`、`realState{ok,diffs,target,ignored,jitter}`；
`--keep` 时另加 `keptAt`。`phases[].status` 只有 `pass`/`fail`/`skip` 三种。

### 2.1 三档测试档位（快 / 中 / 压）

同一套八个 phase、同一套断言，只有 soak 轮数与 load 压力不同。三档都是 fail-closed（见 §2 退出码），
选档只看「现在要证明到哪一步」。

| 档位 | 命令 | 本机实测耗时（2026-11-28，墙钟 / 报告 `durationMs`） | 什么时候跑 |
| --- | --- | --- | --- |
| 快速 | `npm run sandbox` | ~7s（7,114 ms / 6,903 ms；soak 10 轮、load 8 并发 × 3 轮） | 每次改服务端 `lib/**` 或 `scripts/**` 之后 |
| 中等 | `npm run sandbox:soak` | ~12s（12,133 ms / 11,815 ms；soak 30 轮） | 每次提交前 |
| 压力 | `npm run sandbox:stress` | ~55s（55,218 ms / 54,930 ms；soak 200 轮、load 32 并发 × 5 轮） | 合并到主分支前 / 发布前 / 怀疑泄漏或竞态时 |

- **快速档**：`boot routes=72`；`sweep requests=63 ok=63 fail=0 statuses=200:13,400:10,404:13,405:27 skipped=9`；
  `parity checked=63 mismatched=0`；`load requests=189 concurrency=8 rounds=3
  statuses={200:39,400:30,404:39,405:81} races=0`；`soak cycles=10 baseline={"PipeWrap":1,"TCPServerWrap":1}
  leaks=0 release=clean`；`realState ok=true`。
- **中等档**：`soak cycles=30 leaks=0 release={cyclesRun:30,routesAfterClose:0,effectsDisposed:"all"}`；
  `realState ok=true ignored=["state.json"] jitter=true`。
- **压力档**：`load requests=315 concurrency=32 rounds=5 statuses={200:65,400:50,404:65,405:135}
  races=[] closedHang=[] mixedParityMismatched=[]`（315 = 63 × 5，状态码正好是 sweep 基线各 × 5）；
  `soak cycles=200 ms=50439 leaks=[] release={cyclesRun:200,routesAfterClose:0,effectsDisposed:"all"}`；
  `realState ok=true ignored=["state.json"] jitter=true attempts=2 firstAttemptDiffs=["~ state.json (mtime)"]`。

选档规则：**默认跑快速档**；动过共享状态/生命周期代码再跑中等档；动过连接池、定时器、并发路径，
或准备合并/发布时跑压力档。压力档只是把同一批断言跑得更久、并发更高——它不替代快速档，也不替代真机验收。

耗时口径：表里是**墙钟 / 报告 `durationMs`**，都是直接跑 `node scripts/sandbox.mjs` 测得；经 `npm run`
起时还要加 npm 自身的启动开销（压力档本机二次实测墙钟 57,718 ms，那一次同时有别的任务在占 CPU，
所以表里取 55,218 ms 作代表值）。选档看数量级，不要拿 ±2s 当判据。

**这些都不等于真机验收。** 三档全绿只说明 §1「证明什么」那几条仍然成立，它依旧**不证明**客户端渲染、
**不证明**真机 SSH 与真 DSH 运行时、**不证明** DSH 真实事件顺序，也**不是** OS 级沙箱（见 §1 与 §6）。
绿灯之后，设备连接、终端、文件保存与端口转发仍要在真机上验一遍。

## 3. 隔离三判据

`scripts/sandbox-env.mjs` 的 `assertIsolated()` 只有下面几条全部成立才算通过，任何一条不满足就
抛带 `code` 的错误（驱动把它变成 exit 2）：

1. 沙箱根在系统临时目录之下（`<tmp>/dsh-ssh-sandbox-XXXX/`）。
2. `DSH_HOME` = `<沙箱>/dsh-home`，`HOME` = `USERPROFILE` = `<沙箱>/home`，且 `os.homedir()`
   解析出来就是 `<沙箱>/home`。
3. 沙箱根不得是真 `~/.dsh`（或其子目录），也不得包含真家目录。

比路径时同时看**字面值**与 `realpath` 两种形态（Windows 临时目录是 8.3 短名，只比字面会误判）。
fail-closed 的含义是：证明不了在沙箱里就算失败 —— 不降级、不 warn 后继续。

## 4. 真环境零改动怎么证明

跑任何插件代码**之前**先做只读快照：`snapshotRealState(realHome)` 递归读取真
`~/.dsh/ssh-remote` 的路径集合与每个文件的 `size`/`mtimeMs`（目录不存在记 `missing`，读不到记
`error`，都不抛）；整轮跑完在 teardown 里用 `verifyRealStateUnchanged(before)` 重取并逐项比对，
新增/消失/大小/mtime 任何变化都是 diff，**只有 `ok:true` 才算过**。

快照读的是**创建沙箱时存下的真家目录**，所以即使 `HOME`/`USERPROFILE` 已被改成沙箱路径，比对
的仍然是真目录。驱动还会额外断言：插件确实把 `state.json` 写进了**沙箱**的
`dsh-home/ssh-remote/`（证明 `DSH_HOME` 解析走的是沙箱，而不是真 `~/.dsh`）。

已知外部写者（见 §6）：真 DSH 实例每约 5s 重写自己的 `state.json`。驱动先用最严格口径比对；
只有 diff **恰好**是 `~ state.json (mtime)` 或 `~ state.json (size A → B)` 时，才把 `state.json`
显式排除后重新严格比对其余全部文件与路径集合，并把 `ignored`/`jitter`/首次 diff 写进报告 —— 这
不是静默放宽，报告里看得见。新增/消失文件、其它文件任何变化，一律失败。

### 4.1 抖动例外：`state.json` 是唯一被允许抖的文件

底座 `scripts/sandbox-env.mjs` 的 `verifyRealStateUnchanged(before, { jittery: ['state.json'] })`
把同一条策略做成了共用实现，测试（A7/C6）与驱动都走它：

1. **严格优先**：先按最严口径比对；过了就返回 `jitter:false`，连 `jittery` 都不看。
2. 严格失败且差异**全部**落在 `jittery` 名单内：排除这些文件，重新取快照，路径集合与其余
   每个文件的 `size`/`mtime` **重新严格比对**一遍；这次通过才 `ok:true`。
3. 例外**生效时必须在报告里显式出现**：`ignored:["state.json"] jitter:true`（外加被忽略的
   原始 diff）。调用方不许吞掉这两个字段。
4. **任何**名单外的差异 —— 其它文件的新增/消失/大小/mtime 改动、整体目录被建/被删、快照读取
   失败 —— 都是真失败，立即 `ok:false`，且**保留全部原始 diff**，不许只报一部分。

`state.json` 是**唯一**被允许抖动的文件（活的 DSH 实例在写它，与沙箱动作无关）。名单之外的
任何变化都不存在「抖动」解释，一律立即红。测试 `C6b` 是这条的反证：合成一个 before，让它
**同时**抖 `state.json` 并改掉一个其它文件 → 必须 `ok:false`、`jitter:false`，且两条原始 diff
都在。别把 `jittery` 当放行开关用。

## 5. 每个 phase 断言什么

1. `env` —— 建一次性沙箱、装 env、`assertIsolated()` 过、取真环境只读快照；任何一步失败退出码 2。
2. `boot` —— `installEnv()` **之后**才 `import` 插件（`resolveDshHome()` 是 import 时求值），
   `apply(host.ctx)` 不抛；`webServer`/`connection` 两个注入 `resolved:true`；路由数 > 0；
   `ctx.effect` 已注册；启动日志里的 dsh home 是沙箱。
3. `sweep` —— 枚举路由，可 GET 的逐条真 `http` `fetch`（5s 超时），断言**没有 5xx**；
   400/404/405 是预期拒绝，非 GET 路由跳过并记 `skipped` 原因。
4. `parity` —— 每条 sweep 成功的路由再用 `host.connectionFetch('/api' + path)` 发一次，
   断言**状态码相同**，不一致就列出两侧码。
5. `load` —— 三条一起：
   - **并发洪泛**：63 条 GET 路由按 `--load-concurrency`（默认 8）并发跑 `--load-rounds`
     轮（默认 3），每条带 `AbortSignal.timeout(5000)` + `connection: close`；每轮每条路由的
     状态码与 `sweep` 基线逐条比对（不同轮给不同答案 → `races`，即竞态证据）。
   - **双载体并发一致**：最后一轮同一条路由**同时**用 web `fetch` 与
     `host.connectionFetch('/api' + path)` 打，两侧状态码必须相同（`mixedParityMismatched`）。
   - **注册/注销竞态**：5 轮 `apply` → 立刻并发打 5 条 → `close` → 再打同 5 条；关闭后只能是
     连接被拒/404，`500`/`200`/挂起都记进 `closedHang`（挂起由 2s 超时兜底）。
   四条硬断言：**无 5xx**（打印 `path + status + body 前 200 字符`）、`host.fatal` 为空、
   `host.transportErrors` 为空、每轮状态码与基线一致。任一不满足即 fail，不因 Windows 抖动放宽。
6. `soak` —— 每轮建新假宿主 → `apply` → health/未知路径/connection health → `close`，比对轮前轮后
   活动句柄计数（任一 kind 超过 ±1 即泄漏）；同时断言 `close()` 后路由镜像归零、effect 全部
   disposed、无 fatal。任一轮失败打出该轮 delta 与整串计数序列。
7. `dwell` —— 静置 1.5s（给 detached 定时器/落盘机会）后，假宿主 `fatal` 与 `transportErrors`
   必须仍为空。
8. `teardown` —— `close()` → settle → `restore()` → `dispose()` → 真环境零改动比对；额外检查
   `%TEMP%` 无 `dsh-ssh-sandbox-*` 残骸（`--keep` 除外）、进程级监听回到基线。**失败必须 fail**。

## 6. 已知边界 / 残余

- `close()` 只能给插件 detached 工作一个**固定长度**的落盘窗口（假宿主默认 100ms），不是
  「等它们结束」。真 `apply()` 的 `store.load()` 首次写 `state.json` 就是这种游离工作；驱动在
  teardown/每轮 soak 里自己再等一会儿（teardown 150ms）兜底。万一 dispose 之后目录又被重建，
  驱动会**再次清理并明确告警**（`lateWrite`），不静默留残骸。
- 开发机上**正在跑的真 DSH 实例每约 5s 重写** `~/.dsh/ssh-remote/state.json`（内容是连接健康
  计数）。这是 §4 里那条「显式排除 state.json + 重新严格比对」的来源；如果某个非 `state.json`
  的文件也在变，命令会失败并让你停掉实例后重跑 —— 抖动要上报，不许改阈值消化。
- `sweep` 只断言「没有 5xx」：`400`（缺参数）、`404`（未知 id）、`405`（方法不符）是预期拒绝；
  目前实测 `200:13, 400:10, 404:13, 405:27`。
- 非 GET 路由（当前 9 条 POST-only）**跳过**，本命令刻意不主动写；写路径由单测/其它 e2e 覆盖。
- 假宿主只按 `kind: 'exact'` 精确分派，参数化路由在两条载体上都给 404 —— 双载体一致，但不代表
  真实 DSH 的参数路由行为。
- 长轮询/流式路由若将来出现，会以 5s 超时暴露成 `sweep` 失败（当前没有这类路由）。
- `soak` 的活动句柄基线取自 soak 开始时（sweep/parity 用 `connection: close` 收干净，不留下
  keep-alive 空闲 socket 污染基线）。若本机有别的进程抖动，计数可能 ±1，属于允许范围的上限；
  连续多轮单向增长才算泄漏。
- `load` 的并发全部在**假宿主进程内**：web 侧走 `127.0.0.1` loopback，桌面侧走进程内
  `Request`/`Response`，**没有任何 SSH 连接、没有真设备**。它证明「路由与共享状态在并发下不炸、
  两个载体并发一致、关闭即拒」，**不证明**真机并发下的 SSH 连接池行为。关闭后的探测也只在
  `127.0.0.1` 上做，连接被拒本身就是预期结果之一。

## 7. 加新 phase / 新断言的规矩

1. **先在本文件写「证明什么」**，并写清「不证明什么」的边界；没有文字说明的断言不许进驱动。
2. 再加代码：每个 phase 必须有 `name`/`status`/`ms`/`detail`，失败不许标 `skip`（skip 只留给
   「`--only` 未选中」或「前置 phase 失败」）。
3. **不允许**为了让 Windows 抖动过去而静默放宽阈值（例如把 ±1 改成 ±2、把 5xx 改成白名单）。
   抖动要上报给 root 并在本文件记录原因；放宽必须有本机证据 + 这里的一句解释。
4. `--json` 形状只许**新增字段**，不许改已有字段的含义；改形状要同步本文件 §2。
5. 新增 phase 的默认执行顺序放在 teardown 之前；依赖用 `requires` 声明，让 `--only` 能自动补前置。

## 8. 相关文件

- `scripts/sandbox.mjs` —— 本命令的驱动（八个 phase + 退出码 + JSON 报告）。
- `scripts/sandbox-env.mjs` —— 环境隔离层（一次性沙箱、`assertIsolated()`、真环境快照比对）。
- `scripts/sandbox-host.mjs` —— 假 DSH 宿主（真 loopback + 进程内 connection 载体 + `ctx` 动词）。
- `test/0.6.0-sandbox-harness.test.mjs` —— 两个底座的回归锁（28 例）。
- `package.json` —— `sandbox` / `sandbox:soak` / `sandbox:stress` / `check:fire` 四个脚本行。