import {
  GatewayDrainingError,
  isGatewayRestartDraining,
} from "../../../process/gateway-work-admission.js";
import { isCronRunSessionKey } from "../../../sessions/session-key-utils.js";
import { runInDetachedAsyncContext } from "../../../shared/detached-async-context.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import {
  planAnnounceCleanup,
  resolveAnnounceCleanupOutcome,
  type SubagentAnnounceFlowOutcome,
} from "../announce/subagent-announce-obligation.js";
import { settleSubagentCompletionInHistory } from "../completion/subagent-completion-admission.store.js";
import {
  ensureCompletionState,
  ensureDeliveryState,
  clearSubagentPendingDelivery,
  hasPendingRequesterDelivery,
  isSubagentDeliveryClosed,
  recordRequesterHandoff,
  keepsUndeliveredSubagentResult,
} from "./subagent-delivery-state.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  type SubagentLifecycleEndedReason,
} from "./subagent-lifecycle-events.js";
import { resolveAnnounceDeliveryDeadline } from "./subagent-registry-cleanup.js";
import {
  safeRemoveAttachmentsDir,
  shouldRemoveSubagentAttachments,
  GATEWAY_ADMISSION_RETRY_DELAY_MS,
  MIN_ANNOUNCE_RETRY_DELAY_MS,
  resolveAnnounceRetryDelayMs,
} from "./subagent-registry-helpers.js";
import {
  MAX_DETACHED_CLEANUP_RETRIES,
  retireSupersededCleanupIfNeeded,
  runWithSubagentCleanupWorkAdmission,
  scheduleResumeSubagentRun,
} from "./subagent-registry-lifecycle-cleanup.js";
import type { SubagentLifecycleAnnounceCleanupContext } from "./subagent-registry-lifecycle-context.js";
import { commitSubagentLifecycleMutation } from "./subagent-registry-lifecycle-persistence.js";
import { createSubagentChildSessionCleanup } from "./subagent-registry-lifecycle-session-cleanup.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
  isSubagentRegistryReadbackPending,
} from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey, isSameSubagentRunOwner } from "./subagent-run-generation.js";

function retainsSubagentRetryAfterDrain(
  context: SubagentLifecycleAnnounceCleanupContext,
  runId: string,
  entry: SubagentRunRecord,
): boolean {
  const current = context.options.runs.get(runId);
  return (
    isGatewayRestartDraining() &&
    isSameSubagentRunOwner(current, entry) &&
    typeof current?.cleanupCompletedAt !== "number"
  );
}

export function resumeSubagentAfterDrain(
  context: SubagentLifecycleAnnounceCleanupContext,
  runId: string,
  entry: SubagentRunRecord,
  stateContext: OpenClawStateWorkerContext,
): void {
  if (retainsSubagentRetryAfterDrain(context, runId, entry)) {
    scheduleResumeSubagentRun(
      context,
      entry,
      GATEWAY_ADMISSION_RETRY_DELAY_MS,
      undefined,
      stateContext,
    );
    context.options.resumedRuns.add(getSubagentRunRuntimeKey(entry));
  }
}

function finalizeSkippedRequesterDelivery(
  draft: SubagentRunRecord,
  skipRequesterDelivery: boolean,
) {
  clearSubagentPendingDelivery(draft);
  if (skipRequesterDelivery) {
    const delivery = ensureDeliveryState(draft);
    if (delivery.status !== "delivered") {
      delivery.status = "not_required";
      delivery.disposition = undefined;
    }
    draft.suppressCompletionDelivery = undefined;
  }
  draft.wakeOnDescendantSettle = undefined;
}

