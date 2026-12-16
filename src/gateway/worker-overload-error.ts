import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";

export function transcriptWorkerMemoryErrorMessage(
  error: unknown,
  method: string,
): string | undefined {
  if (
    !(error instanceof WorkerTaskError) ||
    !error.message.includes("[task=sessionTranscript.") ||
    extractErrorCode(error.cause) !== "ERR_WORKER_OUT_OF_MEMORY"
  ) {
    return undefined;
  }
  switch (method) {
    case "sessions.search":
      return "OpenClaw reached its memory limit while searching chats. Try more specific keywords or search fewer chats.";
    case "sessions.usage":
    case "usage.cost":
      return "OpenClaw reached its memory limit while reading usage. Narrow the date range and try again.";
    default:
      return "OpenClaw reached its memory limit while reading chat history. Try a smaller history window if available.";
  }
}

/** Translate known worker capacity failures to operator-facing errors. */
export function workerCapacityErrorShape(error: unknown, method: string): ErrorShape | undefined {
  const memoryMessage = transcriptWorkerMemoryErrorMessage(error, method);
  if (memoryMessage) {
    return errorShape(ErrorCodes.UNAVAILABLE, memoryMessage);
  }
  return error instanceof WorkerTaskError && error.code === "overloaded"
    ? errorShape(ErrorCodes.UNAVAILABLE, "The Gateway is busy; retry shortly", {
        details: { method },
        retryable: true,
        retryAfterMs: 250,
      })
    : undefined;
}
