# 自动发布清单（下次发版照着做）

面向「下一次发版」（0.7.0 起）的可执行清单。背景、字段与每道门禁的规则见 [`docs/release.md`](release.md)（主要看 §5 与 §10）；本文件只讲怎么把一次发版跑完。

> **先说清楚现状**：下面的「候选验证 → 真机验收 → 发布同一归档」流程只写进了仓库代码并通过本地测试，**从来没有在 GitHub Actions 上运行过**；`0.7.0` 没有候选归档、没有证据，也没打 tag。npm 上 `latest` 仍是 `0.6.0`（2026-12-12）、`next` 仍是 `0.6.0-next.6`。第二轮（限制清零）的修复已并入工作树，最终完整 `verify` 已通过（`verify: all gates passed`）：3336 tests / 3335 pass / 1 skip / 0 fail（含测试测量修正）；npm 包 104 个文件，解包 3,396,869 B（上限 3,407,872 B），压缩后约 1.226 MB。这只是本地自动化，不是真机或云端验收。文末「0.6.0 那次的实际证据」是旧流程的历史记录，不是这套新流程的实战证明。

## 一句话原理

**推 tag 前先做候选验证：**先把候选提交推到 `main` → 手动触发 `Candidate` 工作流，在云端跑完整验证并产出测试用归档 `candidate.tgz` → 真机按 13 项验收后，把只含脱敏数字的 14 个文件作为后续提交推到 `main` → 再触发一次 `Candidate` 核对证据并沿用同一归档字节 → 打 `vX.Y.Z` tag → `publish.yml` 先跑 `release` 门禁，核对 tag、证据、成功的候选运行和归档，**发布或暂存的就是那份已验收的归档，不再现场重打包**。不需要本机 npm 密码，本机 `npm whoami` 返回 E401，本机不能直接 `npm publish`。

## `dist-tag` 怎么定

`publish.yml` 的 `dist-tag follows the version` 步骤按 `package.json` 版本号推导，不写死频道：

| 版本形状 | 落到哪个 `dist-tag` |
| --- | --- |
| 纯 `X.Y.Z`（如 `0.6.0`、`0.7.0`） | `latest` |
| 带 `-` 且首个预发布标识是字母（如 `0.7.0-next.0`） | 该字母频道，即 `next` |
| 首段是纯数字（如 `1.2.3-1`）或字面就是 `latest` | 回退 `next`（绝不把预发布塞进 `latest`） |

所以**发正式版只要版本号是纯 `X.Y.Z`**；发预发布写成 `X.Y.Z-next.N` 就只会动 `next`，不会改默认安装通道。预发布 0.7.0 起也受候选门禁约束，只有历史标签 `v0.6.0-next.6` 豁免。

## 完整发版步骤（0.7.0 起）

以下命令都在**仓库根**（`dsh-ssh-remote/`）执行。`X.Y.Z` 换成实际版本号，`<候选提交>`、`<证据提交>` 换完整的 40 位 SHA。命令写成 `gh` 或 Actions 网页二选一均可；这套步骤本身还没在云端跑过。

1. **确认分支与工作树：**

   ```bash
   git branch --show-current      # 应为 main（或当次准备合入 main 的分支）
   git status --short             # 应无输出
   ```

2. **改版本号**：只改 `package.json` 的 `version`，别的文件不写版本。

3. **更新文档**：`CHANGELOG.md` 顶部写对应版本段（改了什么、验到哪、哪里没验，未完成项不能写成已完成）；`README.md` / `README.en.md` 的状态写准确——**发布成功前不许写「已发布」**。

4. **重建产物**（改了客户端源码或版本号进横幅时必须重建，否则 `verify` 的产物新鲜度门禁会红）：

   ```bash
   npm run build:client
   node --check lib/client.js
   node --check lib/client.xterm.js
   ```

5. **本地门禁，必须全绿，并记下当次数字：**

   ```bash
   npm run verify        # 10 道门禁，任何一道红就停
   npm run pack:check    # 包内容/体积审计
   ```

   数字（测试数、pass/skip/fail、tarball 文件数、体积）以当次输出为准；0.6.0 的 3,043 等只是历史，不要抄成 0.7.0 的结果。0.7.0 本地候选在第二轮修复后，最终完整 `verify` 已通过：3336 tests / 3335 pass / 1 skip / 0 fail（含测试测量修正）；npm 包 104 个文件，解包 3,396,869 B（上限 3,407,872 B），压缩后约 1.226 MB；详见 [`docs/release.md`](release.md) §2。

