import type { CronCompactJob, CronJob, CronRunStatus } from "../api/types.ts";

type CronJobLastRunStatus = CronRunStatus | "unknown";
type CronStatusJob = {
  enabled: boolean;
  state?: Pick<
    CronJob["state"],
    "lastRunStatus" | "lastStatus" | "runningAtMs" | "autoDisabled" | "lastMeaningfulResult"
  >;
};

export function resolveCronJobLastRunStatus(
  job: Pick<CronStatusJob, "state">,
): CronJobLastRunStatus {
  return job.state?.lastRunStatus ?? job.state?.lastStatus ?? "unknown";
}

export function isCronJobRunning(job: Pick<CronStatusJob, "state">): boolean {
  const runningAtMs = job.state?.runningAtMs;
  return typeof runningAtMs === "number" && Number.isFinite(runningAtMs);
}

export function resolveCronJobAttention(
  job: CronStatusJob,
): "error" | "blocked" | "needs_attention" | undefined {
  if (job.state?.autoDisabled) {
    return "error";
  }
  if (!job.enabled) {
    return undefined;
  }
  if (resolveCronJobLastRunStatus(job) === "error") {
    return "error";
  }
  const outcome = job.state?.lastMeaningfulResult?.outcome;
  return outcome === "blocked" || outcome === "needs_attention" ? outcome : undefined;
}

export function hasMissedCronDelivery(
  job: Partial<
    Pick<
      CronCompactJob,
      "lastRunStatus" | "lastDeliveryStatus" | "deliverySuppressionReason" | "lastDeliveryError"
    >
  >,
): boolean {
  return (
    job.lastRunStatus === "ok" &&
    job.lastDeliveryStatus === "not-delivered" &&
    job.deliverySuppressionReason === undefined &&
    Boolean(job.lastDeliveryError?.trim())
  );
}