export const finalizeSubagentCleanup = async (
  context: SubagentLifecycleAnnounceCleanupContext,
  observedEntry: SubagentRunRecord,
  cleanup: "delete" | "keep",
  announceOutcome: SubagentAnnounceFlowOutcome,
  cleanupGeneration: number,
  stateContext: OpenClawStateWorkerContext,
  options?: {
    skipAnnounce?: boolean;
    skipRequesterDelivery?: boolean;
    requesterHandedOff?: boolean;
    drain?: AbortSignal;
  },
) => {
  const params = context.options;
  assertSubagentRegistryWriteSourceCurrent(stateContext);
  const publishedEntry = getCurrentSubagentRunOwner(params.runs, observedEntry);
  if (!publishedEntry) {
    return;
  }
  let entry = publishedEntry;
  const runtimeKey = getSubagentRunRuntimeKey(observedEntry);
  if (!context.isCleanupAttemptCurrent(entry, cleanupGeneration)) {
    await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
    return;
  }
  const assertCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    assertSubagentRegistryWriteOutcomeKnown(
      [current?.runId ?? entry.runId],
      stateContext.admission,
    );
    if (!context.isCleanupGenerationCurrent(entry, cleanupGeneration)) {
      throw new Error("Subagent cleanup generation changed before persistence.");
    }
    if (current) {
      entry = current;
    }
  };
  const isCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    return context.isCleanupAttemptCurrent(entry, cleanupGeneration);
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
  assertCurrent();
  const skipRequesterDelivery =
    options?.skipRequesterDelivery === true || entry.suppressCompletionDelivery === true;
  const finishCleanup = (
    skipRequesterSettleWake: boolean,
    completionReason?: SubagentLifecycleEndedReason,
    finalizeDelivery?: (draft: SubagentRunRecord) => void,
  ) =>
    finishSubagentCleanup(context, {
      entry,
      cleanup,
      cleanupGeneration,
      stateContext,
      isCurrent,
      skipRequesterSettleWake,
      completionReason,
      finalizeDelivery,
    });
  const action = planAnnounceCleanup({
    expectsCompletionMessage: entry.expectsCompletionMessage,
    skipRequesterDelivery,
    outcome: announceOutcome,
    delivered: entry.delivery?.status === "delivered",
  });
  if (action === "not_required") {
    await finishCleanup(skipRequesterDelivery, undefined, (draft) =>
      finalizeSkippedRequesterDelivery(draft, skipRequesterDelivery),
    );
    return;
  }
  const finishDelivered = async (handoff: "delivered" | "requester_waiting") => {
    const finalizeDelivery = (draft: SubagentRunRecord) => {
      const delivery = ensureDeliveryState(draft);
      const shouldCreditDelivery =
        resolveAnnounceCleanupOutcome(handoff, {
          delivered: delivery.status === "delivered",
          handedOff: false,
        }) === "delivered";
      if (shouldCreditDelivery) {
        const deliveredAt = delivery.deliveredAt ?? delivery.announcedAt ?? Date.now();
        delivery.status = "delivered";
        delivery.deliveredAt = deliveredAt;
        delivery.announcedAt = delivery.announcedAt ?? deliveredAt;
        if (!options?.skipAnnounce) {
          delivery.announcedAt = deliveredAt;
        }
        clearSubagentPendingDelivery(draft);
        delivery.lastDropReason = undefined;
      } else {
        delivery.status = isCronRunSessionKey(draft.requesterSessionKey)
          ? "not_required"
          : "pending";
        delivery.disposition = undefined;
        if (delivery.status === "pending") {
          recordRequesterHandoff(draft);
        }
        delivery.payload = undefined;
        delivery.createdAt = undefined;
        delivery.attemptCount = undefined;
        delivery.nextAttemptAt = undefined;
      }
      draft.wakeOnDescendantSettle = undefined;
      const completion = ensureCompletionState(draft);
      completion.fallbackResultText = undefined;
      completion.fallbackCapturedAt = undefined;
    };
    if (handoff === "delivered") {
      await finishCleanup(
        false,
        entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE,
        finalizeDelivery,
      );
    } else {
      await commit(finalizeDelivery);
      await finishCleanup(false, entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE);
    }
  };
  if (action === "delivered" || action === "requester_waiting") {
    await finishDelivered(action);
    return;
  }

  const interruptedHandoff = () =>
    options?.drain?.aborted &&
    announceOutcome === "undelivered" &&
    !entry.requesterSettleWake &&
    entry.completionTarget === "parent" &&
    entry.execution.status === "terminal" &&
    entry.delivery?.requesterDelivery?.state === "waiting" &&
    entry.delivery.requesterDelivery.blockingRunId &&
    hasPendingRequesterDelivery(entry);
  const releaseCleanup = async () => {
    await commit(
      (draft) => {
        draft.cleanupHandled = false;
      },
      () => params.resumedRuns.delete(runtimeKey),
    );
  };
  if (action === "session_queued" || interruptedHandoff()) {
    await releaseCleanup();
    return;
  }

  const expired = Date.now() >= resolveAnnounceDeliveryDeadline(entry, Date.now());
  const activeDescendantRuns =
    expired || announceOutcome === "awaiting_descendants"
      ? 0
      : await params.countPendingDescendantRuns(entry.childSessionKey, assertCurrent, {
          excludeSettledDelivery: true,
        });
  assertCurrent();
  const remainingAction = planAnnounceCleanup({
    expectsCompletionMessage: entry.expectsCompletionMessage,
    skipRequesterDelivery,
    outcome: announceOutcome,
    delivered: false,
    requesterHandedOff: options?.requesterHandedOff,
    expired,
    activeDescendants: activeDescendantRuns,
  });
  if (remainingAction === "requester_waiting") {
    await finishDelivered(remainingAction);
    return;
  }
  if (remainingAction === "history" && interruptedHandoff()) {
    await releaseCleanup();
    return;
  }
  if (remainingAction === "history") {
    await finalizeResumedAnnounceGiveUp(context, {
      entry,
      cleanup,
      cleanupGeneration,
      completedAt: Date.now(),
      stateContext,
    });
    return;
  }
  await commit(
    (draft) => {
      ensureDeliveryState(draft).lastAttemptAt = Date.now();
      draft.wakeOnDescendantSettle = true;
      draft.cleanupHandled = false;
    },
    () => params.resumedRuns.delete(runtimeKey),
  );
  if (
    (await params.countPendingDescendantRuns(entry.childSessionKey, assertCurrent, {
      excludeSettledDelivery: true,
    })) === 0
  ) {
    assertCurrent();
    params.resumeSubagentRun(entry.runId);
  } else {
    scheduleResumeSubagentRun(
      context,
      entry,
      MIN_ANNOUNCE_RETRY_DELAY_MS,
      cleanupGeneration,
      stateContext,
    );
  }
};

