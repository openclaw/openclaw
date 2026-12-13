import { createSessionAutomationSchedule } from "../../lib/cron/session-automation-schedule-loader.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { TemplateCatalogDetail } from "./templates-catalog-client.ts";

export function createTemplateAutomationSummary() {
  const schedule = createSessionAutomationSchedule();
  // Preview a new Add using the same browser zone sent in the Gateway handshake.
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (item: TemplateCatalogDetail["contents"]["automations"][number]): string => {
    const state = t(
      item.enabled ? "templatesCatalog.automationEnabled" : "templatesCatalog.automationDisabled",
    );
    if (!("timezone" in item)) {
      return `${schedule({ kind: "every", everyMs: item.schedule.everyMs })} · ${state}`;
    }
    const tz = deviceZone || item.timezone;
    return [schedule({ kind: "cron", expr: item.schedule, tz }), tz, state].join(" · ");
  };
}
