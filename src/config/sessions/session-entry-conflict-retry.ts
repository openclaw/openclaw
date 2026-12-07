import { sleepWithAbort } from "../../infra/backoff.js";
import { SqliteSessionMutationConflictError } from "./session-mutation-conflict-error.js";

const SESSION_ENTRY_CONFLICT_RETRY_DELAY_MS = 250;

/** Matches worker-marshalled conflicts too: they keep the name when instanceof identity is lost. */
export function isSqliteSessionMutationConflictError(error: unknown): boolean {
  return (
    error instanceof SqliteSessionMutationConflictError ||
    (error instanceof Error && error.name === "SqliteSessionMutationConflictError")
  );
}

/**
 * Retries a session-entry patch once after a compare-and-swap conflict with a
 * concurrent session writer. The attempt must only prepare and commit the patch
 * against the freshest entry; it must never replay agent effects. The wait runs
 * outside the session-store writer lane so the competing commit can settle, and
 * cancellation interrupts the wait itself.
 */
export async function runWithSessionEntryConflictRetry<T>(
  attempt: () => Promise<T>,
  options?: {
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!isSqliteSessionMutationConflictError(error) || options?.signal?.aborted === true) {
      throw error;
    }
    await (options?.sleep ?? sleepWithAbort)(
      SESSION_ENTRY_CONFLICT_RETRY_DELAY_MS,
      options?.signal,
    );
    return await attempt();
  }
}
