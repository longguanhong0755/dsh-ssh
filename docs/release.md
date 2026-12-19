# 发布清单

本插件以 npm 包加 dsh bundle patch 的形式分发。发布前逐项打勾，任何一步失败就停下，不要带着已知红灯发版。发布动作只由 root 执行；子 agent 只准备材料、跑只读门禁。

> **状态更新（2026-12-19）**：0.7.0 已发布到 npm `latest`，但它未经真机验收；维护者明确授权把 v0.7.0 作为唯一例外跳过真机证据门禁，发布工作流直接从 tag 源码发布。本文下方凡称 0.7.0「未发布」「未打 tag」「未在云端运行」或仍把 0.6.0 写成当前 `latest` 的句子，都是发布前写下的历史状态，已被本节表格第 `0.7.0` 行与本条更新取代。候选验证、真机证据与已验收归档的规则本身仍然有效，继续约束后续版本；0.7.0 没有任何真机记录，不是真机验收，也不是成功候选。

## 0. 版本与目标

| 版本 | 阶段 | 发布目标 |
|---|---|---|
| `0.4.1` | 已发布 | 2026-12-04 时点是 `latest`；**2026-12-12 起 `latest` 已前移到 `0.6.0`**，`0.4.1` 只作历史版本保留 |
| `0.6.0-next.0` | 未发布 | tag `v0.6.0-next.0` 已推，`publish.yml` 在 `npm ci` 因 EALLOWREMOTE 失败；不改写已推 tag |
| `0.6.0-next.1` | 未发布 | tag `v0.6.0-next.1` 已推；Ubuntu / Node 24 的 `npm run verify` 在四个 `-R` 转发测试超时，未执行发布；根因及修复记录见 CHANGELOG next.2 |
| `0.6.0-next.2` | 未发布，CI 失败 | tag 已推；`publish.yml` 两次都在 `npm run verify` 的 `npm pack --dry-run --json` 解析处失败；发布步骤未执行，`latest` 仍为 0.4.1 |
| `0.6.0-next.3` | 未发布，npm registry 拒绝 | tag 已推；GitHub publish workflow 从 `npm ci` 到 dist-tag 推导的门禁均通过；`npm publish` 收到 E404 `Not found or you do not have permission to access it`，next.3 未发布，npm dist-tags 仍仅 `latest: 0.4.1` |
| `0.6.0-next.4` | 未发布，npm 发布失败 | tag 已推；含侧栏远程设备图标修复；发布前门禁通过，最后的 `npm publish` 失败；`latest` 未变 |
| `0.6.0-next.5` | 未发布，npm 发布失败 | tag 已推；移除 `registry-url` 后仍在发布步骤失败，不能将该调整写成已证实修复 |
| `0.6.0-next.6` | 预发布，已公开发布 | root 核对公开 registry：`next: 0.6.0-next.6`，`latest: 0.4.1`；公开包 `gitHead` 对应原不可变 tag `9f207f7`。direct run `47287972769` attempt 2 的 E403 与 stage run `47299577624` 成功记录保留；当时公开发布来源仍待核对，不能据此称 direct OIDC 已修复（**该结论只对 2026-12-04 时点成立；2026-12-12 直连 OIDC 已实测成功，见 §0.5**） |
| `0.6.0` | 正式版，已公开发布 | **`latest` 已指向 `0.6.0`**（2026-12-12，tag `v0.6.0`，gitHead `a4e1823`，run `48929514573` 一次通过；`dist-tags` 现为 `latest: 0.6.0` / `next: 0.6.0-next.6`，`latest` 由 `0.4.1` 前移）。备注：真机断网恢复与 8h soak 未执行；拆分包真实 profile 激活未验收 |
| `0.7.0` | 正式版，已公开发布；未经真机验收（维护者明确授权的唯一门禁例外） | **`latest` 已指向 `0.7.0`**（2026-12-19，tag `v0.7.0` → `0e0931a`，publish run `50505907733` success；`next` 仍为 `0.6.0-next.6`）。维护者明确授权把 v0.7.0 作为唯一例外跳过真机证据门禁，`publish.yml` 直接从 tag 源码发布；其他 tag 仍需已验收归档。本地与发布 job 的 Ubuntu `npm run verify` 均通过：3458 tests / 3457 pass / 1 skip / 0 fail。registry 实测 `gitHead=0e0931a8a399de8ba4fb44bcbc1ce223599dd1f3`，归档 108 个文件、1,128,057 B、解包 3,376,505 B，SHA-512/SHA-1 与下载字节一致。**0.7.0 没有任何真机记录（`docs/acceptance/<候选提交>/` 不存在）**；真实主机、8 小时 soak、真实 DSH 窗口人工验收、拆分包真实 profile 激活都未执行。云端 Candidate run `50500999050` 对 `00261d6` 运行失败（Ubuntu Node 22/24 各 2 个传输回执测试的 inode 复用假设），修复测试后的 `0e0931a` 没有重跑完整 Candidate；发布成功依靠明确授权的例外，不是候选通过或真机验收。门禁规则见 §10 |

