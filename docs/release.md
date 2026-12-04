# 发布清单

本插件以 npm 包加 dsh bundle patch 的形式分发。发布前逐项打勾，任何一步失败就停下，不要带着已知红灯发版。发布动作只由 root 执行；子 agent 只准备材料、跑只读门禁。

## 0. 版本与目标

| 版本 | 阶段 | 发布目标 |
|---|---|---|
| `0.4.1` | 已发布 | `latest`（2026-11-30 核对，仍是默认安装通道） |
| `0.6.0-next.0` | 未发布 | tag `v0.6.0-next.0` 已推，`publish.yml` 在 `npm ci` 因 EALLOWREMOTE 失败；不改写已推 tag |
| `0.6.0-next.1` | 未发布 | tag `v0.6.0-next.1` 已推；Ubuntu / Node 24 的 `npm run verify` 在四个 `-R` 转发测试超时，未执行发布；根因及修复记录见 CHANGELOG next.2 |
| `0.6.0-next.2` | 未发布，CI 失败 | tag 已推；`publish.yml` 两次都在 `npm run verify` 的 `npm pack --dry-run --json` 解析处失败；发布步骤未执行，`latest` 仍为 0.4.1 |
| `0.6.0-next.3` | 未发布，npm registry 拒绝 | tag 已推；GitHub publish workflow 从 `npm ci` 到 dist-tag 推导的门禁均通过；`npm publish` 收到 E404 `Not found or you do not have permission to access it`，next.3 未发布，npm dist-tags 仍仅 `latest: 0.4.1` |
| `0.6.0-next.4` | 候选版本，未发布 | 本地材料已准备；含侧栏远程设备图标修复；`latest` 仍为 0.4.1；真机验收未完成 |
| `0.6.0` | 正式版 | 验收通过后发 `latest` |

- `0.5.0-beta.1` / `0.5.0-beta.2` 从未发布到 npm，也不会再发布；0.5.x 的工作并入 `0.6.0` 之前的历史段。npm 上现有版本只有 `0.0.0-stage`、`0.4.0`、`0.4.1`。
- **next.3 当前结果**：tag 已推。GitHub publish workflow 的 `npm ci`、`npm run verify`、tag/version 校验、`pack:check` 与 dist-tag 推导均通过；最终 `npm publish` 被 npm registry 拒绝，错误为 E404 `Not found or you do not have permission to access it`。这只能确认 registry denial，不能单凭该响应断定具体配置原因。核对结果：`npm view` 只列 `0.0.0-stage`、`0.4.0`、`0.4.1`，dist-tags 仅 `latest: 0.4.1`；`npm owner ls @looooong/dsh-ssh` 报维护者 `looooong`；本环境 `npm whoami` 为 E401，没有已认证 npm 账号。next.3 未发布、`latest` 未改变。代码与测试修复已完成，另一个使用 `npm@latest` 的 Ubuntu / Node 24 诊断运行 verify 通过。Trusted Publishing、账号或权限配置仍需核查，也可走 staged publishing 并由用户在浏览器审批；**以上是 next.3 发布失败时的状态记录**，后续 next.4 候选见下方发布状态。
- **发布 verify 的 npm 输出格式必须兼容**：`publish.yml` 安装 `npm@latest`（next.2 失败时为 npm 12），而 `npm pack --dry-run --json` 在 npm 12 返回包名键控对象；npm ≤11 返回数组。next.2 的 workflow 两次均在该解析步骤失败、没有执行 publish，npm `latest` 仍为 0.4.1；这是 verify 输出解析兼容问题，不是 next.1 的 `-R` 转发故障。next.3 已包含对两种形状的兼容修复；本地 verify / pack:check 以及使用 `npm@latest` 的 Ubuntu / Node 24 诊断 verify 均通过。发布 workflow 的所有发布前门禁也通过，但 npm registry 在最后的 publish 步骤返回 E404；不得把该结果写成成功发布，具体拒绝配置原因尚未确定。
- **锁文件必须指向 `registry.npmjs.org`**：`v0.6.0-next.0` 的 `npm ci` 就是因为 8 条 `resolved` 写着 `registry.npmmirror.com` 被托管运行器以 EALLOWREMOTE 拒绝。发布前 grep 一次 `package-lock.json`：`npmmirror` 出现次数必须是 0。本机 `.npmrc` 若把 registry 指向镜像，重跑 `npm install` 会把主机名改回去——要装依赖就临时用 `--registry=https://registry.npmjs.org`，或装完重新检查并只改 hostname。
- `.github/workflows/publish.yml` 由**任何** `v*` tag 触发，dist-tag 由版本自动推导（见 §5）：版本里带 `-` 预发布段的走它自己的频道（`0.6.0-next.0` → `next`），只有纯 `X.Y.Z` 才写 `latest`。所以推预发布 tag **不会**把 `latest` 指到预发布上；万一首个预发布标识拿不到可用频道（纯数字，或字面就是 `latest`），回退到 `next` 而不是 `latest`。
- 版本号只在 `package.json` 改，别的文件不写版本。`package-lock.json` 顶层的 `version` 由 npm 自己维护，包版本变了它可能滞后；实测（2026-11-30，临时目录里用当前 `package.json` + 旧锁文件跑 `npm ci --dry-run`）`npm ci` 不校验这个字段，退出码 0。要让锁文件跟上就跑一次 `npm install`，不为版本号单独手改它。

