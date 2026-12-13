import { createSessionAutomationSchedule } from "../../lib/cron/session-automation-schedule-loader.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { TemplateCatalogDetail } from "./templates-catalog-client.ts";

export function createTemplateAutomationSummary() {
  const schedule = createSessionAutomationSchedule();
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (item: TemplateCatalogDetail["contents"]["automations"][number]): string => {
    const tz = deviceZone || item.timezone;
    return [
      schedule({ kind: "cron", expr: item.schedule, tz }),
      tz,
      t(
        item.enabled ? "templatesCatalog.automationEnabled" : "templatesCatalog.automationDisabled",
      ),
    ].join(" · ");
  };
}
