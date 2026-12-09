/** Shared state and owner notification for a cron job paused by scheduler policy. */
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { CronJob } from "../types.js";
import { cronNotificationJob } from "./notification-intents.js";
import type { DeferredCronNotifications } from "./state.js";

/** Records one canonical auto-disable fact and queues its owning-agent notification. */
export function autoDisableCronJob(params: {
  job: CronJob;
  atMs: number;
  consecutiveErrors: number;
  reason?: "auth-failures" | "schedule-errors";
  deferredNotifications?: DeferredCronNotifications;
}): void {
  const { job } = params;
  if (!job.enabled || job.state.autoDisabled) {
    return;
  }
  job.enabled = false;
  job.state.nextRunAtMs = undefined;
  const reason = params.reason ?? "schedule-errors";
  job.state.autoDisabled = {
    reason,
    atMs: params.atMs,
    consecutiveErrors: params.consecutiveErrors,
  };
  if (!params.deferredNotifications) {
    return; // Startup replay restores the recorded pause without notifying again.
  }
  const name = truncateUtf16Safe((job.name || job.id).replace(/\s+/g, " ").trim(), 120);
  params.deferredNotifications.push({
    kind: "auto-disabled",
    job: cronNotificationJob(job),
    text: [
      reason === "auth-failures"
        ? `Automation "${name}" paused after ${params.consecutiveErrors} consecutive authentication failures.`
        : `⚠️ Automation "${name}" was auto-disabled after ${params.consecutiveErrors} consecutive schedule errors.`,
      "Check automation history for details.",
      `Fix the underlying cause, then run \`openclaw automations enable ${job.id}\` to re-enable it.`,
    ].join("\n"),
  });
}
