import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const LOCAL_GIT_SYNC_SETTINGS = Object.freeze([
  ["rerere.enabled", "true"],
  ["rerere.autoUpdate", "true"],
  ["merge.conflictStyle", "zdiff3"],
  ["diff.algorithm", "histogram"],
  ["merge.ours.driver", "true"],
]);

function runGit(args, cwd = PROJECT_ROOT) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout]
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(`git ${args.join(" ")} 失败：${detail}`);
  }
  return result.stdout.trim();
}

export function applyLocalGitSyncSettings(cwd = PROJECT_ROOT) {
  for (const [key, value] of LOCAL_GIT_SYNC_SETTINGS) {
    runGit(["config", "--local", key, value], cwd);
  }
  return LOCAL_GIT_SYNC_SETTINGS.map(([key]) => [
    key,
    runGit(["config", "--local", "--get", key], cwd),
  ]);
}

function main() {
  const applied = applyLocalGitSyncSettings();
  console.log("已写入本仓库本地 Git 合并配置（仅影响当前仓库）：");
  for (const [key, value] of applied) {
    console.log(`  ${key} = ${value}`);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