6. **提交并推到 `main`**（提交信息写清版本与要点；本机必须临时覆盖代理端口，见下方「已知限制」）。这个提交的 40 位 SHA 就是**候选提交**：

   ```bash
   git -c "http.https://github.com.proxy=http://127.0.0.1:7897" push origin HEAD:main
   CANDIDATE=$(git rev-parse HEAD)
   ```

7. **触发第一次 `Candidate`（准备归档，`evidence_commit` 留空）**。要在 `main` 上触发，且 `main` 最新提交等于候选提交：

   ```bash
   gh workflow run candidate.yml --ref main -f commit="$CANDIDATE" -f version=X.Y.Z
   gh run list --workflow=candidate.yml --limit 5
   ```

   也可在 Actions 页面选 `Candidate` → Run workflow，分支选 `main`，`commit` 填候选提交、`version` 填版本号、`evidence_commit` 留空。

8. **等六个 job 全绿并取出归档**：`candidate ubuntu-latest node 22/24`、`candidate windows-latest node 22/24`、`candidate macos-latest node 22`、`candidate package` 必须在**同一次 attempt** 全部成功，必需步骤（见 [`docs/release.md`](release.md) §10.1）一个不能红。成功后运行摘要为 `Preparation only. Device acceptance pending. Not releasable.`，并列出 `版本 / 提交 / SHA-256`。下载产物 `candidate-<run_attempt>` 里的 `candidate.tgz` 到本地临时位置（例如 gitignore 的 `analysis/` 下），记下它的 SHA-256 和这次运行的更新时间：

   ```bash
   gh run download <run-id> --name candidate-<attempt> --dir analysis/candidate-<候选提交>/prepare
   node -e "const c=require('node:crypto'),f=require('node:fs');console.log(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex'))" analysis/candidate-<候选提交>/prepare/candidate.tgz
   ```

   这份归档**只供真机测试，不能拿去发布**。任何 job 红就停，按「失败怎么处理」处理。

9. **真机验收并写 13 份记录**：在真机上按 `docs/release.md` §10.2 的 `W.1`–`W.12` 与 8 小时 soak 逐项做。结果写成只含脱敏数字的 JSON（LF 换行），放进 `docs/acceptance/<候选提交>/`：`W.1.json`…`W.12.json`、`soak.json`。字段、时间条件、`metrics` 键与最低次数见 `docs/release.md` §10.2，或 `node scripts/candidate-check.mjs --help`。**原始日志、截图留在私密位置，不进仓库；时间写真实时间，数字写真实观测，不能用脚本合成或补写没测过的项。**

10. **生成 `index.json`**（不要手写）：

    ```bash
    node scripts/candidate-check.mjs index <候选提交> analysis/candidate-<候选提交>/prepare/candidate.tgz
    ```

    成功会打印 `Indexed device observations. GitHub checks and maintainer review pending.`；`index.json` 已存在时命令会失败，不会覆盖。记录是 CRLF 时会提示 `Save <path> with LF line endings before hashing`，转成 LF 后重试。生成的文件也只含版本、提交、归档哈希、文件名与各记录哈希。

11. **单独提交这 14 个新文件并推到 `main`**。这个提交的 SHA 就是**证据提交**；从候选提交到证据提交之间只能新增这 14 个文件，不能夹带任何别的改动，否则要新开候选：

    ```bash
    git status --short                    # 只应看到 docs/acceptance/<候选提交>/ 下的 14 个新文件
    git add docs/acceptance/<候选提交>/
    git diff --cached --name-status       # 应恰好 14 行，全部是 A
    git commit -m "docs: record device acceptance for <候选提交>"
    git -c "http.https://github.com.proxy=http://127.0.0.1:7897" push origin HEAD:main
    EVIDENCE=$(git rev-parse HEAD)
    ```

12. **再触发一次 `Candidate`（核对证据并沿用同一归档）**：`main` 最新提交此时应是证据提交；填同一个 `commit`、`version`，`evidence_commit` 填证据提交：

    ```bash
    gh workflow run candidate.yml --ref main -f commit="$CANDIDATE" -f version=X.Y.Z -f evidence_commit="$EVIDENCE"
    ```

    等它成功，摘要必须是 `Evidence verified at <证据提交>`。红就停：不改数、不删记录、不伪造证据；重新真机测量、重做证据提交，或新开候选（见「失败怎么处理」）。

