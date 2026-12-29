import type { InternalSessionEntry as SessionEntry } from "../../config/sessions.js";
import { updateSessionEntry } from "../../config/sessions/session-accessor.js";
import { logVerbose } from "../../globals.js";
import { isAbortError } from "../../infra/abort-signal.js";
import type {
  MemoryFlushOutcome,
  MemoryFlushResult,
  MemoryFlushRunParams,
} from "./agent-runner-memory.types.js";
import { truncateMemoryFlushErrorMessage } from "./memory-flush-errors.js";

const MAX_FLUSH_FAILURES = 3;

/** Notes saved ahead of a compaction leave no success record: they only clear earlier failures. */
export async function recordMemoryFlushSuccess(
  { sessionKey, storePath }: Pick<MemoryFlushRunParams, "sessionKey" | "storePath">,
  compactionCount: number | undefined,
  initialSessionEntry?: SessionEntry,
): Promise<MemoryFlushResult> {
  let sessionEntry = initialSessionEntry;
  if (storePath && sessionKey) {
    try {
      const updatedEntry = await updateSessionEntry(
        { storePath, sessionKey },
        async () => ({
          memoryFlush:
            compactionCount === undefined ? undefined : { kind: "succeeded", compactionCount },
        }),
        { skipMaintenance: true, takeCacheOwnership: true },
      );
      sessionEntry = updatedEntry ?? sessionEntry;
    } catch (error) {
      logVerbose(`failed to persist memory flush metadata: ${String(error)}`);
    }
  }
  return { sessionEntry, outcome: "completed" };
}

export async function recordMemoryFlushFailure(
  error: unknown,
  run: MemoryFlushRunParams,
  compactionCount: number,
  initialSessionEntry?: SessionEntry,
): Promise<MemoryFlushResult> {
  let sessionEntry = initialSessionEntry;
  let outcome: MemoryFlushOutcome = "failed";
  const failureLimit = run.recoveryContextTokenBudget === undefined ? MAX_FLUSH_FAILURES : 1;
  if (
    run.replyOperation?.abortSignal?.aborted ||
    run.abortSignal?.aborted ||
    run.attemptSignal?.aborted
  ) {
    logVerbose("memory flush cancelled by its owner");
    return { sessionEntry, outcome };
  }
  const truncatedError = truncateMemoryFlushErrorMessage(error);
  const { sessionKey, storePath } = run;
  if (!isAbortError(error) && storePath && sessionKey) {
    try {
      let failureCount = 0;
      const updatedEntry = await updateSessionEntry(
        { storePath, sessionKey },
        (currentEntry) => {
          failureCount =
            (currentEntry.memoryFlush?.kind === "failed"
              ? currentEntry.memoryFlush.failureCount
              : 0) + 1;
          return {
            memoryFlush:
              failureCount >= failureLimit
                ? { kind: "succeeded", compactionCount }
                : {
                    kind: "failed",
                    ...(currentEntry.memoryFlush?.compactionCount !== undefined
                      ? { compactionCount: currentEntry.memoryFlush.compactionCount }
                      : {}),
                    failureCount,
                  },
          };
        },
        { skipMaintenance: true, takeCacheOwnership: true },
      );
      if (updatedEntry) {
        sessionEntry = updatedEntry;
        if (run.sessionStore) {
          run.sessionStore[sessionKey] = updatedEntry;
        }
      } else {
        failureCount = 0;
      }
      logVerbose(
        `memory flush failed (attempt ${failureCount}/${failureLimit}): ${truncatedError}`,
      );
      if (updatedEntry && failureCount >= failureLimit) {
        outcome = "exhausted";
        logVerbose(
          `memory flush exhausted: skipping flush for this compaction cycle after ${failureCount} consecutive failures`,
        );
      }
    } catch (persistError) {
      logVerbose(`failed to persist memory flush failure metadata: ${String(persistError)}`);
    }
  } else {
    logVerbose(`memory flush run failed: ${String(error)}`);
  }
  return { sessionEntry, outcome };
}