export const finalizeResumedAnnounceGiveUp = async (
  context: SubagentLifecycleAnnounceCleanupContext,
  giveUpParams: {
    entry: SubagentRunRecord;
    cleanup?: "delete" | "keep";
    cleanupGeneration?: number;
    completedAt?: number;
    stateContext?: OpenClawStateWorkerContext;
    historyRetry?: boolean;
  },
) => {
  const params = context.options;
  const { cleanup, cleanupGeneration, completedAt } = giveUpParams;
  let entry = giveUpParams.entry;
  const stateContext = giveUpParams.stateContext ?? captureOpenClawStateWorkerContext();
  const isCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    if (!current) {
      return false;
    }
    entry = current;
    return (
      cleanupGeneration === undefined || context.isCleanupAttemptCurrent(entry, cleanupGeneration)
    );
  };
  if (!isCurrent()) {
    return;
  }
  const finishClosedDelivery = () =>
    finishSubagentCleanup(context, {
      entry,
      cleanup: cleanup ?? entry.cleanup,
      cleanupGeneration,
      completedAt,
      stateContext,
      isCurrent,
      skipRequesterSettleWake: true,
      finalizeDelivery: (draft) => finalizeSkippedRequesterDelivery(draft, true),
    });
  if (isSubagentDeliveryClosed(entry)) {
    await finishClosedDelivery();
    return;
  }
  // Once history settlement starts, registry recovery must not reopen announcement.
  const runtimeKey = getSubagentRunRuntimeKey(entry);
  const retryHistory = (delayMs: number, drainDeferrals = 0) => {
    clearTimeout(context.scheduledResumeTimers.get(runtimeKey)?.timer);
    const retry = () => {
      let admitted = false;
      void runWithSubagentCleanupWorkAdmission(() => {
        admitted = true;
        return context.runBackgroundWork(entry, async () => {
          if (context.scheduledResumeTimers.get(runtimeKey) !== scheduled) {
            return;
          }
          await finalizeResumedAnnounceGiveUp(context, {
            ...giveUpParams,
            entry,
            stateContext,
            historyRetry: true,
          });
        });
      })
        .catch((error: unknown) => {
          const deferred = !admitted && error instanceof GatewayDrainingError;
          if (!deferred) {
            params.warn("subagent history settlement retry failed", { runId: entry.runId, error });
          }
          // Stop for a retired source or replaced attempt, and bound retries once committed.
          try {
            if (context.scheduledResumeTimers.get(runtimeKey) !== scheduled || !isCurrent()) {
              return;
            }
          } catch {
            return;
          }
          if (entry.cleanupCompletedAt) {
            return;
          }
          if (deferred) {
            // A refused admission never ran cleanup. Back off without spending a cleanup retry.
            const count = drainDeferrals + 1;
            retryHistory(resolveAnnounceRetryDelayMs(count), count);
            return;
          }
          if (isSubagentRegistryReadbackPending(error)) {
            retryHistory(MIN_ANNOUNCE_RETRY_DELAY_MS);
            return;
          }
          const failureCount = context.incrementCleanupFailureCount(entry);
          if (entry.delivery?.status !== "pending" && failureCount > MAX_DETACHED_CLEANUP_RETRIES) {
            return;
          }
          retryHistory(resolveAnnounceRetryDelayMs(failureCount));
        })
        .finally(() => {
          if (context.scheduledResumeTimers.get(runtimeKey) === scheduled) {
            context.scheduledResumeTimers.delete(runtimeKey);
          }
        });
    };
    // A retry arms the next one, so an inherited context would keep every earlier attempt's scope alive.
    const timer = runInDetachedAsyncContext(() => setTimeout(retry, delayMs));
    timer.unref();
    const scheduled = { timer, historyGeneration: cleanupGeneration };
    context.scheduledResumeTimers.set(runtimeKey, scheduled);
  };
  let settled: Awaited<ReturnType<typeof settleSubagentCompletionInHistory>>;
  try {
    assertSubagentRegistryWriteOutcomeKnown([entry.runId], stateContext.admission);
    settled = await settleSubagentCompletionInHistory({ subagent: entry });
  } catch (error) {
    if (!isSubagentRegistryReadbackPending(error)) {
      throw error;
    }
    retryHistory(MIN_ANNOUNCE_RETRY_DELAY_MS);
    return;
  }
  entry = getCurrentSubagentRunOwner(params.runs, entry) ?? entry;
  if (isSubagentDeliveryClosed(entry)) {
    await finishClosedDelivery();
    return;
  }
  if (settled === "requesterBusy") {
    retryHistory(MIN_ANNOUNCE_RETRY_DELAY_MS);
    return;
  }
  if (!settled) {
    // A retry still holds this cleanup attempt. When an earlier retry committed the history
    // write but failed before finishing cleanup, finish it now.
    if (entry.delivery?.status !== "delivered") {
      throw new Error(`subagent completion settlement lost its owner: ${entry.runId}`);
    }
    if (!giveUpParams.historyRetry) {
      return;
    }
  }
  const retainCompletedResult =
    (cleanup ?? entry.cleanup) === "keep" && entry.execution.outcome !== undefined;
  await finishSubagentCleanup(context, {
    entry,
    cleanup: cleanup ?? entry.cleanup,
    cleanupGeneration,
    completedAt,
    stateContext,
    isCurrent,
    completionReason: entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE,
    skipRequesterSettleWake: true,
    retainForCleanup: retainCompletedResult,
    finalizeDelivery: retainCompletedResult
      ? (draft) => {
          draft.retireAfterSettle = undefined;
        }
      : undefined,
  });
};

