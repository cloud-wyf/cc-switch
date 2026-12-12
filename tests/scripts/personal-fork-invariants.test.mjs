import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as personalPresets from "@/config/personalProviderPresets";
import { PERSONAL_PRESET_MODULES } from "../../scripts/personal-presets-plugin.mjs";
import { MERGE_OURS_PATHS } from "../../scripts/upstream-sync.mjs";
import { RELEASE_REPOSITORY } from "../../scripts/validate-release.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const UPSTREAM_UPDATER_PUBKEY_PREFIX =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEM4MDI4QzlB";

describe("个人自用版同步不变量", () => {
  it("所有上游 *ProviderPresets.ts 都已登记到构建期拦截与个人过滤目录", () => {
    const configDir = path.join(ROOT, "src/config");
    const presetFiles = readdirSync(configDir)
      .filter(
        (name) =>
          name.endsWith("ProviderPresets.ts") &&
          name !== "personalProviderPresets.ts",
      )
      .sort();

    expect(Object.keys(PERSONAL_PRESET_MODULES).sort()).toEqual(presetFiles);

    for (const [fileName, exportName] of Object.entries(
      PERSONAL_PRESET_MODULES,
    )) {
      expect(
        Array.isArray(personalPresets[exportName]),
        `${fileName} -> ${exportName} 必须在 personalProviderPresets.ts 导出数组`,
      ).toBe(true);
    }
  });

  it("保留自用更新公钥、自用更新仓库与签名构建开关", () => {
    const tauri = JSON.parse(
      readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8"),
    );
    const updater = tauri.plugins?.updater;
    expect(tauri.bundle?.createUpdaterArtifacts).toBe(true);
    expect(updater?.endpoints).toEqual([]);
    expect(typeof updater?.pubkey).toBe("string");
    expect(updater.pubkey.length).toBeGreaterThan(32);
    expect(updater.pubkey.startsWith(UPSTREAM_UPDATER_PUBKEY_PREFIX)).toBe(
      false,
    );

    const appUpdaterRs = readFileSync(
      path.join(ROOT, "src-tauri/src/services/app_updater.rs"),
      "utf8",
    );
    const productionCode = appUpdaterRs.split("#[cfg(test)]")[0];
    expect(productionCode).toContain(
      `pub const REPOSITORY: &str = "${RELEASE_REPOSITORY}";`,
    );
    expect(productionCode).not.toContain("farion1231/cc-switch");
  });

  it("自用数据库迁移版本不被上游低版本号回退", () => {
    const dbMod = readFileSync(
      path.join(ROOT, "src-tauri/src/database/mod.rs"),
      "utf8",
    );
    const match = dbMod.match(/const\s+SCHEMA_VERSION:\s*i32\s*=\s*(\d+)/);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBeGreaterThanOrEqual(33);
  });

  it(".gitattributes 的 merge=ours 仅作用于声明的纯自用外围文件", () => {
    const attrs = readFileSync(path.join(ROOT, ".gitattributes"), "utf8");
    const oursEntries = attrs
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .filter((line) => /\bmerge=ours\b/.test(line))
      .map((line) => line.split(/\s+/)[0])
      .sort();

    expect(oursEntries).toEqual([...MERGE_OURS_PATHS].sort());
  });
});
