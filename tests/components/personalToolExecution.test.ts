import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ToolLifecycleProgress } from "@/lib/api/settings";

const mocks = vi.hoisted(() => ({ runToolLifecycleAction: vi.fn() }));
vi.mock("@/lib/api", () => ({ settingsApi: mocks }));

beforeEach(() => {
  vi.resetModules();
  mocks.runToolLifecycleAction.mockReset();
});

it("ignores a failed execution's late output after another run starts", async () => {
  const execution = await import("@/components/apps/personalToolExecution");
  const callbacks: ((event: ToolLifecycleProgress) => void)[] = [];
  let rejectFirst!: (error: Error) => void;
  let finishSecond!: () => void;
  mocks.runToolLifecycleAction
    .mockImplementationOnce((_tools, _action, _prefs, options) => {
      callbacks.push(options.onProgress);
      return new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
    })
    .mockImplementationOnce((_tools, _action, _prefs, options) => {
      callbacks.push(options.onProgress);
      return new Promise<void>((resolve) => {
        finishSecond = resolve;
      });
    });

  const view = renderHook(() => execution.useToolExecution());
  act(() => execution.startToolProgress(["claude"], "update"));
  let first!: Promise<void>;
  act(() => {
    first = execution.runToolExecution("claude", "update", {});
  });
  const failed = expect(first).rejects.toThrow("installer failed");
  await act(async () => {
    rejectFirst(new Error("installer failed"));
    await failed;
  });

  act(() => execution.startToolProgress(["claude"], "update"));
  let second!: Promise<void>;
  act(() => {
    second = execution.runToolExecution("claude", "update", {});
  });
  act(() => {
    callbacks[0]({ stage: "output", output: "stale output" });
    callbacks[1]({ stage: "output", output: "current output" });
  });
  expect(view.result.current.progress.claude?.logs).toEqual(["current output"]);
  await act(async () => {
    finishSecond();
    await second;
  });
  act(() => {
    execution.updateToolProgress("claude", "completed");
    callbacks[1]({ stage: "running", output: "late completion output" });
  });
  expect(view.result.current.progress.claude?.stage).toBe("completed");
  expect(view.result.current.progress.claude?.logs).toEqual(["current output"]);
});

it("keeps each queued tool's network choice and bounds retained output", async () => {
  const execution = await import("@/components/apps/personalToolExecution");
  mocks.runToolLifecycleAction.mockImplementation(
    async (_tools, _action, _prefs, options) => {
      options.onProgress({ stage: "output", output: "x".repeat(5000) });
      options.onProgress({
        stage: "output",
        output: Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n"),
      });
    },
  );
  const view = renderHook(() => execution.useToolExecution());
  act(() => {
    execution.startToolProgress(["claude"], "install");
    execution.setToolNetworkMode("direct");
    execution.startToolProgress(["codex"], "install");
  });
  await act(async () => {
    await execution.runToolExecution("claude", "install", {});
  });
  expect(mocks.runToolLifecycleAction).toHaveBeenCalledWith(
    ["claude"],
    "install",
    {},
    expect.objectContaining({ networkMode: "app" }),
  );
  expect(view.result.current.progress.codex?.networkMode).toBe("direct");
  expect(view.result.current.progress.claude?.logs).toHaveLength(120);
  expect(view.result.current.progress.claude?.logs[0]).toBe("line 0");
});
