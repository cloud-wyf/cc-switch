import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LOCAL_GIT_SYNC_SETTINGS } from "./setup-git-sync.mjs";
import { PERSONAL_PRESET_MODULES } from "./personal-presets-plugin.mjs";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const MERGE_OURS_PATHS = Object.freeze([
  "README.md",
  ".github/CODEOWNERS",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
]);

export const LOCKFILE_PATHS = Object.freeze([
  "pnpm-lock.yaml",
  "src-tauri/Cargo.lock",
]);

export const PROTECTED_PERSONAL_PATTERNS = Object.freeze([
  /^src-tauri\/tauri\.conf\.json$/,
  /^src-tauri\/src\/services\/app_updater\.rs$/,
  /^src-tauri\/src\/database\/schema\.rs$/,
  /^src-tauri\/src\/proxy\/(event_log.*|script_middleware.*|script_runner\.mjs|forwarder\/personal\.rs|upstream_transport.*)$/,
  /^src-tauri\/src\/commands\/tool_lifecycle\.rs$/,
  /^src\/config\/personalProviderPresets\.ts$/,
  /^src\/i18n\/personal\//,
  /^src\/components\/apps\/(personalToolExecution\.ts|ToolNetworkSelect\.tsx|ToolActionProgress\.tsx)$/,
  /^src\/components\/providers\/forms\/ProxyScriptField\.tsx$/,
  /^scripts\/(ci-local|release|verify-release|windows-release|validate-release|generate-updater-manifest|personal-presets-plugin|setup-git-sync|upstream-sync)\.mjs$/,
  /^docs\/personal\//,
  /^docs\/guides\/(local-release|upstream-sync.*)\.md$/,
  /^AGENTS\.md$/,
]);

export const UPSTREAM_PERIPHERAL_PATTERNS = Object.freeze([
  /^assets\/(partners|screenshots|release-notes)\//,
  /^\.github\/(workflows|ISSUE_TEMPLATE|actions)\//,
  /^\.github\/(FUNDING\.yml|labeler\.yml)$/,
  /^(CODE_OF_CONDUCT|SECURITY|SECURITY_UPSTREAM|CONTRIBUTING|SUPPORT|README_[A-Z-]+)\.md$/,
  /^flatpak\//,
]);

export function classifyConflictPath(filePath) {
  const normalized = filePath.replace(/\\/g, "/");
  if (MERGE_OURS_PATHS.includes(normalized)) return "mergeOurs";
  if (LOCKFILE_PATHS.includes(normalized)) return "lockfiles";
  if (PROTECTED_PERSONAL_PATTERNS.some((re) => re.test(normalized))) {
    return "protectedPersonal";
  }
  if (UPSTREAM_PERIPHERAL_PATTERNS.some((re) => re.test(normalized))) {
    return "upstreamPeripheral";
  }
  return "business";
}

export function classifyConflicts(paths) {
  const groups = {
    mergeOurs: [],
    lockfiles: [],
    protectedPersonal: [],
    upstreamPeripheral: [],
    business: [],
  };
  for (const filePath of [...new Set(paths)].sort()) {
    groups[classifyConflictPath(filePath)].push(filePath);
  }
  return groups;
}

export function parseMergeTreeConflicts(stdout) {
  const lines = stdout.split(/\r?\n/);
  const files = [];
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) break;
    files.push(trimmed);
  }
  return [...new Set(files)].sort();
}

export function findUncoveredPresetFiles(paths) {
  const uncovered = [];
  for (const rawPath of paths) {
    const normalized = rawPath.replace(/\\/g, "/");
    if (!/^src\/config\/[^/]+ProviderPresets\.ts$/.test(normalized)) continue;
    const fileName = normalized.slice("src/config/".length);
    if (fileName === "personalProviderPresets.ts") continue;
    if (
      !Object.prototype.hasOwnProperty.call(PERSONAL_PRESET_MODULES, fileName)
    ) {
      uncovered.push(normalized);
    }
  }
  return uncovered.sort();
}

function runGit(args, { allowFailure = false, cwd = PROJECT_ROOT } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    const detail = [result.stderr, result.stdout]
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(`git ${args.join(" ")} 失败：${detail}`);
  }
  return result;
}

function checkLocalGitSettings(cwd = PROJECT_ROOT) {
  const missing = [];
  for (const [key, expected] of LOCAL_GIT_SYNC_SETTINGS) {
    const res = runGit(["config", "--get", key], { allowFailure: true, cwd });
    const actual = res.status === 0 ? res.stdout.trim() : null;
    if (actual !== expected) {
      missing.push({ key, expected, actual });
    }
  }
  return missing;
}