async function finishSubagentCleanup(
  context: SubagentLifecycleAnnounceCleanupContext,
  args: {
    entry: SubagentRunRecord;
    cleanup: "delete" | "keep";
    cleanupGeneration?: number;
    completedAt?: number;
    stateContext: OpenClawStateWorkerContext;
    isCurrent: () => boolean;
    skipRequesterSettleWake?: boolean;
    retainForCleanup?: boolean;
    completionReason?: SubagentLifecycleEndedReason;
    finalizeDelivery?: (draft: SubagentRunRecord) => void;
  },
): Promise<void> {
  const { cleanupGeneration, stateContext, isCurrent } = args;
  let entry = getCurrentSubagentRunOwner(context.options.runs, args.entry) ?? args.entry;
  const cleanup = keepsUndeliveredSubagentResult(entry) ? "keep" : args.cleanup;
  if (cleanup === "delete" && isSubagentDeliveryClosed(entry)) {
    const childSessionCleanup = createSubagentChildSessionCleanup(
      context,
      entry,
      cleanupGeneration,
      stateContext,
    );
    if (!(await childSessionCleanup.cleanupChildSession())) {
      return;
    }
    entry = getCurrentSubagentRunOwner(context.options.runs, entry) ?? entry;
  }
  const sessionEffectsCurrent = () => isCurrent() && context.sessionEffectsHostCurrent(entry);
  if (shouldRemoveSubagentAttachments(entry, cleanup) && sessionEffectsCurrent()) {
    await safeRemoveAttachmentsDir(entry, sessionEffectsCurrent);
  }
  if (!isCurrent()) {
    if (cleanupGeneration !== undefined) {
      await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
    }
    return;
  }
  entry = getCurrentSubagentRunOwner(context.options.runs, entry) ?? entry;
  const completionReason = args.completionReason;
  const cleanupOwnerCurrent = () =>
    (cleanupGeneration === undefined || context.isCleanupGeneration(entry, cleanupGeneration)) &&
    context.isCleanupOwnerCurrent(entry);
  await context.completeCleanupBookkeeping({
    runId: entry.runId,
    entry,
    cleanup,
    completedAt: args.completedAt ?? Date.now(),
    skipRequesterSettleWake: args.skipRequesterSettleWake,
    retainForCleanup: args.retainForCleanup,
    stateContext,
    isCurrent: cleanupOwnerCurrent,
    finalizeDelivery: args.finalizeDelivery,
  });
  entry = getCurrentSubagentRunOwner(context.options.runs, entry) ?? entry;
  const endedHookOwnerCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    return cleanupOwnerCurrent() && context.sessionEffectsHostCurrent(entry);
  };
  if (!(await context.shouldSuppressSessionEffects(entry)) && endedHookOwnerCurrent()) {
    const reason = completionReason ?? entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE;
    if (context.options.shouldEmitEndedHookForRun({ entry, reason })) {
      await context.options.emitSubagentEndedHookForRun({
        entry,
        reason,
        sendFarewell: true,
        isCurrent: endedHookOwnerCurrent,
        prepareCurrent: async () =>
          !(await context.shouldSuppressSessionEffects(entry)) && endedHookOwnerCurrent(),
      });
    }
  }
}
