import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import type { CronStoredJob } from "../types.js";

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
