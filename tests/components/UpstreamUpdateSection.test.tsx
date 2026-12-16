import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UpstreamUpdateSection } from "@/components/settings/UpstreamUpdateSection";
import type { UpstreamStatus } from "@/lib/updater";

const state = vi.hoisted(() => ({
  upstreamStatus: null as UpstreamStatus | null,
  checkUpdate: vi.fn(),
  isChecking: false,
  checkingSource: null as "app" | "upstream" | null,
}));
vi.mock("@/contexts/UpdateContext", () => ({ useUpdate: () => state }));
vi.mock("@/components/sessions/reader/SessionMarkdown", () => ({
  SessionMarkdown: ({ content }: { content: string }) => <div>{content}</div>,
}));

beforeEach(() => {
  state.upstreamStatus = {
    currentVersion: "4.0.48",
    checked: true,
    error: null,
    releases: [
      {
        version: "4.0.50",
        notes: "Newest release details",
        publishedAt: "2026-12-10T00:00:00Z",
      },
      {
        version: "4.0.49",
        notes: "Intermediate release details",
        publishedAt: null,
      },
    ],
  };
  state.isChecking = false;
  state.checkingSource = null;
  state.checkUpdate.mockReset().mockResolvedValue(false);
});

describe("upstream release notes", () => {
  it("shows every pending release in full, including intermediate versions", () => {
    render(<UpstreamUpdateSection />);
    expect(screen.getByText("Newest release details")).toBeVisible();
    expect(screen.getByText("Intermediate release details")).toBeVisible();
    expect(document.querySelectorAll("details[open]")).toHaveLength(2);
  });

  it("keeps previous notes visible when checking upstream fails", () => {
    state.upstreamStatus!.error = "offline";
    render(<UpstreamUpdateSection />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "upstreamUpdate.failed",
    );
    expect(screen.getByText("Intermediate release details")).toBeVisible();
  });

  it("offers a combined recheck even when an application update is available", async () => {
    render(<UpstreamUpdateSection />);
    fireEvent.click(
      screen.getByRole("button", { name: "settings.checkForUpdates" }),
    );
    await waitFor(() =>
      expect(state.checkUpdate).toHaveBeenCalledWith("upstream"),
    );
  });

  it("shows checking spinner only when upstream check is active", () => {
    state.isChecking = true;
    state.checkingSource = "app";
    const { rerender } = render(<UpstreamUpdateSection />);
    const idleBtn = screen.getByRole("button", {
      name: "settings.checkForUpdates",
    });
    expect(idleBtn).toBeDisabled();
    expect(idleBtn.querySelector(".animate-spin")).toBeNull();

    state.checkingSource = "upstream";
    rerender(<UpstreamUpdateSection />);
    const spinningBtn = screen.getByRole("button", {
      name: "settings.checking",
    });
    expect(spinningBtn).toBeDisabled();
    expect(spinningBtn.querySelector(".animate-spin")).not.toBeNull();
  });
});
