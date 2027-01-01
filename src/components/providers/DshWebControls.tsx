import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2, Play, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import { dshApi, type DshWebStatus } from "@/lib/api/dsh";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";

export const DSH_WEB_STATUS_KEY = ["dsh-web-status"] as const;

/** The renderer only controls the backend-owned process; it does not own it. */
export function DshWebControls() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: DSH_WEB_STATUS_KEY,
    queryFn: dshApi.webStatus,
    refetchInterval: 1000,
  });
  const action = useMutation({
    mutationFn: (action: "start" | "stop" | "open") =>
      action === "start"
        ? dshApi.startWeb()
        : action === "stop"
          ? dshApi.stopWeb()
          : dshApi.openWeb(),
    onSuccess: (next: DshWebStatus) =>
      queryClient.setQueryData(DSH_WEB_STATUS_KEY, next),
    onError: (error) =>
      toast.error(extractErrorMessage(error) || t("dshWeb.failed")),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: DSH_WEB_STATUS_KEY }),
  });
  const phase = status.data?.phase ?? "stopped";
  const running = phase === "running";
  const transitioning = phase === "starting" || phase === "stopping";
  const busy = status.isLoading || transitioning || action.isPending;
  const toggleText =
    phase === "starting"
      ? t("dshWeb.starting")
      : phase === "stopping"
        ? t("dshWeb.stopping")
        : running
          ? t("dshWeb.stop")
          : t("dshWeb.start");

  return (
    <>
      <HoverTip content={status.data?.error ?? t("dshWeb.backgroundHint")}>
        <Button
          variant="quiet"
          size="regular"
          disabled={busy}
          aria-label={toggleText}
          onClick={() => action.mutate(running ? "stop" : "start")}
        >
          {transitioning ||
          (action.isPending && action.variables !== "open") ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : running ? (
            <Square className="h-3.5 w-3.5" />
          ) : (
            <Play className="h-3.5 w-3.5" />
          )}
          {toggleText}
        </Button>
      </HoverTip>
      <Button
        variant="quiet"
        size="regular"
        disabled={busy}
        onClick={() => action.mutate("open")}
      >
        {action.isPending && action.variables === "open" ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <ExternalLink className="h-3.5 w-3.5" />
        )}
        {t("dshWeb.open")}
      </Button>
    </>
  );
}
