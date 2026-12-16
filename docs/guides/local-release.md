# CC Switch Windows 发布规范

本规范适用于个人自用仓库 `cloud-wyf/cc-switch`。目标是将本次修改形成可追溯的源码提交，通过 GitHub Actions 标准 Windows x64 Runner 构建签名安装包，发布到同一公开仓库，并验证已安装应用能够获取正确的更新制品。

## 触发与完成标准

用户在本项目说“发布”“发版”“发布当前修改”“打包并发布”，即授权执行以下完整流程：

```text
检查变更 → 确定版本和发布说明 → 本地验证 (pnpm ci:local) → 提交并推送 main
→ pnpm release --tag <Tag>（自动等待 CI 通过 → 推 Tag 前建/更草稿 → 推送 Tag
→ 复用或触发 GitHub 构建与签名 → 发布 Release → 自动执行远程核验）
```

这些指令已包含必要提交、推送、Tag 和 Release 操作的确认，不再逐项询问。发布前简述将发布的变更、版本及仓库即可继续。用户明确限定“只提交”“只打包”“暂不发布”时，按限定执行；仅讨论或编写本规范不启动发布。

**默认使用 GitHub 构建；公开仓库的标准 `windows-2022` Runner 免费。** 云端失败不自动转本机。不自动安装或启动新版，不修改日常配置数据库。发布成功必须同时满足：远程 `main`/Tag 与本次提交一致，Release 非草稿，六个附件完整且已核验。只推代码不等于应用已更新。

## 固定约定

| 项目     | 约定                                                                                      |
| -------- | ----------------------------------------------------------------------------------------- |
| 发布远程 | `origin` → 公开 `cloud-wyf/cc-switch`；HTTPS/SSH 均须核对仓库身份                         |
| 上游     | `farion1231/cc-switch`，仅用于另行授权的源码同步                                          |
| 分支     | 已有 `main`，不为发布创建或自动切换分支                                                   |
| 构建目标 | `x86_64-pc-windows-msvc`，MSI、NSIS EXE、便携 ZIP                                         |
| 工具链   | 以 `.node-version`、`rust-toolchain.toml`、`package.json` 的 `packageManager` 为准        |
| 私钥     | Actions Secret `TAURI_SIGNING_PRIVATE_KEY`；本机备用沿用 `~/.tauri/cc-switch-updater.key` |
| 发布命令 | `pnpm release --tag <本次Tag>`（校验说明、等 CI、先建草稿、推 Tag、等云端发布并自动远程核验） |
| 核验命令 | `pnpm release:verify --tag <本次Tag>`（逐文件重试下载 6 个附件并落盘校验报告）               |
| 本机记录 | Git 忽略的 `release/<Tag>/`，日志和校验记录可放其 `validation/` 子目录                        |

`pnpm release`、`pnpm release:check` 与 `pnpm release:verify` 调用 `gh` 时，若当前终端未显式设置 `HTTP_PROXY`/`HTTPS_PROXY`，会自动继承 `git config` 中的 `http.proxy`/`https.proxy`（不覆盖已有环境变量，也不在 GitHub Actions 环境生效）。

`pnpm release` 与 `pnpm release:github` 均只使用 GitHub。`pnpm release:local` 只用于用户明确指定的本机发布；`--mode auto` 保留为显式可选模式，仅在确认额度阻塞时回退。普通 CI 和发布任务上限均为 120 分钟，CLI 等待上限为 150 分钟（包含排队）；等待超时不启动第二个发布者。

云端使用已有 `TAURI_SIGNING_PRIVATE_KEY`，有密码时配置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；不得更换签名身份。发布工作流显式声明 `contents: write`，在编译前执行版本、类型、格式和发布脚本回归检查。普通 CI 继续执行全量前端、Clippy 和后端测试；发布任务通过不代表独立 CI 也通过。

## 1. 检查源码与远程

在项目根目录检查：

```powershell
git status --short
git branch --show-current
git remote -v
git diff --stat
git diff --cached --stat
git diff --name-only --diff-filter=U
git fetch origin
git rev-list --left-right --count origin/main...HEAD
```

