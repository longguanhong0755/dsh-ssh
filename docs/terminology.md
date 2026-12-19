# 术语表（DSH 原生语义 + 0.7.0 统一）

本表约束面向用户的界面文案与文档用语，避免同一概念多个叫法。代码标识符、协议字段、错误码、i18n key 保持英文不变，不在本表范围内。

## 先看 DSH 自己的叫法

DSH 把用户打开、由 DSH 记住的工作目录叫**工作区（workspace）**：它有稳定 id、规范路径、显示标题，以及归属于它的会话。DSH 原生界面（侧栏、添加/重命名/删除工作区、工作区右键菜单）统一使用「工作区 / workspace」，当前 DSH 原生工作区对象不叫「项目」。

本插件把远端 dsh 能工作的目录投影为 DSH 原生侧栏里的一行工作区。因此：

| 概念 | 中文（统一） | 英文（统一） | 说明 |
| --- | --- | --- | --- |
| 本插件在一台设备上创建并记录的目录 | 远程工作区（界面可简称工作区） | remote workspace（界面可简称 workspace） | 由那台设备上的 dsh 实际工作；不是另一种叫「项目」的实体 |
| 本机 DSH 自己的工作区 | 本机工作区 | local workspace | 与远程工作区是同一类 DSH 原生对象，只多了「本机 / 远程」的位置限定 |
| 远程工作区在侧栏里的那一行 | 工作区 / 工作区行 | workspace / workspace row | 它是本机 DSH 原生工作区的投影，仍叫工作区 |
| 一台被连接的机器 | 设备 | device | 界面上所有“主机”作设备讲时都改为“设备” |
| 删除一个设备记录的动作 | 删除设备 | Delete device | 只删本机的连接、凭据和工作区记录；不影响远端服务与数据 |
| 删除一个远程工作区记录的动作 | 删除工作区 | Delete workspace | 只从本机删除；设备上的工作区文件及其他文件不受影响 |
| 从当前文件夹列表里去掉一项 | 移除文件夹 | Remove folder | 只从本次选择中移除，不删除磁盘上的文件夹；不要改成「删除」 |
| SSH 主机密钥的指纹 | 主机密钥指纹 | host key fingerprint | 安全提示必须写全“主机密钥”，避免与设备指纹混淆 |
| 用户正在操作的那台电脑 | 本机 | this machine | 界面与文档正文统一用「本机」；「本地」只用于代码内部、路径/文件语境（本机编辑器、本地文件、本地端口、本地会话、本地记录）与 `local editor` 等固定搭配，不在同一流程里混用 |
| OpenSSH 的 known_hosts 功能 | 已知主机 | known hosts | 仅作为功能名保留，属于 OpenSSH 既有概念 |
| 设备上运行的插件进程 | 远程服务 | remote service | “服务”单独出现时指远程服务 |

## 使用规则

1. 用户可见文案中，不用「项目」指代 DSH 原生工作区、远程工作区或本机工作区；中文统一「工作区」，英文统一 workspace。代码里的 `project` 标识符、`z.project.*` 等 i18n key 和旧数据字段保留，不随文案改名。
2. 「远程工作区」和「本机工作区」只在需要区分位置时使用；同一个面板、对话框或流程里不要一个叫工作区、另一个叫项目。英文同理：remote workspace / local workspace，不写 remote project / local project。
3. 英文正文用 device / workspace；SSH 协议语境保留 host、host key 等标准术语。
4. 设备危险动作统一「删除设备 / Delete device」，不再写「移除设备」「移除这个设备」。删除工作区统一「删除工作区 / Delete workspace」，进行中写「正在删除… / Deleting…」。只有「从当前选择里移除、并不删除磁盘内容」的文件夹操作保留「移除 / Remove」。
5. 错误提示先给人话，再给下一步动作；错误码只出现在代码 chip 或诊断信息里，不把裸错误码写进正文句子。
6. 不在用户可见文案里出现内部路径、`anchors/`、`ws-`、`nativePath` 等实现细节。
7. 兼容标识符（`$ZCODE_HOME`、`~/.zcode`、`zcodeImportDone`）不改名。
8. 英文界面的错误提示只用英文句：`lib/client/20-api.js` 的 `FAILURE_EN` 与错误目录全量对齐（当前 55 条），表外错误码回退一句通用英文；中文界面保留原始中文句，不因英文界面配置被改写。
9. 指用户这台电脑时中文用「本机」：安装方式统一叫「本机下载后上传」（设置项、错误 hint、预检页、README 同一叫法）；「本地」只保留在代码内部与路径/文件类固定搭配（`local editor`、本地文件、本地端口、本地会话、本地记录），同一个流程里不得两种叫法混用。

