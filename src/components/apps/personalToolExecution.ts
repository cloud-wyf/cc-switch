import { useSyncExternalStore } from "react";
import { settingsApi } from "@/lib/api";
import type {
  InstallMethod,
  ToolLifecycleProgress,
  ToolNetworkMode,
  ToolUninstallPlan,
  ToolUpdatePlan,
} from "@/lib/api/settings";
import type {
  ToolLifecycleAction,
  ToolName,
  ToolVersion,
  WslShellPreference,
} from "./useToolManagement";

export interface ToolProgress {
  stage:
    | ToolLifecycleProgress["stage"]
    | "preflight"
    | "confirming"
    | "verifying"
    | "completed"
    | "warning"
    | "failed"
    | "cancelled";
  logs: string[];
  networkMode: ToolNetworkMode;
}

let state: {
  networkMode: ToolNetworkMode;
  progress: Partial<Record<ToolName, ToolProgress>>;
} = { networkMode: "app", progress: {} };
const listeners = new Set<() => void>();
const getSnapshot = () => state;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish(next: typeof state) {
  state = next;
  listeners.forEach((listener) => listener());
}

export function useToolExecution() {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function setToolNetworkMode(networkMode: ToolNetworkMode) {
  publish({ ...state, networkMode });
}

export function startToolProgress(
  tools: ToolName[],
  action: ToolLifecycleAction,
) {
  const progress = { ...state.progress };
  for (const tool of tools) {
    progress[tool] = {
      stage: action === "install" ? "queued" : "preflight",
      logs: [],
      networkMode: state.networkMode,
    };
  }
  publish({ ...state, progress });
}

export function updateToolProgress(
  tool: ToolName,
  stage: ToolProgress["stage"],
  output?: string | null,
) {
  const previous = state.progress[tool];
  if (!previous) return;
  publish({
    ...state,
    progress: {
      ...state.progress,
      [tool]: {
        ...previous,
        stage,
        logs: output
          ? [
              ...previous.logs,
              ...output.split(/\r?\n/).map((line) => line.slice(0, 4096)),
            ].slice(-120)
          : previous.logs,
      },
    },
  });
}

export async function runToolExecution(
  tool: ToolName,
  action: ToolLifecycleAction,
  wslOverrides: Record<string, WslShellPreference>,
  options?: {
    uninstallPlan?: ToolUninstallPlan;
    confirmedUpdate?: string;
    installMethod?: InstallMethod;
    updatePlan?: ToolUpdatePlan;
  },
) {
  let receiveProgress = true;
  updateToolProgress(tool, "queued");
  try {
    await settingsApi.runToolLifecycleAction([tool], action, wslOverrides, {
      networkMode: state.progress[tool]?.networkMode ?? "app",
      ...(options?.uninstallPlan && { uninstallPlan: options.uninstallPlan }),
      ...(options?.confirmedUpdate && {
        confirmedUpdate: options.confirmedUpdate,
      }),
      ...(options?.installMethod && { installMethod: options.installMethod }),
      ...(options?.updatePlan && { updatePlan: options.updatePlan }),
      onProgress: (event) => {
        if (receiveProgress)
          updateToolProgress(tool, event.stage, event.output);
      },
    });
  } finally {
    receiveProgress = false;
  }
}

export function retainLatestVersions(
  tools: ToolVersion[],
  cached: ToolVersion[] | undefined,
): ToolVersion[] {
  return tools.map((tool) => ({
    ...tool,
    latest_version:
      cached?.find((previous) => previous.name === tool.name)?.latest_version ??
      null,
  }));
}