- 阅读本次修改和会话范围；保留原有修改、新文件及删除。不要直接 `git add .`，不要把本机配置、私钥、令牌、验证输出或无关修改带入提交。
- 若当前不是 `main`、`origin` 身份不符、存在未解冲突或远程有本地没有的提交，先处理具体阻塞，不强推、不自动重置或切分支。不要在脏工作区直接 pull。
- 检查是否存在 `MERGE_HEAD`。合并已验证、冲突已解决时，发布提交应保留两个父提交；不要用压平历史的方式假装同步完成。
- `gh` 必须登录有本仓库写权限的账号。使用 `gh api`，不打印访问令牌。签名私钥可用且公钥匹配；不能为解决缺失密钥而另生成一把。
- 先读取目标版本的本地/远程 Tag 和 GitHub Release 状态；404 之外的权限、网络错误不能当作“版本不存在”。

## 2. 确定版本与发布说明

应用版本遵循 SemVer，四段版本号不可用。自用修订使用下一补丁版本的数字预发布号，序号从 1 递增；例如 `4.0.27 < 4.0.28-1 < 4.0.28-2 < 4.0.28`。发布说明记录实际上游基线。基于上游 `4.0.2` 的修订使用 `4.0.3-1`、`4.0.3-2` 等。若当前发布版本为 `4.0.3-1`，有新修改时下一个通常为 `4.0.3-2`；必须检查实际 Tag/Release，不能硬编码或重复占用已有版本。

| 状态                                        | 处理                                              |
| ------------------------------------------- | ------------------------------------------------- |
| 当前源码与已发布 Tag 完全一致、没有新修改   | 核验既有 Release 并返回链接，不制造无意义的新版本 |
| 新修改尚未发布                              | 选择高于已发布版本且未被其他源码占用的版本        |
| 未发布 Tag/草稿与当前干净 HEAD 一致         | 重试同版本，复用草稿                              |
| Tag/草稿已绑定其他提交，或打 Tag 后修了源码 | 选择新的修订号；保留旧 Tag/草稿，不改写它们       |

