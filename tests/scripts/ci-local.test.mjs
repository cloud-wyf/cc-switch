import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CI_LOCAL_STEPS,
  parseCliArgs,
  runCiLocal,
  selectSteps,
} from "../../scripts/ci-local.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

describe("scripts/ci-local.mjs", () => {
  it("keeps local check commands aligned with .github/workflows/ci.yml", () => {
    const workflow = parse(
      readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8"),
    );
    const jobCommands = {
      frontend: workflow.jobs.frontend.steps.map((step) => step.run ?? ""),
      rust: workflow.jobs.rust.steps.map((step) => step.run ?? ""),
    };

    for (const step of CI_LOCAL_STEPS) {
      expect(jobCommands[step.group]).toContain(step.ciCommand);
    }

    const rustTestStep = CI_LOCAL_STEPS.find((step) => step.id === "rust-test");
    expect(rustTestStep?.args).not.toContain("--test-threads=1");
    expect(rustTestStep?.args).toContain("--locked");
    expect(rustTestStep?.args).toContain("x86_64-pc-windows-msvc");
  });

  it("parses scope and control flags", () => {
    expect(parseCliArgs([])).toEqual({
      scope: "all",
      failFast: false,
      listOnly: false,
    });
    expect(parseCliArgs(["--frontend-only", "--list"])).toEqual({
      scope: "frontend",
      failFast: false,
      listOnly: true,
    });
    expect(parseCliArgs(["--rust-only", "--fail-fast"])).toEqual({
      scope: "rust",
      failFast: true,
      listOnly: false,
    });
    expect(() => parseCliArgs(["--frontend-only", "--rust-only"])).toThrow();
    expect(() => parseCliArgs(["--unknown"])).toThrow();
  });

  it("continues after a failure by default and summarizes all failed steps", () => {
    const executed = [];
    let ensuredDist = false;
    const summary = runCiLocal({
      scope: "all",
      cwd: ROOT,
      ensureDist: () => {
        ensuredDist = true;
      },
      log: () => {},
      runStep: (step) => {
        executed.push(step.id);
        return {
          status: step.id === "format" || step.id === "rust-clippy" ? 1 : 0,
          error: null,
        };
      },
    });

    expect(ensuredDist).toBe(true);
    expect(executed).toEqual(selectSteps("all").map((step) => step.id));
    expect(summary.passed).toBe(false);
    expect(summary.failed.map((item) => item.id)).toEqual([
      "format",
      "rust-clippy",
    ]);
  });

  it("stops on the first failure when failFast is enabled", () => {
    const executed = [];
    const summary = runCiLocal({
      scope: "frontend",
      failFast: true,
      cwd: ROOT,
      ensureDist: () => {},
      log: () => {},
      runStep: (step) => {
        executed.push(step.id);
        return { status: step.id === "typecheck" ? 1 : 0, error: null };
      },
    });

    expect(executed).toEqual(["validate-release", "typecheck"]);
    expect(summary.passed).toBe(false);
  });
});