13. **打 tag 并推送**。tag 必须指向**候选提交**（不是证据提交），名字与 `package.json` 版本一致：

    ```bash
    git tag -a vX.Y.Z "$CANDIDATE" -m "vX.Y.Z"
    git -c "http.https://github.com.proxy=http://127.0.0.1:7897" push origin refs/tags/vX.Y.Z
    ```

    推 tag 即触发 `Publish` 工作流。发布 job 会先跑 `verify`、tag↔版本校验、`pack:check`，再运行 `node scripts/candidate-check.mjs release` 校验标签、HEAD、`origin/main` 上的证据提交、成功的候选运行与归档字节，然后才 `npm publish --access public --tag "$DIST_TAG" "$RUNNER_TEMP/accepted/candidate.tgz"`。

14. **盯结果：**

    ```bash
    gh run list --workflow=publish.yml --limit 5
    ```

    或直接看 Actions 页面的 `Publish` 工作流；也可以查 `actions/workflows/publish.yml/runs`。要看到 job `publish vX.Y.Z` 的 `candidate-check.mjs release`、`dist-tag follows the version` 与 `npm publish … accepted/candidate.tgz` 都 success。

15. **核对 npm：**

    ```bash
    curl -s "https://registry.npmjs.org/@looooong/dsh-ssh" | head -c 2000
    ```

    确认 `dist-tags.latest`（或预发布的 `next`）已指向新版本、`gitHead` 等于候选提交。**registry 响应有缓存**，刚发完可能还是旧快照：加 `?cb=<时间戳>` 或直接查版本端点 `https://registry.npmjs.org/@looooong%2Fdsh-ssh/<version>`；`time` 字段出现新版本的时间戳即代表已写入。

## 失败怎么处理

1. **本地门禁或 `Candidate` 的 job 红 → 停。** 修代码或文档就产生新提交、新候选提交，从第 1 步重走整轮；瞬时的运行器问题，先诊断再重跑同一个候选提交的 `Candidate`。0.6.0 那次就是 tag 打在了 verify 不全绿的提交上、CI 的 Linux 腿抓到脱敏缺口（历史记录，见文末）；不要复用失败候选的 tag。
2. **证据或数值不合规 → 只重新真机测量、重做证据提交。** 例如 `Failed W.* observation …`、`Invalid device times for …`、`Incomplete soak…`、`Save … with LF line endings before hashing`、`Evidence does not match candidate commit, version and archive SHA-256`。不能手改数字、不能删记录凑齐、不能改校验脚本或放宽门禁。如果证据提交夹带了别的改动（`Changes outside the candidate evidence set require a new candidate`），新开候选重走整轮。
3. **`release` 报 `Latest candidate verification is missing, incomplete or unsuccessful` → 检查那次成功的 `Candidate` 运行。** 核对 Actions 里带 `evidence_commit` 的运行是否 `completed/success`、标题与提交是否对得上、六个 job 与必需步骤是否在同一次 attempt 里全部成功；只是瞬时失败可以修好环境后重跑，缺证据或候选变了就回到对应步骤补做，不要反复重推 tag 碰运气。
4. **发布步骤报 E403/E404 → 才考虑回退 `workflow_dispatch` 的 stage 模式**（`npm stage publish` + 用户在自己浏览器里审批）。这是兜底，不是首选；0.7.0 起 stage 同样先跑 `release` 门禁、只用已验收归档（仅历史 `v0.6.0-next.6` 豁免）。
5. **不要反复重试同一个失败。** 先看清是哪一步红（本地门禁 / 候选 job / 证据校验 / `release` 门禁 / 打包审计 / OIDC 认证 / 版本已存在），再决定重跑、重做证据或新开候选。已发布的版本不能覆盖，重跑会因版本已存在失败。

## 纪律

照 AGENTS.md §8 口径：

- 不执行 `npm logout`；
- 不碰 2FA/TOTP；
- 不索要、不记录、不转发一次性验证码；需要人工审批时让用户自己在浏览器完成；
- 本机没有 npm 凭据（`npm whoami` E401）就不要尝试本机 `npm publish`；
- 不为过门禁放宽门禁、不改测试通过；
- 证据只写实测得到的脱敏数字；原始日志与截图保持私密，不进仓库也不进 npm 包；不能用脚本或手工补出没测过的数据；
- 没做过真机、云端或窗口验收的事，不在文档、提交说明或发布说明里写成已完成。

## 已知限制

