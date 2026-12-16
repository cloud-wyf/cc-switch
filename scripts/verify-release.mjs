import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  RELEASE_REPOSITORY,
  WINDOWS_TARGET,
  validateManifest,
  validateVersions,
  windowsInstallers,
} from "./validate-release.mjs";
import {
  PROJECT_ROOT,
  command,
  createGitHubClient,
  verifyUpdaterSignature,
} from "./windows-release.mjs";

const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export function parseVerifyOptions(args = process.argv.slice(2)) {
  return parseArgs({
    args,
    options: {
      tag: { type: "string" },
      output: { type: "string" },
      "skip-git-check": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
}

export function expectedReleaseAssetNames(version) {
  const tag = `v${version}`;
  const installers = windowsInstallers(version);
  return {
    msiSuffix: installers[0].suffix,
    nsisSuffix: installers[1].suffix,
    portableName: `cc-switch-${tag}-${WINDOWS_TARGET}-portable.zip`,
    manifestName: "latest.json",
  };
}

export function parseGitHubAssetDigest(digest) {
  if (!digest) return null;
  const match = /^sha256:([0-9a-f]{64})$/i.exec(String(digest).trim());
  assert(match, `无法识别的 GitHub 附件摘要格式：${digest}`);
  return match[1].toLowerCase();
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyEmbeddedFrontendBytes(exeBytes, version) {
  const hasIndexHtml = exeBytes.includes(Buffer.from("index.html", "utf8"));
  const hasVersion = exeBytes.includes(Buffer.from(version, "utf8"));
  const prefix = Buffer.from("assets/main-", "utf8");
  let mainJsEntry = null;
  let cursor = 0;
  while (cursor < exeBytes.length) {
    const start = exeBytes.indexOf(prefix, cursor);
    if (start === -1) break;
    const slice = exeBytes
      .subarray(start, Math.min(exeBytes.length, start + 128))
      .toString("latin1");
    const match = /^assets\/main-[A-Za-z0-9_-]+\.js/.exec(slice);
    if (match) {
      mainJsEntry = match[0];
      break;
    }
    cursor = start + prefix.length;
  }
  assert(hasIndexHtml, "便携包 cc-switch.exe 未检测到内嵌 index.html");
  assert(mainJsEntry, "便携包 cc-switch.exe 未检测到内嵌前端主入口 assets/main-*.js");
  assert(hasVersion, `便携包 cc-switch.exe 未检测到版本标识 ${version}`);
  return { hasIndexHtml, mainJsEntry, hasVersion };
}

export async function downloadReleaseAssetWithRetry({
  tag,
  repository = RELEASE_REPOSITORY,
  assetName,
  destinationDir,
  maxAttempts = 3,
  env,
  runDownload = (args, options) => command("gh", args, options),
  pause = sleep,
  log = console.log,
}) {
  mkdirSync(destinationDir, { recursive: true });
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      runDownload(
        [
          "release",
          "download",
          tag,
          "--repo",
          repository,
          "--pattern",
          assetName,
          "--dir",
          destinationDir,
          "--clobber",
        ],
        { env },
      );
      const localPath = path.join(destinationDir, assetName);
      assert(existsSync(localPath), `下载完成但找不到文件：${assetName}`);
      return localPath;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        const delayMs = attempt * 2_000;
        log(
          `下载 ${assetName} 第 ${attempt}/${maxAttempts} 次失败，${delayMs / 1000}s 后重试：${error.message.split("\n")[0]}`,
        );
        await pause(delayMs);
      }
    }
  }
  throw new Error(
    `下载附件 ${assetName} 重试 ${maxAttempts} 次仍失败：${lastError?.message ?? "未知错误"}`,
  );
}

function defaultExtractZip(zipFile, destinationDir) {
  mkdirSync(destinationDir, { recursive: true });
  command(
    "pwsh",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      'Expand-Archive -LiteralPath "$env:CC_SWITCH_VERIFY_ZIP" -DestinationPath "$env:CC_SWITCH_VERIFY_OUT" -Force',
    ],
    {
      env: {
        ...process.env,
        CC_SWITCH_VERIFY_ZIP: zipFile,
        CC_SWITCH_VERIFY_OUT: destinationDir,
      },
    },
  );
}

