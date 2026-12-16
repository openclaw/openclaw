import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import type { CronCompactJob, CronJob } from "../../api/types.ts";
import type { Runtime } from "./inventory-connection.ts";

export function applyFullCronRuntime(previous: CronJob, event: Omit<Runtime, "revision">): CronJob {
  return {
    ...previous,
    ...event.lastDelivery,
    updatedAtMs: event.job.updatedAtMs,
    state: {
      ...previous.state,
      nextRunAtMs: event.job.state.nextRunAtMs,
      lastRunAtMs: event.job.state.lastRunAtMs,
      lastRunStatus: event.job.state.lastRunStatus,
      lastStatus: event.job.state.lastStatus,
      runningAtMs: event.job.state.runningAtMs,
      oneShotEnded: event.job.state.oneShotEnded,
      autoDisabled: event.job.state.autoDisabled,
      admissionDeferred: event.job.state.admissionDeferred,
      lastDurationMs: event.job.state.lastDurationMs,
      lastMeaningfulResult: event.job.state.lastMeaningfulResult,
      proactiveOptInPending: event.job.state.proactiveOptInPending,
      scriptOffer: event.job.state.scriptOffer,
      lastTriggerEvalAtMs: event.job.state.lastTriggerEvalAtMs,
      ...event.lastDelivery,
      ...(event.action === "finished"
        ? { lastError: event.error, lastDurationMs: event.durationMs }
        : {}),
    },
  };
}

export function applyCompactCronRuntime(
  previous: CronCompactJob,
  event: Omit<Runtime, "revision">,
): CronCompactJob {
  const runtime = event.job.state;
  return {
    ...previous,
    updatedAtMs: event.job.updatedAtMs,
    nextRunAt: timestampMsToIsoString(runtime.nextRunAtMs) ?? null,
    nextRunAtMs: runtime.nextRunAtMs ?? null,
    lastRunAt: timestampMsToIsoString(runtime.lastRunAtMs) ?? null,
    lastRunAtMs: runtime.lastRunAtMs ?? null,
    lastRunStatus: runtime.lastRunStatus ?? runtime.lastStatus ?? null,
    runningAtMs: runtime.runningAtMs,
    oneShotEnded: runtime.oneShotEnded,
    autoDisabled: runtime.autoDisabled,
    admissionDeferred: runtime.admissionDeferred,
    lastDurationMs: runtime.lastDurationMs,
    lastMeaningfulResult: runtime.lastMeaningfulResult,
    proactiveOptInPending: runtime.proactiveOptInPending,
    scriptOffer: runtime.scriptOffer,
    lastTriggerEvalAtMs: runtime.lastTriggerEvalAtMs,
    ...event.lastDelivery,
    ...(event.action === "finished"
      ? { lastRunError: event.error ?? null, lastDurationMs: event.durationMs }
      : {}),
  };
}