## 1. 准备

- 工作树干净：`git status --short` 无输出（`lib/client.js` 允许是 `npm run build:client` 产生的重建提交）。
- `CHANGELOG.md` 顶部是本次要发的版本段，日期、条目齐全，没有「待补」。
- `README.md` 与 `README.en.md` 的版本状态描述与实际一致：**发布成功前不许写成「已发布」**，预发布要写明走 `next` 频道、`latest` 仍是 0.4.1；截图路径都存在。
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

`verify` 依次完成：模块语法校验、全部单测、`docs/errors.md` 与错误码表比对、样式类覆盖、`lib/client.js` 重建后逐字节比对、`npm pack --dry-run` 内容审计（拒绝 `analysis/`、`state.json`、`known_hosts.json`、`lib/client/`）。CI（`.github/workflows/ci.yml`）跑同一条命令，平台矩阵以该文件为准。

把 `verify` 打印的测试数与 bundle 字节数记到发布记录里；bundle 硬上限 1,258,291 B，超了先做无损压缩，不要删功能或手改产物。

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

## 5. 标记与发布（仅 root）

1. 改 `package.json` 的 `version`，单字段改动。预发布用 `X.Y.Z-<channel>.N`（例如 `0.6.0-next.3`），正式版用纯 `X.Y.Z`。
2. `CHANGELOG.md` 补对应版本段与日期，写清本版修了什么、验证到哪、哪里还没验；上一版的段落保留。
3. 提交后打 tag `v<版本>`，确认 tag 与 `package.json` 一致：

   ```bash
   node -e "const p=require('./package.json');const t=(process.env.TAG||'').replace(/^v/u,'');if(t!==p.version)throw new Error('tag '+t+' != '+p.version);console.log('ok',p.version)"
   ```

4. 推 tag 触发 `publish.yml`：OIDC 可信发布（`permissions.id-token: write`），工作流里依次跑 `verify`、tag↔版本校验、`pack:check`，然后由 “dist-tag follows the version” 步骤推出 `DIST_TAG`，最后 `npm publish --access public --tag "$DIST_TAG"`。
   - 触发条件是仓库里注册给 npm 的 **Trusted Publishing** 连接：Publisher `GitHub Actions`、user `longguanhong0755`、repo `dsh-ssh`、workflow `publish.yml`。这个连接若没注册，workflow 会在 publish 步骤失败，本机也没有 npm token 可替代（2026-11-30 核对：`npm whoami` 返回 401），只能走第 5 步。
   - **tag 必须打在默认分支（`main`）上。** npm 的 Trusted Publishing 只接受与默认分支相关的 ref。打在功能分支 tag 上时，OIDC 端点存在、token 交换却被拒，`npm publish` 报 `E404 ... could not be found or you do not have permission`（`v0.6.0-next.3/.4/.5` 都是这样失败的，而打在 `main` 上的 `v0.4.1` 成功）。发版前先确认 `main` 已包含要发布的提交：`git rev-list --left-right --count origin/main...<branch>` 左侧必须是 0。
   - **别给 `actions/setup-node` 设 `registry-url`。** 它会往 runner 的 `.npmrc` 写占位 `_authToken` 和 `always-auth=true`；npm 一旦认为已配凭据就不再尝试 OIDC 交换，同样得到 `E404`。日志里出现 `npm warn Unknown user config "always-auth"` 就是这条 .npmrc 的指纹。
   - 一次失败可能同时叠加上面两条；排查顺序：先看 tag 是否在 `main` 上，再看工作流有没有 `registry-url`。
   - 仓库里只应有一个工作流执行 `npm publish`。新增第二个发布入口（哪怕只是 `workflow_dispatch`）都会和 npm 上登记的 trusted-publisher 条目错配。
   - dist-tag 规则：版本带 `-` 时取首个预发布标识的前导字母（`next`、`rc`、`beta`）；纯数字标识或字面 `latest` 回退 `next`；不带 `-` 才是 `latest`。改这段逻辑就同步改 `test/0.5.0-release-ci.test.mjs` 覆盖的契约和本地演练用例。