在提交前统一修改四处应用版本：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.lock` 中 `cc-switch` 包。只因应用版本变化不更新无关依赖或重建整个锁文件。

补齐 `src/whats-new/<版本>.json`，遵循该目录 README 的四语和长度规则。中文 Release 说明写到 `release/<Tag>/release-notes.md`，包括：用户可感知的变化、实际上游基线、保留的自用功能、必要的升级/回退说明、验证结果及尚未验证的范围。提交前完成所有会进入安装包的内容，避免构建后才补摘要而再次编译。

## 3. 按变更范围验证

先运行版本校验：

```powershell
node "scripts/validate-release.mjs"
```

| 变更范围                   | 必要验证                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 前端/UI                    | `pnpm ci:local -- --frontend-only`（含版本校验、类型检查、**全量** `pnpm format:check`、前端单测、前端构建）             |
| 新增/修改应用内摘要        | `pnpm exec vitest run "tests/config/whatsNewEntries.test.ts" "tests/lib/whatsNew.test.ts"`，并确认全量 `pnpm format:check` 通过 |
| 发布脚本、版本/更新链路    | `pnpm exec vitest run "tests/scripts/release.test.mjs" "tests/scripts/verify-release.test.mjs" "tests/scripts/validate-release.test.mjs"`，以及受影响的更新测试 |
| Rust 后端                  | `pnpm ci:local -- --rust-only`（Rust fmt、Windows x64 Clippy、**默认并行**后端测试）                                    |
| 大范围上游合并、跨模块变更 | `pnpm ci:local`（与 `.github/workflows/ci.yml` 1:1 对齐的全量前后端门禁），并记录实际限制                                |
| 纯文档                     | 内容、链接及格式检查；用户仅要求文档提交时不要求应用发版                                                                |

`.mjs` 发布测试由 Vitest 执行，不能用 `node --test`。`pnpm ci:local` 内置先前端后后端的串行调度，避免资源争抢；并保留 `--jobs 1` 限制 Rust 编译内存，**不加 `-- --test-threads=1`**，确保测试并发模型与云端 CI 一致。同一源码已完成的检查可复用，只复跑后续变更影响的部分；但推送前必须确保**全量** `pnpm format:check` 已在最终代码上通过。

如需手工运行后端全量检查，使用与 `pnpm ci:local` 一致的命令：

```powershell
cargo fmt --check --manifest-path "src-tauri/Cargo.toml"
cargo clippy --locked --jobs 1 --target x86_64-pc-windows-msvc --manifest-path "src-tauri/Cargo.toml" -- -D warnings
cargo test --locked --jobs 1 --no-fail-fast --target x86_64-pc-windows-msvc --manifest-path "src-tauri/Cargo.toml"
```

测试使用隔离目录，不使用日常配置。新失败必须调查；不能直接忽略。已确认的既有 Windows 符号链接权限限制（错误 1314）逐项记录为未验证，不自动修改系统权限，不把未跑的云端 CI 写成通过。金标文件的真实输出空白不为消除 `diff --check` 提示而随意改动。

## 4. 提交并推送 `main`

1. 用明确路径暂存本次源码、重命名/删除、版本、摘要及相关文档；核对暂存差异和剩余工作区。发布源码应完整提交，工作区需干净。
2. 提交本次修改。已有 `MERGE_HEAD` 时完成真实合并提交并检查父提交。
3. 从四处一致的应用版本确定 `$releaseTag`，记录 `$releaseHead`，确认中文发布说明已写入 `release/$releaseTag/release-notes.md`。
4. **先只推送 `main`**，不要在 CI 尚未通过、草稿尚未创建前手动提前推送 `v*` Tag，避免 CI 报错白占版本号或与 `release.yml` 发生草稿说明竞态：

```powershell
$releaseTag = "v$((Get-Content -Raw "package.json" | ConvertFrom-Json).version)"
$releaseHead = (git rev-parse HEAD).Trim()
git push origin main
```

- 随后的 `pnpm release --tag "$releaseTag"` 会自动查询并等待 `$releaseHead` 对应的 `ci.yml` 通过。
- 若本次 `CI` 失败且日志显示确定的格式、编译、Clippy 或测试断言报错，**禁止直接 `gh run rerun`**；必须先在本地通过 `pnpm ci:local`（或对应子项）同条件复现并修复，再提交推送 `main` 重新跑通 CI（此时尚未创建 Tag，无需递增修订号）。只有确认是 GitHub Runner 基础设施中断或网络超时等瞬时故障，才允许重跑。
- 仅修改 `paths-ignore` 列表内文档且不会触发 `ci.yml` 时才允许显式传入 `--skip-ci-wait`（常规应用发版含版本文件和摘要，一定会触发 CI）。
- 如需手工核对远程状态，确认远程 `main` 与后续推送的 `refs/tags/$releaseTag` 解引用均等于 `$releaseHead`。只推本仓库和本次 Tag，不使用 `--force`、`--tags`、`reset --hard`。大量文件可使用 Git 的 `--pathspec-from-file`，避免 Windows 参数长度限制。

## 5. 确保同版本只有一个发布者

`release.yml` 会被 `v*` Tag 推送触发。`pnpm release` 在推送 Tag 后会短等 Tag 触发的活动任务出现并直接复用；仅在没有活动任务时才手动触发 `workflow_dispatch`。

```powershell
gh run list --repo cloud-wyf/cc-switch --workflow release.yml --limit 100 --json databaseId,displayTitle,headBranch,headSha,event,status,conclusion,url
```

精确匹配本次 Tag/SHA 的推送任务，或标题对应本 Tag 的手动任务（后者还须核对任务详情，不能仅凭默认分支 SHA 判断）。默认不取消匹配的活动任务。只有用户明确改为本机发布时才取消同版本活动任务，并轮询到 `completed`；不取消其他版本或普通 CI。源码未变的失败云端任务可由 `pnpm release` 重新触发。

若云端抢先发布了相同源码的版本，转入远程核验并说明实际构建来源，不覆盖它。若源码身份不同，保留现场并报告冲突。继续使用本机构建需要新的版本号。

## 6. 预检、无竞态草稿创建与发布

先运行只读云端预检（检查本地干净、`main` 已推送、中文发布说明非空、CI 状态、版本未发布及远程工作流就绪）：

```powershell
pnpm release:check --tag "$releaseTag"
```

预检就绪后执行单命令发布：

```powershell
pnpm release --tag "$releaseTag"
if ($LASTEXITCODE -ne 0) { throw "GitHub 发布或远程核验失败，请检查本次日志与 Actions 任务" }
```

`pnpm release` 按固定顺序幂等执行，彻底消除推 Tag 与建草稿的竞态窗口：

1. 校验工作区干净、`HEAD` 已推送到远程 `main`、`release/$releaseTag/release-notes.md`（或 `--notes-file` 指定文件）存在且非空；
2. 等待 `ci.yml` 对 `$releaseHead` 运行成功（失败立即中止，不建草稿、不推 Tag）；
3. **在推送 Tag 之前**调用 GitHub API 创建或更新绑定 `target_commitish = $releaseHead` 与完整中文说明的 Release 草稿（已有同 SHA 草稿则复用并在正文不同时更新；数字预发布自动标记 `prerelease = true`）；
4. 幂等创建本地附注 Tag 并推送 `refs/tags/$releaseTag`，再核对远程 Tag 指向 `$releaseHead`（拒绝移动已有 Tag）；
5. 复用 Tag 推送触发的 `release.yml` 任务（或按需手动触发）并等待公开 Release 完成；构建发生在 GitHub Runner 上，云端执行 `release:local` 使用该 Runner 自身工具链；
6. 自动调用远程核验（等同 `pnpm release:verify --tag "$releaseTag"`，可用 `--skip-verify` 显式跳过）。

### 明确指定本机发布时

`release:local` 默认读取已有 `~/.tauri/cc-switch-updater.key`。仅用 `pnpm build` 打包而不上传时，需在当前进程显式提供私钥路径及其实际密码；无密码密钥使用空字符串：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = "$env:USERPROFILE/.tauri/cc-switch-updater.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
pnpm build
```