export function verifyDownloadedRelease({
  release,
  tag,
  version,
  prerelease,
  repository = RELEASE_REPOSITORY,
  publicKey,
  downloadedDir,
  extractDir,
  localBuildCachePath = null,
  extractZip = defaultExtractZip,
}) {
  assert(release, `远程不存在 Release：${tag}`);
  assert.equal(release.tag_name, tag, "Release Tag 与目标版本不一致");
  assert.equal(release.draft, false, "Release 仍处于草稿状态，尚未正式发布");
  assert.equal(
    Boolean(release.prerelease),
    Boolean(prerelease),
    "Release 预发布标记与版本号规则不一致",
  );

  const assets = release.assets ?? [];
  assert.equal(assets.length, 6, `远程 Release 必须恰好包含 6 个附件，实际为 ${assets.length}`);
  const assetNames = assets.map((item) => item.name);
  assert.equal(new Set(assetNames).size, 6, "远程 Release 存在重复附件名称");

  const expected = expectedReleaseAssetNames(version);
  const msiAssets = assets.filter((item) => item.name.endsWith(expected.msiSuffix));
  const nsisAssets = assets.filter((item) => item.name.endsWith(expected.nsisSuffix));
  assert.equal(msiAssets.length, 1, "远程 Release 必须有且仅有一个本次版本的 x64 MSI 安装包");
  assert.equal(nsisAssets.length, 1, "远程 Release 必须有且仅有一个本次版本的 x64 NSIS 安装包");

  const msiName = msiAssets[0].name;
  const nsisName = nsisAssets[0].name;
  const requiredNames = [
    msiName,
    `${msiName}.sig`,
    nsisName,
    `${nsisName}.sig`,
    expected.portableName,
    expected.manifestName,
  ];
  assert.deepEqual(
    [...assetNames].sort(),
    [...requiredNames].sort(),
    "远程 Release 附件集合与 Windows x64 规范不一致",
  );

  const verifiedAssets = [];
  const fileBytes = new Map();
  for (const asset of assets) {
    const filePath = path.join(downloadedDir, asset.name);
    assert(existsSync(filePath), `缺少已下载附件：${asset.name}`);
    const bytes = readFileSync(filePath);
    assert(bytes.length > 0, `附件不能为空：${asset.name}`);
    if (typeof asset.size === "number") {
      assert.equal(bytes.length, asset.size, `${asset.name} 下载大小与 GitHub 元数据不一致`);
    }
    const sha256 = sha256Hex(bytes);
    const remoteSha256 = parseGitHubAssetDigest(asset.digest);
    if (remoteSha256) {
      assert.equal(sha256, remoteSha256, `${asset.name} SHA-256 与 GitHub digest 不一致`);
    }
    fileBytes.set(asset.name, bytes);
    verifiedAssets.push({
      name: asset.name,
      size: bytes.length,
      sha256,
      remoteDigestMatched: Boolean(remoteSha256),
    });
  }

  let localCacheMatched = null;
  if (localBuildCachePath && existsSync(localBuildCachePath)) {
    const record = JSON.parse(readFileSync(localBuildCachePath, "utf8"));
    if (record?.identity?.commit === release.target_commitish) {
      for (const item of record.artifacts ?? []) {
        const downloaded = verifiedAssets.find((entry) => entry.name === item.name);
        assert(downloaded, `本机构建记录中的制品缺失于远程附件：${item.name}`);
        assert.equal(
          downloaded.sha256,
          item.sha256,
          `${item.name} 远程附件 SHA-256 与本机 build-cache 不一致`,
        );
      }
      localCacheMatched = true;
    }
  }

  const msiSig = fileBytes.get(`${msiName}.sig`).toString("utf8").trim();
  const nsisSig = fileBytes.get(`${nsisName}.sig`).toString("utf8").trim();
  verifyUpdaterSignature(fileBytes.get(msiName), msiSig, publicKey);
  verifyUpdaterSignature(fileBytes.get(nsisName), nsisSig, publicKey);

  const manifest = JSON.parse(fileBytes.get(expected.manifestName).toString("utf8"));
  validateManifest(manifest, version, repository);
  assert.equal(
    manifest.platforms["windows-x86_64"].signature.trim(),
    msiSig,
    "latest.json 默认入口签名与 MSI .sig 不一致",
  );
  assert.equal(
    manifest.platforms["windows-x86_64-msi"].signature.trim(),
    msiSig,
    "latest.json MSI 入口签名与 MSI .sig 不一致",
  );
  assert.equal(
    manifest.platforms["windows-x86_64-nsis"].signature.trim(),
    nsisSig,
    "latest.json NSIS 入口签名与 NSIS .sig 不一致",
  );
  assert.equal(
    manifest.notes ?? "",
    release.body ?? "",
    "latest.json notes 与 Release 正文不一致",
  );

  const portableZipPath = path.join(downloadedDir, expected.portableName);
  extractZip(portableZipPath, extractDir);
  const extractedEntries = readdirSync(extractDir).sort();
  assert.deepEqual(
    extractedEntries,
    ["cc-switch.exe", "portable.ini"],
    "便携 ZIP 必须恰好包含 cc-switch.exe 与 portable.ini",
  );
  const exePath = path.join(extractDir, "cc-switch.exe");
  const portableIniPath = path.join(extractDir, "portable.ini");
  assert(lstatSync(exePath).isFile(), "cc-switch.exe 必须是普通文件");
  assert(lstatSync(portableIniPath).isFile(), "portable.ini 必须是普通文件");
  assert.equal(lstatSync(portableIniPath).size, 0, "portable.ini 必须为空文件");

  const exeBytes = readFileSync(exePath);
  assert(exeBytes.length > 0, "cc-switch.exe 不能为空");
  const embeddedFrontend = verifyEmbeddedFrontendBytes(exeBytes, version);

  return {
    repository,
    tag,
    version,
    prerelease: Boolean(prerelease),
    targetCommit: release.target_commitish,
    releaseUrl: release.html_url,
    draft: release.draft,
    assets: verifiedAssets,
    localCacheMatched,
    signaturesVerified: {
      msi: msiName,
      nsis: nsisName,
    },
    manifestVerified: {
      version: manifest.version,
      platforms: Object.keys(manifest.platforms).sort(),
      notesMatchesReleaseBody: true,
    },
    portableVerified: {
      zipName: expected.portableName,
      exeSize: exeBytes.length,
      portableIniSize: 0,
      embeddedFrontend,
    },
  };
}

