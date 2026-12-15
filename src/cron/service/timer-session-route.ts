import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import type { CronStoredJob } from "../types.js";
import { isTimeScheduledJob } from "./jobs-scheduling.js";

export function hasUnconfirmedNoticeDelivery(job: CronStoredJob): boolean {
  return (
    job.state.lastError === STARTUP_INTERRUPTED_ERROR ||
    (job.schedule.kind === "at" &&
      job.state.lastRunStatus === "error" &&
      job.state.unreadNoticeThroughMs === undefined)
  );
}

export function canReceiveDeferredSessionEvents(job: CronStoredJob): boolean {
  return (
    isTimeScheduledJob(job) &&
    preparesCronSessionEvents(job) &&
    (job.payload.kind !== "systemEvent" || job.sessionTarget === "main")
  );
}

export function preparesCronSessionEvents(job: CronStoredJob): boolean {
  return (
    !isPluginCommandCronJob(job) &&
    (job.payload.kind === "agentTurn" || job.payload.kind === "systemEvent") &&
    (job.sessionTarget === "main" || job.sessionTarget.startsWith("session:"))
  );
}

export function runsCronMainSessionRoute(
  effectiveJob: CronStoredJob,
  scheduledJob: CronStoredJob,
): boolean {
  return (
    !isPluginCommandCronJob(scheduledJob) &&
    (effectiveJob.sessionTarget === "main" ||
      (effectiveJob.sessionTarget.startsWith("session:") &&
        effectiveJob.payload.kind === "agentTurn"))
  );
}
