# 术语表（0.5.0）

本表约束面向用户的界面文案与文档用语，避免同一概念多个叫法。代码标识符、协议字段、错误码保持英文不变，不在本表范围内。

## 基本词

| 概念 | 中文（统一） | 英文（统一） | 说明 |
| --- | --- | --- | --- |
| 一台被连接的机器 | 设备 | device | 界面上所有“主机”作设备讲时都改为“设备” |
| 设备上的一个目录 | 工作区 | workspace | 不再使用“项目”指代工作区；代码里的 project 标识符保留 |
| SSH 主机密钥的指纹 | 主机密钥指纹 | host key fingerprint | 安全提示必须写全“主机密钥”，避免与设备指纹混淆 |
| OpenSSH 的 known_hosts 功能 | 已知主机 | known hosts | 仅作为功能名保留，属于 OpenSSH 既有概念 |
| 设备上运行的插件进程 | 远程服务 | remote service | “服务”单独出现时指远程服务 |

## 使用规则

1. 中文正文用“设备”“工作区”，不写“主机”“项目”来指代这两个概念。
2. 英文正文用 device / workspace；SSH 协议语境保留 host、host key 等标准术语。
3. 错误提示先给人话，再给下一步动作；错误码只出现在代码 chip 或诊断信息里。
4. 不在用户可见文案里出现内部路径、`anchors/`、`ws-`、`nativePath` 等实现细节。
5. 兼容标识符（`$ZCODE_HOME`、`~/.zcode`、`zcodeImportDone`）不改名。
6. DSH 任务列表里“项目行”（`row.*`、`device.hideProjectDeviceNames*`）指 DSH 自己的项目实体，保留“项目”说法；不要把它和本插件的工作区混为一谈。

## i18n 落地方式

- 新文案一律写在功能 part 的 `Object.assign(DICT.zh|en, {...})` 里，中英文成对；`10/11/12-i18n-*.js` 冻结，不直接改。
- 基线字典里仍有少量“项目”措辞。`lib/client/50-panel-store.js` 末尾用同 key 覆盖了本插件界面实际读取的值（创建工作区、工作区名称、诊断空态、引导页等），展示层不再出现“项目”。

## 已统一的界面位置

- 侧边面板：统计、搜索占位、排序、字段名、工作区区块与删除确认（`lib/client/50-panel-store.js`）。
- 设备详情：工作区为空时的提示与操作（`lib/client/53-device-detail.js`）。
- 已知主机：副标题、删除确认、空态（`lib/client/57-known-hosts.js`）。
- 快速连接：搜索占位与分组名（`lib/client/71-quick-connect.js`）。
- 错误阶段与动作标签：`error.stage.*` / `error.action.*`（`lib/client/50-panel-store.js`）。
