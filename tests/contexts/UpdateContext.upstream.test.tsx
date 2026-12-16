import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateProvider, useUpdate } from "@/contexts/UpdateContext";
import type { UpstreamStatus } from "@/lib/updater";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  checkForUpdate: vi.fn(),
  checkUpstreamUpdate: vi.fn(),
  getUpstreamUpdateStatus: vi.fn(),
  info: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (name: string, callback: (event: { payload: unknown }) => void) => {
      mocks.listeners.set(name, callback);
      return () => mocks.listeners.delete(name);
    },
  ),
}));
vi.mock("@/lib/updater", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/updater")>()),
  checkForUpdate: mocks.checkForUpdate,
  checkUpstreamUpdate: mocks.checkUpstreamUpdate,
  getUpstreamUpdateStatus: mocks.getUpstreamUpdateStatus,
}));
vi.mock("@/lib/toast", () => ({ toast: { info: mocks.info } }));
vi.mock("@/lib/api/settings", () => ({
  settingsApi: {
    getAutoUpdateStatus: vi.fn(async () => ({
      supported: true,
      enabled: false,
      downloading: false,
      ready: null,
      routingInUse: false,
    })),
  },
}));

let context: ReturnType<typeof useUpdate>;
function Probe() {
  context = useUpdate();
  return null;
}
const pending: UpstreamStatus = {
  currentVersion: "4.0.48",
  checked: true,
  error: null,
  releases: [{ version: "4.0.49", notes: "upstream notes", publishedAt: null }],
};

beforeEach(() => {
  localStorage.clear();
  mocks.listeners.clear();
  mocks.info.mockReset();
  mocks.checkForUpdate.mockReset().mockResolvedValue({ status: "up-to-date" });
  mocks.checkUpstreamUpdate
    .mockReset()
    .mockResolvedValue({ ...pending, releases: [] });
  mocks.getUpstreamUpdateStatus
    .mockReset()
    .mockResolvedValue({ ...pending, releases: [] });
});

describe("upstream update state", () => {
  it("receives upstream results independently when the application check fails", async () => {
    mocks.checkForUpdate.mockRejectedValue("app offline");
    render(
      <UpdateProvider>
        <Probe />
      </UpdateProvider>,
    );
    await waitFor(() => expect(context.upstreamStatus).not.toBeNull());
    await act(async () => {
      mocks.listeners.get("upstream-update-checked")!({ payload: pending });
      await expect(context.checkUpdate()).rejects.toBe("app offline");
    });
    expect(context.hasUpdate).toBe(false);
    expect(context.hasUpstreamUpdate).toBe(true);
    expect(context.upstreamStatus!.releases[0].notes).toBe("upstream notes");
  });

  it("restores cached results after rebuilding the window and reminds only once per latest version", async () => {
    mocks.getUpstreamUpdateStatus.mockResolvedValue(pending);
    const first = render(
      <UpdateProvider>
        <Probe />
      </UpdateProvider>,
    );
    await waitFor(() => expect(context.hasUpstreamUpdate).toBe(true));
    expect(mocks.info).toHaveBeenCalledTimes(1);
    first.unmount();
    render(
      <UpdateProvider>
        <Probe />
      </UpdateProvider>,
    );
    await waitFor(() => expect(context.hasUpstreamUpdate).toBe(true));
    expect(mocks.info).toHaveBeenCalledTimes(1);
    await act(async () => {
      mocks.listeners.get("upstream-update-checked")!({
        payload: { ...pending, releases: [] },
      });
    });
    expect(context.hasUpstreamUpdate).toBe(false);
  });

  it("checks upstream and app updates independently without blocking each other", async () => {
    let resolveApp!: (value: { status: "up-to-date" }) => void;
    let resolveUpstream!: (value: UpstreamStatus) => void;
    mocks.checkForUpdate.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveApp = resolve;
        }),
    );
    mocks.checkUpstreamUpdate.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpstream = resolve;
        }),
    );
    render(
      <UpdateProvider>
        <Probe />
      </UpdateProvider>,
    );
    await waitFor(() => expect(context.upstreamStatus).not.toBeNull());

    let upstreamPromise!: Promise<boolean>;
    act(() => {
      upstreamPromise = context.checkUpdate("upstream");
    });
    expect(mocks.checkUpstreamUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
    expect(context.isCheckingUpstream).toBe(true);
    expect(context.isCheckingApp).toBe(false);
    expect(context.checkingSource).toBe("upstream");

    let appPromise!: Promise<boolean>;
    act(() => {
      appPromise = context.checkUpdate("app");
    });
    expect(mocks.checkForUpdate).toHaveBeenCalledTimes(1);
    expect(context.isCheckingApp).toBe(true);
    expect(context.isCheckingUpstream).toBe(true);

    await act(async () => {
      resolveApp({ status: "up-to-date" });
      await appPromise;
    });
    expect(context.isCheckingApp).toBe(false);
    expect(context.isCheckingUpstream).toBe(true);
    expect(context.checkingSource).toBe("upstream");

    await act(async () => {
      resolveUpstream(pending);
      await upstreamPromise;
    });
    expect(context.isChecking).toBe(false);
    expect(context.isCheckingUpstream).toBe(false);
    expect(context.checkingSource).toBeNull();
    expect(context.hasUpstreamUpdate).toBe(true);
  });
});
