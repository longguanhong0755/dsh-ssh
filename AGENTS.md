# dsh-ssh 仓库工作规则（AGENTS.md）

本文件是**永久规则**，适用于本仓库所有 agent、所有版本。当前版本（0.5.0）的详细契约在 `docs/0.5.0-spec.md`（A–Q 章），功能范围以它为准；本文件管“怎么做”，规格管“做什么”。

> 仓库根 = `dsh-ssh-remote/`。workspace 根 = 它的上一级（`D:\deepseek workspace\dsh-ssh`）。命令默认在仓库根执行。

---

## 1. 角色与分工（永久规则）

- **root agent 不写产品代码。** root 只做：计划、拆任务、派发、评审 diff、集成、验收、汇报。
- **所有实现工作交给子 agent。** 包括“只改一行”“顺手修个 bug”。root 想改代码时，先开一个子 agent 任务并写清验收。
- 子 agent 按任务描述与写作用域实现，自己跑相关门禁，在汇报里给命令与结果。
- root 合入前必须：看完整 diff、跑 `npm run verify`；涉及客户端还要跑 `npm run build:client` + `node --check lib/client.js` + `npm run styles`。
- 任务板流程：`team_task_list` → `team_task_get` → `team_task_update`（`claim`，带 `expected_revision`）→ 实现 → 跑门禁 → `complete`。阻塞关系用 `blocked_by`，不要绕过。
- 只有 root 能改规格与派活；子 agent 发现规格冲突，先问 root，不要自行改设计。

## 2. 仓库结构

```
dsh-ssh-remote/
├─ package.json          # 版本、脚本、依赖（xterm 包按精确版本锁定）
├─ lib/                  # 主机侧 Node ESM
│  ├─ index.js           # 插件入口：构造 manager/pool，注入路由与钩子
│  ├─ routes.js          # 路由注册总表（顺序敏感，具体路径在前）
│  ├─ store.js           # 状态与迁移（v3）
│  ├─ errors.js          # 错误目录 + PATTERNS
│  ├─ ssh.js             # SSH 连接池、PTY、-R 转发、线路切换
│  ├─ targets.js         # ssh/本地 wsl/docker 统一后端
│  ├─ native.js health.js
│  ├─ routes/            # 路由模块（hosts/workspaces/files/misc/plugins/…）
│  ├─ bridge/ local/ remote/ ssh/ sync/   # 各领域实现
│  └─ client/            # 浏览器半：分片源码，构建成 lib/client.js
│     ├─ 00-header.js … 90-apply.js 99-footer.js
│     └─ NN-styles*.js   # 样式分片（addCss）
├─ scripts/              # build-client.mjs、classes.mjs、docs-errors.mjs 等
├─ test/                 # node:test 单测与门禁测试
├─ docs/                 # 0.5.0-spec.md、BACKLOG.md、errors.md(生成)、release.md
└─ analysis/             # 本机分析工件（gitignore，不进 npm 包）
```

- 客户端是**文本分片拼接**：每个 part 第一行必须是 `// part: <name> -- <concern>`；构建只剥这一行。编号顺序即拼接顺序，**不许改号**（0.5.0 的编号表在规格 M 章）。
- 产物 `lib/client.js` 是通过 `window.__ModuleLoader__` 注册的 classic script；factory 里只有一个同步 `require`。

## 3. 常用命令与适用范围

| 命令 | 作用 | 谁在什么时候跑 |
| --- | --- | --- |
| `npm run build:client` | 拼接客户端 + 内联 xterm vendor | 改 `lib/client/*.js` 后（每个功能） |
| `node --check lib/client.js` | 产物语法检查 | 每次 build 后 |
| `npm run styles` | 类名覆盖门禁（`scripts/classes.mjs`） | 改样式/组件后 |
| `npm test` | 单测 + i18n 对齐 + 裸颜色门禁 | 每个功能完成 |
| `npm run docs:errors` | 生成 `docs/errors.md` | 改 `lib/errors.js` 后 |
| `npm run verify` | 总门禁（语法 + 测试 + 审计） | 功能完成；集成后必须重跑 |
| `npm run scan` / `doctor` | 环境/安装诊断 | 排查问题时 |
| `npm run e2e:live` | 真机/本机 sshd 冒烟 | **仅集成后**（M7） |
| `npm run e2e:bridge` | 手机桥接冒烟 | **仅集成后**（M7） |
| `npm run e2e:lock` | 锁相关并发测试 | 仅集成后 |
| `npm run pack:check` | npm 包内容/体积审计 | **仅发布前** |
| `npm run reload` / `repack` | 本机 DSH 重载/重打包 | 集成联调时由 integrator 用 |

规则：

