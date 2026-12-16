import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { verifyRemoteRelease } from "./verify-release.mjs";
import {
  activeReleaseRuns,
  assertDraftRelease,
  assertReleaseSource,
  cloudWorkflowReady,
  command,
  createReleaseContext,
  pnpm,
  publishWindowsRelease,
} from "./windows-release.mjs";

const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export function quotaBlockReason(jobs) {
  // 只有未分配运行器、未执行步骤的任务，才可能因额度不足自动转本机。
  if (
    !jobs.length ||
    jobs.some((job) => job.runner_id > 0 || (job.steps?.length ?? 0) > 0)
  ) {
    return null;
  }
  for (const job of jobs) {
    for (const annotation of job.annotations ?? []) {
      const message = annotation.message ?? "";
      if (
        /The job was not started because recent account payments have failed or your spending limit needs to be increased/i.test(
          message,
        ) ||
        /The job was not started because.*(?:minutes|quota).*(?:exhausted|exceeded)/i.test(
          message,
        )
      ) {
        return message;
      }
    }
  }
  return null;
}

export async function executeRelease({
  mode,
  github,
  local,
  log = console.log,
}) {
  assert(
    ["auto", "github", "local"].includes(mode),
    "模式必须为 auto、github 或 local",
  );
  if (mode === "local") return local();
  const result = await github();
  if (result.status === "published") return result;
  assert.equal(result.status, "quota-blocked", "未知的云端发布结果");
  if (mode === "github") {
    throw new Error(`GitHub 因额度或账单限制拒绝启动：${result.url}`);
  }
  log("GitHub 因额度或账单限制拒绝启动，开始使用本机发布同一个版本。");
  return local();
}

export function resolveReleaseNotes(root, tag, notesFile) {
  const resolved = path.resolve(
    root,
    notesFile ?? path.join("release", tag, "release-notes.md"),
  );
  assert(
    existsSync(resolved),
    `找不到发布说明文件：${path.relative(root, resolved)}（请先准备中文发布说明再推 Tag，避免云端生成默认精简说明）`,
  );
  const body = readFileSync(resolved, "utf8").trim();
  assert(body.length > 0, `发布说明文件不能为空：${path.relative(root, resolved)}`);
  return { file: resolved, body };
}

export async function waitForCiRun({
  github,
  head,
  pause = sleep,
  now = Date.now,
  log = console.log,
  timeoutMs = 150 * 60 * 1000,
  appearTimeoutMs = 60_000,
}) {
  const started = now();
  let lastStatus = "";
  let lastMessage = 0;
  while (now() - started < timeoutMs) {
    const response = github.request(
      `${github.base}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(head)}&per_page=20`,
    );
    const runs = response?.workflow_runs ?? [];
    const passed = runs.find(
      (run) => run.status === "completed" && run.conclusion === "success",
    );
    if (passed) {
      log(`CI 已通过：${passed.html_url}`);
      return passed;
    }
    const active = runs.find((run) => run.status !== "completed");
    if (active) {
      if (active.status !== lastStatus || now() - lastMessage >= 60_000) {
        log(`等待 CI 完成（${active.status}）：${active.html_url}`);
        lastStatus = active.status;
        lastMessage = now();
      }
      await pause(15_000);
      continue;
    }
    if (runs.length > 0) {
      const latest = runs[0];
      throw new Error(
        `CI 未通过（${latest.conclusion}），已中止创建草稿和推送 Tag；请先本地复现修复再推 main：${latest.html_url}`,
      );
    }
    if (now() - started >= appearTimeoutMs) {
      throw new Error(
        `未找到提交 ${head.slice(0, 12)} 对应的 ci.yml 运行记录；请确认已推送 main，若仅修改 paths-ignore 文档可显式传入 --skip-ci-wait`,
      );
    }
    await pause(5_000);
  }
  throw new Error("等待 CI 通过超时，未创建草稿或推送 Tag。");
}