- **`0.7.0` 的当前事实（2026-12-19 发布后）**：已发布到 npm `latest`，tag `v0.7.0` 指向 `0e0931a8a399de8ba4fb44bcbc1ce223599dd1f3`，[publish run `50505907733`](https://github.com/longguanhong0755/dsh-ssh/actions/runs/50505907733) 的 `publish v0.7.0` job 成功：`npm ci`、云端 Ubuntu `npm run verify`、tag/版本校验、`npm run pack:check`、dist-tag 推导均通过；`require the accepted archive` 与发布已验收归档两步按明确授权对 v0.7.0 跳过，实际执行 `npm publish --access public --tag latest` 从 tag 源码发布（OIDC，带 provenance）。registry 实测：`version=0.7.0`、`latest=0.7.0`、`next=0.6.0-next.6`、`gitHead=0e0931a...`、发布时间 `2026-12-19T15:41:54.423Z`；下载的 tarball 108 个文件、1,128,057 B、解包 3,376,505 B，`shasum=2d3569da77f58d6697cb11d4b28807e54bbd9781`、`integrity=sha512-qM0pgJEpcoasUcNP14ps+MBTwcbLCXo/O/elWbbZTVucmJUObSkt8JLHnqqgDa4gPzNnIXC9NaVwI2uR0K9SpA==`，与 registry 一致。发布前本地 `node scripts/verify.mjs` 通过（`verify: all gates passed`）：3458 tests / 3457 pass / 1 skip / 0 fail。**没有做真机验收，也没有任何 `docs/acceptance/<候选提交>/` 证据**。云端 Candidate run `50500999050` 对 `00261d6` 首次实际运行：Windows Node 22/24 与 macOS Node 22 通过，Ubuntu Node 22/24 各失败 2 个传输回执测试，package job 跳过；根因是测试假设删除后重建必换 inode，而 Linux 会复用。子 agent 只改测试，保留原断言并补真实重传/回执断言；修复在 `0e0931a`，未改产品代码、未放宽门禁。该提交没有重跑 Candidate 六腿；`v0.7.0` 的发布成功来自明确授权的例外，不代表候选通过或真机验收。后续版本仍按 §10。
- **0.7.0 重新安装远端服务尚未真机验收**：暂存并校验便携 Node（按实际 Node 版本、平台与目标 dsh 的 `engines.node`）与 dsh、按记录切换、一次受控回滚以及 `recoverRuntime` 已写入 `lib/remote/upgrade.js` 并有本地自动化测试；重装前的停止确认、强制切换与生命周期动作的互斥也只在本地自动化验证过。真实 SSH 主机上的重装、30 秒断网恢复与 8 小时长跑仍未执行。切换成功后旧运行时目录 `.old-<随机后缀>` 保留在远端，不自动删除；记录为 `recovery-required` 时保留现场，不自动清理或重放，需要人工检查远端运行时和工作区配置。不要把这些本地测试当作真机验收（详见 README「限制」）。
- `0.5.0-beta.1` / `0.5.0-beta.2` 从未发布到 npm，也不会再发布；0.5.x 的工作并入 `0.6.0` 之前的历史段。2026-12-04 root 最新核对的 npm 公开版本为 `0.0.0-stage`、`0.4.0`、`0.4.1`、`0.6.0-next.6`；dist-tags 为 `latest: 0.4.1`、`next: 0.6.0-next.6`（**2026-12-04 时点快照；2026-12-12 起 `latest` 已是 `0.6.0`，见 §0.5**）。
- **iter/0.6.0 优化迭代（已随 `0.6.0` 正式版发布，2026-12-12；迭代期记录时点 2026-12-08）**：`0.6.0-next.6` 之后的 Wave 1–7e 性能/稳定性/安全/门禁改动已并入 `0.6.0` 正式版，`package.json` 版本为 `0.6.0`，CHANGELOG 顶部段已改成 `0.6.0（正式版，2026-12-12）`；详见 CHANGELOG 与 `analysis/optimize/reports/`。**Wave 4 含两处对外行为变化，发布说明必须写**：① Host 归属围栏（SEC-10）——用自定义域名/反向代理访问面板的部署升级后读写都会 403，需显式声明受信任域名（见 §8 升级注意）；② 终端 xterm vendor 改为按需分块，旧壳降级路径与真机 Network 200 尚未验收（BACKLOG）。**Wave 5B 是对外修复波**：修复分块热重载重复执行、构建/verify 原子性、拆分包 carrier 写守卫用例、split Web 模式 `connection` 注入、files 关闭态失败二次抛错、`file-missing` 误伤与 SEC-08 fallback 等，不新增路由/字段/错误码，发布说明只需在「已知限制」里补 Wave 5 新增项（BACKLOG B-58…B-66）。**Wave 6 也是对外体验修复波**：终端引擎分块加载加 20 s 有界超时、失败 tab 由页面级通知自动恢复、重试真正重发，`terminal.engineHint` 中英文案改正；不新增路由/字段/错误码，发布说明只需把「已知限制」里 B-58 换成残余 B-59（HMR/首屏首次加载失败仍需刷新）。**Wave 7/7d 含对外行为变化，发布说明必须写**：真实 DSH 下设计系统控件判据修正（插件恢复宿主控件观感、不再每页打降级警告）；插件语言默认跟随 DSH 界面语言（设置页新增「语言」栏）；写操作失败回滚内存、并发写失败不再覆盖已成功写入；Host 与拆分包日志/错误体脱敏、files 的 `/remote/*`、`/local/*` 失败体冻结为与单体同形的 6 字段；旧壳分块请求级超时、终端/文件 tab 注册有界重试、终端轮询可见性恢复等体验修复。已知限制补 B-67…B-72（B-65 关闭）。
- **next.3 历史结果**：tag 已推。GitHub publish workflow 的 `npm ci`、`npm run verify`、tag/version 校验、`pack:check` 与 dist-tag 推导均通过；最终 `npm publish` 被 npm registry 拒绝，错误为 E404 `Not found or you do not have permission to access it`。这只能确认 registry denial，不能单凭该响应断定具体配置原因。核对结果：`npm view` 只列 `0.0.0-stage`、`0.4.0`、`0.4.1`，dist-tags 仅 `latest: 0.4.1`；`npm owner ls @looooong/dsh-ssh` 报维护者 `looooong`；本环境 `npm whoami` 为 E401，没有已认证 npm 账号。next.3 未发布、`latest` 未改变。代码与测试修复已完成，另一个使用 `npm@latest` 的 Ubuntu / Node 24 诊断运行 verify 通过。当时 Trusted Publishing、账号或权限配置仍需核查，也可走 staged publishing 并由用户在浏览器审批；**以上仅为 next.3 历史记录**，当时 next.6 的明确 OIDC 权限拒绝与 root 本轮 registry 核对见下方。
- **next.6 状态与诊断更正（2026-12-04）**：远端 `main` 已快进到 `v0.6.0-next.6` 对应发布提交 `9f207f7`。run `47287972769` attempt 1 在 `npm publish` 失败；用户随后在 npm Trusted Publisher 的 Allowed actions 中允许 `publish` 和 `stage`，root 通过 GitHub API 重跑 attempt 2。发布前门禁全部 success，真实官方日志明确记录：

  ```text
  npm error code E403
  npm error 403 Forbidden - PUT https://registry.npmjs.org/@looooong%2fdsh-ssh - OIDC permission denied for this action
  ```

  已确认该次 OIDC 直接发布（direct action）请求被权限拒绝；具体 npm 配置为何未生效仍未确定，不推断某个配置项就是根因。该次 direct 发布未成功，后续公开状态见下。撤回「npm Trusted Publishing 只接受默认分支 tag」的强制断言；同源后仍失败，不能将默认分支合并写成已证实修复。`registry-url` 调整、`always-auth` 警告、旧的 `npm whoami` 失败或不同 `oidc-doctor.yml` 工作流的认证失败仍不能替代本次 `publish.yml` 的实际证据。
- **stage 已成功（2026-12-04；历史记录）**：root 按 §5 第 5 步从 `main` 的 `publish.yml` 手动 stage，检出不可变 `v0.6.0-next.6`。[run `47299577624`](https://github.com/longguanhong0755/dsh-ssh/actions/runs/47299577624) 的 job `144927461671` 全部步骤 success；npm 官方日志为 `+ @looooong/dsh-ssh@0.6.0-next.6 (staged with id 4f8d3280-218c-4f61-9e07-acc596457834)`，并确认 staged with tag `next`。root 暂存后的首次公开 registry 查询当时仍仅列 `0.0.0-stage`、`0.4.0`、`0.4.1`，dist-tags 仅 `latest: 0.4.1`，尚无公开 `next`。这只保留暂存与当时查询的历史证据，不是当前待审批状态；stage success 本身不等于 public publish success。
- **next.6 已公开发布（2026-12-04 root 最新核对）**：公开 versions 为 `0.0.0-stage`、`0.4.0`、`0.4.1`、`0.6.0-next.6`，dist-tags 为 `latest: 0.4.1`、`next: 0.6.0-next.6`。公开包 `gitHead=9f207f7f7877d6777d67dd5608718a3f599fbfeb` 对应原不可变 tag，npm time 为 `2026-12-04T09:14:32.218Z`（UTC）。原 direct run `47287972769` 仍为 attempt 2 `completed/failure`，updated 为 `2026-12-04T08:10:33Z`，没有成功重跑证据。实际公开发布来源仍待核对，不推断用户已完成审批，也不能称 direct OIDC 已修复或未来可用——**这些是 2026-12-04 时点的结论；2026-12-12 直连 OIDC 已实测成功（run `48929514573`），见 §0.5。** 显式 `npm i -g @looooong/dsh-ssh@next` 已可安装；默认 `npm i -g @looooong/dsh-ssh` 仍安装 `latest` 0.4.1。仍是预发布、不是 GA，真机断网恢复与长跑验收仍未完成；不升版本、不改 tag。
- **门禁快照不混用**：stage run 检出原 `v0.6.0-next.6`，verify **1742 项 / 1741 通过 / 0 失败 / 1 跳过**；root 最终集成树 verify 全绿，**1859 项 / 1858 通过 / 0 失败 / 1 跳过**。当前集成树的后续修改不因此进入原 tag 的暂存包。暂存同样需要有效认证，不能描述成无认证绕过 OIDC；本次 stage 成功也不改变此前 direct action 的 E403 事实或证明其具体配置原因。
- **发布 verify 的 npm 输出格式必须兼容**：`publish.yml` 安装 `npm@latest`（next.2 失败时为 npm 12），而 `npm pack --dry-run --json` 在 npm 12 返回包名键控对象；npm ≤11 返回数组。next.2 的 workflow 两次均在该解析步骤失败、没有执行 publish，npm `latest` 仍为 0.4.1；这是 verify 输出解析兼容问题，不是 next.1 的 `-R` 转发故障。next.3 已包含对两种形状的兼容修复；本地 verify / pack:check 以及使用 `npm@latest` 的 Ubuntu / Node 24 诊断 verify 均通过。next.3 发布 workflow 的所有发布前门禁也通过，但 npm registry 在最后的 publish 步骤返回 E404；这属于 next.3 历史记录，不得把该结果写成成功发布；当时 next.6 attempt 2 的明确 E403 权限拒绝见上。
- **锁文件必须指向 `registry.npmjs.org`**：`v0.6.0-next.0` 的 `npm ci` 就是因为 8 条 `resolved` 写着 `registry.npmmirror.com` 被托管运行器以 EALLOWREMOTE 拒绝。发布前 grep 一次 `package-lock.json`：`npmmirror` 出现次数必须是 0。本机 `.npmrc` 若把 registry 指向镜像，重跑 `npm install` 会把主机名改回去——要装依赖就临时用 `--registry=https://registry.npmjs.org`，或装完重新检查并只改 hostname。
- `.github/workflows/publish.yml` 由**任何** `v*` tag 触发，dist-tag 由版本自动推导（见 §5）：版本里带 `-` 预发布段的走它自己的频道（`0.6.0-next.0` → `next`），只有纯 `X.Y.Z` 才写 `latest`。所以推预发布 tag **不会**把 `latest` 指到预发布上；万一首个预发布标识拿不到可用频道（纯数字，或字面就是 `latest`），回退到 `next` 而不是 `latest`。
- 版本号只在 `package.json` 改，别的文件不写版本。`package-lock.json` 顶层的 `version` 由 npm 自己维护，包版本变了它可能滞后；实测（2026-11-30，临时目录里用当前 `package.json` + 旧锁文件跑 `npm ci --dry-run`）`npm ci` 不校验这个字段，退出码 0。要让锁文件跟上就跑一次 `npm install`，不为版本号单独手改它。

## 0.5 自动发布现状（2026-12-12 实测）

**截至 2026-12-12 `0.6.0` 发布时，发布走 GitHub Actions `publish.yml` 的直连 OIDC 自动发布，已实战验证可用（当时流程）。** 推一个 `vX.Y.Z` tag 就会自动跑门禁并 `npm publish`，不需要本机 npm 密码，也不需要人工审批。**0.7.0 起在这条路上加了候选验证与证据门禁（规则见本节末条与 §10）；2026-12-19 的 v0.7.0 是维护者明确授权的唯一例外，直接从 tag 源码发布，见本节表格与 §0 的状态更新**。逐步清单见 [`docs/release-automation.md`](release-automation.md)。

- **`0.6.0` 那次的确切结果（2026-12-12）**：tag `v0.6.0` 指向提交 `a4e1823`；[run `48929514573`](https://github.com/longguanhong0755/dsh-ssh/actions/runs/48929514573) 的 job `publish v0.6.0` 全部步骤 success，其中第 9 步 `dist-tag follows the version` 与第 10 步 `Run npm publish --access public --tag "$DIST_TAG"` 都 success。npm 日志关键行：`Publishing to https://registry.npmjs.org/ with tag latest and public access`、`Signed provenance statement with source and build information from GitHub Actions`、`+ @looooong/dsh-ssh@0.6.0`、`total files: 102`。
- **`dist-tags` 前后对比**：发布前 `latest: 0.4.1` / `next: 0.6.0-next.6` → 发布后 `latest: 0.6.0` / `next: 0.6.0-next.6`。`0.6.0` 版本记录 `gitHead = a4e18231149bf2595a97ab40cb77d88f78a0bf56`（即 `a4e1823`）、`_npmUser = GitHub Actions`、`time['0.6.0'] = 2026-12-12T04:18:40.299Z`。
- **「直连 OIDC 不可用」是过时结论**：2026-12-04 next.6 那次的 `E403 OIDC permission denied` 是当时的状态，不是当前结论。2026-12-12 直连 OIDC 一次通过，不要再把直连 OIDC 写成「不可用/待核对/未来不可用」。
- **第一次尝试失败与 OIDC 无关**：run `48928148721`（tag `v0.6.0` 指向提交 `9bd6e6c`）在 `Run npm run verify` 步骤失败——Ubuntu / Node 24 腿的 `transfer/list filters by host and masks a snapshot failure` 失败，原因是脱敏漏掉了本机 POSIX 临时目录 `/tmp/...`。已修（提交 `91e9755`），重打 tag 后第二次 run `48929514573` 一次通过。教训：**tag 必须打在 verify 全绿的提交上**，CI 的 Linux 腿会抓到 Windows 上抓不到的脱敏缺口。
- **本机没有 npm 凭据**：`npm whoami` 返回 E401，所以本机不能直接 `npm publish`；发布只能走 GitHub Actions 工作流——这是当前唯一可行路径，且已证明可用。
- **0.7.0 起推 tag 前多一道候选门禁**：tag 指向的提交必须先有一次成功的 `Candidate` 运行（产出候选归档，供真机测试），并在它之后有一个只新增 `docs/acceptance/<候选提交>/` 下 14 个文件的证据提交推到 `origin/main`；`publish.yml` 的 stage 与 publish 都会先运行 `node scripts/candidate-check.mjs release`。这一节和下面 §5 的 2026-12-12 结果只属于 `v0.6.0` 那次（当时没有候选门禁）。新门禁在 2026-12-19 对 `00261d6` 的 Candidate run `50500999050` 首次实际运行，但该次因 Ubuntu 回执测试失败、没有成功候选或归档；v0.7.0 随后由维护者明确授权为唯一例外，从 tag 源码直接发布（run `50505907733`），没有重跑完整 Candidate。规则本身仍适用于后续版本，见 §10。

## 1. 准备

- 工作树干净：`git status --short` 无输出（`lib/client.js` 允许是 `npm run build:client` 产生的重建提交）。
- `CHANGELOG.md` 顶部是本次要发的版本段，日期、条目齐全，没有「待补」；迭代期的「未发布」段要先改成具体版本段（或并入新版本段），不能带着「未发布」标题发版。
- `README.md` 与 `README.en.md` 的版本状态描述与实际一致：**发布成功前不许写成「已发布」**。0.7.0 发布成功后，仓库 `main` 的 README 已改为「`latest` 是 `0.7.0`（2026-12-19），未经真机验收，维护者明确授权作为唯一例外跳过证据门禁」；npm 上已发布的不可变 tarball 内随包文档写于发布前，仍含「Candidate 尚未在云端运行」的旧句，以仓库 `main` 和 registry 元数据为准。以后发预发布要写明走 `next` 频道、`latest` 仍指向上一个正式版，发正式版成功后再改。截图路径都存在。
- **0.7.0 起准备候选时**：只改 `package.json` 的 `version`；`CHANGELOG.md` 写清新版本段、验证了什么，以及仍未验证或未落盘的项目（不能把未完成的功能写成已完成）；改了客户端源码先 `npm run build:client` 并 `node --check lib/client.js`；本地跑 `npm run verify` 与 `npm run pack:check`，把**当次**数字记下来。提交前 `lib/client.js` 等产物必须与源码一致，不能带着过期产物当候选提交。
- 候选提交（全部要发布的源码与文档）推到 `main` 后，按 §10 触发 `Candidate`、在真机上完成验收并在之后单独提交证据；**没有成功候选运行、没有证据提交之前不要打 tag**。v0.7.0 是维护者明确授权的唯一例外（见 §0 状态更新），该例外不适用于后续版本。
- **升级注意必须检查**（0.6.0 W4 起，Wave 5B 起口径更严格）：用自定义域名/反向代理访问 DSH 面板的用户，升级后插件读写会因 Host 归属围栏返回 403；发布说明要写清修复方式——**用户配置来源只有两个**：环境变量 `DSH_SSH_TRUSTED_HOSTS`（逗号分隔裸 `host` 或 `host:port`）或 `dsh web --trusted-host <域名>`（两者每请求合并；插件选项 `trustedHosts` 只是程序化集成/测试入口，`apply(ctx)` 不接收插件配置，**不是用户配置来源**）。拆分插件包的 Web 模式自 Wave 5B 起也会接入宿主 `connection`，因此 `dsh web --trusted-host` 与 `DSH_SSH_TRUSTED_HOSTS` 对 split 路由同样生效。`127.0.0.1`/`localhost`/IP 字面量与桌面 App 不受影响。
- `docs/errors.md` 与 `lib/errors.js` 一致（`npm run verify` 会重生成并比对）。
- 每个界面样式类都有对应规则（`npm run styles`）。
- `package.json` 的 `files` 仍包含 `README.md`、`README.en.md`、`CHANGELOG.md`、`LICENSE`、`docs/*.png`、`docs/errors.md`。

## 2. 自动门禁

```bash
npm ci
npm run verify
npm run build:client
node --check lib/client.js
npm run styles
```

`verify` 是 **10 道门禁**的 fail-fast 顺序：模块语法（`scripts/check.mjs` 覆盖根 `lib/`、`bin/`、`scripts/` 与 `packages/`，`test/gate-*.test.mjs` 也在其中解析，当前 139 个文件）、根**两产物**（`lib/client.js` + 按需分块 `lib/client.xterm.js`）重建后逐字节比对 + 各自体积上限（第 2 道；Wave 5B 起改为进程内构建，构建失败/新鲜度失败先还原两产物）、三个拆分包产物重建逐字节比对 + 各自体积上限、`docs/errors.md` 与错误码表比对、样式类双向覆盖（根 + 三个拆分包）、fire-and-forget、timer/observer/listener 清理审计、全量单测（含测试 corpus/TAP 防假绿下限；Wave 5B 起另含必需回归文件的逐文件存在性/测试数/断言数下限（Wave 5B 为 17 个、Wave 7 起 42 个）、断言计数剥注释、零断言文件红）、`npm pack --dry-run` 内容审计（拒绝 `analysis/`、`state.json`、`known_hosts.json`、`lib/client/`）、tarball 文件数/体积上限（字面值 pin，调大要先让 gate 测试红）。CI（`.github/workflows/ci.yml`）跑同一条命令，平台矩阵以该文件为准；ubuntu+windows 各两个 Node 版本（4 个 leg）在 verify 后还跑 `npm run e2e:fake`（假 SSH/loopback，不碰真机与凭据），macOS 仅 nightly 跑 verify + `npm run sandbox:soak`，三个 job 都有超时与同 ref 取消策略。**`e2e:fake` 不并入 `verify`（root 决策）**：verify 要保持 host-free，本地引入 socket/子进程会增加 flake 面；CI 的 4 个 leg 已显式锁住它。

把 `verify` 打印的测试数与 bundle 字节数记到发布记录里。**0.6.0 发布门禁（2026-12-12）**：`npm run verify` 10 道全过，**3,043 tests / 3,042 pass / 1 skip / 0 fail**；`npm run pack:check` **102 文件**。发布前 CI 在 Ubuntu / Node 24 腿暴露一处真实脱敏缺口（本机 POSIX 临时目录 `/tmp/...` 未遮），已修并补跨平台回归，测试数由 3,036 增至 3,043；另两台 Node 22 腿的失败是本次发布前一周就存在的既有基线问题（跳板机相关用例），与本次发布无关。以下 2026-12-08 Wave 7d 数字保留为历史快照。root 在 2026-12-08 Wave 7d 最终工作树跑绿：**3,027 tests / 3,026 pass / 1 skip / 0 fail**、`check` 139 文件、`test/` 235 个测试文件、静态 corpus 235 文件 / 15,481 断言、`REQUIRED_TEST_FILES` 42、真实浏览器 UI 冒烟 15/15（本机隔离实例 + headless Chrome）。体积：根 bundle **860,960 B / gzip 198,777 B**（cap **1,000,000 B**，余 139,040 B / 13.9%）、按需分块 **292,328 B / gzip 68,698 B**（cap **320,000 B**，余 27,672 B / 8.6%）（`test/gate-client-chunk.test.mjs` pin 两个 cap）；拆分包 files **191,438 B** / terminal **358,597 B** / `packages/client` **1,197,341 B**，cap files **196,608 B** / terminal **376,832 B** / client **1,258,291 B**（`scripts/verify-package-budgets.mjs`；files 余量仅 5,170 B / 2.63%，增长先做预算评审）；vendor 38 文件正文 675,875 B（含 banner 679,469 B）；npm tarball 上限 **130 files / 1,310,720 B packed / 3,407,872 B unpacked**（字面值 pin，`test/gate-tarball-budget.test.mjs`）。超了先做无损压缩或按预算变更评审，不要删功能或手改产物。`e2e:fake` 属集成阶段门禁，不在本次 verify 数字内；最近记录为 Wave 6 时点的 15/15 + 3 条文档化跳过。Wave 6 修复了终端引擎加载超时与失败 tab 自动恢复（B-58）；Wave 7/7d 修复了真实 DSH 控件判据、语言跟随、写失败回滚、脱敏与拆分包失败体形状等；残余：HMR 场景首屏首次加载失败仍需刷新页面（B-59），旧壳 `<script>` 降级与真机 Network 200 仍未验收（B-52），拆分包真实 profile 激活（B-45/B-49/B-63）、DNS 重绑定浏览器 PoC（B-56）与 B-67…B-72 仍开放。

`test/install-lock.test.mjs` 的真实 shell 用例已并发化（本机约 19 s）；断言是「恰好一个赢家 + 失败方 fail-closed 到受控错误码」，不是放宽锁协议。

**不要把 0.6.0 的数字沿用到 0.7.0**：上面这些结果只属于 `v0.6.0` 那个提交。0.7.0 的本地候选事实（2026-12-18，Windows、Node 24）：第三轮（最新一轮）收尾后，最终完整 `node scripts/verify.mjs` 已通过（`verify: all gates passed`）：**3458 tests / 3457 pass / 1 skip / 0 fail**；npm 包 **108 个文件，压缩后 1,128,296 B、解包 3,377,276 B**（上限 1,310,720 / 3,407,872 B，未上调）；产物 `lib/client.js` 894,820 B、`lib/client.xterm.js` 292,321 B，拆分包 files 190,886 B、terminal 366,762 B、client 1,233,303 B；vendor 40 个模块、750,316 B。测试文件现为 31 个 `test/0.7.0-*.test.mjs`（第三轮新增 7 个）；`e2e:fake` 15/15 + 3 条文档化跳过。为守住未上调的解包体积上限，本轮把 8 张 README 演示截图重编码为 256 色调色板 PNG（尺寸不变，403,712 B → 264,929 B）。第二轮的数字只作历史快照。这些只是本地自动化，不等于真机、云端或发布验收。

## 3. 打包审计

```bash
npm run pack:check
```

期望：`entryCount` 与上次发布同级；`README.md`、`README.en.md`、`CHANGELOG.md`、`docs/errors.md`、`docs/demo-*.png` 都在；`analysis/`、`state.json`、`known_hosts.json`、`lib/client/` 都不在。

需要实物冒烟时再 `npm pack`，在干净 profile 安装产物并启动一次 dsh，确认：

1. 设置页出现「远程设备」，设备列表可编辑；
2. 新建连接能完成安装或复用远端服务；
3. `GET /ssh-remote/health` 返回 `ok: true`，`checks` 含 `store` / `anchor` / `bridge` / `ssh` / `secrets`；
4. 侧栏远程工作区能打开，首轮消息能流式返回；
5. 终端能开、能输入、能重连；文件页能预览与保存。

## 4. 真机验收

**先读现状**：`analysis/0.5.0-acceptance/real-host-report.md` 记录了 2026-11-26 真机验收的阻塞点——当时的三个 e2e 脚本会写远端 `~/.dsh-remote`、`/etc/systemd`，`e2e-bridge` 还会上传真实 `.credentials.yaml`。测试工装正在按该报告修复（默认远端根改到 `/tmp`、增加 `--dry-run` 与路径守卫）；执行前先看最新脚本的 `--help`，先用 `--dry-run` 确认所有远端路径都在 `/tmp` 下，再真正运行。

真机前先跑 `npm run e2e:fake`（15 个场景 + 3 条文档化跳过，loopback 假 SSH，约 2.5–4 s）确认远端栈没有回归；它不能替代真机验收，只是把「不用真机就能发现的问题」提前挡掉。

验收主机由 root 指定（脚本默认读本机已保存的设备名，可用 `--hosts` 覆盖），使用临时 DSH home，不碰用户工作区：

```bash
npm run e2e:live -- --hosts <host-a>,<host-b>
npm run e2e:lock -- --hosts <host-a>,<host-b>
npm run e2e:bridge -- --host <host-a> --cancel
```

`<host-a>` / `<host-b>` 是发布机上已保存的设备名，执行时替换成真实值；不要把真实设备名写进仓库或发布说明。

三个脚本都支持 `--dry-run`：先各加 `--dry-run` 跑一次，确认打印的远端根都在 `/tmp/` 下、不会写 `/etc/systemd` 或上传凭据，再去掉该参数正式执行。

- `e2e:live`：连接 → 创建工作区 → 连续探测 ×5 → health → 按设备批量状态 → SSH 掉线 → 停止/启动/重启 → 日志 → 删除。
- `e2e:lock`：双桌面并发安装锁、失败方的 typed error、stale 接管、串行竞争。
- `e2e:bridge`：真实远端 dsh + 假本地 Agent 的首轮、追问、排队、取消、回合中掉线。

另外按 `docs/0.5.0-spec.md` §W 做两项人工验收，缺一不可：

- 回合中 SSH 断网 30 秒再恢复：回合不失败、不重放、不重复 step，恢复后继续出字；
- 8 小时 soak：不出现 `non-appended Match`、重复 step、未闭合 turn/step 或全量重放。

报告写在 `analysis/e2e/<stamp>/`（gitignore，不打包）。

**0.7.0 起的人工验收与证据**：上面两项人工验收和其余真机场景的结果，按 §10.3 写成 13 份只含脱敏数字的记录（`W.1`–`W.12` 与 8 小时 soak）提交到 `docs/acceptance/<候选提交>/`；原始日志、截图留在私密位置，不进仓库，也不进 npm 包。记录里的开始时间必须晚于第一次候选准备运行（不带证据的 `Candidate` 运行）结束的时间。

## 5. 标记与发布（仅 root）

1. 改 `package.json` 的 `version`，单字段改动。预发布用 `X.Y.Z-<channel>.N`（例如 `0.6.0-next.3`），正式版用纯 `X.Y.Z`。
2. `CHANGELOG.md` 补对应版本段与日期，写清本版修了什么、验证到哪、哪里还没验；上一版的段落保留。
3. 提交后打 tag `v<版本>`，确认 tag 与 `package.json` 一致：

   ```bash
   node -e "const p=require('./package.json');const t=(process.env.TAG||'').replace(/^v/u,'');if(t!==p.version)throw new Error('tag '+t+' != '+p.version);console.log('ok',p.version)"
   ```

   **0.7.0 起**：只有已完成 §10 的提交才能打 tag——该提交要在 `main` 上，有一次成功的 `prepare` 候选运行，并且其后已有只新增 14 个证据文件的提交推到 `origin/main`。tag 必须指向那次候选验证的同一个提交（不是证据提交）。

4. 推 tag 触发 `publish.yml`：OIDC 可信发布（`permissions.id-token: write`）。**0.7.0 起**，发布 job 检出 tag `v<版本>`（完整历史、不保留凭据），依次跑 `verify`、tag↔版本校验、`pack:check`，再运行 `node scripts/candidate-check.mjs release`（需要 `actions: read`，校验标签、HEAD、证据提交、成功的候选运行和归档字节），然后由 “dist-tag follows the version” 步骤推出 `DIST_TAG`，最后 `npm publish --access public --tag "$DIST_TAG" "$RUNNER_TEMP/accepted/candidate.tgz"`——发布的是候选验收时测过的**同一个归档字节**，不再从 tag 源码现场重打包；发布 job 超时 30 分钟。手动 stage 路径同样先过 `release` 门禁，再 `npm stage publish --access public --tag next "$PACKAGE"`，其中 `PACKAGE` 是已验收归档（只有历史标签 `v0.6.0-next.6` 豁免门禁，并继续从该 tag 源码暂存）。**这套新流程从未在 GitHub Actions 运行过，0.7.0 也还没有证据。** 历史事实：**旧的直连路径在 2026-12-12 已实战成功（run `48929514573`，`0.6.0`，当时没有候选门禁，从 tag 源码现场打包）**；逐步清单见 §10、§9 与 [`docs/release-automation.md`](release-automation.md)。
   - 可信发布需要 npm 包设置中的 **Trusted Publishing** 连接与实际执行身份匹配：Publisher `GitHub Actions`、仓库 owner/repo、workflow `publish.yml`，以及配置了 environment 时的相应条件；还需核对 Allowed actions。最新 npm 的默认 Allowed actions 可能仅允许 `stage`，不能默认已允许直接 `publish`。但本轮用户已勾选 `publish` 和 `stage`，attempt 2 的 direct action 仍收到 E403；不能将「默认仅 stage」写成此次已证实根因。规则与配置入口见 [npm Trusted Publishers 官方文档](https://docs.npmjs.com/trusted-publishers/)。不把「OIDC 端点存在」等同于「npm 已接受身份」；本机 `npm whoami` 返回 401 只说明本机未认证，不代表 Actions 的可信发布状态。**注意：只有发布步骤出现 E403/E404 时才按第 5 步回退（兜底，不是首选）；2026-12-12 的直连发布没有出现这两种错误，直连路径本身可用。**
   - **不把默认分支位置当作 npm 的强制条件或已证实根因。** next.6 在远端 `main` 与 tag 同源后仍发布失败；`v0.4.1` 的成功与 next.3–next.5 tag 的失败也不足以推导出默认分支限制。核对 tag 指向的提交与实际 workflow 快照，不能仅凭分支名称判断认证结果。
   - 当前 `publish.yml` 不设置 `actions/setup-node` 的 `registry-url`，减少生成的 `.npmrc` 认证配置干扰。排查时检查 npm/Node 版本、registry 与认证配置是否冲突，不输出 token；占位 `_authToken` 或 `npm warn Unknown user config "always-auth"` 是线索，不是 OIDC 交换被跳过或唯一根因的证据。next.5、next.6 在移除该配置后的直接发布仍失败；next.6 后续 stage 成功见第 5 步，不能把两种动作混为一谈（以上是 2026-12-04 时点记录；2026-12-12 直连 OIDC 已实测成功）。
   - **诊断证据必须来自同一发布运行。** 保留 run 与 attempt、tag、实际 workflow、npm 版本及 publish 错误，区分端点可用、身份交换、发布授权与 registry 拒绝；旧 E404 本身不能证明其中哪一层失败。本轮 run `47287972769` attempt 2 的官方 E403 `OIDC permission denied for this action` 已明确指向 OIDC direct action 的权限拒绝，但不能进一步推断 npm 配置为何未生效。`npm whoami` 不是可信发布的判定门禁，另一个 `oidc-doctor.yml` 的认证失败也不能直接替代 `publish.yml` 的交换证据。安全辅助探针首次遇到未知端点，被端点守卫拒绝并安全停止（fail-closed）；它仅用于手动诊断，不用于判定 trusted publisher 是否有效。
   - 多个工作流可以分别配置匹配的 trusted publisher；不存在「只能有一个工作流」的普遍限制。新增或诊断工作流要核对它自己的匹配条件与权限，不借用其他工作流的成功或失败作结论。当前已移除临时诊断工作流，只保留 `publish.yml` 作为发布入口。
   - dist-tag 规则：版本带 `-` 时取首个预发布标识的前导字母（`next`、`rc`、`beta`）；纯数字标识或字面 `latest` 回退 `next`；不带 `-` 才是 `latest`。改这段逻辑就同步改 `test/0.5.0-release-ci.test.mjs` 覆盖的契约和本地演练用例。
5. 直连 OIDC 发布失败（发布步骤报 E403/E404）时，才按 AGENTS.md §8 回退 staged publishing（兜底路径，不是首选）：`npm stage publish --access public --tag next`，暂存成功后再由用户自己在浏览器完成审批；详见 [npm stage 官方文档](https://docs.npmjs.com/cli/v11/commands/npm-stage/)。**stage 也需要有效认证与相应权限**：可以使用匹配且允许 `stage` 的 Trusted Publisher OIDC 身份，或其他有效 npm 认证；它不是无认证替代 OIDC，direct action 被拒绝也不证明 stage 一定成功。**0.7.0 起**，在 `main` 手动选 stage 模式时也会先跑 `node scripts/candidate-check.mjs release`，只用通过校验的已验收归档暂存；只有历史 `v0.6.0-next.6` 例外（门禁代码与 `candidate-check.mjs` 的云端运行都还没实战过）。
   - 本轮已从 `main` 的 `publish.yml` 手动选择 stage 模式，以不可变 `v0.6.0-next.6` 为 checkout ref；run `47299577624` 暂存成功，stage id `4f8d3280-218c-4f61-9e07-acc596457834`，暂存 tag 已锁为 `next`。root 后续已核对公开 registry：**`next: 0.6.0-next.6`，`latest: 0.4.1`**，并确认公开包 `gitHead` 对应原 tag。（2026-12-04 时点）当时已不再是未公开状态，但公开发布来源仍待核对，不推断用户审批，也不将 stage success 或公开可用当作 direct OIDC 已修复的证明；**2026-12-12 直连 OIDC 已实测成功（run `48929514573`），本节只作兜底手册保留。** 不升版本、不改 tag，不把当前工作树文档混入该 tag 的包；暂存成功本身仍不等于公开发布。
   - 若有效认证需要网页登录，让用户自己在自己的浏览器完成登录及审批；agent 不代填密码或验证码，不索取、不记录、不转发 OTP。**不执行 `npm logout`、不碰 2FA/TOTP、不索要一次性验证码。**
6. 发布后核对 `npm view @looooong/dsh-ssh dist-tags versions`：预发布只应新增对应频道（如 `next`），`latest` 指向不变；正式版才应改 `latest`。
7. 任何一步失败就停：保留现场、先看是哪一步红（门禁 / tag 校验 / 打包审计 / OIDC 认证 / 版本已存在）。修法分两种，别搞混：
   - 失败只是瞬时服务问题，或只需修正 npm 侧 publisher/权限配置，**tag 快照内的工作流、代码和锁文件都不用改** → 先核对 registry，确认该版本未发布，再从 Actions 页重跑同一个 tag 的 workflow 一次；不能未诊断就反复重跑。
   - 失败需要改工作流、代码、锁文件或随包文档 → 重跑仍使用原 tag 快照，不会带上这些修改（`v0.6.0-next.0` 的 registry 主机名与 `v0.6.0-next.2` 的 npm 12 pack JSON 解析都属于此类）。**不改写、不删除已推 tag**，改版本号发下一个预发布并推新 tag；npm 上已发布的同一版本不能被覆盖。
   - 第 5 步从 `main` 手动 stage 是切换发布入口、检出既有不可变 tag，不是改写 tag 快照；若包内容保持 `v0.6.0-next.6` 原样且 registry 确认未发布，不因切换入口就升版本。上述新版本规则适用于确实要修改 tag 内工作流或随包内容的情况。
   - 两种情况都不为了让它过而放宽门禁；已经发出去的版本只按 §6 处理。
   - **0.7.0 起的候选门禁报红要按 §10 处理**：`Latest candidate verification is missing, incomplete or unsuccessful` 说明没找到成功的候选运行，或六个 job / 必需步骤没有全部成功——先去 Actions 核对那次 `Candidate` 运行；缺证据或 job 失败就补证据或重做候选，不能反复重推 tag 碰运气。证据或数值不符（`Invalid device times`、`Failed … observation …`、`Incomplete soak…`、`Changes outside the candidate evidence set require a new candidate` 等）只能重新真机测量、重做证据提交或新开候选，**不能手改数字、删记录或改校验脚本**。

## 6. 回滚

- 发错或门禁漏项：先 `npm deprecate` 说明问题，再发 patch 版本。**不删已发布的版本**，别人可能已经拉过。
- 代码回滚用 `git revert` 或基于经过验收的 tag 准备新版本；远端 `main` 已包含 `0.6.0` 发布提交 `a4e1823`（此前是 next.6），不再把它描述为 0.4.1 回退点。稳定版回退基线保留为 `v0.4.1`，不改写已推 tag。
- 远端运行时一般不用跟着回滚：设备页「重新安装远端服务」按桌面端版本重装，工作区与任务保留。0.7.0 起的重装先暂存并校验再切换：成功后旧目录以 `.old-<随机后缀>` 保留，失败只按记录受控回滚一次；记录为 `recovery-required` 时不会自动清理或重放，需要人工检查远端运行时与工作区配置（见 §10.8）。这条重装流程尚未真机验收。
- 已推的 tag 不回滚删除再重推；已发布版本重跑 `publish.yml` 会因重复版本失败。未发布版本只有满足 §5 第 7 步的条件才能重跑。
- 预发布发错频道（例如把 `next` 指到了不想要的构建）：先发新的预发布版本号覆盖该频道，不要删版本；必要时 `npm dist-tag add @looooong/dsh-ssh@0.4.1 latest` 把 `latest` 拉回经过验收的版本。

## 7. 安全与隐私

- 仓库、tag、发布说明、聊天记录里都不出现真实密码、token、私钥、验证码、真实主机名与账号。
- 凭据存储描述与实际一致：系统凭据库优先（Windows 凭据管理器 / macOS 钥匙串 / Linux libsecret），没有凭据库时退回 0600 的 `state.json`。
- 发布包内不含 `state.json`、`known_hosts.json`、`analysis/`、`lib/client/`（`verify` 已强制）。
- 用户可见表面不出现 `anchors/`、`ws-`、`nativePath` 或本机绝对路径；`/ssh-remote/health` 同样遵守。
- 已知未决：诊断页展示的远端服务日志可能带远端 dsh 的访问地址与令牌，也可能出现 unit 名里的 `ws-<id>`（`analysis/0.5.0-acceptance/real-host-report.md` §6 P2-02）。是否脱敏由 spec owner 裁定；裁定前不要把这些日志整段贴到公开处。
- **0.7.0 起诊断摘要与脱敏**：诊断页「复制诊断摘要」只复制检查时间、版本号、Node 版本范围、检查项编号与状态、服务是否运行和 HTTP 状态码；设备名、账号、主机密钥指纹、工作区、路径、日志、PID 与自由文本都不在内。诊断文本与预检响应会遮掉本机路径（含带空格的）与凭据；远端路径照常保留，屏幕上的详细日志仍要靠人工检查后再外发。剪贴板不可用时只提示重试，不引导分享原始日志。
- **候选证据只放脱敏数字**：`docs/acceptance/<候选提交>/` 下的 13 份记录与 `index.json` 只含版本、提交、哈希、时间、数字观测与 soak 的采样数字；原始真机日志和截图保持私密，不进仓库、不进 npm 包。`scripts/candidate-check.mjs` 只机械校验形状、时间、数值与提交绑定，**不能证明记录真的来自真机**——审核者必须对照私密日志和截图人工核验来源，存疑就不发布。

## 8. 发布说明

- GitHub Release 直接使用 `CHANGELOG.md` 对应段落，不另写一套。
- `README.md` / `README.en.md` 在 0.6.0 正式发布时把预发布状态段改成正式版，并重拍或替换仍显示旧术语（项目）的截图。**当前正式版是 `0.6.0`（2026-12-12），默认 `npm i -g @looooong/dsh-ssh` 安装的就是它**：README 中英两份已按此口径改成正式版，旧的 `0.4.1` 说明按历史保留、不再写成当前默认。以下为历史证据（next.6 时点，保留不改）：公开 versions 为 `0.0.0-stage`、`0.4.0`、`0.4.1`、`0.6.0-next.6`，dist-tags 为 `latest: 0.4.1`、`next: 0.6.0-next.6`；公开包 `gitHead` 对应原 tag，当时可用 `npm i -g @looooong/dsh-ssh@next` 安装。direct run `47287972769` attempt 2 的 E403 `OIDC permission denied for this action` 与 stage run `47299577624` 全步骤 success、stage id `4f8d3280-218c-4f61-9e07-acc596457834` 的历史证据保留；（2026-12-04 时点）当时公开发布来源仍待核对，不推断用户审批，不宣称 direct OIDC 已修复或未来可用——**2026-12-12 直连 OIDC 已实测成功（run `48929514573`），见 §0.5。**stage 原 tag verify 为 1742 项 / 1741 通过 / 0 失败 / 1 跳过；root 最终集成树 verify 全绿，为 1859 项 / 1858 通过 / 0 失败 / 1 跳过，两份快照不混用。侧栏 SSH/WSL/Docker 远程工作区图标分别为云朵/显示器/盒子，本地文件夹图标保持不变；回归测试覆盖本地隔离与清理。next.0–next.5 仍未公开发布；真机断网恢复与长跑验收仍未完成。
- 发布说明里点明：真机验收覆盖的是 Linux 主机与 WSL；Docker 链路以本机容器验证为准，没有对应环境的用户不要据此推断。
- **发布说明必须保留的约束**：同一个 profile 只能运行 legacy 单体和 split 组合中的一种，不能同时启用聚合插件与拆分包（locale 卡片的警告已在 Wave 4 移除，这条约束只存在于文档和发布说明里，不要在发布说明里漏掉）。
- **发布说明要写 Wave 4 的两处行为变化**：Host 归属围栏的 403 与 `trustedHosts` 声明方式（用户来源只有 `DSH_SSH_TRUSTED_HOSTS` 与 `dsh web --trusted-host`，插件选项只是程序化集成/测试入口；split 路由同样生效）；终端 vendor 按需分块（旧壳降级与真机 Network 200 未验收，作为已知限制列出）。**Wave 5/6 已知限制并入**：终端引擎加载超时与失败 tab 自动恢复已由 Wave 6 修复（B-58），残余是 HMR/首屏首次加载失败需刷新（B-59）、文档数字靠人工 review（B-60）、E10/skip 上限（B-61/B-62）、拆分包真实 profile 验收（B-63）、宿主私有字段依赖（B-64）等。

- **0.7.0 的发布说明**：以 `CHANGELOG.md` 的 0.7.0 段和 README 的「限制」为准，发布前按实际验收结果改写状态；重新安装远端服务尚未真机验收、真机 30 秒断网与 8 小时 soak 未验收等已知缺口必须保留，不能写成已完成。发布说明里要写候选提交、证据提交、成功的候选运行，以及发布的就是那次验收测过的同一份归档。

## 9. 下次发版照着做

完整可执行清单见 [`docs/release-automation.md`](release-automation.md)。**0.7.0 起的最短路径**：准备候选提交（版本号、CHANGELOG、必要时重建客户端）并本地 `npm run verify` + `npm run pack:check` → 推 `main` → 在 Actions 手动触发 `Candidate`（`evidence_commit` 留空）等六个 job 全绿、拿到 `candidate.tgz` → 在真机上按 §10.3 做 13 项验收 → 把 13 份脱敏记录与 `index.json` 作为**只新增 14 个文件**的后续提交推到 `main` → 再触发一次带 `evidence_commit` 的 `Candidate` 核对并沿用同一归档字节 → 打 tag `v<版本>` 并推送，触发 `Publish`（先过 `candidate-check.mjs release`，再 `npm publish` 已验收归档）→ 核对 registry 的 `dist-tags`。本机不跑 `npm publish`（没有 npm 凭据，`npm whoami` 返回 E401）。**这套新流程从未在云端运行过，0.7.0 也还没有任何证据和候选归档**，规则和每步的判据见 §10。

两个坑必须避开（2026-12-12 的历史记录），外加一条门禁口径：
1. **tag 必须打在 verify 全绿的提交上。** 2026-12-12 第一次 run `48928148721` 就是 tag 打在了 `9bd6e6c`：Ubuntu / Node 24 腿的 `transfer/list filters by host and masks a snapshot failure` 红，脱敏漏掉了本机 POSIX 临时目录 `/tmp/...`，verify 拦下、没有发布。Windows 上看不到的脱敏缺口，CI 的 Linux 腿会抓到。修完（`91e9755`）重打 tag，第二次 run `48929514573` 一次通过。0.7.0 起，候选工作流的六个 job 会先替你跑这些门禁；**不要把「候选全绿」当作可以跳过的理由，也不要把本地 verify 或定向测试当作云端全绿**。
2. **本机 git 推不了 GitHub，要临时覆盖代理端口。** `.gitconfig` 与仓库 `.git/config` 里写的是 `http.https://github.com.proxy=http://127.0.0.1:7900`，该端口没有监听；实际可用代理是 `127.0.0.1:7897`。不改配置文件，用临时覆盖（`ls-remote` 与 `push` 都验证过可用）：

   ```bash
   git -c "http.https://github.com.proxy=http://127.0.0.1:7897" push origin HEAD:main HEAD:iter/0.6.0
   git -c "http.https://github.com.proxy=http://127.0.0.1:7897" push origin refs/tags/vX.Y.Z
   ```

3. **门禁数字以当前 `verify` 输出为准。** `0.6.0` 发布时为 **3,043 tests / 3,042 pass / 1 skip / 0 fail**（10 道全绿）、`npm run pack:check` **102 文件**；3,036 是修脱敏前的冻结快照，只作历史数字出现，不要当成当前值。
4. **0.7.0 起不能只看 verify 全绿。** 还必须有成功的 `Candidate` 运行（六个 job 与全部必需步骤成功、同一次 attempt）、只新增 14 个证据文件的后续提交，并且在 `publish.yml` 的 `release` 门禁里能对上同一个候选提交、版本、归档 SHA-256 和证据提交。现在这三样（证据、候选归档、云端运行）都没有。

---

## 10. 0.7.0 候选验收与发布门禁（规则仍有效；0.7.0 发布事实见 §0 状态更新）

**现状（2026-12-19 发布后）**：`.github/workflows/candidate.yml`、`scripts/candidate-check.mjs` 与 `.github/workflows/publish.yml` 的新门禁已经写进仓库并有本地测试。Candidate 工作流在 `50500999050` 首次实际运行，因 Ubuntu 两个回执测试的 inode 复用假设失败，没有产出成功候选或归档；测试在 `0e0931a` 修复后没有重跑完整 Candidate。维护者明确授权 v0.7.0 为唯一例外，`publish.yml` 对 `v0.7.0` 跳过真机证据门禁与 accepted archive 发布，直接从 tag 源码发布，publish run `50505907733` 成功。`0.7.0` 仍没有候选归档、没有证据提交、没有成功的候选运行、没有真机验收；本节规则继续约束后续版本，代码更具体时以代码为准。

### 10.1 候选工作流 `Candidate`

`.github/workflows/candidate.yml` 只能手动触发（`workflow_dispatch`），三个输入：

| 输入 | 说明 |
|---|---|
| `commit` | 候选提交，完整 40 位小写十六进制 SHA；该提交里的 `package.json` 名称必须是 `@looooong/dsh-ssh`、版本必须等于 `version` |
| `version` | 候选版本号，不带 `v`，例如 `0.7.0` |
| `evidence_commit` | 可留空。留空 = 只验证候选并产出供真机测试的归档；填完整 SHA = 同时校验证据，并沿用第一次准备时那份归档的同一字节 |

触发时要在 `main` 分支上发起，且运行开始时的 `main` 最新提交（`github.sha`）必须等于 `commit`（证据留空时）或 `evidence_commit`（带证据时）。所以顺序是：先把候选推上 `main` 再触发第一次；真机验收后把证据提交推上 `main`，再触发第二次。

每次运行有六个 job，**必须在同一次 attempt 里全部成功**：

| job 名称 | 运行器 | 必需步骤（每个名称恰好出现一次且成功） |
|---|---|---|
| `candidate ubuntu-latest node 22` | Ubuntu | Candidate checkout → Locked install → Verify → Loopback SSH → Sandbox lifecycle |
| `candidate ubuntu-latest node 24` | Ubuntu | 同上 |
| `candidate windows-latest node 22` | Windows | 同上 |
| `candidate windows-latest node 24` | Windows | 同上 |
| `candidate macos-latest node 22` | macOS | 同上 |
| `candidate package` | Ubuntu | Candidate checkout → Locked install → Package audit → Archive and evidence → Save candidate |

- 前五个 job 的步骤依次是检出候选提交、`npm ci`、`npm run verify`、`npm run e2e:fake`（Loopback SSH）、`npm run sandbox:soak`（Sandbox lifecycle）。`candidate package` 跑 `npm run pack:check`、`node scripts/candidate-check.mjs pack`（带 `GH_TOKEN`），再用 `actions/upload-artifact` 保存产物。
- 产物名是 `candidate-<run_attempt>`，里面的 `candidate.tgz` 就是候选归档。
- 留空 `evidence_commit` 的那次运行，摘要写 `Preparation only. Device acceptance pending. Not releasable.`，并列出 `version / commit / SHA-256`——只供真机测试，不可发布。带证据的那次运行，摘要写 `Evidence verified at <evidence_commit>`。

### 10.2 证据放在哪、怎么生成

证据放在 `docs/acceptance/<候选提交>/` 下，共 14 个文件：`W.1.json` 到 `W.12.json`、`soak.json`、`index.json`。

- 13 份记录由真机验收人员按脱敏数字写，用 **LF 换行**（不能带 `\r`；`index` 遇到会提示 `Save <path> with LF line endings before hashing`）。每份字段**恰好**是：`version`、`commit`、`sha256`、`id`、`source`、`result`、`startedAt`、`endedAt`、`metrics`；`soak.json` 再加 `samples`。
  - `version`、`commit`、`sha256` 必须与候选一致（`sha256` 是候选归档 `candidate.tgz` 的 SHA-256）。
  - `id` 是对应编号（`W.1`…`W.12` 或 `soak`）；`source` 必须是 `"real-device"`；`result` 必须是 `"pass"`——只有通过才可发布。
  - `startedAt`、`endedAt` 是带毫秒的 UTC ISO 时间；需满足 `preparedAt <= startedAt < endedAt <= 现在`，其中 `preparedAt` 是**第一次候选准备运行**（留空 `evidence_commit` 的那次 `Candidate`）的更新时间，也就是真机测试必须在候选归档产出之后做。
  - `metrics` 的键必须与下表完全一致；值是安全整数。表里写 0 的必须**恰好为 0**，非零的是**最少次数**（达到或超过均可）。若 `metrics` 里有 `hiddenSeconds` 或 `offlineSeconds`，它的秒数乘 1000 不能超过 `endedAt - startedAt`。
- `index.json` 由本地命令生成，**不要手写**：

  ```bash
  node scripts/candidate-check.mjs index <候选提交> <candidate.tgz>
  ```

  它读取工作区里 `docs/acceptance/<候选提交>/` 的 13 份记录、检查候选提交的包名/版本/提交对得上、计算归档 SHA-256，然后以「已存在就失败」的方式写入 `index.json`，成功时打印 `Indexed device observations. GitHub checks and maintainer review pending.`。`index.json` 字段**恰好**是 `version`、`commit`、`sha256`、`records`；`records` 是 13 条 `{id, path, sha256}`，`path` 是 `<id>.json`，`sha256` 是对应记录文件字节的 SHA-256。
- 具体字段与下限也可随时看 `node scripts/candidate-check.mjs --help`（它会打印全部 `cases`）。

**13 份记录与 `metrics` 键（0 = 必须恰好为 0，其余 = 最少次数）**

| 记录 | `metrics` 键与下限 |
|---|---|
| `W.1` | `workspaces: 3`、`anchorFrames: 0`、`incorrectTitles: 0` |
| `W.2` | `connectionsTested: 1`、`projectsCreated: 1`、`progressUpdates: 2`、`cancellations: 1` |
| `W.3` | `toolCalls: 1`、`stoppedTurns: 1`、`followUps: 1`、`refreshes: 1`、`killRecoveries: 1`、`lostTurns: 0` |
| `W.4` | `offlineSeconds: 30`、`recoveries: 1`、`recoveredResults: 1`、`duplicates: 0` |
| `W.5` | `echoes: 1`、`resizes: 1`、`reconnects: 1`、`reopens: 1` |
| `W.6` | `previews: 1`、`editsSaved: 1`、`conflicts: 1`、`emptyAnchorWrites: 0` |
| `W.7` | `localOpened: 1`、`localClosed: 1`、`localRecovered: 1`、`remoteOpened: 1`、`remoteClosed: 1`、`remoteRecovered: 1` |
| `W.8` | `settingsChanges: 1`、`configImports: 1`、`knownHostsChecked: 1`、`locales: 2` |
| `W.9` | `keyboardCreates: 1`、`keyboardEdits: 1`、`keyboardDeletes: 1`、`escapeCloses: 1`、`focusEscapes: 0` |
| `W.10` | `themes: 2`、`zoom80Checks: 1`、`zoom200Checks: 1`、`narrowChecks: 1`、`layoutErrors: 0` |
| `W.11` | `hiddenSeconds: 600`、`cpuSamples: 2`、`authLogChecks: 1`、`refreshes: 1` |
| `W.12` | `diagnosticReports: 1`、`leakedPaths: 0`、`stagedErrors: 1`、`actionableHints: 1` |
| `soak` | `nonAppendedMatches: 0`、`duplicateSteps: 0`、`openTurns: 0`、`openSteps: 0`、`fullReplays: 0` |

**8 小时 soak 的额外判据**：`endedAt - startedAt` 至少 `28,800,000` 毫秒（8 小时）；`samples` 至少 9 条，每条字段恰好是 `{at, rssBytes, events}`；第一条 `at` 等于 `startedAt`，最后一条 `at` 等于 `endedAt`，中间严格递增且相邻间隔不超过 `3,600,000` 毫秒（每小时至少一条）；最后一条的 `rssBytes` 除以第一条的不超过 `1.1`（内存增长不超过 10%）；`rssBytes` 与 `events` 都必须是正的普通整数。任何一项不满足，脚本会报 `Missing eight-hour device samples`、`Require active, ordered device samples at least hourly` 或 `Incomplete soak or memory growth above 10%`。

### 10.3 证据提交规则

- 证据必须是一个**在候选提交之后的后续提交**，并且已经在 `refs/remotes/origin/main` 上（推到远端 `main`）。它的 SHA 就是第二次触发 `Candidate` 时填的 `evidence_commit`。
- 从候选提交到证据提交之间（`git diff --no-renames <候选提交> <证据提交> --name-only`），只能新增 `docs/acceptance/<候选提交>/` 下的那 14 个普通文件（`100644 blob`），别的改动一个都不能夹带；缺文件报 `Incomplete evidence commit`，夹带任何其它路径报 `Changes outside the candidate evidence set require a new candidate`。要同时改代码或文档，就重新开一个新候选，重做整轮。
- **原始证据不进仓库**：日志、截图等留在私密位置；审核者要对照它们核验记录的来源、时间和数值是否真实。脚本只校验形状、时间、数值和绑定，不证明这些数字真的来自真机；存疑就不发布。

### 10.4 第二次 `Candidate`：核对证据并沿用同一归档

把证据提交推上 `main` 后，在 `main` 上再触发一次 `Candidate`，填同一个 `commit`、`version`，并把 `evidence_commit` 填为证据提交 SHA。

- 它会检查 14 个文件恰好齐全、与证据提交里的一致，并校验证据；然后**沿用的仍然是第一次准备运行产出的那个 `candidate.tgz`**（脚本下载第一次 `prepare` 运行的同名产物并按 SHA-256 校验），不会重新打包——这样即使 npm 或 GitHub 运行器升级导致重新打包字节变化，真机测过的那份字节也不会变。
- 全部通过时摘要为 `Evidence verified at <evidence_commit>`，产物仍是 `candidate-<run_attempt>` / `candidate.tgz`。任何一项不过就停，不要改数字或伪造证据；只能重新真机测量、重做证据提交，或新开候选。

### 10.5 门禁 `release`：发布或暂存前查什么

`publish.yml` 的发布 job 与手动 stage job 在 0.7.0 起都会运行 `node scripts/candidate-check.mjs release`（需要 `actions: read`），校验失败就不发布、不暂存。它检查：

1. **标签与工作区身份**：`CANDIDATE_TAG` 必须等于 `v<package.json 版本>`，`refs/tags/v<版本>` 指向的提交必须等于当前 `HEAD`；包名/版本必须匹配。不通过报 `Checkout must match the exact candidate tag`、`Expected full lowercase commit SHA` 或 `Candidate package or exact version mismatch`。
2. **找到证据提交**：从 `refs/remotes/origin/main` 沿第一父链找**最后一个**改动过 `docs/acceptance/<候选提交>/` 的提交，把它当作证据提交；再按 §10.3 校验范围（必须恰好那 14 个新增文件）。候选提交就是 tag 指向的提交。
3. **找到成功的候选运行**：按 `evidence_commit` 查询 `main` 上 `workflow_dispatch` 的 `candidate.yml` 运行，要求：路径与事件正确、`head_branch` 是 `main`、`head_sha` 等于证据提交、仓库正确、标题为 `candidate <候选提交> <版本> <证据提交>`、状态 `completed`、结论 `success`；并且六个 job 名称齐全、都是成功，各 job 的必需步骤（§10.1）各出现一次且成功，全部在同一次 attempt 里。不通过报 `Latest candidate verification is missing, incomplete or unsuccessful`、`Missing or unsuccessful candidate job` 或 `Required step did not pass: …`。
4. **下载并校验归档**：下载那次运行的 `candidate-<run_attempt>` 产物到临时目录，校验 `candidate.tgz` 的 `package.json` 身份、归档 SHA-256，并按证据里的 `sha256` 用 `git show <证据提交>:docs/acceptance/<候选提交>/…` 逐份重新核对证据。不通过报 `Missing candidate archive`、`Evidence does not match candidate commit, version and archive SHA-256`、`Evidence digest mismatch for …` 等。
5. 通过后，发布 job 用 `npm publish --access public --tag "$DIST_TAG" "$RUNNER_TEMP/accepted/candidate.tgz"` 发布这份已验收归档；stage job 用 `npm stage publish --access public --tag next "$PACKAGE"`（`PACKAGE` 是同一份归档）。**发布的是验收时的同一份字节，不再从 tag 源码重打包。** 只有历史标签 `v0.6.0-next.6` 豁免 `release` 门禁，继续从该 tag 源码暂存。

### 10.6 操作顺序（0.7.0 起）

1. 准备候选提交并推到 `main`（见 §1、§2、§9）。
2. 在 Actions 手动触发 `Candidate`：`commit` = 候选提交，`version` = 候选版本，`evidence_commit` 留空。等六个 job 全绿，记下产生的 `candidate-<run_attempt>` 归档、`candidate.tgz` 的 SHA-256 和该运行的更新时间。
3. 真机验收：按 §10.2 的 13 份记录逐项做并写脱敏数字，保留私密原始日志与截图；把 `W.1.json`…`W.12.json`、`soak.json` 放进 `docs/acceptance/<候选提交>/`，在本地运行 `node scripts/candidate-check.mjs index <候选提交> <candidate.tgz>` 生成 `index.json`；把这 14 个新增文件作为**单独一个只新增它们的提交**推到 `main`，其 SHA 记为证据提交。
4. 再触发一次 `Candidate`（`main` 分支，当前 `main` 最新提交应为证据提交）：填同一 `commit`、`version`，`evidence_commit` = 证据提交。等它成功并核对摘要为 `Evidence verified at …`。
5. 打 tag `v<候选版本>` 指向候选提交并推送（§5 第 3 步之后）；`publish.yml` 先跑 `release` 门禁，通过后发布/暂存那份已验收归档。
6. 核对 npm 的 `dist-tags` 与版本（§5 第 6 步）。任何一步失败按 §5 第 7 步和 §10.8 处理。

### 10.7 常见报错

| 报错关键字 | 含义与处理 |
|---|---|
| `Expected full lowercase commit SHA` / `Candidate package or exact version mismatch` | 提交 SHA 不是完整的 40 位小写十六进制，或包名/版本对不上；核对输入与候选提交的 `package.json` |
| `Invalid index fields` / `Invalid W.* fields` / `Invalid record reference` | 记录、`index.json` 或引用条目的字段多了、少了；按 §10.2 的字段逐项核对 |
| `Use ISO UTC timestamps with milliseconds` | 时间不是带毫秒的 UTC ISO 格式；按真实时间改写 |
| `Dispatch on main at the indicated candidate or evidence commit` | 触发时 `main` 最新提交不是所填 `commit`（第一次）或 `evidence_commit`（第二次）；先把对应提交推上 `main` 再触发 |
| `Latest candidate verification is missing, incomplete or unsuccessful` | 找不到对应的成功候选运行；核对 Actions 里那次 `Candidate` 是否完成、成功、标题与提交对得上 |
| `Missing or unsuccessful candidate job` / `Required step did not pass: …` | 六个 job 有缺失、失败或必需步骤失败；重新跑通候选，不能跳过 |
| `Changes outside the candidate evidence set require a new candidate` | 候选..证据之间夹带了别的改动；重新开候选 |
| `Incomplete evidence commit` | 14 个文件没齐；补齐或重做证据提交 |
| `Save <path> with LF line endings before hashing` | 记录文件是 CRLF；转成 LF 后再生成 `index.json` |
| `Evidence does not match candidate commit, version and archive SHA-256` / `Evidence digest mismatch for …` | 记录里的版本、提交、归档哈希或文件摘要与候选对不上；重新核对，不能改数过关 |
| `Invalid device times for …` | 记录时间不在允许范围内（早于候选准备完成、顺序不对、或晚于当前时间）；重新实测并写真实时间 |
| `Failed <id> observation <key>` | 某次观测没达到下限，或应为 0 的出现次数不为 0；重新验收，不能改数 |
| `Missing eight-hour device samples` / `Require active, ordered device samples at least hourly` / `Incomplete soak or memory growth above 10%` | soak 时长不足 8 小时或采样少于 9 条、采样不是严格递增且每小时至少一条、首尾时间没对上，或末尾内存比开头增长超过 10%；重新跑 soak 并如实记录 |
| `Checkout must match the exact candidate tag` | tag 与 `HEAD` 或版本不一致；核对 tag 是否指向候选提交、版本号是否一致 |
| `Missing candidate archive` | 候选运行没有可下载的 `candidate-<run_attempt>` 产物；检查那次运行的 Save candidate 步骤 |

### 10.8 边界与未完成事项

- **从未在云端运行**：`candidate.yml` 与 `publish.yml` 的新门禁、`scripts/candidate-check.mjs` 的 `checkout`/`pack`/`release` 子命令只在本地测试过。GitHub 的 Actions API 响应、`gh run download`、artifacts 上传下载、`actions: read` 权限、OIDC 与 npm 发布能否按预期工作，都没有实战记录。
- **0.7.0 没有证据，也还没有候选归档**：按本文规则它过不了 `release` 门禁，npm 上 `latest` 仍是 `0.6.0`、`next` 仍是 `0.6.0-next.6`；不要为了让它通过而放宽门禁或改校验脚本。
- **重新安装远端服务只有本地事务测试，没有真机验收**：`lib/remote/upgrade.js` 已定义并挂载 `switchRuntime` 与 `recoverRuntime`。重装先在同一台主机的暂存目录 `.stage-<随机后缀>` 准备并校验便携 Node（按实际 Node 版本、平台与目标 dsh 的 `engines.node`）与 dsh 包，校验失败会在停止服务或改动目录前中止。切换前重新探测该主机全部工作区（有状态未知就在保存记录或改动远端前中止），保存切换记录后停止原先在运行的工作区，把旧运行时目录移为 `.old-<随机后缀>` 保留（不自动删除），换入新目录，重写工作区运行路径与启停配置，再只启动原先在运行的工作区；原先未运行的保持停止。切换、启动或停止失败或取消时只做一次受控回滚；任一步结果无法确认时记录改为 `recovery-required`，保留现场，不自动清理或重放，也不会盲目重连或重启工作区服务，后续安装或重装会被拒绝，直到人工检查远端运行时与工作区配置。已提交（`committed`）记录只留作主机侧审计快照，不阻止之后的普通安装，且不会通过公共设备视图下发。上述路径只在本地假环境的事务测试中验证过，真实 SSH 主机上的重装、断网与 8 小时长跑仍未做。
- **外部待验收（全部未做，不得称已验收或可发布）**：真实 SSH 主机；30 秒断网恢复与 8 小时长跑（8h soak）；跨机延迟（连接/回显/探测）；内存与空闲 CPU≤2%；macOS/Linux/WSL/Docker；真实新旧 DSH 窗口里的界面验收；拆分包独立 profile 激活（B-45/B-49/B-63）；真实 GitHub Actions `Candidate`/`Publish` 工作流与脱敏证据的人工审核；Node 22；真实远端文件系统与真实平台端口转发。13 份记录一份也没有。**现有自动门禁与 soak 采样不校验「空闲 CPU≤2%」**（只查时长、样本数、内存相对增长等），不能把 soak 通过当作该项通过。
- **本地测试不是验收**：2026-12-18 在 Windows、Node 24 上，第三轮（最新一轮）收尾后的最终完整 `node scripts/verify.mjs` 已通过（`verify: all gates passed`）：**3458 tests / 3457 pass / 1 skip / 0 fail**；npm 包 **108 个文件，压缩后 1,128,296 B、解包 3,377,276 B**（上限 1,310,720 / 3,407,872 B，未上调）；`e2e:fake` 15/15 + 3 条文档化跳过（假 SSH/loopback）。有些测试是先实现后补的，不能声称每个子套件都红→绿或每个修复都有独立变异验证。这只是本地自动化，0.7.0 仍不满足发布门禁。
- **0.7.0 本地候选的已知残余（第三轮后）**：① 终端输入：一次 POST 是一次同步写入，但在途 HTTP 仍无法撤回；超过单次上限时分多批顺序发送，任一批失败或超时不重试，界面提示「只发送了一部分」，不保证整段全部到达或原子生效；重连期间不再缓存按键，通道代次变化即停发剩余批次。② 终端持久化只在聚合 Host 生效，依赖远端已有 tmux（不自动安装），远端重启仍会结束会话；拆分包 terminal 不持久、不提供恢复接口；真实 tmux 主机未实测。③ 传输回执只在目标的方向、设备、路径、大小、SHA-256 与设备号/inode 全部吻合时认领，Windows 远端拿不到可靠文件身份时保守降级为普通重试；回执写失败只告警，不回滚已成功的提交；临时名清理只在下次同设备传输时重试，不启动后台扫描，也永不按回执删除目标；未在真实远端 POSIX 文件系统实测。④ 端口转发停止最多等 1000 ms 宽限，仍无法强制收回永不返回的底层调用；此后保持 `stopping` + `stopConfirmed:false`，界面显示「停止尚未确认」，启动/编辑/删除被拒（409），迟到句柄经所有权检查关闭后才确认 `stopped`；真实平台异常与真实 SSH 未实测。⑤ 安装器权限模型：权限模式禁用 `fsync` 时默认在访问文件系统前拒绝；只有显式 `--allow-weak-durability` 才继续并向 stderr 警告一次（掉电耐久保证较弱）；普通模式仍强制 flush；Node 22 权限模型未实测。⑥ 每线路凭据在真实 OS 凭据库上的保存/读取未实测；后端不可用时回退本机 0600 明文文件。⑦ 界面：共享错误码胶囊只展示 Host 已给出的真实 `connErrorCode` / `errorCode`，不新增也不猜码；部分 service `state=error` 仍只有原因文案、没有机器码；未做真实浏览器视觉验收。⑧ 生命周期互斥仍保留第二轮记录的行为变化：两个携带同一重试范围的并发请求，第二个先 202、随后在 job 内以既有「重试范围已失效」失败；busy 失败不再动 retry 状态；relay-only connect 仍按原契约在请求阶段写一次。
