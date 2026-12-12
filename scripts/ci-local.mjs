import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const CI_LOCAL_STEPS = Object.freeze([
  Object.freeze({
    id: "validate-release",
    group: "frontend",
    label: "Validate release versions",
    command: "node",
    args: Object.freeze(["scripts/validate-release.mjs"]),
    ciCommand: "node scripts/validate-release.mjs",
  }),
  Object.freeze({
    id: "typecheck",
    group: "frontend",
    label: "TypeScript type check",
    command: "pnpm",
    args: Object.freeze(["typecheck"]),
    ciCommand: "pnpm typecheck",
  }),
  Object.freeze({
    id: "format",
    group: "frontend",
    label: "Check formatting",
    command: "pnpm",
    args: Object.freeze(["format:check"]),
    ciCommand: "pnpm format:check",
  }),
  Object.freeze({
    id: "unit-tests",
    group: "frontend",
    label: "Unit tests",
    command: "pnpm",
    args: Object.freeze(["test:unit"]),
    ciCommand: "pnpm test:unit",
  }),
  Object.freeze({
    id: "build-renderer",
    group: "frontend",
    label: "Build frontend",
    command: "pnpm",
    args: Object.freeze(["build:renderer"]),
    ciCommand: "pnpm build:renderer",
  }),
  Object.freeze({
    id: "rust-fmt",
    group: "rust",
    label: "Check Rust formatting",
    command: "cargo",
    args: Object.freeze([
      "fmt",
      "--check",
      "--manifest-path",
      "src-tauri/Cargo.toml",
    ]),
    ciCommand: "cargo fmt --check --manifest-path src-tauri/Cargo.toml",
  }),
  Object.freeze({
    id: "rust-clippy",
    group: "rust",
    label: "Clippy",
    command: "cargo",
    args: Object.freeze([
      "clippy",
      "--locked",
      "--jobs",
      "1",
      "--target",
      "x86_64-pc-windows-msvc",
      "--manifest-path",
      "src-tauri/Cargo.toml",
      "--",
      "-D",
      "warnings",
    ]),
    ciCommand:
      "cargo clippy --locked --target x86_64-pc-windows-msvc --manifest-path src-tauri/Cargo.toml -- -D warnings",
  }),
  Object.freeze({
    id: "rust-test",
    group: "rust",
    label: "Backend tests",
    command: "cargo",
    args: Object.freeze([
      "test",
      "--locked",
      "--jobs",
      "1",
      "--no-fail-fast",
      "--target",
      "x86_64-pc-windows-msvc",
      "--manifest-path",
      "src-tauri/Cargo.toml",
    ]),
    ciCommand:
      "cargo test --locked --target x86_64-pc-windows-msvc --manifest-path src-tauri/Cargo.toml",
  }),
]);

export function parseCliArgs(argv) {
  let scope = "all";
  let failFast = false;
  let listOnly = false;

  for (const arg of argv) {
    if (arg === "--frontend-only") {
      if (scope === "rust") {
        throw new Error("--frontend-only 与 --rust-only 不能同时使用");
      }
      scope = "frontend";
    } else if (arg === "--rust-only") {
      if (scope === "frontend") {
        throw new Error("--frontend-only 与 --rust-only 不能同时使用");
      }
      scope = "rust";
    } else if (arg === "--fail-fast") {
      failFast = true;
    } else if (arg === "--list") {
      listOnly = true;
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }

  return { scope, failFast, listOnly };
}

export function selectSteps(scope) {
  if (scope === "all") return [...CI_LOCAL_STEPS];
  return CI_LOCAL_STEPS.filter((step) => step.group === scope);
}

function defaultRunStep(step, cwd) {
  const executable = step.command === "node" ? process.execPath : step.command;
  const useShell = process.platform === "win32" && step.command === "pnpm";
  const result = spawnSync(executable, [...step.args], {
    cwd,
    stdio: "inherit",
    windowsHide: true,
    shell: useShell,
  });
  if (result.error) {
    return { status: 1, error: result.error.message };
  }
  return { status: result.status ?? 1, error: null };
}

export function runCiLocal(options = {}) {
  const {
    scope = "all",
    failFast = false,
    cwd = PROJECT_ROOT,
    runStep = defaultRunStep,
    ensureDist = (root) =>
      mkdirSync(path.join(root, "dist"), { recursive: true }),
    log = console.log,
  } = options;

  const steps = selectSteps(scope);
  if (steps.some((step) => step.group === "rust")) {
    ensureDist(cwd);
  }

  const results = [];
  for (const step of steps) {
    const display = `${step.command} ${step.args.join(" ")}`;
    log(`\n==> [${step.group}] ${step.label}: ${display}`);
    const started = Date.now();
    const outcome = runStep(step, cwd);
    const durationSec = ((Date.now() - started) / 1000).toFixed(1);
    const passed = outcome.status === 0;
    results.push({
      id: step.id,
      group: step.group,
      label: step.label,
      passed,
      status: outcome.status,
      error: outcome.error ?? null,
      durationSec,
    });
    log(
      passed
        ? `PASS [${step.id}] (${durationSec}s)`
        : `FAIL [${step.id}] exit=${outcome.status} (${durationSec}s)${outcome.error ? ` ${outcome.error}` : ""}`,
    );
    if (!passed && failFast) break;
  }

  const failed = results.filter((item) => !item.passed);
  log("\n=== 本地 CI 校验汇总 ===");
  for (const item of results) {
    log(
      `  ${item.passed ? "PASS" : "FAIL"}  ${item.id.padEnd(18)} ${item.durationSec}s`,
    );
  }
  if (failed.length > 0) {
    log(
      `\n共 ${failed.length} 项失败：${failed.map((item) => item.id).join(", ")}`,
    );
  } else {
    log(`\n全部 ${results.length} 项检查通过。`);
  }

  return { passed: failed.length === 0, results, failed };
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  const steps = selectSteps(parsed.scope);
  if (parsed.listOnly) {
    for (const step of steps) {
      console.log(
        `[${step.group}] ${step.id}: ${step.command} ${step.args.join(" ")}`,
      );
    }
    return;
  }

  const summary = runCiLocal({
    scope: parsed.scope,
    failFast: parsed.failFast,
  });
  if (!summary.passed) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