export function ensureDraftRelease({
  github,
  info,
  head,
  notesBody,
  log = console.log,
}) {
  const existing = github.findRelease(info.tag);
  if (existing && !existing.draft) {
    assert.equal(
      existing.target_commitish,
      head,
      "已发布版本对应的源码提交不一致",
    );
    return { release: existing, action: "already-published" };
  }
  if (existing) {
    assertDraftRelease(existing, info.tag, head);
    if (notesBody && (existing.body ?? "").trim() !== notesBody.trim()) {
      const updated = github.request(`${github.base}/releases/${existing.id}`, {
        method: "PATCH",
        body: {
          tag_name: info.tag,
          target_commitish: head,
          name: existing.name || `CC Switch ${info.tag}（Windows x64）`,
          body: notesBody,
          draft: true,
          prerelease: info.prerelease,
        },
      });
      log(`已更新草稿说明：${info.tag}（#${updated.id}）`);
      return { release: updated, action: "updated" };
    }
    log(`复用既有草稿：${info.tag}（#${existing.id}）`);
    return { release: existing, action: "reused" };
  }
  assert(
    notesBody && notesBody.trim().length > 0,
    "创建 Release 草稿前必须提供非空发布说明",
  );
  const created = github.request(`${github.base}/releases`, {
    method: "POST",
    body: {
      tag_name: info.tag,
      target_commitish: head,
      name: `CC Switch ${info.tag}（Windows x64）`,
      body: notesBody,
      draft: true,
      prerelease: info.prerelease,
    },
  });
  log(`已在推 Tag 前创建草稿：${info.tag}（#${created.id}）`);
  return { release: created, action: "created" };
}

export function ensureRemoteTag({
  github,
  info,
  head,
  runGit = (args) => command("git", args),
  log = console.log,
}) {
  const existingRemote = github.tagCommit(info.tag);
  if (existingRemote) {
    assert.equal(
      existingRemote,
      head,
      `远程 Tag ${info.tag} 已指向其他提交（${existingRemote.slice(0, 12)}），不得移动已有 Tag，请递增修订号`,
    );
    return { created: false, pushed: false, commit: existingRemote };
  }
  let localTagCommit = null;
  try {
    localTagCommit = runGit([
      "rev-parse",
      "--verify",
      `refs/tags/${info.tag}^{commit}`,
    ]);
  } catch {
    localTagCommit = null;
  }
  let created = false;
  if (localTagCommit) {
    assert.equal(
      localTagCommit,
      head,
      `本地 Tag ${info.tag} 已指向其他提交（${localTagCommit.slice(0, 12)}），不得覆盖已有 Tag，请递增修订号`,
    );
  } else {
    runGit([
      "tag",
      "-a",
      info.tag,
      "-m",
      `CC Switch ${info.tag} (Windows x64)`,
      head,
    ]);
    created = true;
  }
  runGit(["push", "origin", `refs/tags/${info.tag}`]);
  const pushedCommit = github.tagCommit(info.tag);
  assert.equal(pushedCommit, head, "推送后远程 Tag 解引用提交与本地 HEAD 不一致");
  log(`已推送附注 Tag：${info.tag} → ${head.slice(0, 12)}`);
  return { created, pushed: true, commit: pushedCommit };
}

export async function waitForCloudRun({
  github,
  runId,
  pause = sleep,
  now = Date.now,
  log = console.log,
  timeoutMs = 150 * 60 * 1000,
}) {
  const started = now();
  let lastStatus = "";
  let lastMessage = 0;
  while (now() - started < timeoutMs) {
    const run = github.request(`${github.base}/actions/runs/${runId}`);
    if (run.status === "completed") return run;
    if (run.status !== lastStatus || now() - lastMessage >= 60_000) {
      log(`GitHub 构建状态：${run.status}；${run.html_url}`);
      lastStatus = run.status;
      lastMessage = now();
    }
    await pause(15_000);
  }
  throw new Error(
    "等待云端构建超时。任务可能仍在运行；为避免重复发布，没有自动启动本机构建。",
  );
}

async function dispatchCloudRun(context) {
  const { github, info, defaultBranch } = context;
  const requestId = randomUUID();
  const title = `Windows x64 ${info.tag} [${requestId}]`;
  github.request(`${github.base}/actions/workflows/release.yml/dispatches`, {
    method: "POST",
    body: {
      ref: defaultBranch,
      inputs: { tag: info.tag, request_id: requestId },
    },
  });
  console.log(`已请求 GitHub 构建：${info.tag}`);
  for (let attempt = 0; attempt < 20; attempt++) {
    const runs = github.request(
      `${github.base}/actions/workflows/release.yml/runs?event=workflow_dispatch&per_page=100`,
    ).workflow_runs;
    const run = runs.find(
      (item) =>
        item.display_title === title && item.head_branch === defaultBranch,
    );
    if (run) return run;
    await sleep(3_000);
  }
  throw new Error(
    "GitHub 已接受构建请求，但尚未找到对应任务。请查看 Actions；没有自动启动本机构建。",
  );
}

