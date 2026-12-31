import { dropParkedGoal } from "../../../auto-reply/reply/goal-continuation.js";
import { getCurrentSessionControllerOwner } from "../../../sessions/session-controller.context.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "../../../sessions/session-controller.identity.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { matchesSubagentChildSessionOwner } from "./subagent-child-owner-match.js";
import { pausedBeforeKillAt } from "./subagent-control-kill-intent.js";
import {
  cancelLateExecCompletion,
  isSubagentDeliveryClosed,
  resultsBeingRead,
} from "./subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { updateSubagentArchiveAtMs } from "./subagent-registry-helpers.js";
import type { SubagentLifecycleObligationContext } from "./subagent-registry-lifecycle-context.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  type SubagentRetirementBatch,
} from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  hasRequesterTurnYielded,
  isSubagentPausedByYield,
} from "./subagent-requester-turn-custody.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";

/**
 * Ends what a stopped helper still owes its parent. Marking the run also takes back its saved result
 * (see result.ts), unless a turn already reads it. Returns whether the parent now misses something
 * it was waiting for.
 */
export async function retireSubagentObligationsInContext(
  context: SubagentLifecycleObligationContext,
  entry: SubagentRunRecord,
  assertCurrent: () => void,
  options: {
    /** Stop: the parent must not get the result. */
    dropResult?: boolean;
    /** The helper runs on, but no longer for this parent. */
    detachRequester?: boolean;
    /** Keeps a dropped result readable in the helper's own chat. */
    keepUndeliveredResult?: boolean;
    retirementBatch?: SubagentRetirementBatch;
  } = {},
): Promise<boolean> {
  assertCurrent();
  const detach = options.detachRequester === true;
  const drop =
    detach ||
    (!resultsBeingRead.has(entry.runId) &&
      (options.dropResult === true || isStoppedByItsParent(entry)));
  const stateContext = options.retirementBatch?.context ?? captureOpenClawStateWorkerContext();
  const retired = await mutateSubagentRuns(
    [entry.runId],
    (rows) => {
      const current = rows.get(entry.runId);
      const ended = current?.execution.status === "terminal" && !isSubagentPausedByYield(current);
      if (!current || !isSameSubagentRunOwner(current, entry) || !(ended || detach)) {
        return { value: undefined };
      }
      const next = { ...current };
      const open = !isSubagentDeliveryClosed(current);
      const owed = open && current.delivery?.status !== "delivered";
      const cancelledLate = cancelLateExecCompletion(next, current);
      const missedLate = cancelledLate && open;
      if (!drop) {
        return {
          value: { missed: missedLate, parentPaused: false },
          postimages: cancelledLate ? new Map([[next.runId, next]]) : undefined,
        };
      }
      const parentPaused = hasRequesterTurnYielded(current);
      const missed =
        missedLate || (owed && (parentPaused || current.expectsCompletionMessage === true));
      if (current.delivery?.status !== "delivered") {
        next.delivery = { ...current.delivery, status: "not_required" };
      }
      if (
        missed &&
        options.keepUndeliveredResult &&
        current.cleanup === "delete" &&
        current.endedReason !== SUBAGENT_ENDED_REASON_KILLED
      ) {
        next.delivery = { status: "not_required", ...next.delivery, discardedAt: Date.now() };
        next.retireAfterSettle = undefined;
        updateSubagentArchiveAtMs(next, context.options.getRuntimeConfig());
      }
      if (options.dropResult && current.killReconciliation) {
        next.killReconciliation = { ...current.killReconciliation, suppressTaskDelivery: true };
      }
      if (detach) {
        next.expectsCompletionMessage = false;
        next.completion = { ...current.completion, required: false };
      }
      if (ended) {
        next.suppressCompletionDelivery = true;
      }
      next.requesterTurnYielded = undefined;
      return {
        value: { missed, parentPaused },
        postimages: new Map([[next.runId, next]]),
      };
    },
    {
      runs: context.options.runs,
      context: stateContext,
      commit: options.retirementBatch?.commit,
      assertCurrent,
    },
  );
  if (!retired) {
    return false;
  }
  const current = getCurrentSubagentRunOwner(context.options.runs, entry);
  if (!drop) {
    if (
      current?.killReconciliation &&
      (hasRequesterTurnYielded(current) || pausedBeforeKillAt(current) !== undefined)
    ) {
      context.options.confirmProvisionalKill(current);
    }
    return retired.missed;
  }
  if (retired.parentPaused) {
    dropParkedGoal(entry.requesterSessionKey, {
      storePath: entry.requesterStorePath,
      agentId: entry.requesterAgentId,
    });
  }
  if (
    current?.execution.status === "terminal" &&
    isSubagentDeliveryClosed(current) &&
    !current.cleanupCompletedAt &&
    !current.cleanupHandled
  ) {
    context.scheduleResume(current, 0, stateContext, { waitForRegistryOutcome: true });
  }
  if (current?.killReconciliation) {
    context.options.confirmProvisionalKill(current);
  }
  context.resumeAncestorCleanup(current ?? entry);
  return retired.missed;
}

/** The parent's own running turn stopped the helper, so it already knows. */
function isStoppedByItsParent(entry: SubagentRunRecord): boolean {
  const caller = getCurrentSessionControllerOwner();
  if (!caller || caller.result || !isCurrentSessionControllerOperation(caller)) {
    return false;
  }
  const target = getSessionControllerEntryForOperation(caller).target;
  return (
    target !== undefined &&
    entry.requesterStorePath ===
      (getReplyOperationSessionReader(caller)?.database.path ??
        target.physicalStorePath ??
        target.storeScope) &&
    matchesSubagentChildSessionOwner(
      { childSessionKey: entry.requesterSessionKey, childAgentId: entry.requesterAgentId },
      caller.key,
      caller.agentId,
    )
  );
}
