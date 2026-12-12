import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(__dirname, "../..");
const workflow = parse(
  readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"),
);
const frontendJob = workflow.jobs.frontend;
const rustJob = workflow.jobs.rust;
const frontendCommands: string[] = frontendJob.steps.map(
  (step: { run?: string }) => step.run ?? "",
);
const rustCommands: string[] = rustJob.steps.map(
  (step: { run?: string }) => step.run ?? "",
);

describe("personal Windows CI", () => {
  it("runs parallel frontend and rust Windows x64 jobs without upstream matrices or schedules", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["frontend", "rust"]);
    for (const job of [frontendJob, rustJob]) {
      expect(job["runs-on"]).toBe("windows-2022");
      expect(job.strategy?.matrix).toBeUndefined();
      expect(job.needs).toBeUndefined();
    }
    expect(workflow.on.schedule).toBeUndefined();
    expect(workflow.on.push.branches).toContain("main");
    expect(workflow.on.pull_request.branches).toContain("main");
  });

  it("checks versions, frozen dependencies, frontend types, tests and builds", () => {
    for (const command of [
      "pnpm install --frozen-lockfile",
      "node scripts/validate-release.mjs",
      "pnpm typecheck",
      "pnpm format:check",
      "pnpm test:unit",
      "pnpm build:renderer",
    ]) {
      expect(frontendCommands).toContain(command);
    }
  });

  it("checks Rust formatting, keeps cache on failure, and uses locked Windows x64 compilation and tests", () => {
    const rustCache = rustJob.steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("swatinem/rust-cache@"),
    );
    expect(rustCache?.with?.["cache-on-failure"]).toBe(true);
    expect(
      rustCommands.some((command) => command.startsWith("cargo fmt --check")),
    ).toBe(true);
    for (const tool of ["clippy", "test"]) {
      const command = rustCommands.find((command) =>
        command.startsWith(`cargo ${tool} `),
      );
      expect(command).toContain("--locked");
      expect(command).toContain("--target x86_64-pc-windows-msvc");
    }
    expect(
      rustCommands.find((command) => command.startsWith("cargo clippy ")),
    ).toContain("-D warnings");
  });

  it("keeps the compiler pinned to the repository toolchain", () => {
    const channel = readFileSync(
      path.join(root, "rust-toolchain.toml"),
      "utf8",
    ).match(/channel\s*=\s*"([^"]+)"/)?.[1];
    const rust = rustJob.steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("dtolnay/rust-toolchain@"),
    );
    expect(rust.with.toolchain).toBe(channel);
    expect(rust.with.targets).toBe("x86_64-pc-windows-msvc");
  });
});
