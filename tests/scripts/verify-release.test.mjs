import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  downloadReleaseAssetWithRetry,
  expectedReleaseAssetNames,
  parseGitHubAssetDigest,
  parseVerifyOptions,
  sha256Hex,
  verifyDownloadedRelease,
  verifyEmbeddedFrontendBytes,
} from "../../scripts/verify-release.mjs";

const temporaryRoots = new Set();

function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cc-switch-verify-test-"));
  temporaryRoots.add(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of temporaryRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  temporaryRoots.clear();
});

function createSignedPayload(payloadText) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = Buffer.from("0102030405060708", "hex");
  const keyBytes = publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const publicPacket = Buffer.concat([Buffer.from("Ed"), keyId, keyBytes]);
  const bytes = Buffer.from(payloadText);
  const message = createHash("blake2b512").update(bytes).digest();
  const signatureBytes = sign(null, message, privateKey);
  const packet = Buffer.concat([Buffer.from("ED"), keyId, signatureBytes]);
  const comment = "timestamp:1700000000\tfile:installer";
  const globalSignature = sign(
    null,
    Buffer.concat([signatureBytes, Buffer.from(comment)]),
    privateKey,
  );
  return {
    bytes,
    publicKey: Buffer.from(
      `untrusted comment: public key\n${publicPacket.toString("base64")}\n`,
    ).toString("base64"),
    signature: Buffer.from(
      `untrusted comment: signature\n${packet.toString("base64")}\ntrusted comment: ${comment}\n${globalSignature.toString("base64")}\n`,
    ).toString("base64"),
    privateKey,
    keyId,
  };
}

function signWithKey(bytes, privateKey, keyId) {
  const message = createHash("blake2b512").update(bytes).digest();
  const signatureBytes = sign(null, message, privateKey);
  const packet = Buffer.concat([Buffer.from("ED"), keyId, signatureBytes]);
  const comment = "timestamp:1700000000\tfile:installer";
  const globalSignature = sign(
    null,
    Buffer.concat([signatureBytes, Buffer.from(comment)]),
    privateKey,
  );
  return Buffer.from(
    `untrusted comment: signature\n${packet.toString("base64")}\ntrusted comment: ${comment}\n${globalSignature.toString("base64")}\n`,
  ).toString("base64");
}

function createReleaseFixture({
  version = "4.0.55-1",
  repository = "cloud-wyf/cc-switch",
  body = "中文发布说明\n- 第一项变更",
} = {}) {
  const root = makeTempDir();
  const downloadedDir = path.join(root, "downloaded");
  const extractDir = path.join(root, "extracted");
  mkdirSync(downloadedDir, { recursive: true });

  const tag = `v${version}`;
  const head = "a".repeat(40);
  const first = createSignedPayload("msi installer bytes");
  const nsisBytes = Buffer.from("nsis installer bytes");
  const nsisSig = signWithKey(nsisBytes, first.privateKey, first.keyId);
  const portableBytes = Buffer.from("portable zip placeholder");

  const msiName = `CC.Switch_${version}_x64_en-US.msi`;
  const nsisName = `CC.Switch_${version}_x64-setup.exe`;
  const portableName = `cc-switch-${tag}-x86_64-pc-windows-msvc-portable.zip`;

  const manifest = {
    version,
    notes: body,
    pub_date: "2026-12-15T10:00:00Z",
    platforms: {
      "windows-x86_64": {
        url: `https://github.com/${repository}/releases/download/${tag}/${msiName}`,
        signature: first.signature,
      },
      "windows-x86_64-msi": {
        url: `https://github.com/${repository}/releases/download/${tag}/${msiName}`,
        signature: first.signature,
      },
      "windows-x86_64-nsis": {
        url: `https://github.com/${repository}/releases/download/${tag}/${nsisName}`,
        signature: nsisSig,
      },
    },
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);

  const entries = [
    [msiName, first.bytes],
    [`${msiName}.sig`, Buffer.from(first.signature)],
    [nsisName, nsisBytes],
    [`${nsisName}.sig`, Buffer.from(nsisSig)],
    [portableName, portableBytes],
    ["latest.json", manifestBytes],
  ];

  const assets = entries.map(([name, bytes]) => {
    writeFileSync(path.join(downloadedDir, name), bytes);
    return {
      name,
      size: bytes.length,
      digest: `sha256:${sha256Hex(bytes)}`,
    };
  });

  const release = {
    tag_name: tag,
    target_commitish: head,
    draft: false,
    prerelease: true,
    body,
    html_url: `https://github.com/${repository}/releases/tag/${tag}`,
    assets,
  };

  const extractZip = (_zipFile, dest) => {
    mkdirSync(dest, { recursive: true });
    writeFileSync(
      path.join(dest, "cc-switch.exe"),
      Buffer.from(`MZ...index.html...assets/main-BhZ64Wtu.js...${version}...`),
    );
    writeFileSync(path.join(dest, "portable.ini"), "");
  };

  return {
    root,
    downloadedDir,
    extractDir,
    release,
    tag,
    version,
    repository,
    publicKey: first.publicKey,
    extractZip,
    entries,
  };
}

