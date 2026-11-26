# 发布清单

本插件以 npm 包加 dsh bundle patch 的形式分发。发布前逐项打勾，任何一步失败就停下，不要带着已知红灯发版。发布动作只由 root 执行；子 agent 只准备材料、跑只读门禁。

## 0. 版本与目标

| 版本 | 阶段 | 是否发布 |
|---|---|---|
| `0.5.0-beta.1` | 内部骨架，功能已齐 | 不发布 |
| `0.5.0-beta.2` | 候选：稳定性与验收 | 默认不发布到 npm；是否推 tag 由 root 决定 |
| `0.5.0` | 正式版 | 验收通过后发布 |

- npm 上当前 `latest` 仍是 `0.4.1`（2026-11-26 核对），`0.5.0-beta.1` 没有发布过。
- `.github/workflows/publish.yml` 由**任何** `v*` tag 触发，且执行的是不带 `--tag` 的 `npm publish`。给 `0.5.0-beta.2` 推 `v0.5.0-beta.2` 会把 `latest` 指到 beta 上。默认计划是 beta.2 只打本地 tag 或干脆不打，验收通过后直接发 `0.5.0`；若要把 beta.2 作为预发布上 npm，先由 root 决定并改 workflow（例如 `--tag next` 加版本前缀守卫），不要直接推 tag。
- 版本号只在 `package.json` 改，别的文件不写版本。

## 1. 准备

- 工作树干净：`git status --short` 无输出（`lib/client.js` 允许是 `npm run build:client` 产生的重建提交）。
- `CHANGELOG.md` 顶部是本次要发的版本段，日期、条目齐全，没有「待补」。
- `README.md` 与 `README.en.md` 的版本状态描述与实际一致：beta 阶段不得写成正式版；截图路径都存在。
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

1. 改 `package.json` 的 `version`，单字段改动。
2. `CHANGELOG.md` 补 `## 0.5.0 — <日期>` 段，写明自 beta.2 起的修复；beta.2 段落保留。
3. 提交后打 tag `v0.5.0`，确认 tag 与 `package.json` 一致：

   ```bash
   node -e "const p=require('./package.json');const t=(process.env.TAG||'').replace(/^v/u,'');if(t!==p.version)throw new Error('tag '+t+' != '+p.version);console.log('ok',p.version)"
   ```

4. 推 tag 触发 `publish.yml`：OIDC 可信发布，`permissions.id-token: write`，工作流里再跑一次 `verify`、`pack:check` 和 tag↔版本校验，最后 `npm publish --access public`。
5. OIDC 不可用时按 AGENTS.md §8 回退：`npm stage publish` + 由用户自己在浏览器完成审批。**不执行 `npm logout`、不碰 2FA/TOTP、不索要一次性验证码。**
6. 发布后核对 `npm view @looooong/dsh-ssh dist-tags versions`，确认版本与 `latest` 指向正确。

## 6. 回滚

- 发错或门禁漏项：先 `npm deprecate` 说明问题，再发 patch 版本。**不删已发布的版本**，别人可能已经拉过。
- 代码回滚用 `git revert` 或回退到上一个 tag 重新发版；本仓库 `main` 保持 0.4.1 可回退。
- 远端运行时不用跟着回滚：设备页「重新安装远端服务」按桌面端版本重装，工作区与任务保留。
- 已推的 tag 不回滚删除再重推；同一版本重跑 `publish.yml` 只会失败在重复版本上，属预期。

## 7. 安全与隐私

- 仓库、tag、发布说明、聊天记录里都不出现真实密码、token、私钥、验证码、真实主机名与账号。
- 凭据存储描述与实际一致：系统凭据库优先（Windows 凭据管理器 / macOS 钥匙串 / Linux libsecret），没有凭据库时退回 0600 的 `state.json`。
- 发布包内不含 `state.json`、`known_hosts.json`、`analysis/`、`lib/client/`（`verify` 已强制）。
- 用户可见表面不出现 `anchors/`、`ws-`、`nativePath` 或本机绝对路径；`/ssh-remote/health` 同样遵守。
- 已知未决：诊断页展示的远端服务日志可能带远端 dsh 的访问地址与令牌，也可能出现 unit 名里的 `ws-<id>`（`analysis/0.5.0-acceptance/real-host-report.md` §6 P2-02）。是否脱敏由 spec owner 裁定；裁定前不要把这些日志整段贴到公开处。

## 8. 发布说明

- GitHub Release 直接使用 `CHANGELOG.md` 对应段落，不另写一套。
- `README.md` / `README.en.md` 在 0.5.0 发布时把 beta 状态段改成正式版，并重拍或替换仍显示旧术语（项目）的截图。
- 发布说明里点明：真机验收覆盖的是 Linux 主机与 WSL；Docker 链路以本机容器验证为准，没有对应环境的用户不要据此推断。