先按第 5 节结束同版本云端任务，运行 `pnpm release:check --mode local --tag "$releaseTag"`，再执行：

```powershell
$previousCargoJobs = $env:CARGO_BUILD_JOBS
try {
    $env:CARGO_BUILD_JOBS = "1"
    pnpm release:local --tag "$releaseTag"
    if ($LASTEXITCODE -ne 0) { throw "本机发布失败，请保留日志并检查失败阶段" }
} finally {
    $env:CARGO_BUILD_JOBS = $previousCargoJobs
}
```

首次构建时，发布脚本会冻结锁文件安装依赖，执行完整 `pnpm build`，生成 MSI/NSIS 及签名，使用应用公钥验签，再生成带 `portable.ini` 的 ZIP。构建成功且源码仍匹配后，将五个制品复制到 `release/<Tag>/build-cache/`，最后原子写入 `build.json`；记录绑定仓库、提交 SHA、Tag、版本、目标架构、公钥和每个制品的大小/SHA-256。记录在后续 GitHub 请求之前保存，上传前查询标签断网也不会丢掉构建结果。

Windows 发布构建保留 `opt-level = "s"`，但单独覆盖 Cargo 的 release 设置为 `codegen-units = 64`、`lto = false`。这样不改变其它平台或普通 Cargo release 的体积优化配置。2026-10-18 本机隔离冷构建的 Cargo 阶段为 4 分 32 秒，前端构建和 MSI/NSIS 封装另需少量时间；此前默认 ThinLTO 的 Rust 阶段历史记录为 16–17 分钟。对照包 MSI/NSIS 分别约大 8–10%（前端工作区也有变化，体积差仅作近似参考）。

同一源码重试 `pnpm release:local --tag "$releaseTag"` 时，先核对该记录、全部制品哈希和安装包签名。匹配则直接复用独立副本，跳过依赖安装、前端/Rust 编译和打包；原来的 `target` 产物被其他构建覆盖不影响缓存。记录缺失、不匹配、文件损坏或验签失败时重新构建。旧版本只有安装包但没有构建记录时，不凭文件名猜测来源或自动复用。

`latest.json` 不进入构建缓存，每次依据当前草稿说明和已验证签名重新生成。已有相同哈希的远程附件继续跳过上传，全部附件齐全后才公开 Release。源码干净、远程 Tag 一致、同版本云端任务已结束等检查在缓存命中时仍然执行。

需要主动更换工具链/构建环境，或明确要求重新打包时，在干净的同版本源码上使用 `pnpm release:local --tag "$releaseTag" --rebuild`。它跳过本机制品复用，但仍不允许覆盖已发布版本。首次切换到 Windows 快速发布配置时 Cargo 会建立对应的构建缓存；后续新版本的编译耗时随硬件、依赖变更而异，同源码重试则复用已验签制品并跳过编译。

构建期间不编辑源码、切换分支或并行启动第二个发布命令。保留日志，避免先手动 `pnpm build` 再运行 `release:local` 造成重复编译。私钥内容不出现在命令、日志和源码中；无需将已有密钥复制进仓库。

## 7. 远程核验与交付

不能只依据发布命令的最后一句成功提示。`pnpm release` 末尾默认会自动执行远程核验；如需独立执行或复验任意已发布版本，运行：

```powershell
pnpm release:verify --tag "$releaseTag"
```