- 单功能（per-WP）最低门禁：`npm run verify`（或至少 `npm test`）+ 涉及客户端时 `build:client`/`node --check`/`styles`。
- `e2e:*`、`pack:check`、跨设备手动验收**只在集成阶段**跑；子 agent 不因没跑 e2e 而阻塞。
- 不执行 `npm publish`、`git push`、`npm install`（依赖已锁定；需要新依赖先问 root）。
- 测试失败不许靠改测试通过；先判断是代码错还是测试过时，拿不准问 root。

## 4. 客户端构建与样式规则

- **永不手改 `lib/client.js`。** 只改 `lib/client/*.js` 再构建；`lib/client.js` 是产物、可随时重建。
- 产品代码里不出现 `#rrggbb`、`oklch(` 等裸颜色（样式分片）。唯一白名单：终端 ANSI 变量（选择器/变量名含 `ansi`）与 `(box|text)-shadow` 规则。`var(--token, #fff)` 这种兜底也算违规。
- 颜色/圆角/字体只用 DSH token：`--dsw-alias-*`、`--dsw-radius-*`、`--dsw-font-*`。具体白名单看规格 A.3。
- 控件优先用 `@deepseek-ai/dsh-client-ui-primitives`（经 35 的包装组件），不要手搓按钮/输入框/弹层的视觉骨架。
- 新样式放独立样式分片并用 `addCss(text, id)`；`30-styles.js` 由 design-system 独占。
- 类名前缀 `sshR-`（历史 `rem-` 保留）；`npm run styles` 会扫所有 `NN-styles-*.js`，没规则的 class 会失败。
- 中英文必须成对新增：在功能 part 里 `Object.assign(DICT.zh, {...})` / `Object.assign(DICT.en, {...})`；`10/11/12-i18n-*` 三个文件不许改（整体删除功能时的 key 清理例外见 §6）。`test/i18n-parity.test.mjs` 会抓单边 key。
- 空态、错误态、loading、hover/active/focus/disabled 都要有；不写 `outline:none` 且无替代。

## 5. 错误码规则

- 新错误一律进 `lib/errors.js` 的 `ERROR_CATALOG` **并补 `PATTERNS`**（用于把底层报错归类），写中文/英文文案与 `retryable`。
- 改完跑 `npm run docs:errors` 重新生成 `docs/errors.md`；生成文件有 diff 才算完成。
- 抛错带 `code`；UI 显示错误码 chip + 人话 + `hint`；不要只抛裸字符串，也不要只显示 code。
- 已有错误码不改文案/不改匹配规则，除非修 bug 并同步文档。
- 0.5.0 新增的错误码见规格 L 章：14 个已全部落地（含 `known-host-not-found`），不要重复添加已存在的码。

## 6. 写作用域纪律

- **一个文件同一时间只有一个 owner 在写。** 在共享任务里声明 `write_scopes`（仓库相对路径）。
- 共享文件只有指定 owner 能改：
  - `lib/index.js`、`lib/routes.js`、`lib/client/90-apply.js`、`package.json`、`scripts/*` → **integrator**
  - `lib/client/30-styles.js`、`lib/client/35-ui-primitives.js` → **design-system**
  - `lib/store.js`、`lib/ssh.js`、`lib/errors.js`、`lib/routes/support.js`、`lib/routes/hosts.js` → **core-foundation**
  - `lib/client/10/11/12-i18n-*.js` → 没人能改（只能由功能 part 补 key）
  - **唯一例外**：整体删除某个功能时，由 root 在任务里显式授权后，可在一次任务中删除该功能留下的失效 key（0.5.0 删除「打开远程 DSH」浏览器镜像即属此例）；仍不许借此改名/改文案/加 key。
- 其它文件按规格 M/N 章的 owner 表；表里没有的文件默认 integrator。
- 不跨任务“顺手修”别人的文件；发现 bug 写进汇报，由 root 派任务。
- 构建脚本、格式化、批量替换会覆盖并发编辑：动共享文件前先确认没有别的 agent 正在写。

## 7. 品牌与文案

- 面向用户的正文（UI 文案、README、CHANGELOG、文档、提交说明）**不出现 ZCode**。
- 允许保留 ZCode 的地方只有**兼容标识符**：旧环境变量 `$ZCODE_HOME`、旧目录 `~/.zcode`、迁移标记 `zcodeImportDone`、旧 store 默认值/内部 id。改这些会破坏老用户迁移。
- 插件 id / npm 包名保持 `@looooong/dsh-ssh`；界面统一叫「SSH 远程」。
- 文案用短句、说人话；中文不夹英文动词；错误提示给下一步动作。
- 不在代码/文档里写内部路径、密钥、真实主机名、个人账号。

## 8. 发布流程

