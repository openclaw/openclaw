import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";

/** A full worker queue is transient back-pressure: answer retryably, never with worker internals. */
export function workerOverloadedErrorShape(error: unknown, method: string): ErrorShape | undefined {
  return error instanceof WorkerTaskError && error.code === "overloaded"
    ? errorShape(ErrorCodes.UNAVAILABLE, "The Gateway is busy; retry shortly", {
        details: { method },
        retryable: true,
        retryAfterMs: 250,
      })
    : undefined;
}
