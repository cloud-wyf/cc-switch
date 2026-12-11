import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(
    path.resolve(__dirname, "../../.github/workflows/release.yml"),
    "utf8",
  ),
);
const steps = workflow.jobs["windows-x64"].steps;

describe("Windows installer build mode", () => {
  it("keeps tag releases as the default and disables publishing for build-only runs", () => {
    expect(workflow.on.push.tags).toEqual(["v*"]);
    expect(workflow.on.workflow_dispatch.inputs.build_only).toMatchObject({
      type: "boolean",
      default: false,
    });
    const publish = steps.find(
      (step: { name: string }) =>
        step.name === "Build, verify signatures, and publish",
    );
    expect(publish.if).toBe("${{ !inputs.build_only }}");
    expect(publish.run).toContain("pnpm release:local");
  });

  it("builds signed installers from the selected source and requires uploaded artifacts", () => {
    const checkout = steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toContain("inputs.source_ref || github.sha");
    const build = steps.find(
      (step: { name: string }) =>
        step.name === "Build and verify Windows installers",
    );
    expect(build.if).toBe("${{ inputs.build_only }}");
    expect(build.run).toBe("pnpm exec node scripts/build-windows.mjs");
    expect(build.env.TAURI_SIGNING_PRIVATE_KEY).toBe(
      "${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}",
    );
    const upload = steps.find(
      (step: { name: string }) =>
        step.name === "Save signed Windows installers",
    );
    expect(upload.if).toBe("${{ inputs.build_only }}");
    expect(upload.with.path).toBe("release/*/build-only/*");
    expect(upload.with["if-no-files-found"]).toBe("error");
  });
});
