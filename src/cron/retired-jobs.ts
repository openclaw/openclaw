import { parseDurationMs } from "../cli/parse-duration.js";
import type { CronStoredJob } from "./types.js";

export function retiredJobRetentionMs(duration?: string): number | undefined {
  if (duration === undefined) {
    return 30 * 24 * 60 * 60 * 1000;
  }
  try {
    const ms = parseDurationMs(duration, { defaultUnit: "h" });
    return ms > 0 ? ms : undefined;
  } catch {
    return undefined;
  }
}

export function eligibleRetirementTime(job: CronStoredJob): number | undefined {
  const { state } = job;
  const retiredAtMs = state.retiredAtMs;
  if (
    job.enabled !== false ||
    job.lifetime !== "temporary" ||
    retiredAtMs === undefined ||
    !Number.isSafeInteger(retiredAtMs) ||
    retiredAtMs < 0 ||
    state.runningAtMs !== undefined ||
    state.runningReceiptId !== undefined ||
    state.queuedAtMs !== undefined ||
    state.restartResume !== undefined
  ) {
    return undefined;
  }
  return retiredAtMs;
}