describe("verify-release helpers", () => {
  it("parses CLI options and computes expected Windows x64 asset rules", () => {
    expect(
      parseVerifyOptions(["--tag", "v4.0.55-1", "--skip-git-check"]).values,
    ).toMatchObject({
      tag: "v4.0.55-1",
      "skip-git-check": true,
      help: false,
    });
    expect(expectedReleaseAssetNames("4.0.55-1")).toEqual({
      msiSuffix: "_4.0.55-1_x64_en-US.msi",
      nsisSuffix: "_4.0.55-1_x64-setup.exe",
      portableName: "cc-switch-v4.0.55-1-x86_64-pc-windows-msvc-portable.zip",
      manifestName: "latest.json",
    });
    expect(parseGitHubAssetDigest(`sha256:${"A".repeat(64)}`)).toBe(
      "a".repeat(64),
    );
    expect(() => parseGitHubAssetDigest("md5:1234")).toThrow(/摘要格式/);
  });

  it("retries single-asset downloads on transient failure and succeeds", async () => {
    const dir = makeTempDir();
    const pause = vi.fn().mockResolvedValue();
    const runDownload = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("wsarecv: connection aborted");
      })
      .mockImplementationOnce((args) => {
        const dest = args[args.indexOf("--dir") + 1];
        const pattern = args[args.indexOf("--pattern") + 1];
        writeFileSync(path.join(dest, pattern), "ok");
      });

    const downloaded = await downloadReleaseAssetWithRetry({
      tag: "v4.0.55-1",
      assetName: "latest.json",
      destinationDir: dir,
      runDownload,
      pause,
      log: vi.fn(),
    });
    expect(downloaded).toBe(path.join(dir, "latest.json"));
    expect(runDownload).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledWith(2_000);
  });

  it("detects embedded frontend entry and version inside cc-switch.exe bytes", () => {
    const valid = verifyEmbeddedFrontendBytes(
      Buffer.from("...index.html...assets/main-AbC123_x.js...4.0.55-1..."),
      "4.0.55-1",
    );
    expect(valid).toEqual({
      hasIndexHtml: true,
      mainJsEntry: "assets/main-AbC123_x.js",
      hasVersion: true,
    });
    expect(() =>
      verifyEmbeddedFrontendBytes(Buffer.from("index.html 4.0.55-1"), "4.0.55-1"),
    ).toThrow(/assets\/main-\*\.js/);
  });
});

describe("verifyDownloadedRelease", () => {
  it("verifies all 6 assets, digests, signatures, manifest, notes, portable zip and local build cache", () => {
    const fixture = createReleaseFixture();
    const cachePath = path.join(fixture.root, "build.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        schema: 1,
        identity: { commit: fixture.release.target_commitish },
        artifacts: fixture.entries
          .filter(([name]) => name !== "latest.json")
          .map(([name, bytes]) => ({
            name,
            size: bytes.length,
            sha256: sha256Hex(bytes),
          })),
      }),
    );

    const report = verifyDownloadedRelease({
      release: fixture.release,
      tag: fixture.tag,
      version: fixture.version,
      prerelease: true,
      repository: fixture.repository,
      publicKey: fixture.publicKey,
      downloadedDir: fixture.downloadedDir,
      extractDir: fixture.extractDir,
      localBuildCachePath: cachePath,
      extractZip: fixture.extractZip,
    });

    expect(report.assets).toHaveLength(6);
    expect(report.localCacheMatched).toBe(true);
    expect(report.manifestVerified.notesMatchesReleaseBody).toBe(true);
    expect(report.portableVerified.portableIniSize).toBe(0);
    expect(report.portableVerified.embeddedFrontend.mainJsEntry).toBe(
      "assets/main-BhZ64Wtu.js",
    );
  });

  it("rejects digest mismatch, draft status, notes drift, and non-empty portable.ini", () => {
    const digestMismatch = createReleaseFixture();
    digestMismatch.release.assets[0].digest = `sha256:${"0".repeat(64)}`;
    expect(() =>
      verifyDownloadedRelease({
        ...digestMismatch,
        prerelease: true,
      }),
    ).toThrow(/SHA-256/);

    const draftRelease = createReleaseFixture();
    draftRelease.release.draft = true;
    expect(() =>
      verifyDownloadedRelease({
        ...draftRelease,
        prerelease: true,
      }),
    ).toThrow(/草稿/);

    const notesDrift = createReleaseFixture();
    notesDrift.release.body = "改写后的正文";
    expect(() =>
      verifyDownloadedRelease({
        ...notesDrift,
        prerelease: true,
      }),
    ).toThrow(/notes 与 Release 正文不一致/);

    const badPortable = createReleaseFixture();
    expect(() =>
      verifyDownloadedRelease({
        ...badPortable,
        prerelease: true,
        extractZip: (_zip, dest) => {
          mkdirSync(dest, { recursive: true });
          writeFileSync(
            path.join(dest, "cc-switch.exe"),
            "index.html assets/main-abc.js 4.0.55-1",
          );
          writeFileSync(path.join(dest, "portable.ini"), "non-empty");
        },
      }),
    ).toThrow(/portable\.ini 必须为空/);
  });
});
