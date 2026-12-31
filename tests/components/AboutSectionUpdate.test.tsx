import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AboutSection } from "@/components/settings/AboutSection";
import { settingsApi } from "@/lib/api";
import { toast } from "sonner";
import { createTestQueryClient } from "../utils/testQueryClient";

function render(ui: ReactElement) {
  const client = createTestQueryClient();
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

const updateState = vi.hoisted(() => ({
  hasUpdate: true,
  updateInfo: { currentVersion: "3.20.1", availableVersion: "3.20.2-1" },
  checkUpdate: vi.fn(),
  resetDismiss: vi.fn(),
  isChecking: false,
  checkingSource: null as "app" | "upstream" | null,
  upstreamStatus: null as {
    currentVersion: string;
    checked: boolean;
    error: string | null;
    releases: Array<{
      version: string;
      notes: string;
      publishedAt: string | null;
    }>;
  } | null,
}));

vi.mock("@/contexts/UpdateContext", () => ({ useUpdate: () => updateState }));
vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn().mockResolvedValue("3.20.1"),
}));
vi.mock("@/lib/api", () => ({
  settingsApi: {
    get: vi.fn().mockResolvedValue({}),
    getToolVersions: vi.fn().mockResolvedValue([]),
    probeToolInstallations: vi.fn().mockResolvedValue([]),
    checkUpdates: vi.fn().mockResolvedValue(undefined),
    installUpdateAndRestart: vi.fn().mockResolvedValue(false),
    openPortableUpdateDownload: vi.fn().mockResolvedValue(undefined),
    hasGitHubUpdateToken: vi.fn().mockResolvedValue(false),
    setGitHubUpdateToken: vi.fn().mockResolvedValue(true),
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

beforeEach(() => {
  updateState.hasUpdate = true;
  updateState.isChecking = false;
  updateState.checkingSource = null;
  updateState.upstreamStatus = null;
  updateState.checkUpdate.mockReset().mockResolvedValue(false);
  vi.mocked(settingsApi.openPortableUpdateDownload)
    .mockReset()
    .mockResolvedValue(undefined);
  vi.mocked(settingsApi.installUpdateAndRestart)
    .mockReset()
    .mockResolvedValue(false);
});

describe("AboutSection application updates", () => {
  it("uses the existing in-app install and restart flow only after clicking update", async () => {
    render(<AboutSection isPortable={false} />);
    expect(settingsApi.installUpdateAndRestart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "settings.updateTo" }));
    await waitFor(() =>
      expect(settingsApi.installUpdateAndRestart).toHaveBeenCalledTimes(1),
    );
    expect(updateState.resetDismiss).toHaveBeenCalledTimes(1);
    expect(settingsApi.checkUpdates).not.toHaveBeenCalled();
  });

  it("opens the portable artifact for the available version", async () => {
    render(<AboutSection isPortable />);
    fireEvent.click(screen.getByRole("button", { name: "settings.updateTo" }));
    await waitFor(() =>
      expect(settingsApi.openPortableUpdateDownload).toHaveBeenCalledWith(
        "3.20.2-1",
      ),
    );
    expect(settingsApi.checkUpdates).not.toHaveBeenCalled();
    expect(settingsApi.installUpdateAndRestart).not.toHaveBeenCalled();
  });

  it("shows anonymous rate-limit errors during manual checks", async () => {
    updateState.hasUpdate = false;
    updateState.checkUpdate.mockRejectedValue(
      "匿名请求已达到限额，请配置 GitHub API Token",
    );
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<AboutSection isPortable={false} />);
    fireEvent.click(
      screen.getByRole("button", { name: "settings.checkForUpdates" }),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("settings.checkUpdateFailed", {
        description: "匿名请求已达到限额，请配置 GitHub API Token",
        closeButton: true,
      }),
    );
    errorLog.mockRestore();
  });

  it("opens release notes for the available self revision", async () => {
    render(<AboutSection isPortable={false} />);
    fireEvent.click(
      screen.getByRole("button", { name: "settings.releaseNotes" }),
    );
    await waitFor(() =>
      expect(settingsApi.checkUpdates).toHaveBeenCalledWith("3.20.2-1"),
    );
  });

  it("renders upstream updates at the end of the About card after auto-update and action links", () => {
    updateState.hasUpdate = false;
    updateState.upstreamStatus = {
      currentVersion: "4.0.56",
      checked: true,
      error: null,
      releases: [],
    };
    render(
      <AboutSection isPortable={false} onAutoSave={vi.fn(async () => true)} />,
    );
    const autoUpdateToggle = screen.getByRole("switch", {
      name: "autoUpdate.toggle",
    });
    const releaseNotesButton = screen.getByRole("button", {
      name: "settings.releaseNotes",
    });
    const upstreamTitle = screen.getByText("upstreamUpdate.title");
    expect(
      autoUpdateToggle.compareDocumentPosition(upstreamTitle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      releaseNotesButton.compareDocumentPosition(upstreamTitle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows the spinning checking state only on the button that triggered the check", () => {
    updateState.hasUpdate = false;
    updateState.isChecking = true;
    updateState.checkingSource = "upstream";
    updateState.upstreamStatus = {
      currentVersion: "4.0.56",
      checked: true,
      error: null,
      releases: [],
    };
    const { rerender } = render(<AboutSection isPortable={false} />);

    const appButtonWhenUpstreamChecks = screen.getByRole("button", {
      name: "settings.checkForUpdates",
    });
    const upstreamButtonWhenUpstreamChecks = screen.getByRole("button", {
      name: "settings.checking",
    });
    expect(
      appButtonWhenUpstreamChecks.querySelector(".animate-spin"),
    ).toBeNull();
    expect(
      upstreamButtonWhenUpstreamChecks.querySelector(".animate-spin"),
    ).not.toBeNull();
    expect(
      appButtonWhenUpstreamChecks.compareDocumentPosition(
        upstreamButtonWhenUpstreamChecks,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    updateState.checkingSource = "app";
    rerender(<AboutSection isPortable={false} />);
    const appButtonWhenAppChecks = screen.getByRole("button", {
      name: "settings.checking",
    });
    const upstreamButtonWhenAppChecks = screen.getByRole("button", {
      name: "settings.checkForUpdates",
    });
    expect(
      appButtonWhenAppChecks.querySelector(".animate-spin"),
    ).not.toBeNull();
    expect(
      upstreamButtonWhenAppChecks.querySelector(".animate-spin"),
    ).toBeNull();
    expect(
      appButtonWhenAppChecks.compareDocumentPosition(
        upstreamButtonWhenAppChecks,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
