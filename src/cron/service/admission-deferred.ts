import type { CronJob, CronJobExecutionResult } from "../types.js";

export const CRON_ADMISSION_DEFERRED_RECEIPT_ERROR = "cron: admission deferred";

export function hasUnstartedCronAdmission(result: CronJobExecutionResult): boolean {
  return (
    result.status === "skipped" &&
    result.admissionDeferred === true &&
    result.executionStarted === false &&
    result.delivered !== true &&
    result.deliveryAttempted !== true &&
    result.triggerEval === undefined
  );
}

export function isDeferredCronAdmission(
  job: Pick<CronJob, "schedule">,
  result: CronJobExecutionResult,
): boolean {
  return (
    hasUnstartedCronAdmission(result) &&
    (job.schedule.kind === "at" ||
      job.schedule.kind === "every" ||
      job.schedule.kind === "cron" ||
      (job.schedule.kind === "stream" && result.admissionDeferredReason === "busy"))
  );
}
