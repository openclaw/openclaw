import { t } from "../../../lib/reactive/i18n.ts";

export function QuotaForecast(props: { time: string }) {
  return (
    <span class="context-usage__limit-forecast" aria-hidden="true">
      {t("chat.composer.contextUsage.runsOut", { time: props.time })}
    </span>
  );
}