版本顺序固定：`0.5.0-beta.1` → `0.5.0-beta.2` → `0.5.0`。只有 root 执行发布。

1. 发布前：`npm run verify` + `npm run build:client` + `npm run pack:check` 全绿；`docs/errors.md` 无 diff；CHANGELOG 更新；版本号只改 `package.json`。
2. 首选 OIDC 可信发布（本机已配置的流程）；失败才回退 `npm stage publish` + 用户在浏览器里审批。
3. **不执行 `npm logout`**；**不碰 2FA/TOTP**；不索要、不记录用户的一次性验证码。需要人工审批时，让用户自己在浏览器完成。
4. 发布成功后打 tag、写 GitHub Release（用 CHANGELOG 内容）；失败保留现场，先查原因再重试，不反复重试。
5. 详细清单见 `docs/release.md`；发布步骤有疑问先问 root，不自行改流程。

## 9. 当前版本契约

- 0.5.0 的功能、字段、路由、文件编号、owner、验收，全部以 `docs/0.5.0-spec.md` 为准。
- 不做清单与已否决项在 `docs/BACKLOG.md`；不要把 BACKLOG 里的东西偷偷塞进 0.5.0。
- 规格与代码冲突时：规格优先；但若规格本身矛盾/不可实现，停下来问 root，由 root 改规格并通知所有受影响 agent。
- 0.5.x 稳定化（2026-11-26 批准）以 `docs/0.5.0-spec.md` §R–W 与 `analysis/0.5.0-baseline/baseline.md` 为准；任务板 M1–M6 优先于本节的旧“不要改”清单。
- 已完成、不要再改的基线（保持）：`store v3` 的版本号与迁移骨架、14 个新错误码（含 `known-host-not-found`）、`05-vendor-xterm.js`、`31-styles-vendor.js`、`classes.mjs` 多样式支持、`test/i18n-parity.test.mjs`、`test/no-hardcoded-colors.test.mjs`、`test/store-v3.test.mjs`。改这些必须有对应 M 任务，否则不许动。
- **0.5.x 重新打开的文件（只在 M1–M5 任务授权内改，禁止“顺手重写”）**：`lib/client/86-row-decoration.js`、`lib/client/87-hover-patch.js`、`lib/terminal.js` + `lib/routes/terminal.js`、`lib/ssh.js`、`lib/forwards.js` + `lib/routes/forwards.js`、`lib/host-metrics.js` + `lib/routes/metrics.js`、`lib/editor.js` + `lib/routes/files-extra.js`、`lib/native.js` 的显示字段、`lib/store.js` 的显示字段迁移。设计系统 `30-styles.js`/`31-styles-base.js`/`35-ui-primitives.js` 只允许新增 token/控件或 bugfix，导出名与既有 props 仍冻结。
- **0.5.0 已删除、不许加回来**：远程 DSH 浏览器镜像（`lib/view.js`、`lib/ssh-forward.js`、`/ssh-remote/workspaces/view*`、`lib/client/88-view.js`、`view-*` 错误码、overview 的 `view` 字段、工作区 `viewPort`）。用户明确否定该交互；如需远程界面，先在规格附录 B 立新设计。

## 10. 汇报格式（子 agent → root）

1. 任务 id 与一句话结果。
2. 改了哪些文件（仓库相对路径），每个文件一句说明。
3. 跑了哪些命令、结果（通过/失败 + 关键输出）。
4. 与规格的偏差/新增决定（没有就写“无”）。
5. 遗留问题、风险、需要 root 决策的点。

## 11. 0.5.x 稳定化门禁（2026-11-26 起）

- 当前工作分支 `stabilize/0.5.0`，基线提交 `22bc143`（`analysis/0.5.0-baseline/baseline.md`）。`main` 保持 0.4.1 可回退。
- M0–M3 期间**停止一切新功能**；新想法只写 `docs/BACKLOG.md`，不进本轮。
- P0 一票否决：任一 8h soak 出现 `non-appended Match`、重复 step、未关闭 turn/step、全量重放，立即停线回 M1。
- 任何桥接/状态机改动必须先有失败测试或复现脚本；禁止改测试通过。
- 用户可见表面（DOM/截图/复制/aria/`/health`/诊断）不得出现 `anchors/`、`ws-`、`nativePath` 或本机绝对路径。
- 客户端新增 timer/observer/listener/retry 必须有 disposer；禁止裸 `setInterval` 无清理。
- 每个任务完成时附：命令与结果、bundle 变化、影响面、未覆盖风险。
- 最终统一验收按 `docs/0.5.0-spec.md` §W 执行；中途不要求用户分段验收。
- 不执行 `npm publish`、`git push`、`npm install`；`e2e:*`/`pack:check` 只在集成/发布阶段由 root 派发。