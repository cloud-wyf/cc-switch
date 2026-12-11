import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  readReleaseInfo,
  RELEASE_REPOSITORY,
  WINDOWS_TARGET,
} from "./validate-release.mjs";
import {
  buildWindowsArtifacts,
  command,
  PROJECT_ROOT,
} from "./windows-release.mjs";

const info = readReleaseInfo(PROJECT_ROOT);
const head = command("git", ["rev-parse", "HEAD"]);
assert.equal(process.env.GITHUB_REPOSITORY, RELEASE_REPOSITORY, "构建仓库不符");
assert.equal(command("git", ["status", "--porcelain"]), "", "构建源码必须干净");
const { artifacts } = buildWindowsArtifacts({ root: PROJECT_ROOT, info, head });
assert.equal(
  command("git", ["rev-parse", "HEAD"]),
  head,
  "构建期间源码提交发生变化",
);
assert.equal(
  command("git", ["status", "--porcelain"]),
  "",
  "构建期间源码发生变化",
);

const directory = path.join(PROJECT_ROOT, "release", info.tag, "build-only");
mkdirSync(directory, { recursive: true });
const record = {
  repository: RELEASE_REPOSITORY,
  commit: head,
  version: info.version,
  target: WINDOWS_TARGET,
  builtAt: new Date().toISOString(),
  artifacts: artifacts.map(({ name, file }) => {
    const bytes = readFileSync(file);
    copyFileSync(file, path.join(directory, name));
    return {
      name,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }),
};
writeFileSync(
  path.join(directory, "build.json"),
  `${JSON.stringify(record, null, 2)}\n`,
);
console.log(`Windows x64 安装包已构建并验签：${head}`);
