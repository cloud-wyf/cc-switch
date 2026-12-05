import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(__dirname, "../..");
const workflow = parse(
  readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"),
);
const job = workflow.jobs["windows-x64"];
const commands: string[] = job.steps.map(
  (step: { run?: string }) => step.run ?? "",
);

describe("personal Windows CI", () => {
  it("runs Windows x64 without restoring upstream platform matrices or schedules", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["windows-x64"]);
    expect(job["runs-on"]).toBe("windows-2022");
    expect(job.strategy?.matrix).toBeUndefined();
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
      expect(commands).toContain(command);
    }
  });

  it("checks Rust formatting and uses locked Windows x64 compilation and tests", () => {
    expect(
      commands.some((command) => command.startsWith("cargo fmt --check")),
    ).toBe(true);
    for (const tool of ["clippy", "test"]) {
      const command = commands.find((command) =>
        command.startsWith(`cargo ${tool} `),
      );
      expect(command).toContain("--locked");
      expect(command).toContain("--target x86_64-pc-windows-msvc");
    }
    expect(
      commands.find((command) => command.startsWith("cargo clippy ")),
    ).toContain("-D warnings");
  });

  it("keeps the compiler pinned to the repository toolchain", () => {
    const channel = readFileSync(
      path.join(root, "rust-toolchain.toml"),
      "utf8",
    ).match(/channel\s*=\s*"([^"]+)"/)?.[1];
    const rust = job.steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("dtolnay/rust-toolchain@"),
    );
    expect(rust.with.toolchain).toBe(channel);
    expect(rust.with.targets).toBe("x86_64-pc-windows-msvc");
  });
});