function readTagInfo(root, requestedTag) {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const tauri = JSON.parse(
    readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"),
  );
  const tag = requestedTag ?? `v${pkg.version}`;
  const version = tag.replace(/^v/, "");
  const validated = validateVersions(tag, {
    package: version,
    tauri: version,
    cargo: version,
    lock: version,
  });
  return {
    ...validated,
    tag,
    isCurrentPackageVersion: version === pkg.version,
    publicKey: tauri.plugins.updater.pubkey,
  };
}

export async function verifyRemoteRelease({
  tag,
  outputDir,
  skipGitCheck = false,
  root = PROJECT_ROOT,
  repository = RELEASE_REPOSITORY,
  log = console.log,
} = {}) {
  const info = readTagInfo(root, tag);
  const github = createGitHubClient(repository);
  const repoMeta = github.request(github.base);
  assert.equal(repoMeta.private, false, `发布仓库 ${repository} 必须为公开仓库`);

  const release = github.findRelease(info.tag);
  assert(release, `未找到远程 Release：${info.tag}`);
  const remoteTagCommit = github.tagCommit(info.tag);
  assert(remoteTagCommit, `未找到远程版本 Tag：${info.tag}`);
  assert.equal(
    release.target_commitish,
    remoteTagCommit,
    "Release target_commitish 与远程 Tag 指向的提交不一致",
  );

  let gitCheck = { skipped: Boolean(skipGitCheck) };
  if (!skipGitCheck && info.isCurrentPackageVersion) {
    const dirty = command("git", ["status", "--porcelain"], { cwd: root });
    assert(!dirty, "本机工作区存在未提交改动");
    const head = command("git", ["rev-parse", "HEAD"], { cwd: root });
    const remoteBranchCommit = github.branchCommit(repoMeta.default_branch);
    assert.equal(
      head,
      remoteTagCommit,
      "本地 HEAD 与远程版本 Tag 指向的提交不一致",
    );
    gitCheck = {
      skipped: false,
      clean: true,
      head,
      remoteDefaultBranch: repoMeta.default_branch,
      remoteDefaultBranchCommit: remoteBranchCommit,
      defaultBranchMatchesTag: remoteBranchCommit === remoteTagCommit,
    };
  }

  const baseOutputDir = outputDir
    ? path.resolve(root, outputDir)
    : path.join(root, "release", info.tag, "validation");
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}`;
  const downloadedDir = path.join(baseOutputDir, `downloaded-${stamp}`);
  const extractDir = path.join(baseOutputDir, `portable-${stamp}`);
  mkdirSync(downloadedDir, { recursive: true });

  log(`开始逐文件下载并核验 ${repository} ${info.tag}（共 ${release.assets.length} 个附件）...`);
  for (const asset of release.assets) {
    await downloadReleaseAssetWithRetry({
      tag: info.tag,
      repository,
      assetName: asset.name,
      destinationDir: downloadedDir,
      env: github.env,
      log,
    });
    log(`  已下载：${asset.name}`);
  }

  const localBuildCachePath = path.join(
    root,
    "release",
    info.tag,
    "build-cache",
    "build.json",
  );
  const report = verifyDownloadedRelease({
    release,
    tag: info.tag,
    version: info.version,
    prerelease: info.prerelease,
    repository,
    publicKey: info.publicKey,
    downloadedDir,
    extractDir,
    localBuildCachePath,
  });

  const fullReport = {
    verifiedAt: new Date().toISOString(),
    publicRepository: true,
    remoteTagCommit,
    gitCheck,
    downloadedDir: path.relative(root, downloadedDir),
    ...report,
  };
  const reportPath = path.join(baseOutputDir, "remote-verification.json");
  mkdirSync(baseOutputDir, { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(fullReport, null, 2)}\n`);
  log(`远程核验全部通过：${report.releaseUrl}`);
  log(`核验报告已保存：${path.relative(root, reportPath)}`);
  return { report: fullReport, reportPath };
}

async function main() {
  const { values } = parseVerifyOptions();
  if (values.help) {
    console.log(
      "pnpm release:verify [--tag v版本号] [--output 目录] [--skip-git-check]\n" +
        "下载远程 Release 全部 6 个附件（逐文件重试，自动继承 git 代理配置），\n" +
        "核对公开仓库、Tag/SHA、SHA-256、Ed25519 签名、latest.json 与便携 ZIP 内嵌前端。",
    );
    return;
  }
  await verifyRemoteRelease({
    tag: values.tag,
    outputDir: values.output,
    skipGitCheck: values["skip-git-check"],
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