- **本机 git 必须临时指定代理**：`.gitconfig` 与仓库 `.git/config` 里写的是 `http.https://github.com.proxy=http://127.0.0.1:7900`，该端口没有监听；实际可用代理是 `127.0.0.1:7897`，用 `git -c "http.https://github.com.proxy=http://127.0.0.1:7897" ...` 临时覆盖即可（不改配置文件）。
- **CI 腿的结果以当次运行为准**：0.6.0 时期记录过 Node 22 腿有既有失败（跳板机 / proxy-hop 相关用例），`0b51bcc` 之后可能已修复，不要照抄成当前结论。候选与发布门禁都不跳过任何腿；当次哪条红就先查哪条，**不要**因此临时改工作流的 Node 版本或跳过门禁。
- **新流程从未在云端运行**：`candidate.yml`、`publish.yml` 的新门禁与 `scripts/candidate-check.mjs` 的 `checkout`/`pack`/`release` 只在本地测试过；`0.7.0` 没有候选归档、没有证据，npm 上 `latest` 仍是 `0.6.0`（2026-12-12）、`next` 仍是 `0.6.0-next.6`。现在推 `v0.7.0` 会在 `release` 门禁失败，这是预期结果。第二轮修复后的最终完整 `verify` 已通过（3336 tests / 3335 pass / 1 skip / 0 fail；npm 包 104 个文件，解包 3,396,869 B，压缩后约 1.226 MB），但 0.7.0 仍不满足发布门禁（缺真机证据与云端候选成功记录）。
- **真机断网恢复与 8 小时 soak 仍未执行**，拆分包仍无真实 profile 激活验收（BACKLOG B-45/B-49/B-63）；内存/空闲 CPU≤2%、连接/回显/探测延迟、macOS/Linux/WSL/Docker、真实新旧 DSH 窗口也未验。**现有自动门禁与 soak 采样不校验「空闲 CPU≤2%」**（只查时长、样本数、内存相对增长等），不能把 soak 通过当作该项通过。这些是已知未验证项，不因发版改变。
- **0.7.0 重新安装远端服务尚未真机验收**：暂存校验、按记录切换、一次受控回滚与中断恢复已写入代码并有本地自动化测试，但真实 SSH 主机上的重装、断网与 8 小时长跑仍未做。成功切换后旧运行时目录以 `.old-<随机后缀>` 保留、不自动删除；记录为 `recovery-required` 时不自动清理或重放，需要先人工检查远端运行时与工作区配置。重装前的停止确认、强制切换与生命周期动作的互斥也只在本地自动化验证过。本地测试不等于真机验收。其余已知残余（终端在途 HTTP 与新旧版本偏差、POSIX 提交留下的同 inode `.part` 硬链接与仅进程内有效的摘要证据、转发停止无法收回永不返回的底层调用、Node 权限模型下的弱耐久警告、界面未做真实浏览器视觉验收等）见 [`docs/release.md`](release.md) §10.8 与 CHANGELOG 0.7.0。

## 0.6.0 那次的实际证据（2026-12-12，旧流程的历史记录）

> 下面是 0.6.0 按旧流程（推 tag 后从 tag 源码现场打包）发布的实战结果，**没有候选门禁、没有证据提交、没有归档校验**；只作历史记录保留，不代表 0.7.0 的新流程已经跑通。

- tag `v0.6.0`，提交 `a4e1823`；run [`48929514573`](https://github.com/longguanhong0755/dsh-ssh/actions/runs/48929514573)，job `publish v0.6.0` 全部步骤 success。
- npm 日志关键行：`Publishing to https://registry.npmjs.org/ with tag latest and public access`、`Signed provenance statement with source and build information from GitHub Actions`、`+ @looooong/dsh-ssh@0.6.0`、`total files: 102`。
- `dist-tags`：发布前 `latest: 0.4.1` / `next: 0.6.0-next.6` → 发布后 `latest: 0.6.0` / `next: 0.6.0-next.6`。
- `0.6.0` 版本记录：`gitHead = a4e18231149bf2595a97ab40cb77d88f78a0bf56`、`_npmUser = GitHub Actions`、`time['0.6.0'] = 2026-12-12T04:18:40.299Z`。
- 门禁：`npm run verify` 10 道全绿，**3,043 tests / 3,042 pass / 1 skip / 0 fail**；`npm run pack:check` **102 文件**。
- 第一次尝试 run `48928148721`（tag 指向 `9bd6e6c`）在 `Run npm run verify` 失败，原因是脱敏漏了 `/tmp/...`；修复提交 `91e9755`（`lib/util.js` 的 `redactionPlan()` 把 `os.tmpdir()` 并入本机布局，带独立 `tmp:false` 退出开关，计划缓存签名加 `tmp`；三个拆分包 `vendor/util.js` 由 `node scripts/vendor-packages.mjs` 重新生成；新增 `test/0.6.0-tmpdir-redaction.test.mjs` 7 条）。
