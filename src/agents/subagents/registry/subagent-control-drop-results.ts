import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import {
  isSubagentDeliveryClosed,
  pendingLateExecRunId,
  resultsBeingRead,
} from "./subagent-delivery-state.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { createSubagentRetirementBatch } from "./subagent-registry-persistence.js";
import { retireSubagentObligations } from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import type { SubagentStopMark } from "./subagent-stop-mark.js";

export function isUndeliveredSubagentResult(entry: SubagentRunRecord): boolean {
  return (
    entry.execution.status === "terminal" &&
    (entry.cleanupCompletedAt === undefined || entry.killReconciliation !== undefined) &&
    !isSubagentPausedByYield(entry) &&
    !pendingLateExecRunId(entry) &&
    entry.expectsCompletionMessage !== false &&
    !isSubagentDeliveryClosed(entry) &&
    !resultsBeingRead.has(entry.runId) &&
    (entry.delivery?.status ?? "pending") === "pending"
  );
}

export function listUndeliveredSubagentResults(mark: SubagentStopMark): SubagentRunRecord[] {
  return [...subagentRuns.values()].filter(
    (entry) => isUndeliveredSubagentResult(entry) && mark.covers(entry),
  );
}

/** Takes back the finished results that Stop covers. Returns how many of its own the chat misses. */
export async function dropUndeliveredSubagentResults(params: {
  mark: SubagentStopMark;
  dropErrors: Map<string, string>;
  unstoppable: ReadonlySet<string>;
  onCancelled?: (entry: SubagentRunRecord) => void;
  assertCurrent?: () => void;
}): Promise<number> {
  const retirementBatch = createSubagentRetirementBatch(captureOpenClawStateWorkerContext());
  let dropped = 0;
  const results = await Promise.allSettled(
    listUndeliveredSubagentResults(params.mark)
      .filter((entry) => !params.unstoppable.has(entry.runId))
      .map(async (entry) => {
        try {
          const missed = await retireSubagentObligations(entry, () => params.assertCurrent?.(), {
            dropResult: true,
            keepUndeliveredResult: true,
            retirementBatch,
          });
          if (missed) {
            params.onCancelled?.(entry);
            dropped += params.mark.isRoot(entry) ? 1 : 0;
          }
        } catch (error) {
          params.dropErrors.set(entry.runId, formatErrorMessage(error));
          throw error;
        }
      }),
  );
  for (const result of results) {
    if (result.status === "rejected" && hasSqliteWorkerOutcomeUnknown(result.reason)) {
      throw result.reason;
    }
  }
  return dropped;
}
