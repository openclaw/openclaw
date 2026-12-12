import type { Deferred } from "../shared/deferred.js";
import { isAbortError } from "./abort-signal.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import { extractErrorCode } from "./errors.js";

/** True for an intentional cancellation that does not need a refresh warning. */
export function settleUsageCostReadersAfterInterruption(
  readers: Map<string, Deferred>,
  signal: AbortSignal,
  error: unknown,
): boolean {
  if (!(error instanceof AggregateError)) {
    // Warn on exhausted workers, but let report readers fall back to committed totals.
    if (
      collectNestedErrorCandidates(error).some(
        (cause) => extractErrorCode(cause) === "ERR_WORKER_OUT_OF_MEMORY",
      )
    ) {
      return false;
    }
    if (error === signal.reason || isAbortError(error)) {
      return true;
    }
  }
  for (const completion of readers.values()) {
    completion.reject(error);
  }
  readers.clear();
  return false;
}

export function finishUsageCostReaders(readers: Map<string, Deferred>, interrupted: boolean): void {
  for (const completion of readers.values()) {
    if (interrupted) {
      completion.resolve();
    } else {
      completion.reject(
        new Error("Usage refresh ended before the requested session was refreshed"),
      );
    }
  }
}
