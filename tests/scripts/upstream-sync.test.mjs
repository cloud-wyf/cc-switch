import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  matchPresetModule,
  personalPresetsPlugin,
  shouldInterceptImporter,
} from "../../scripts/personal-presets-plugin.mjs";
import {
  classifyConflictPath,
  classifyConflicts,
  findUncoveredPresetFiles,
  parseMergeTreeConflicts,
  syncUpstreamReadme,
} from "../../scripts/upstream-sync.mjs";

const ROOT = path.resolve("/repo");
const tempDirs = new Set();

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

describe("personalPresetsPlugin", () => {
  it("仅拦截 src/components 下的非白名单导入方", () => {
    expect(
      shouldInterceptImporter(
        ROOT,
        path.join(ROOT, "src/components/providers/forms/KimiProviderForm.tsx"),
      ),
    ).toBe(true);
    expect(
      shouldInterceptImporter(
        ROOT,
        path.join(ROOT, "src/components/providers/forms/ClaudeFormFields.tsx"),
      ),
    ).toBe(false);
    expect(
      shouldInterceptImporter(
        ROOT,
        path.join(ROOT, "src/config/personalProviderPresets.ts"),
      ),
    ).toBe(false);
    expect(
      shouldInterceptImporter(
        ROOT,
        path.join(ROOT, "tests/config/claudePresetKeyFields.test.ts"),
      ),
    ).toBe(false);
    expect(
      shouldInterceptImporter(
        ROOT,
        "\0personal-presets:kimiProviderPresets.ts",
      ),
    ).toBe(false);
  });

  it("精确匹配 src/config 下的预设模块并生成虚拟包装导出", () => {
    expect(
      matchPresetModule(
        ROOT,
        path.join(ROOT, "src/config/claudeProviderPresets.ts"),
      ),
    ).toEqual({
      fileName: "claudeProviderPresets.ts",
      exportName: "providerPresets",
    });
    expect(
      matchPresetModule(
        ROOT,
        path.join(ROOT, "src/config/personalProviderPresets.ts"),
      ),
    ).toBeNull();

    const plugin = personalPresetsPlugin(ROOT);
    const code = plugin.load("\0personal-presets:kimiProviderPresets.ts");
    expect(code).toContain('export * from "@/config/kimiProviderPresets";');
    expect(code).toContain(
      'export { kimiProviderPresets } from "@/config/personalProviderPresets";',
    );
  });
});

describe("upstream-sync helper", () => {
  it("按规则将冲突文件分类为五组", () => {
    const groups = classifyConflicts([
      "README.md",
      ".github/workflows/ci.yml",
      "pnpm-lock.yaml",
      "src-tauri/Cargo.lock",
      "src-tauri/tauri.conf.json",
      "src-tauri/src/database/schema.rs",
      "assets/partners/logos/demo.png",
      "src/App.tsx",
    ]);

    expect(groups.mergeOurs).toEqual([".github/workflows/ci.yml", "README.md"]);
    expect(groups.lockfiles).toEqual([
      "pnpm-lock.yaml",
      "src-tauri/Cargo.lock",
    ]);
    expect(groups.protectedPersonal).toEqual([
      "src-tauri/src/database/schema.rs",
      "src-tauri/tauri.conf.json",
    ]);
    expect(groups.upstreamPeripheral).toEqual([
      "assets/partners/logos/demo.png",
    ]);
    expect(groups.business).toEqual(["src/App.tsx"]);
    expect(classifyConflictPath("src-tauri\\Cargo.lock")).toBe("lockfiles");
  });

  it("解析 git merge-tree --write-tree --name-only 输出", () => {
    const sample = [
      "abc123def456",
      "package.json",
      "src/App.tsx",
      "package.json",
      "",
      "Auto-merging package.json",
      "CONFLICT (content): Merge conflict in package.json",
    ].join("\n");

    expect(parseMergeTreeConflicts(sample)).toEqual([
      "package.json",
      "src/App.tsx",
    ]);
  });

  it("检测上游新增且未登记拦截的预设文件", () => {
    expect(
      findUncoveredPresetFiles([
        "src/config/kimiProviderPresets.ts",
        "src/config/personalProviderPresets.ts",
        "src/config/newAppProviderPresets.ts",
        "src/config/otherHelper.ts",
      ]),
    ).toEqual(["src/config/newAppProviderPresets.ts"]);
  });

  it("将 ci-local.mjs 和 verify-release.mjs 归类为受保护自用核心", () => {
    expect(classifyConflictPath("scripts/ci-local.mjs")).toBe(
      "protectedPersonal",
    );
    expect(classifyConflictPath("scripts/verify-release.mjs")).toBe(
      "protectedPersonal",
    );
  });

  it("按原始字节同步 README_UPSTREAM.md 且保持幂等", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cc-switch-readme-sync-"));
    tempDirs.add(dir);
    const raw = Buffer.from("# Upstream\r\nLine 2\nLine 3\n", "utf8");
    const readBlob = () => raw;

    const first = syncUpstreamReadme({
      targetRef: "89ba960397",
      root: dir,
      readBlob,
    });
    expect(first.changed).toBe(true);
    expect(first.bytes).toBe(raw.length);
    expect(readFileSync(path.join(dir, "README_UPSTREAM.md"))).toEqual(raw);

    const second = syncUpstreamReadme({
      targetRef: "89ba960397",
      root: dir,
      readBlob,
    });
    expect(second.changed).toBe(false);
    expect(second.sha256).toBe(first.sha256);
  });
});