脚本会逐项完成以下核验并将完整结果写入 `release/<Tag>/validation/remote-verification.json`：

1. 通过 `gh api` 确认 `cloud-wyf/cc-switch` 为公开仓库、正确 Tag、`target_commitish` 与远程 Tag 指向提交一致、`draft = false`、预发布标记符合版本规则；核验当前版本时同步检查本地工作区干净、`HEAD` 与远程默认分支一致。
2. 六个附件恰好齐全：`CC.Switch_<版本>_x64_en-US.msi`、其 `.sig`、`CC.Switch_<版本>_x64-setup.exe`、其 `.sig`、`cc-switch-<Tag>-x86_64-pc-windows-msvc-portable.zip`、`latest.json`。
3. 自动继承 `git` 代理配置，在本次新建的独立校验目录逐文件重试下载（单文件最多重试 3 次），不覆盖其他版本的校验资料。核对每个文件的大小、SHA-256 与 GitHub 附件元数据及 `digest` 一致；若存在同提交的本机 `release/<Tag>/build-cache/build.json`，同步比对 5 个构建制品的哈希。
4. 使用 `scripts/windows-release.mjs` 导出的 `verifyUpdaterSignature`，以应用原公钥验证下载后的 MSI、NSIS 及对应签名。使用 `scripts/validate-release.mjs` 的 `validateManifest` 检查下载后的清单：仅有 `windows-x86_64`、`windows-x86_64-msi`、`windows-x86_64-nsis`，URL 指向本仓库本次版本，签名与附件相同，默认入口等于 MSI 入口，`notes` 与 Release 说明一致。
5. 解压便携 ZIP 到独立子目录，确认恰好包含本次非空 `cc-switch.exe` 与 0 字节 `portable.ini`，并扫描 `cc-switch.exe` 确认内嵌 `index.html`、`assets/main-*.js` 前端入口与目标版本标识。本机发布时，上传使用的五个制品以 `release/<Tag>/build-cache/build.json` 及同目录副本为准，更新清单位于 `release/<Tag>/latest.json`。首次构建的 MSI/NSIS 也位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/`，文件名中的空格上传时变为点。复用缓存时不能与已被其他构建覆盖的 `target` 或 `dist` 作比较，应使用匹配的构建记录和副本。

本项目更新器按 SemVer 检测自用预发布版，不依赖 GitHub 的“Latest”标记；不要为了显示 Latest 而将数字预发布版假标为稳定版。公开 Release 可直接下载。新版更新器默认匿名检查，可在「设置 → 关于」配置可选 GitHub API Token；Token 只用于 API 请求，清单与安装包走公开直链，签名验证保持不变。旧安装版需按原认证方式升级一次，或手动下载安装新版；本次设置不会修改已安装旧程序。

最终答复提供：Release 链接和版本、源码提交、Windows 安装形式、远程哈希/签名/清单核验结果、实际验证限制。明确本机是否已安装；本流程默认只发布，不安装。

## 失败处理

| 失败位置         | 恢复方式                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 测试或预检失败   | 修复实际问题并复查；版本/提交尚未固定时继续完善，不绕过检查                                                                                                   |
| 推送被拒绝       | 保留本地提交与 Tag，重新读取远程状态；不强推，不回滚其他人的历史                                                                                              |
| 云端构建失败     | 保留 Actions 日志和同源码草稿，修复后重试 `pnpm release`；若打 Tag 后修改了源码，必须使用新的修订号，不自动转本机                                             |
| 本机构建失败     | 保留日志和缓存；检查工具链/签名配置。若需修改已打 Tag 的源码，换新修订号重新走验证和提交                                                                      |
| 上传或网络中断   | 云端核对任务和草稿后重试 `pnpm release`；本机保留同源码草稿和 `build-cache`，重试 `release:local`；先验签复用本机制品，跳过重复编译，再跳过相同哈希的远程附件 |
| 已发布后校验失败 | 先排除下载错误；不要覆盖已发布附件。确认制品或源码问题后修复并发布新的修订号                                                                                  |
| 认证或密钥不可用 | 在缺少权限/正确密钥的步骤停止，说明缺什么；不输出凭据、不替换签名身份                                                                                         |

瞬时网络问题可在重新核对状态后有限重试；同类失败重复出现时保留现场并报告，不无限重建、反复创建草稿或猜测状态。后续“继续发布”先识别已完成阶段，再按源码和版本身份恢复。
