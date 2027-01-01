import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import type { InterruptedStartupRun } from "../store/run-recovery.types.js";
import { failureNotificationDeliveryFromJobState } from "./failure-alerts.js";
import { emit, type CronServiceState } from "./state.js";

export function emitInterruptedCronRun(
  state: CronServiceState,
  interrupted: InterruptedStartupRun,
): void {
  const job = state.store?.jobs.find((entry) => entry.id === interrupted.jobId);
  const event = {
    jobId: interrupted.jobId,
    action: "finished",
    job,
    status: "error",
    completionStatus: "failed",
    error: STARTUP_INTERRUPTED_ERROR,
    delivered: false,
    deliveryStatus: interrupted.deliveryStatus ?? "unknown",
    deliveryError:
      (interrupted.deliveryStatus ?? "unknown") === "unknown"
        ? STARTUP_INTERRUPTED_ERROR
        : undefined,
    failureNotificationDelivery: job ? failureNotificationDeliveryFromJobState(job) : undefined,
    runId: interrupted.runId,
    runAtMs: interrupted.runAtMs,
    durationMs: interrupted.durationMs,
    nextRunAtMs: job?.state.nextRunAtMs,
  } as const;
  emit(state, event);
}