function printGroups(groups) {
  const sections = [
    [
      "mergeOurs",
      "A. 自动保护（.gitattributes merge=ours，合并时自动保留自用版）",
    ],
    [
      "lockfiles",
      "B. 锁文件（不手解：先解 package.json / Cargo.toml，再取上游并重建）",
    ],
    ["protectedPersonal", "C. 受保护自用核心（逐项核对，保留自用语义）"],
    ["upstreamPeripheral", "D. 上游外围文档/资源/工作流（核对是否继续删除）"],
    ["business", "E. 常规业务代码（优先吸收上游修复 + 保留互不冲突自用逻辑）"],
  ];

  const total = Object.values(groups).reduce(
    (sum, list) => sum + list.length,
    0,
  );
  if (total === 0) {
    console.log("\n未检测到冲突文件。");
    return;
  }

  console.log(`\n冲突分诊（共 ${total} 个文件）：`);
  for (const [key, title] of sections) {
    const list = groups[key];
    if (list.length === 0) continue;
    console.log(`\n${title} (${list.length})`);
    for (const file of list) {
      console.log(`  - ${file}`);
    }
  }

  if (groups.lockfiles.length > 0) {
    console.log("\n锁文件推荐处理命令：");
    if (groups.lockfiles.includes("pnpm-lock.yaml")) {
      console.log("  git checkout --theirs -- pnpm-lock.yaml && pnpm install");
    }
    if (groups.lockfiles.includes("src-tauri/Cargo.lock")) {
      console.log(
        "  git checkout --theirs -- src-tauri/Cargo.lock && cargo update --workspace --manifest-path src-tauri/Cargo.toml",
      );
    }
  }
}