## 错误码 chip

- 共享组件是 `lib/client/35-ui-primitives.js` 的 `CodeChip`，普通错误行 `ErrorRow`、表单字段错误 `PanelFieldError` 和「需要处理」区共用同一个视觉。
- chip 只显示机器错误码短标签（例如 `ssh-timeout`），`title` 提供完整 code（悬停可看全），`aria-label` 由 `common.errorCode` 给出本地化说明（「错误码：…」/“Error code: …”）。
- 空字符串、纯空白或缺失的 code 不渲染任何 chip；长 code 单行省略，不挤走重试按钮或右侧动作。
- 视觉按规格 B.8：文字用 `--dsw-alias-label-caption`，边框用 `--dsw-alias-border-l2`。样式在独立分片 `lib/client/36-styles-codechip.js`，不修改 30/31 的既有规则。
- 表单字段的本地校验标签（例如 `host-required`）也走同一个 chip，但它的值不是 Host 错误目录里的机器码，不进 `ERROR_CATALOG`。

## i18n 落地方式

- 新文案一律写在功能 part 的 `Object.assign(DICT.zh|en, {...})` 里，中英文成对；`10/11/12-i18n-*.js` 冻结，不直接改。唯一例外是 0.6.0 优化迭代经 root 授权一次性重构 `12-i18n-lang.js` 的语言判断（新增 `normalizeLang`/`isEnglishUi`），字典分片 `10/11` 仍冻结。
- 冻结基线 `10/11-i18n-*.js` 里仍有历史「项目 / project」「移除设备 / Remove device」字样，它们不是现行文案依据。`lib/client/50-panel-store.js` 末尾的成对覆盖是这些 key 的统一出口：`row.edit/delete/renameTitle/name/deleteTitle/deleteBody/deleting`、`device.removeDevice/removeDeviceTitle/removeDeviceDescription`、`device.hideProjectDeviceNames/Description`，以及创建对话框、设置、诊断空态、引导页等本插件实际读取的值。
- 其它功能 part 若发现某个 surface 仍直接读到基线旧值，应在自己的 `Object.assign(DICT.*, ...)` 里成对覆盖，或把值收进 50 的术语覆盖块；不得修改冻结的 10/11。同一个 key 不要在多个 part 各写一份不同的值，避免后加载者悄悄覆盖前一个。
- 核对方法：把 10/11 基线与所有 part 的 `Object.assign(DICT.*, ...)` 按拼接顺序合并成有效字典，再搜中文「项目」「移除设备」「移除这个设备」和英文 `project`、`Remove device`、`Removing…`。key 名（如 `z.project.*`、`device.hideProjectDeviceNames`、`row.*`）不在此列。

## 已统一的界面位置

- 侧边面板：统计、搜索占位、排序、字段名、工作区区块与「需要处理」区（`lib/client/50-panel-store.js`、`lib/client/51-panel-list.js`）。
- 设备列表行菜单与设备详情：设备动作「删除设备」、设备页工作区区块与删除确认（`lib/client/51-panel-list.js`、`lib/client/53-device-detail.js`）。
- DSH 原生工作区行：右键菜单的重命名/删除、重命名弹窗、删除确认（文案由 `lib/client/50-panel-store.js` 覆盖，`lib/client/86-row-decoration.js` 读取）。
- 设置页：隐藏工作区行设备名（`lib/client/51-panel-list.js` 读取 50 的覆盖值）。
- 新建连接/工作区对话框、诊断空态、引导页（`lib/client/50-panel-store.js` 的覆盖值）。
- 后台任务中断/无法确认的提示（`lib/client/40-background-flow.js`）。
- 已知主机：副标题、删除确认、空态（`lib/client/57-known-hosts.js`）。
- 快速连接：搜索占位与分组名（`lib/client/71-quick-connect.js`）。
- 错误阶段与动作标签：`error.stage.*` / `error.action.*`（`lib/client/50-panel-store.js`）。

## 日志的三类（0.6.0 迭代补充）

| 名称 | 出现位置 | 内容 | 读取时机 |
| --- | --- | --- | --- |
| 设备日志 | 设备详情页「查看最近日志」 | 插件在本机记录的事件（连接、部署、动作、错误），最多 60 条存本机、输出最近 20 条，输出前脱敏 | 打开详情/手动刷新时读一次，不随 5s 轮询 |
| 远端服务日志 | 诊断页（最近 40 行） | 远端 dsh 服务进程的运行日志 | 打开诊断/手动刷新时读 |
| 任务日志 | 任务弹窗 | 部署、同步、重装等长任务的过程输出 | 任务进行中增量轮询 |
