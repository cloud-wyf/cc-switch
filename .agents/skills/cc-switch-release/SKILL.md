---
name: cc-switch-release
description: 将 CC Switch 自用版源码提交到 cloud-wyf/cc-switch，并通过 GitHub Actions Windows x64 编译、签名、发布安装包和核验更新清单。适用于本项目用户要求“发布”“发版”“发布当前修改”或“打包并发布”；仅讨论流程、修改代码或只要求提交源码时不触发完整发版。
---

# CC Switch Windows 发布

只用于 `cloud-wyf/cc-switch`，先验证当前仓库身份。执行前完整阅读 [Windows 发布规范](../../../docs/guides/local-release.md)；该链接相对本技能目录，命令均从项目根目录执行。

## 授权与范围

- 用户的实际发布指令授权完成本次提交、正常推送 `main` 与 Tag、GitHub 构建签名及 Release 发布；先简述本次版本和变更范围，再连续执行，不逐步索取重复确认。
- “总结发布流程”不等于“现在发布”。只要求修改代码、只提交/推送时遵循用户限定。
- 混有无法判断归属的修改、分支或远程不符合约定时，先核对上下文，不能把所有文件盲目纳入提交。

## 执行顺序

1. 检查工作区、合并状态、`origin/main`、已有 Tag/Release 和工具链；保留所有本地修改。
2. 按实际已发布/已占用版本确定新版本，同步四处版本号、四语应用内摘要和中文发布说明。
3. 完成对应范围的验证：优先使用 `pnpm ci:local`（或 `-- --frontend-only` / `-- --rust-only`），确保**全量** `pnpm format:check` 与默认并行 `cargo test` 口径和云端 CI 一致；已有同源码检查结果可复用。
4. 明确暂存本次文件，提交；有 `MERGE_HEAD` 时完成真实合并提交。**先仅推送 `main`**，确保中文发布说明 `release/<Tag>/release-notes.md` 已就绪。
5. 运行 `pnpm release:check --tag <Tag>` 只读预检，再直接运行 `pnpm release --tag <Tag>`：脚本自动等待当前提交的 `ci.yml` 全部通过（CI 若报确定的格式、编译或测试错误，先本地复现修复再推 `main`，禁止盲目 `gh run rerun`），**在推 Tag 之前**创建或更新绑定确切 SHA 与中文说明的 Release 草稿（彻底消除与 `release.yml` 的竞态），随后幂等创建并推送附注 Tag、复用 Tag 触发的云端构建任务并等待发布完成，最后自动执行远程核验。
6. 默认不取消 Tag 推送已启动的云端发布；云端失败保留任务日志和草稿，不自动转本机；打 Tag 后修源码须换新修订号。仅在用户明确要求本机发布时，才先取消同版本活动任务并确认结束，再运行 `pnpm release:local --tag <Tag>`。
7. 若需要单独复验或补验远程版本，直接运行 `pnpm release:verify --tag <Tag>`（内置自动继承 `git` 代理配置、逐文件重试下载 6 个附件、核对 SHA-256 / Ed25519 签名 / `latest.json` / 便携 ZIP 与内嵌前端，并写入 `release/<Tag>/validation/remote-verification.json`）；确认报告通过后给出版本链接。

## 不变量

- 不移动已有 Tag，不覆盖已发布版本；同源码未发布草稿才可重试。发布过程修改了源码，则重新验证并使用未占用的新版本。
- 沿用已有私钥和应用公钥，凭据不输出、不进 Git；不自动安装、启动新版或迁移日常数据库。
- 使用现有 `scripts/release.mjs`、`verify-release.mjs`、`windows-release.mjs` 和 `validate-release.mjs`，不绕过其源码一致性、说明文件与签名检查。
- 只有远程核验完成才报告全部完成；失败时报告已完成阶段、失败原因和恢复方式。
