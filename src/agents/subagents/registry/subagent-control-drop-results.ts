import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import {
  listPendingSubagentHistorySaveRunIds,
  waitForSubagentHistorySaves,
} from "../completion/subagent-completion-admission.store.js";
import {
  captureSubagentControllerInputWithdrawal,
  cancelClaimedSubagentControllerInputs,
  hasSubagentControllerInput,
} from "./subagent-controller-inputs.js";
import { hasPendingRequesterDelivery, pendingLateExecRunId } from "./subagent-delivery-state.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { createSubagentRetirementBatch } from "./subagent-registry-persistence.js";
import { retireSubagentObligations } from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import type { SubagentStopMark } from "./subagent-stop-mark.js";

type Withdrawal = ReturnType<typeof captureSubagentControllerInputWithdrawal>;

export function isUndeliveredSubagentResult(entry: SubagentRunRecord): boolean {
  return (
    entry.execution.status === "terminal" &&
    entry.cleanupCompletedAt === undefined &&
    !isSubagentPausedByYield(entry) &&
    !pendingLateExecRunId(entry) &&
    hasPendingRequesterDelivery(entry)
  );
}

export function listUndeliveredSubagentResults(mark: SubagentStopMark): SubagentRunRecord[] {
  return [...subagentRuns.values()].filter(
    (entry) => isUndeliveredSubagentResult(entry) && mark.covers(entry),
  );
}

function listCoveredHistorySaveRunIds(
  mark: SubagentStopMark,
  priorRunIds: Iterable<string>,
): string[] {
  const runIds = new Set(priorRunIds);
  for (const runId of listPendingSubagentHistorySaveRunIds()) {
    const entry = subagentRuns.get(runId);
    if (entry && mark.covers(entry)) {
      runIds.add(runId);
    }
  }
  return [...runIds];
}

type ResultSelection = {
  mark: SubagentStopMark;
  ownsEarlierWake?: (entry: SubagentRunRecord) => boolean;
};

export function shouldDropCoveredResult(entry: SubagentRunRecord, selection: ResultSelection) {
  return (
    !entry.requesterSettleWake ||
    (selection.mark.isRoot(entry) && selection.ownsEarlierWake?.(entry) === true)
  );
}

export function holdWaitingSubagentResults(
  params: ResultSelection & {
    dropErrors: Map<string, string>;
    unstoppable: Set<string>;
    assertCurrent?: () => void;
  },
) {
  const listWaiting = () =>
    listUndeliveredSubagentResults(params.mark).filter(
      (entry) => !entry.requesterSettleWake && !params.unstoppable.has(entry.runId),
    );
  const withdrawals = new Map<string, NonNullable<Withdrawal>>();
  for (const entry of listWaiting()) {
    const withdrawal = captureSubagentControllerInputWithdrawal(entry);
    if (withdrawal) {
      withdrawals.set(entry.runId, withdrawal);
    }
  }
  return {
    release() {
      for (const withdrawal of withdrawals.values()) {
        withdrawal.release();
      }
      withdrawals.clear();
    },
    async drop(onSaveWait?: (save: Promise<unknown>) => void) {
      const undelivered = listUndeliveredSubagentResults(params.mark);
      const retirementBatch = createSubagentRetirementBatch(captureOpenClawStateWorkerContext());
      let dropped = 0;
      const waiting = undelivered.filter(
        (entry) => !params.unstoppable.has(entry.runId) && shouldDropCoveredResult(entry, params),
      );
      const results = await Promise.allSettled(
        waiting.map(async (entry) => {
          const withdrawal = withdrawals.get(entry.runId);
          withdrawals.delete(entry.runId);
          try {
            params.assertCurrent?.();
            const retired = await retireSubagentObligations(entry, () => params.assertCurrent?.(), {
              requesterNotified: true,
              retirePendingDelivery: true,
              keepUndeliveredResult: true,
              retirementBatch,
              withdrawal,
            });
            if (retired && params.mark.isRoot(entry)) {
              dropped += 1;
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
      await waitForSubagentHistorySaves(
        listCoveredHistorySaveRunIds(
          params.mark,
          undelivered.map((entry) => entry.runId),
        ),
        onSaveWait,
      );
      const claimed = listWaiting().filter(hasSubagentControllerInput);
      if (claimed.length > 0) {
        params.assertCurrent?.();
        await cancelClaimedSubagentControllerInputs(claimed);
        for (const entry of claimed.filter(hasSubagentControllerInput)) {
          params.unstoppable.add(entry.runId);
        }
      }
      return dropped;
    },
  };
}
