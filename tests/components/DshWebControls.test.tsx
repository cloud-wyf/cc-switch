import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DshWebControls } from "@/components/providers/DshWebControls";
import type { DshWebStatus } from "@/lib/api/dsh";
import { toast } from "@/lib/toast";
import { server } from "../msw/server";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn() } }));

let status: DshWebStatus;
let starts: number;
let stops: number;
let opens: number;

function renderControls() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <DshWebControls />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  status = { phase: "stopped", error: null };
  starts = stops = opens = 0;
  server.use(
    http.post("http://tauri.local/dsh_web_status", () =>
      HttpResponse.json(status),
    ),
    http.post("http://tauri.local/start_dsh_web", () => {
      starts += 1;
      status = { phase: "running", error: null };
      return HttpResponse.json(status);
    }),
    http.post("http://tauri.local/stop_dsh_web", () => {
      stops += 1;
      status = { phase: "stopped", error: null };
      return HttpResponse.json(status);
    }),
    http.post("http://tauri.local/open_dsh_web", () => {
      opens += 1;
      status = { phase: "running", error: null };
      return HttpResponse.json(status);
    }),
  );
});

describe("DshWebControls", () => {
  it("starts and stops through the native API and shows the returned running state", async () => {
    const user = userEvent.setup();
    renderControls();
    const start = await screen.findByRole("button", { name: "dshWeb.start" });
    await waitFor(() => expect(start).toBeEnabled());
    await user.click(start);
    const stop = await screen.findByRole("button", { name: "dshWeb.stop" });
    await waitFor(() => expect(stop).toBeEnabled());
    expect(starts).toBe(1);
    await user.click(stop);
    await screen.findByRole("button", { name: "dshWeb.start" });
    expect(stops).toBe(1);
  });

  it("opens the Web UI with one native call even when the service was stopped", async () => {
    const user = userEvent.setup();
    renderControls();
    const open = await screen.findByRole("button", { name: "dshWeb.open" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    await screen.findByRole("button", { name: "dshWeb.stop" });
    expect(opens).toBe(1);
    expect(starts).toBe(0);
  });

  it("disables both actions while the shared service is starting", async () => {
    status = { phase: "starting", error: null };
    renderControls();
    expect(
      await screen.findByRole("button", { name: "dshWeb.starting" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "dshWeb.open" })).toBeDisabled();
    expect(starts).toBe(0);
  });

  it("disables both actions while the shared service is stopping", async () => {
    status = { phase: "stopping", error: null };
    renderControls();
    expect(
      await screen.findByRole("button", { name: "dshWeb.stopping" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "dshWeb.open" })).toBeDisabled();
  });

  it("reports a startup error and keeps the actions available for retry", async () => {
    server.use(
      http.post("http://tauri.local/start_dsh_web", () =>
        HttpResponse.text("DSH startup failed", { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderControls();
    const start = await screen.findByRole("button", { name: "dshWeb.start" });
    await waitFor(() => expect(start).toBeEnabled());
    await user.click(start);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("DSH startup failed"),
    );
    await waitFor(() => expect(start).toBeEnabled());
  });

  it("reads a service started elsewhere and does not stop it when the renderer unmounts", async () => {
    status = { phase: "running", error: null };
    const view = renderControls();
    await screen.findByRole("button", { name: "dshWeb.stop" });
    expect(starts).toBe(0);
    view.unmount();
    expect(stops).toBe(0);
  });

  it("refreshes the running state after a tray action", async () => {
    status = { phase: "running", error: null };
    renderControls();
    await screen.findByRole("button", { name: "dshWeb.stop" });
    status = { phase: "stopped", error: null };
    await screen.findByRole("button", { name: "dshWeb.start" });
    expect(stops).toBe(0);
  });
});
