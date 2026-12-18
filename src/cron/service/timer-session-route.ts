import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import type { CronStoredJob } from "../types.js";
import { isTimeScheduledJob } from "./jobs-scheduling.js";

export function noticeExposureThroughMs(job: CronStoredJob): number | undefined {
  return (
    job.state.exposedNoticeThroughMs ??
    (job.state.lastError === STARTUP_INTERRUPTED_ERROR &&
    job.state.unreadNoticeThroughMs === undefined
      ? job.state.lastRunAtMs
      : undefined)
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
