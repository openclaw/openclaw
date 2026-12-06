import { isRecord } from "../../utils.js";
import { readPositiveIntegerParam, readToolStringParam } from "./common.js";

const CRON_RUN_MAX_WAIT_MS = 10 * 60_000;
const CRON_RUN_ENQUEUE_TIMEOUT_MS = 60_000;

export function resolveCronRunWaitTimeoutMs(timeoutMs?: number): number {
  return Math.min(timeoutMs ?? 60_000, CRON_RUN_MAX_WAIT_MS);
}

export function resolveCronRunExecutionTimeoutMs(args: unknown): number | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  try {
    if (readToolStringParam(args, "action") !== "run") {
      return undefined;
    }
    return (
      resolveCronRunWaitTimeoutMs(readPositiveIntegerParam(args, "timeoutMs")) +
      CRON_RUN_ENQUEUE_TIMEOUT_MS
    );
  } catch {
    // Invalid input still reaches execute's validation under the ordinary watchdog.
    return undefined;
  }
}
