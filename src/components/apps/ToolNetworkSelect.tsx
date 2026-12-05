import { useTranslation } from "react-i18next";
import type { ToolNetworkMode } from "@/lib/api/settings";
import { HelpTip } from "@/components/ui/help-tip";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function ToolNetworkSelect({
  value,
  onChange,
  disabled,
}: {
  value: ToolNetworkMode;
  onChange: (value: ToolNetworkMode) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-caption text-fg-2">
      <span>{t("appsPage.network.label")}</span>
      <Select
        value={value}
        onValueChange={(next) => onChange(next as ToolNetworkMode)}
        disabled={disabled}
      >
        <SelectTrigger
          className="h-7 w-[160px] text-caption"
          aria-label={t("appsPage.network.label")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(["app", "direct", "inherit"] as const).map((mode) => (
            <SelectItem key={mode} value={mode}>
              {t(`appsPage.network.${mode}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <HelpTip title={t("appsPage.network.label")}>
        {t("appsPage.network.hint")}
      </HelpTip>
    </div>
  );
}
