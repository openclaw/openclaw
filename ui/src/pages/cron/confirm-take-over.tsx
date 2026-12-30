import type { CronJob } from "../../api/types.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { cronLostAccess } from "../../lib/cron/human-owner.ts";
import { t } from "../../lib/reactive/i18n.ts";

function describeCronWork({ payload, schedule, trigger }: CronJob): string {
  const command = (argv: string[]) => argv.map((part) => JSON.stringify(part)).join(" ");
  return [
    schedule.kind === "on-exit"
      ? schedule.command
      : schedule.kind === "stream"
        ? command(schedule.command)
        : undefined,
    trigger?.script,
    payload.kind === "command"
      ? command(payload.argv)
      : payload.kind === "script"
        ? payload.script
        : payload.kind === "systemEvent"
          ? payload.text
          : payload.message,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function confirmCronTakeOver(job: CronJob) {
  return showConfirmDialog({
    title: t("cron.owner.confirmTitle", { name: job.displayName ?? job.name }),
    message: t(
      job.enabled || cronLostAccess(job) ? "cron.owner.confirmOn" : "cron.owner.confirmOff",
    ),
    details: () => <pre class="cron-error-details__text">{describeCronWork(job)}</pre>,
    confirmLabel: t("cron.owner.takeOver"),
  });
}
