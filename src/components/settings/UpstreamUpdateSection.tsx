import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import { useUpdate } from "@/contexts/UpdateContext";
import { Button } from "@/components/ui/button";
import { SessionMarkdown } from "@/components/sessions/reader/SessionMarkdown";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";

export function UpstreamUpdateSection() {
  const { t } = useTranslation();
  const {
    upstreamStatus,
    checkUpdate,
    isCheckingUpstream: contextCheckingUpstream,
    checkingSource,
  } = useUpdate();
  if (!upstreamStatus) return null;
  const isCheckingUpstream =
    contextCheckingUpstream ?? checkingSource === "upstream";
  const { currentVersion, releases, error, checked } = upstreamStatus;
  const latest = releases[0]?.version;
  return (
    <div className="space-y-3 px-5 py-4 text-body">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <p className="font-medium text-fg-1">{t("upstreamUpdate.title")}</p>
          <p className="text-fg-2">
            {t("upstreamUpdate.baseline", { version: currentVersion })}
          </p>
          <p className="text-fg-2">
            {latest
              ? t("upstreamUpdate.pending", {
                  version: latest,
                  count: releases.length,
                })
              : t(
                  checked
                    ? "upstreamUpdate.upToDate"
                    : "upstreamUpdate.unchecked",
                )}
          </p>
        </div>
        <Button
          type="button"
          variant="neutral"
          size="compact"
          disabled={isCheckingUpstream}
          onClick={() => {
            void checkUpdate("upstream").catch((err) =>
              toast.error(t("settings.checkUpdateFailed"), {
                description: extractErrorMessage(err),
                closeButton: true,
              }),
            );
          }}
        >
          {isCheckingUpstream ? (
            <>
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              {t("settings.checking")}
            </>
          ) : (
            <>
              <RefreshCw className="h-3.5 w-3.5" />
              {t("settings.checkForUpdates")}
            </>
          )}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-danger-text">
          {t("upstreamUpdate.failed", { error })}
        </p>
      )}
      {latest && <p className="text-fg-2">{t("upstreamUpdate.reminder")}</p>}
      {releases.map((release) => (
        <details
          key={release.version}
          open
          className="rounded-control border border-border px-3 py-2"
        >
          <summary className="cursor-pointer font-medium text-fg-1">
            v{release.version}
            {release.publishedAt && (
              <span className="ms-2 font-normal text-fg-3">
                {release.publishedAt.slice(0, 10)}
              </span>
            )}
          </summary>
          <div className="mt-3">
            <SessionMarkdown
              content={release.notes || t("upstreamUpdate.noNotes")}
            />
          </div>
          <Button
            variant="ghost"
            size="compact"
            className="mt-2"
            onClick={() => {
              void invoke("open_external", {
                url: `https://github.com/farion1231/cc-switch/releases/tag/v${release.version}`,
              }).catch((err) => toast.error(extractErrorMessage(err)));
            }}
          >
            {t("upstreamUpdate.openRelease")}
          </Button>
        </details>
      ))}
    </div>
  );
}
