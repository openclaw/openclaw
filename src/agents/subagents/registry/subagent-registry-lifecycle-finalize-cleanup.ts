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
  isSubagentDeliveryClosed,
  recordRequesterHandoff,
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
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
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
  if (action === "delivered" || action === "requester_waiting") {
    const finalizeDelivery = (draft: SubagentRunRecord) => {
      const delivery = ensureDeliveryState(draft);
      const shouldCreditDelivery =
        resolveAnnounceCleanupOutcome(action, {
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
    if (action === "delivered") {
      await finishCleanup(
        false,
        entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE,
        finalizeDelivery,
      );
    } else {
      await commit(finalizeDelivery);
      await finishCleanup(false, entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE);
    }
    return;
  }

  if (action === "session_queued") {
    await commit(
      (draft) => {
        draft.cleanupHandled = false;
      },
      () => params.resumedRuns.delete(runtimeKey),
    );
    return;
  }

  const expired = Date.now() >= resolveAnnounceDeliveryDeadline(entry, Date.now());
  const activeDescendantRuns = expired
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
    expired,
    activeDescendants: activeDescendantRuns,
  });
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
  const settled = await settleSubagentCompletionInHistory({ subagent: entry });
  entry = getCurrentSubagentRunOwner(params.runs, entry) ?? entry;
  if (isSubagentDeliveryClosed(entry)) {
    await finishClosedDelivery();
    return;
  }
  if (settled === "requesterBusy") {
    // Retry only the history write: the announcement already ended and must not run again.
    // A restart resumes the run through normal cleanup.
    const runtimeKey = getSubagentRunRuntimeKey(entry);
    const retry = (delayMs: number, drainDeferrals = 0) => {
      clearTimeout(context.scheduledResumeTimers.get(runtimeKey));
      const retryHistory = () => {
        let admitted = false;
        void runWithSubagentCleanupWorkAdmission(() => {
          admitted = true;
          return context.runBackgroundWork(entry, async () => {
            if (context.scheduledResumeTimers.get(runtimeKey) !== timer) {
              return;
            }
            context.scheduledResumeTimers.delete(runtimeKey);
            await finalizeResumedAnnounceGiveUp(context, {
              ...giveUpParams,
              entry,
              stateContext,
              historyRetry: true,
            });
          });
        }).catch((error: unknown) => {
          const deferred = !admitted && error instanceof GatewayDrainingError;
          if (!deferred) {
            params.warn("subagent history settlement retry failed", { runId: entry.runId, error });
          }
          // Admission removes the timer; before admission a replacement cancels this retry.
          if (!admitted && context.scheduledResumeTimers.get(runtimeKey) !== timer) {
            return;
          }
          // Same policy as detached cleanup: stop for a retired source or a replaced attempt,
          // back off, and bound retries once the history write has committed.
          try {
            if (!isCurrent()) {
              return;
            }
          } catch {
            return;
          }
          if (entry.cleanupCompletedAt) {
            return;
          }
          if (deferred) {
            // Refused admission did not run cleanup or spend a cleanup retry.
            const count = drainDeferrals + 1;
            retry(resolveAnnounceRetryDelayMs(count), count);
            return;
          }
          const failureCount = context.incrementCleanupFailureCount(entry);
          if (entry.delivery?.status !== "pending" && failureCount > MAX_DETACHED_CLEANUP_RETRIES) {
            return;
          }
          retry(resolveAnnounceRetryDelayMs(failureCount));
        });
      };
      // Do not retain earlier retry scopes while waiting for a busy requester.
      const timer = runInDetachedAsyncContext(() => setTimeout(retryHistory, delayMs));
      timer.unref();
      context.scheduledResumeTimers.set(runtimeKey, timer);
    };
    retry(MIN_ANNOUNCE_RETRY_DELAY_MS);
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
  await finishSubagentCleanup(context, {
    entry,
    cleanup: cleanup ?? entry.cleanup,
    cleanupGeneration,
    completedAt,
    stateContext,
    isCurrent,
    completionReason: entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE,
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
    completionReason?: SubagentLifecycleEndedReason;
    finalizeDelivery?: (draft: SubagentRunRecord) => void;
  },
): Promise<void> {
  const { cleanup, cleanupGeneration, stateContext, isCurrent } = args;
  let entry = args.entry;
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