export function readGitBlobBytes(targetRef, blobPath, cwd = PROJECT_ROOT) {
  const result = spawnSync("git", ["show", `${targetRef}:${blobPath}`], {
    cwd,
    encoding: null,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [
      result.stderr?.toString("utf8"),
      result.stdout?.toString("utf8"),
    ]
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(`无法读取 ${targetRef}:${blobPath}：${detail}`);
  }
  return result.stdout;
}

export function syncUpstreamReadme({
  targetRef,
  root = PROJECT_ROOT,
  readBlob = readGitBlobBytes,
}) {
  const upstreamBytes = readBlob(targetRef, "README.md", root);
  if (!Buffer.isBuffer(upstreamBytes) || upstreamBytes.length === 0) {
    throw new Error(`${targetRef}:README.md 内容为空`);
  }
  const outputPath = path.join(root, "README_UPSTREAM.md");
  const currentBytes = existsSync(outputPath) ? readFileSync(outputPath) : null;
  const changed = !currentBytes || !currentBytes.equals(upstreamBytes);
  if (changed) {
    writeFileSync(outputPath, upstreamBytes);
  }
  return {
    targetRef,
    outputPath,
    changed,
    bytes: upstreamBytes.length,
    sha256: createHash("sha256").update(upstreamBytes).digest("hex"),
  };
}

function resolveDefaultReadmeTarget(root, mergeInProgress) {
  if (mergeInProgress) return "MERGE_HEAD";
  const versionFile = path.join(root, "src-tauri", "upstream-version.json");
  if (existsSync(versionFile)) {
    const parsed = JSON.parse(readFileSync(versionFile, "utf8"));
    if (parsed?.commit) return parsed.commit;
  }
  return "upstream/main";
}

function main() {
  const args = process.argv.slice(2);
  const onlyConflicts = args.includes("--conflicts");
  const syncReadmeMode = args.includes("--sync-readme");
  const positionalRef = args.find((arg) => !arg.startsWith("-"));
  const targetRef = positionalRef ?? "upstream/main";

  const gitDir = runGit(["rev-parse", "--git-dir"]).stdout.trim();
  const mergeInProgress = existsSync(
    path.resolve(PROJECT_ROOT, gitDir, "MERGE_HEAD"),
  );

  if (syncReadmeMode) {
    const resolvedRef =
      positionalRef ?? resolveDefaultReadmeTarget(PROJECT_ROOT, mergeInProgress);
    const result = syncUpstreamReadme({
      targetRef: resolvedRef,
      root: PROJECT_ROOT,
    });
    console.log(
      result.changed
        ? `已按原始字节同步 README_UPSTREAM.md（来源 ${result.targetRef}，${result.bytes} 字节，SHA-256 ${result.sha256.slice(0, 12)}）。`
        : `README_UPSTREAM.md 已与 ${result.targetRef}:README.md 逐字节一致（${result.bytes} 字节）。`,
    );
    return;
  }

  const missingSettings = checkLocalGitSettings();
  if (missingSettings.length > 0) {
    console.log(
      "本地 Git 合并配置未对齐（可运行 `pnpm git:setup` 一键写入）：",
    );
    for (const item of missingSettings) {
      console.log(
        `  - ${item.key}: 当前 ${item.actual ?? "<未设置>"}，建议 ${item.expected}`,
      );
    }
  } else {
    console.log(
      "本地 Git 合并配置已就绪（rerere / zdiff3 / histogram / ours driver）。",
    );
  }

  if (onlyConflicts || mergeInProgress) {
    const unmerged = runGit(["diff", "--name-only", "--diff-filter=U"])
      .stdout.split(/\r?\n/)
      .filter(Boolean);
    console.log(
      mergeInProgress
        ? "\n模式：当前处于合并进行中，统计未解决冲突文件"
        : "\n模式：检查工作区未解决冲突文件",
    );
    printGroups(classifyConflicts(unmerged));
    if (mergeInProgress) {
      try {
        const upstreamBytes = readGitBlobBytes("MERGE_HEAD", "README.md");
        const localPath = path.join(PROJECT_ROOT, "README_UPSTREAM.md");
        const localBytes = existsSync(localPath) ? readFileSync(localPath) : null;
        if (!localBytes || !localBytes.equals(upstreamBytes)) {
          console.log(
            "\n[提示] README_UPSTREAM.md 与 MERGE_HEAD:README.md 字节不一致，可运行 `pnpm sync:readme` 按原始字节同步（满足 readmeParity.test.ts）。",
          );
        }
      } catch {
        // 忽略无法读取上游 README 的情况，不阻断冲突分诊。
      }
    }
    return;
  }

  const targetRes = runGit(["rev-parse", "--verify", `${targetRef}^{commit}`], {
    allowFailure: true,
  });
  if (targetRes.status !== 0) {
    console.error(
      `找不到目标提交或引用 "${targetRef}"。请先执行 git fetch --no-tags upstream refs/heads/main:refs/remotes/upstream/main 或传入具体 SHA。`,
    );
    process.exitCode = 1;
    return;
  }

  const headSha = runGit(["rev-parse", "HEAD"]).stdout.trim();
  const targetSha = targetRes.stdout.trim();
  const baseSha = runGit(["merge-base", headSha, targetSha]).stdout.trim();
  const counts = runGit([
    "rev-list",
    "--left-right",
    "--count",
    `${headSha}...${targetSha}`,
  ])
    .stdout.trim()
    .split(/\s+/);

  console.log(`\n同步预检（纯只读，不修改工作区）：`);
  console.log(`  当前 HEAD : ${headSha.slice(0, 10)}`);
  console.log(`  同步目标  : ${targetRef} (${targetSha.slice(0, 10)})`);
  console.log(`  共同基线  : ${baseSha.slice(0, 10)}`);
  console.log(
    `  分叉提交  : 自用领先 ${counts[0]} 个提交，上游新增 ${counts[1]} 个提交`,
  );

  if (baseSha === targetSha) {
    console.log("\n目标提交已经是当前分支祖先，无需合并。");
    return;
  }

  const upstreamAdded = runGit([
    "diff",
    "--name-only",
    "--diff-filter=A",
    `${baseSha}..${targetSha}`,
  ])
    .stdout.split(/\r?\n/)
    .filter(Boolean);
  const uncoveredPresets = findUncoveredPresetFiles(upstreamAdded);
  if (uncoveredPresets.length > 0) {
    console.log(
      "\n[警告] 上游新增了尚未纳入个人预设拦截表的文件，合并后必须登记到 personalProviderPresets.ts 和 scripts/personal-presets-plugin.mjs：",
    );
    for (const file of uncoveredPresets) {
      console.log(`  - ${file}`);
    }
  }

  const mergeTree = runGit(
    ["merge-tree", "--write-tree", "--name-only", headSha, targetSha],
    { allowFailure: true },
  );
  const predictedConflicts =
    mergeTree.status === 0 ? [] : parseMergeTreeConflicts(mergeTree.stdout);
  printGroups(classifyConflicts(predictedConflicts));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