async function publishOnGitHub(
  context,
  { justPushedTag = false, pause = sleep } = {},
) {
  assert(
    cloudWorkflowReady(context),
    "远程工作流尚未更新：请先将 Windows x64 发布脚本和工作流提交并推送到默认分支",
  );
  // 复用推送 Tag 已启动的任务；刚推送 Tag 时先短等，避免重复触发 workflow_dispatch。
  let active = activeReleaseRuns(context);
  if (justPushedTag && active.length === 0) {
    for (let attempt = 0; attempt < 10 && active.length === 0; attempt++) {
      await pause(3_000);
      const published = context.github.findRelease(context.info.tag);
      if (published && !published.draft) {
        assert.equal(
          published.target_commitish,
          context.head,
          "云端发布对应的源码提交不一致",
        );
        return { status: "published", url: published.html_url };
      }
      active = activeReleaseRuns(context);
    }
  }
  const started = active[0] ?? (await dispatchCloudRun(context));
  const run = await waitForCloudRun({
    github: context.github,
    runId: started.id,
  });
  if (run.conclusion === "success") {
    const release = context.github.findRelease(context.info.tag);
    assert(
      release && !release.draft,
      "云端任务已结束，但没有找到正式发布的版本",
    );
    assert.equal(
      release.target_commitish,
      context.head,
      "云端发布对应的源码提交不一致",
    );
    return { status: "published", url: release.html_url };
  }
  const { github } = context;
  const jobs = github.list(
    `${github.base}/actions/runs/${run.id}/jobs?filter=latest`,
    "jobs",
  );
  if (jobs.every((job) => !job.runner_id && !job.steps?.length)) {
    for (const job of jobs.filter((item) => item.conclusion === "failure")) {
      job.annotations = github.list(
        `${github.base}/check-runs/${job.id}/annotations`,
      );
    }
  }
  const reason = quotaBlockReason(jobs);
  if (reason) return { status: "quota-blocked", reason, url: run.html_url };
  throw new Error(
    `云端构建未成功（${run.conclusion}），不是已确认的额度阻塞；请修复后重试：${run.html_url}`,
  );
}

function printPreflight(context, mode, values = {}) {
  const checks = [];
  const check = (name, operation) => {
    try {
      operation();
      checks.push({ check: name, ready: true });
    } catch (error) {
      checks.push({ check: name, ready: false, reason: error.message });
    }
  };
  if (mode === "local") {
    check("源码与远程 Tag", () => assertReleaseSource(context));
  } else {
    check("本地源码干净且已推送默认分支", () => {
      assert(!context.dirty, "存在未提交文件；请先提交发布源码");
      if (!context.tagCommit) {
        assert.equal(
          context.defaultBranchCommit,
          context.head,
          `请先将当前提交推送到远程 ${context.defaultBranch}`,
        );
      } else {
        assert.equal(
          context.head,
          context.tagCommit,
          "当前源码提交与远程版本 Tag 不一致",
        );
      }
    });
    check("中文发布说明", () => {
      if (context.release && !context.release.draft) return;
      resolveReleaseNotes(context.root, context.info.tag, values["notes-file"]);
    });
    if (!context.tagCommit && !values["skip-ci-wait"]) {
      check("默认分支 CI 状态", () => {
        const runs =
          context.github.request(
            `${context.github.base}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(context.head)}&per_page=20`,
          )?.workflow_runs ?? [];
        const passed = runs.find(
          (run) => run.status === "completed" && run.conclusion === "success",
        );
        if (passed) return;
        const active = runs.find((run) => run.status !== "completed");
        if (active) {
          throw new Error(`CI 仍在运行（${active.status}）：${active.html_url}`);
        }
        if (runs.length > 0) {
          throw new Error(`CI 未通过（${runs[0].conclusion}）：${runs[0].html_url}`);
        }
        throw new Error("未找到当前提交的 ci.yml 运行记录");
      });
    }
  }
  check("版本尚未发布", () => {
    if (context.release) {
      assertDraftRelease(context.release, context.info.tag, context.head);
    }
  });
  if (mode !== "local") {
    check("远程 Windows x64 工作流", () =>
      assert(cloudWorkflowReady(context), "新的工作流尚未推送到默认分支"),
    );
  }
  if (mode !== "github") {
    check("本机构建环境", () => {
      assert(
        process.platform === "win32" && process.arch === "x64",
        "需要 Windows x64",
      );
      assert(process.env.npm_execpath, "需要通过 pnpm 启动");
      pnpm(["--version"]);
      assert(
        process.env.TAURI_SIGNING_PRIVATE_KEY ||
          existsSync(
            path.join(os.homedir(), ".tauri", "cc-switch-updater.key"),
          ),
        "没有配置本机更新签名私钥",
      );
    });
  }
  console.log(
    JSON.stringify(
      {
        repository: context.github.repository,
        tag: context.info.tag,
        mode,
        target: "Windows x64（MSI、NSIS、便携包）",
        checks,
        note: "只读检查：未创建草稿、未推送 Tag、未触发 Actions，未构建、上传或发布；本机工具链仍需实际构建验证。",
      },
      null,
      2,
    ),
  );
  if (checks.some((item) => !item.ready)) process.exitCode = 1;
}