5. OIDC 不可用时按 AGENTS.md §8 回退：`npm stage publish` + 由用户自己在浏览器完成审批；预发布同样要带 `--tag next`。**不执行 `npm logout`、不碰 2FA/TOTP、不索要一次性验证码。**
6. 发布后核对 `npm view @looooong/dsh-ssh dist-tags versions`：预发布只应新增对应频道（如 `next`），`latest` 指向不变；正式版才应改 `latest`。
7. 任何一步失败就停：保留现场、先看是哪一步红（门禁 / tag 校验 / 打包审计 / OIDC 认证 / 版本已存在）。修法分两种，别搞混：
   - 失败只是瞬时的（网络、托管服务、OIDC 抖动），**代码和锁文件都不用改** → 从 Actions 页重跑同一个 tag 的 workflow 一次。
   - 失败需要改代码、锁文件或文档 → 那个 tag 指向的提交本身就是坏的，重跑没用（`v0.6.0-next.0` 的 registry 主机名与 `v0.6.0-next.2` 的 npm 12 pack JSON 解析都属于此类）。**不改写、不删除已推 tag**，改版本号发下一个预发布（修复 next.2 后用 `next.3`；若 next.3 打 tag 后仍需代码修复，则继续用 `next.4`）并推新 tag；npm 上同一个版本不能被覆盖，所以也不能复用版本号。
   - 两种情况都不为了让它过而放宽门禁；已经发出去的版本只按 §6 处理。

## 6. 回滚

- 发错或门禁漏项：先 `npm deprecate` 说明问题，再发 patch 版本。**不删已发布的版本**，别人可能已经拉过。
- 代码回滚用 `git revert` 或回退到上一个 tag 重新发版；本仓库 `main` 保持 0.4.1 可回退。
- 远端运行时不用跟着回滚：设备页「重新安装远端服务」按桌面端版本重装，工作区与任务保留。
- 已推的 tag 不回滚删除再重推；同一版本重跑 `publish.yml` 只会失败在重复版本上，属预期。
- 预发布发错频道（例如把 `next` 指到了不想要的构建）：先发新的预发布版本号覆盖该频道，不要删版本；必要时 `npm dist-tag add @looooong/dsh-ssh@0.4.1 latest` 把 `latest` 拉回经过验收的版本。

## 7. 安全与隐私

- 仓库、tag、发布说明、聊天记录里都不出现真实密码、token、私钥、验证码、真实主机名与账号。
- 凭据存储描述与实际一致：系统凭据库优先（Windows 凭据管理器 / macOS 钥匙串 / Linux libsecret），没有凭据库时退回 0600 的 `state.json`。
- 发布包内不含 `state.json`、`known_hosts.json`、`analysis/`、`lib/client/`（`verify` 已强制）。
- 用户可见表面不出现 `anchors/`、`ws-`、`nativePath` 或本机绝对路径；`/ssh-remote/health` 同样遵守。
- 已知未决：诊断页展示的远端服务日志可能带远端 dsh 的访问地址与令牌，也可能出现 unit 名里的 `ws-<id>`（`analysis/0.5.0-acceptance/real-host-report.md` §6 P2-02）。是否脱敏由 spec owner 裁定；裁定前不要把这些日志整段贴到公开处。

## 8. 发布说明

- GitHub Release 直接使用 `CHANGELOG.md` 对应段落，不另写一套。
- `README.md` / `README.en.md` 在 0.6.0 正式发布时把预发布状态段改成正式版，并重拍或替换仍显示旧术语（项目）的截图。**当前候选为 0.6.0-next.4，尚未发布**：侧栏 SSH/WSL/Docker 远程工作区图标分别为云朵/显示器/盒子，本地文件夹图标保持不变；回归测试覆盖本地隔离与清理。门禁快照为 verify 1684 pass / 0 fail / 1 skip，bundle 1,121,193 B（上限 1,258,291 B）。npm `latest` 仍为 0.4.1；next.3 从未发布。真机断网恢复与长跑验收仍未完成。next.0–next.3 的历史发布状态见上方版本表及记录，不得写成已发布。
- 发布说明里点明：真机验收覆盖的是 Linux 主机与 WSL；Docker 链路以本机容器验证为准，没有对应环境的用户不要据此推断。
