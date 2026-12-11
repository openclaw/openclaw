import type { CronJob } from "../api/types.ts";
import { t } from "../lib/reactive/i18n.ts";
import { showConfirmDialog } from "./confirm-dialog.ts";

export function confirmCronJobRemoval(job: Pick<CronJob, "name" | "displayName">) {
  return showConfirmDialog({
    title: t("cron.actions.removeConfirmTitle", { name: job.displayName ?? job.name }),
    message: t("cron.actions.removeConfirmMessage"),
    confirmLabel: t("cron.actions.remove"),
    danger: true,
  });
}
