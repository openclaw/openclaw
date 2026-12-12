import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { loadSessionEntryByKey } from "../announce/subagent-announce-delivery.runtime.js";
import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { hasConsumedRequesterInput, isDeliverySuspended } from "./subagent-delivery-state.js";
import {
  retireSupersededCleanupIfNeeded,
  beginSubagentCleanup,
  runDetachedCleanupAttempt,
} from "./subagent-registry-lifecycle-cleanup.js";
import type { SubagentLifecycleAnnounceCleanupContext } from "./subagent-registry-lifecycle-context.js";
import { finalizeSubagentCleanup } from "./subagent-registry-lifecycle-finalize-cleanup.js";
import { buildSafeLifecycleErrorMeta } from "./subagent-registry-lifecycle-log.js";
import { commitSubagentLifecycleMutation } from "./subagent-registry-lifecycle-persistence.js";
import { scheduleRequesterSettleWake } from "./subagent-registry-lifecycle-wake.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
} from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import { deleteSubagentSessionForCleanup } from "./subagent-session-cleanup.js";

export const resumeAncestorCleanup = (
  context: SubagentLifecycleAnnounceCleanupContext,
  settledEntry: SubagentRunRecord,
) => {
  const params = context.options;
  const visited = [settledEntry];
  const wakeSiblings = (settled: SubagentRunRecord) => {
    const requesterAgent = resolveRecordedRequester(settled);
    for (const entry of params.runs.values()) {
      if (
        entry.runId !== settled.runId &&
        entry.requesterSettleWake &&
        entry.requesterSessionKey === settled.requesterSessionKey &&
        resolveRecordedRequester(entry) === requesterAgent &&
        (entry.requesterStorePath ?? null) === (settled.requesterStorePath ?? null)
      ) {
        scheduleRequesterSettleWake(context, entry.runId, entry);
      }
    }
  };
  wakeSiblings(settledEntry);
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
    // Descendant settlement is the event that re-evaluates an ancestor's owed wake.
    if (entry.requesterSettleWake) {
      scheduleRequesterSettleWake(context, runId, entry);
    }
    wakeSiblings(entry);
    if (
      typeof entry.execution.endedAt !== "number" ||
      entry.cleanupCompletedAt ||
      entry.cleanupHandled ||
      context.cleanupFailureCounts.has(getSubagentRunRuntimeKey(entry)) ||
      isDeliverySuspended(entry) ||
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
  if (!publishedEntry || resolveSubagentChildAuthority(publishedEntry).status === "mismatch") {
    return false;
  }
  let entry = publishedEntry;
  let runId = entry.runId;
  const runtimeKey = getSubagentRunRuntimeKey(observedEntry);
  if (entry.killReconciliation) {
    // Restores and unrelated cleanup must not publish a provisional kill.
    // The kill's confirmation re-enters here.
    return false;
  }
  const cleanup = entry.cleanup;
  // Descendant completions re-enter this same cleanup path without a timer.
  const checkDescendants = entry.wakeOnDescendantSettle === true;
  let suppressSessionEffects = !context.sessionEffectsHostCurrent(entry);
  const attempt = beginSubagentCleanup(context, runId);
  if (!attempt) {
    return false;
  }
  const { cleanupGeneration, stateContext } = attempt;
  const runCleanup = (run: (releasePreparation: () => void) => Promise<void>) =>
    runDetachedCleanupAttempt(context, entry, attempt, run);
  const assertPersistenceCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    assertSubagentRegistryWriteOutcomeKnown([current?.runId ?? runId], stateContext.admission);
  };
  const assertCurrent = () => {
    assertPersistenceCurrent();
    if (!context.isCleanupGenerationCurrent(entry, cleanupGeneration)) {
      throw new Error("Subagent cleanup generation changed before persistence.");
    }
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    if (current) {
      entry = current;
      runId = current.runId;
    }
  };
  const commit = async (
    mutate: (draft: SubagentRunRecord, current: SubagentRunRecord) => void | false,
    onPublished?: (published: SubagentRunRecord) => void,
  ) => {
    entry = await commitSubagentLifecycleMutation(context, {
      entry,
      stateContext,
      mutate,
      assertCurrent,
      onPublished,
    });
  };
  const alreadyDelivered = () =>
    typeof entry.delivery?.announcedAt === "number" ||
    entry.delivery?.status === "delivered" ||
    hasConsumedRequesterInput(entry);
  let completionOwed = false;
  const finalizeDelivered = () =>
    finalizeSubagentCleanup(
      context,
      entry,
      cleanup,
      cleanupGeneration,
      stateContext,
      completionOwed,
    );
  if (!checkDescendants && alreadyDelivered()) {
    runCleanup(() => finalizeDelivered());
    return true;
  }
  const suppressChildSessionEffects = async () => {
    suppressSessionEffects = true;
    await commit((draft) => {
      if (draft.execution.suppressSessionEffects === true) {
        return false;
      }
      draft.execution.suppressSessionEffects = true;
      return undefined;
    });
  };
  const childSessionEffectsAllowed = () => {
    assertCurrent();
    if (!suppressSessionEffects && !context.sessionEffectsHostCurrent(entry)) {
      suppressSessionEffects = true;
    }
    return !suppressSessionEffects && context.isCleanupAttemptCurrent(entry, cleanupGeneration);
  };
  const prepareChildSessionEffects = async () => {
    assertCurrent();
    const suppress = !suppressSessionEffects && (await context.shouldSuppressSessionEffects(entry));
    assertPersistenceCurrent();
    if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
      return false;
    }
    if (suppress || suppressSessionEffects) {
      await suppressChildSessionEffects();
    }
    return childSessionEffectsAllowed();
  };
  runCleanup(async (releasePreparation) => {
    // This driver is detached. Yield once so synchronous successor
    // registration can invalidate it before sessions.delete is submitted.
    await Promise.resolve();
    assertPersistenceCurrent();
    // The requester wake turn runs on the session lane, not the cleanup budget.
    releasePreparation();
    // An owed completion keeps the requester wake armed; the wake retries the drain.
    completionOwed =
      entry.expectsCompletionMessage === true &&
      !(await (
        await import("../subagent-completion-inbox.js")
      ).drainSubagentCompletionInboxForChild(entry));
    if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
      await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
      return;
    }
    if (
      checkDescendants &&
      (await params.countPendingDescendantRuns(entry.childSessionKey, assertCurrent)) > 0
    ) {
      assertCurrent();
      await commit(
        (draft) => {
          draft.cleanupHandled = false;
        },
        () => params.resumedRuns.delete(runtimeKey),
      );
      if ((await params.countPendingDescendantRuns(entry.childSessionKey, assertCurrent)) === 0) {
        assertCurrent();
        params.resumeSubagentRun(runId);
      }
      return;
    }
    if (checkDescendants && alreadyDelivered()) {
      await finalizeDelivered();
      return;
    }
    if (cleanup === "delete" && (await prepareChildSessionEffects())) {
      const currentSession = await loadSessionEntryByKey(
        entry.childSessionKey,
        resolveSubagentChildAgentId(entry),
      );
      if (await prepareChildSessionEffects()) {
        const childAuthority = resolveSubagentChildAuthority(entry, currentSession ?? null);
        if (childAuthority.status !== "verified") {
          // Without both lifecycle identities, key-only deletion could remove
          // a successor that reused this child session after cleanup yielded.
          await suppressChildSessionEffects();
        } else {
          // This durable boundary prevents a late yield from reviving a run
          // after deletion may already have reached the gateway.
          await commit((draft) => {
            draft.deleteCleanupDispatchedAt ??= Date.now();
          });
          const sessionCleanup = await deleteSubagentSessionForCleanup({
            callGateway: params.callGateway,
            gatewayBinding: { resolveGatewayContext: getGatewayContextResolver(entry) },
            isCurrent: childSessionEffectsAllowed,
            prepareCurrent: prepareChildSessionEffects,
            childSessionKey: entry.childSessionKey,
            childAgentId: childAuthority.childAgentId,
            spawnMode: entry.spawnMode,
            expectedSessionId: childAuthority.sessionIdentity.sessionId,
            expectedLifecycleRevision: childAuthority.sessionIdentity.lifecycleRevision,
            onError: (error) =>
              params.warn("sessions.delete failed during subagent cleanup", {
                error: buildSafeLifecycleErrorMeta(error),
                runId,
                childSessionKey: entry.childSessionKey,
              }),
          });
          if (sessionCleanup === "failed") {
            throw new Error("subagent session cleanup did not complete");
          }
          if (sessionCleanup === "changed") {
            await suppressChildSessionEffects();
          }
        }
      }
    }
    assertPersistenceCurrent();
    if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
      await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
      return;
    }
    await finalizeDelivered();
  });
  return true;
};
