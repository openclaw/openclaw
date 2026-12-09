import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";

/** Translate known worker capacity failures to operator-facing errors. */
export function workerCapacityErrorShape(error: unknown, method: string): ErrorShape | undefined {
  if (
    error instanceof WorkerTaskError &&
    error.message.includes("[task=sessionTranscript.") &&
    extractErrorCode(error.cause) === "ERR_WORKER_OUT_OF_MEMORY"
  ) {
    const message =
      method === "sessions.usage" || method === "usage.cost"
        ? "OpenClaw reached its memory limit while reading usage. Narrow the date range and try again."
        : "OpenClaw reached its memory limit while reading chat history. Try a smaller history window if available.";
    return errorShape(ErrorCodes.UNAVAILABLE, message);
  }
  return error instanceof WorkerTaskError && error.code === "overloaded"
    ? errorShape(ErrorCodes.UNAVAILABLE, "The Gateway is busy; retry shortly", {
        details: { method },
        retryable: true,
        retryAfterMs: 250,
      })
    : undefined;
}
