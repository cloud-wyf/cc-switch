import path from "node:path";

export const PERSONAL_PRESET_MODULES = Object.freeze({
  "claudeProviderPresets.ts": "providerPresets",
  "claudeDesktopProviderPresets.ts": "claudeDesktopProviderPresets",
  "codebuddyProviderPresets.ts": "codebuddyProviderPresets",
  "codexProviderPresets.ts": "codexProviderPresets",
  "copilotProviderPresets.ts": "copilotProviderPresets",
  "dshProviderPresets.ts": "dshProviderPresets",
  "geminiProviderPresets.ts": "geminiProviderPresets",
  "grokBuildProviderPresets.ts": "grokBuildProviderPresets",
  "hermesProviderPresets.ts": "hermesProviderPresets",
  "kimiProviderPresets.ts": "kimiProviderPresets",
  "mcodeProviderPresets.ts": "mcodeProviderPresets",
  "ompProviderPresets.ts": "ompProviderPresets",
  "openclawProviderPresets.ts": "openclawProviderPresets",
  "opencodeProviderPresets.ts": "opencodeProviderPresets",
  "piProviderPresets.ts": "piProviderPresets",
  "qoderProviderPresets.ts": "qoderProviderPresets",
  "stepcodeProviderPresets.ts": "stepcodeProviderPresets",
  "universalProviderPresets.ts": "universalProviderPresets",
  "workbuddyProviderPresets.ts": "workbuddyProviderPresets",
  "zcodeProviderPresets.ts": "zcodeProviderPresets",
});

// 协议识别与既有配置兼容需要读取完整上游目录的组件白名单。
export const RAW_CATALOG_IMPORTERS = new Set([
  "src/components/providers/forms/ClaudeFormFields.tsx",
]);

const VIRTUAL_PREFIX = "\0personal-presets:";

function toPosixRelative(projectRoot, filePath) {
  const clean = filePath.split("?")[0].split("#")[0];
  return path.relative(projectRoot, clean).replace(/\\/g, "/");
}

export function shouldInterceptImporter(projectRoot, importer) {
  if (!importer || importer.startsWith("\0")) return false;
  const rel = toPosixRelative(projectRoot, importer);
  if (!rel.startsWith("src/components/")) return false;
  return !RAW_CATALOG_IMPORTERS.has(rel);
}

export function matchPresetModule(projectRoot, resolvedId) {
  if (!resolvedId || resolvedId.startsWith("\0")) return null;
  const rel = toPosixRelative(projectRoot, resolvedId);
  if (!rel.startsWith("src/config/")) return null;
  const fileName = rel.slice("src/config/".length);
  if (
    !Object.prototype.hasOwnProperty.call(PERSONAL_PRESET_MODULES, fileName)
  ) {
    return null;
  }
  return {
    fileName,
    exportName: PERSONAL_PRESET_MODULES[fileName],
  };
}

export function personalPresetsPlugin(projectRoot) {
  return {
    name: "cc-switch-personal-presets",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!shouldInterceptImporter(projectRoot, importer)) return null;
      const resolved = await this.resolve(source, importer, {
        ...options,
        skipSelf: true,
      });
      if (!resolved) return null;
      const match = matchPresetModule(projectRoot, resolved.id);
      if (!match) return null;
      return `${VIRTUAL_PREFIX}${match.fileName}`;
    },
    load(id) {
      if (!id.startsWith(VIRTUAL_PREFIX)) return null;
      const fileName = id.slice(VIRTUAL_PREFIX.length);
      const exportName = PERSONAL_PRESET_MODULES[fileName];
      if (!exportName) return null;
      const upstreamSpecifier = `@/config/${fileName.replace(/\.ts$/, "")}`;
      return [
        `export * from ${JSON.stringify(upstreamSpecifier)};`,
        `export { ${exportName} } from "@/config/personalProviderPresets";`,
      ].join("\n");
    },
  };
}
