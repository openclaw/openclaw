import { isGatewayRestartDraining } from "../../../process/gateway-work-admission.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import {
  resultsBeingRead,
  resultsReadSilently,
  resultsStopped,
} from "./subagent-delivery-state.js";
import {
  retireSupersededCleanupIfNeeded,
  beginSubagentCleanup,
  runDetachedCleanupAttempt,
} from "./subagent-registry-lifecycle-cleanup.js";
import type { SubagentLifecycleAnnounceCleanupContext } from "./subagent-registry-lifecycle-context.js";
import { finalizeSubagentCleanup } from "./subagent-registry-lifecycle-finalize-cleanup.js";
import { commitSubagentLifecycleMutation } from "./subagent-registry-lifecycle-persistence.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
} from "./subagent-registry-persistence.js";
import { retireSubagentObligationsInContext } from "./subagent-registry-retire-obligations.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { requesterTurnEnd } from "./subagent-requester-turn-liveness.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import { subagentStopsFinished } from "./subagent-stop-mark.js";

export const resumeAncestorCleanup = (
  context: SubagentLifecycleAnnounceCleanupContext,
  settledEntry: SubagentRunRecord,
) => {
  const params = context.options;
  const visited = [settledEntry];
  let requesterSessionKey = settledEntry.requesterSessionKey;
  let requesterAgentId = settledEntry.requesterAgentId;
  while (
    requesterSessionKey &&
    !visited.some((entry) =>
      matchesSubagentChildSessionOwner(entry, requesterSessionKey, requesterAgentId),
    )
  ) {
    const entry = params.getLatestRunForChildSession(
      requesterSessionKey,
      undefined,
      requesterAgentId,
    );
    if (!entry || params.runs.get(entry.runId) !== entry) {
      break;
    }
    visited.push(entry);
    requesterSessionKey = entry.requesterSessionKey;
    requesterAgentId = entry.requesterAgentId;
    const { runId } = entry;
    if (
      typeof entry.execution.endedAt !== "number" ||
      entry.cleanupCompletedAt ||
      entry.cleanupHandled ||
      context.cleanupFailureCounts.has(getSubagentRunRuntimeKey(entry)) ||
      params.suppressAnnounceForSteerRestart(entry)
    ) {
      continue;
    }
    params.resumedRuns.delete(getSubagentRunRuntimeKey(entry));
    params.resumeSubagentRun(runId);
  }
};

export const startSubagentAnnounceCleanupFlow = (
  context: SubagentLifecycleAnnounceCleanupContext,
  observedEntry: SubagentRunRecord,
): boolean => {
  const params = context.options;
  const publishedEntry = getCurrentSubagentRunOwner(params.runs, observedEntry);
  if (
    !publishedEntry ||
    publishedEntry.killReconciliation ||
    resolveSubagentChildAuthority(publishedEntry).status === "mismatch"
  ) {
    return false;
  }
  let entry = publishedEntry;
  const owesResult = () =>
    entry.expectsCompletionMessage !== false &&
    entry.suppressCompletionDelivery !== true &&
    entry.delivery?.status !== "delivered";
  const attempt = beginSubagentCleanup(context, entry.runId);
  if (!attempt) {
    return false;
  }
  const { cleanupGeneration, stateContext } = attempt;
  const assertCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    entry = getCurrentSubagentRunOwner(params.runs, entry) ?? entry;
    assertSubagentRegistryWriteOutcomeKnown([entry.runId], stateContext.admission);
    if (!context.isCleanupGenerationCurrent(entry, cleanupGeneration)) {
      throw new Error("Subagent cleanup generation changed before persistence.");
    }
  };
  const commit = async (
    mutate: (draft: SubagentRunRecord) => void | false,
    onPublished?: () => void,
  ) => {
    entry = await commitSubagentLifecycleMutation(context, {
      entry,
      stateContext,
      mutate,
      assertCurrent,
      onPublished,
    });
  };
  const waitsForChildren = async () => {
    const unfinished = () =>
      params.countPendingDescendantRuns(entry.childSessionKey, assertCurrent);
    if ((await unfinished()) === 0) {
      return false;
    }
    assertCurrent();
    await commit(
      (draft) => {
        draft.wakeOnDescendantSettle = true;
        draft.cleanupHandled = false;
      },
      () => params.resumedRuns.delete(getSubagentRunRuntimeKey(observedEntry)),
    );
    if ((await unfinished()) === 0) {
      assertCurrent();
      params.resumeSubagentRun(entry.runId);
    }
    return true;
  };
  const isStillCurrent = async () => {
    entry = getCurrentSubagentRunOwner(params.runs, entry) ?? entry;
    if (context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
      return true;
    }
    await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
    return false;
  };
  runDetachedCleanupAttempt(context, entry, attempt, async (releasePreparation) => {
    releasePreparation();
    if (entry.completionTarget === "parent" && owesResult()) {
      await requesterTurnEnd(entry);
      if (!(await isStillCurrent())) {
        return;
      }
    }
    if ((owesResult() || entry.wakeOnDescendantSettle) && (await waitsForChildren())) {
      return;
    }
    if (owesResult()) {
      await params.deliverSubagentResult(
        entry,
        entry.wakeOnDescendantSettle
          ? await params.captureSubagentCompletionReply(entry.childSessionKey, {
              outcome: entry.execution.outcome,
            })
          : undefined,
      );
      if (isGatewayRestartDraining()) {
        return;
      }
      if (!resultsBeingRead.has(entry.runId)) {
        await subagentStopsFinished(entry);
      }
    }
    if (!(await isStillCurrent())) {
      return;
    }
    if (owesResult() && resultsStopped.has(entry.runId)) {
      await retireSubagentObligationsInContext(context, entry, assertCurrent, {
        dropResult: true,
        keepUndeliveredResult: true,
      });
      assertCurrent();
    }
    resultsStopped.delete(entry.runId);
    resultsBeingRead.delete(entry.runId);
    const consumedPrivately = resultsReadSilently.delete(entry.runId);
    if (owesResult()) {
      await commit((draft) => {
        draft.delivery = {
          status: "delivered",
          deliveredAt: Date.now(),
          ...(consumedPrivately && { consumedPrivately }),
        };
      });
    }
    await finalizeSubagentCleanup(context, entry, cleanupGeneration, stateContext);
  });
  return true;
};