export function parseReleaseOptions(args = process.argv.slice(2)) {
  return parseArgs({
    args,
    options: {
      mode: { type: "string", default: "github" },
      tag: { type: "string" },
      "notes-file": { type: "string" },
      "skip-ci-wait": { type: "boolean", default: false },
      "skip-verify": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      rebuild: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
}

async function main() {
  const { values } = parseReleaseOptions();
  if (values.help) {
    console.log(
      "pnpm release [--tag v版本号] [--mode auto|github|local] [--notes-file 路径] [--skip-ci-wait] [--skip-verify] [--dry-run] [--rebuild]\n" +
        "默认使用 GitHub 构建：提交并推送 main 后即可运行，自动按顺序完成：\n" +
        "  1. 校验发布说明（默认 release/<tag>/release-notes.md）与源码干净\n" +
        "  2. 等待当前提交的 ci.yml 全部通过\n" +
        "  3. 在推 Tag 前创建或更新绑定确切 SHA 的 Release 草稿（消除与 release.yml 的竞态）\n" +
        "  4. 幂等创建并推送附注 Tag，复用或触发 GitHub 构建并等待完成（最多 150 分钟）\n" +
        "  5. 自动执行远程附件与更新清单核验（同 pnpm release:verify）\n" +
        "本机构建需显式指定 --mode local；--rebuild 强制本机重新构建，仍不覆盖已发布版本。",
    );
    return;
  }
  assert(["auto", "github", "local"].includes(values.mode), "未知的发布模式");
  const context = createReleaseContext(values.tag);
  if (values["dry-run"]) return printPreflight(context, values.mode, values);

  if (values.mode === "local") {
    assertReleaseSource(context);
    if (context.release && !context.release.draft) {
      assert.equal(
        context.release.target_commitish,
        context.head,
        "已发布版本对应的源码提交不一致",
      );
      console.log(`该版本已经发布，无需重复构建：${context.release.html_url}`);
      return;
    }
    if (context.release) {
      assertDraftRelease(context.release, context.info.tag, context.head);
    }
    const result = await executeRelease({
      mode: "local",
      github: () => publishOnGitHub(context),
      local: () => publishWindowsRelease(context, { rebuild: values.rebuild }),
    });
    console.log(`发布完成：${result.url}`);
    return;
  }

  assert(!context.dirty, "存在未提交文件；请先提交发布源码，避免云端和本机构建内容不同");
  if (context.release && !context.release.draft) {
    assert.equal(
      context.release.target_commitish,
      context.head,
      "已发布版本对应的源码提交不一致",
    );
    assert.equal(
      context.tagCommit,
      context.head,
      "已发布版本的远程 Tag 与当前源码提交不一致",
    );
    console.log(`该版本已经发布，无需重复构建：${context.release.html_url}`);
    if (!values["skip-verify"]) {
      await verifyRemoteRelease({
        tag: context.info.tag,
        root: context.root,
      });
    }
    return;
  }

  if (context.release) {
    assertDraftRelease(context.release, context.info.tag, context.head);
  }
  if (context.tagCommit) {
    assert.equal(
      context.head,
      context.tagCommit,
      "当前源码提交与远程版本 Tag 不一致",
    );
  } else {
    assert.equal(
      context.defaultBranchCommit,
      context.head,
      `远程 ${context.defaultBranch} 尚未包含当前提交，请先执行 git push origin ${context.defaultBranch}`,
    );
  }

  const defaultNotesPath = path.resolve(
    context.root,
    values["notes-file"] ?? path.join("release", context.info.tag, "release-notes.md"),
  );
  let notesBody = null;
  if (values["notes-file"] || existsSync(defaultNotesPath) || !context.release) {
    notesBody = resolveReleaseNotes(
      context.root,
      context.info.tag,
      values["notes-file"],
    ).body;
  }

  if (!context.tagCommit && !values["skip-ci-wait"]) {
    await waitForCiRun({
      github: context.github,
      head: context.head,
    });
  }

  const draftResult = ensureDraftRelease({
    github: context.github,
    info: context.info,
    head: context.head,
    notesBody,
  });
  context.release = draftResult.release;

  const tagResult = ensureRemoteTag({
    github: context.github,
    info: context.info,
    head: context.head,
  });
  context.tagCommit = tagResult.commit;

  const result = await executeRelease({
    mode: values.mode,
    github: () =>
      publishOnGitHub(context, { justPushedTag: tagResult.pushed }),
    local: () => publishWindowsRelease(context, { rebuild: values.rebuild }),
  });
  console.log(`发布完成：${result.url}`);
  if (!values["skip-verify"]) {
    await verifyRemoteRelease({
      tag: context.info.tag,
      root: context.root,
    });
  }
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
