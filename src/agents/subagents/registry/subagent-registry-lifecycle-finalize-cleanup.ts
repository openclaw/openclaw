import { matchesContinuationRequesterIncarnation } from "../../../auto-reply/continuation/delegate-fold-payment.js";
import { stripContinuationSignal } from "../../../auto-reply/continuation/signal.js";
import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { isGatewayRestartDraining } from "../../../process/gateway-work-admission.js";
import { isCronRunSessionKey } from "../../../sessions/session-key-utils.js";
import { SUBAGENT_CLEANUP_LATE_BRACKET_CONFLICT_MARKER } from "../../../state/late-subagent-bracket-fence.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import { loadSessionEntryByKey } from "../announce/subagent-announce-delivery.runtime.js";
import {
  planAnnounceCleanup,
  resolveAnnounceCleanupOutcome,
  type SubagentAnnounceFlowOutcome,
} from "../announce/subagent-announce-obligation.js";
import { readSubagentRunAnnounceResult } from "../announce/subagent-announce-output.js";
import { settleSubagentCompletionInHistory } from "../completion/subagent-completion-admission.store.js";
import {
  ensureCompletionState,
  ensureDeliveryState,
  clearSubagentPendingDelivery,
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
} from "./subagent-registry-helpers.js";
import {
  retireSupersededCleanupIfNeeded,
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

/** A drain refusal retries only while the same unfinished owner still holds the row. */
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

export function hasUnresolvedContinuationElection(
  entry: Pick<SubagentRunRecord, "continuationElectionPending">,
): boolean {
  return entry.continuationElectionPending === true;
}

export function isContinuationCustodyApplicable(
  entry: Pick<
    SubagentRunRecord,
    "continuationElectionPending" | "continuationBracketPresence" | "continuationCustodyArmed"
  >,
  continuationEnabled = false,
): boolean {
  return (
    continuationEnabled ||
    getRuntimeConfigSnapshot()?.agents?.defaults?.continuation?.enabled === true ||
    entry.continuationElectionPending === true ||
    entry.continuationBracketPresence === "present" ||
    entry.continuationCustodyArmed !== false
  );
}

export function needsContinuationElectionCheck(
  entry: Pick<
    SubagentRunRecord,
    | "continuationElectionPending"
    | "continuationBracketPresence"
    | "continuationCustodyArmed"
    | "cleanupCompletedAt"
  >,
  continuationEnabled = false,
): boolean {
  if (entry.continuationElectionPending === true) {
    return true;
  }
  return (
    entry.cleanupCompletedAt === undefined &&
    isContinuationCustodyApplicable(entry, continuationEnabled)
  );
}

function clearUnresolvedContinuationElection(
  draft: SubagentRunRecord,
  durableBracketDecision = false,
): void {
  if (draft.continuationElectionPending) {
    draft.continuationElectionPending = undefined;
  }
  if (durableBracketDecision && draft.continuationBracketResolvedAt === undefined) {
    draft.continuationBracketResolvedAt = Date.now();
  }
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
    continuationElectionResolved?: boolean;
    durableBracketDecision?: boolean;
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
  const electionCleared = options?.continuationElectionResolved === true;
  const durableBracketDecision = options?.durableBracketDecision === true;
  const recordBracketResolution = (draft: SubagentRunRecord) => {
    clearUnresolvedContinuationElection(draft, durableBracketDecision);
  };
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
      durableBracketDecision,
    });
  const effectiveOutcome: SubagentAnnounceFlowOutcome =
    hasUnresolvedContinuationElection(entry) && !electionCleared
      ? "election_unresolved"
      : electionCleared && announceOutcome === "election_unresolved"
        ? entry.delivery?.status === "delivered"
          ? "delivered"
          : "undelivered"
        : announceOutcome;
  const action = planAnnounceCleanup({
    expectsCompletionMessage: entry.expectsCompletionMessage,
    skipRequesterDelivery,
    outcome: effectiveOutcome,
    delivered: entry.delivery?.status === "delivered",
  });
  if (action === "not_required") {
    const finalizeDelivery = (draft: SubagentRunRecord) => {
      clearSubagentPendingDelivery(draft);
      if (electionCleared) {
        recordBracketResolution(draft);
      }
      if (skipRequesterDelivery) {
        const delivery = ensureDeliveryState(draft);
        if (delivery.status !== "delivered") {
          delivery.status = "not_required";
          delivery.disposition = undefined;
        }
        draft.suppressCompletionDelivery = undefined;
      }
      draft.wakeOnDescendantSettle = undefined;
    };
    await finishCleanup(skipRequesterDelivery, undefined, finalizeDelivery);
    return;
  }
  if (action === "delivered" || action === "requester_waiting") {
    const finalizeDelivery = (draft: SubagentRunRecord) => {
      const delivery = ensureDeliveryState(draft);
      if (electionCleared) {
        recordBracketResolution(draft);
      }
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
        // A handoff stays pending for requester-settle.
        // Nothing wakes a cron run requester: it reads this row itself.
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
      // The send receipt is already durable; finish its bookkeeping in one write.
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
    // The correlated queue owns transport now. Settlement, not admission,
    // decides delivered versus blocked and re-enters cleanup afterward.
    await commit(
      (draft) => {
        if (electionCleared) {
          recordBracketResolution(draft);
        }
        draft.cleanupHandled = false;
      },
      () => params.resumedRuns.delete(runtimeKey),
    );
    return;
  }

  if (action === "retry_election") {
    // A bracket election whose custody commit failed must be retried by the
    // registry rather than settled into requester history, even if a later
    // retry commits a handoff or fails during preparation before coordination.
    await commit(
      (draft) => {
        ensureDeliveryState(draft).lastAttemptAt = Date.now();
        draft.continuationElectionPending = true;
        draft.cleanupHandled = false;
      },
      () => params.resumedRuns.delete(runtimeKey),
    );
    scheduleResumeSubagentRun(
      context,
      entry,
      MIN_ANNOUNCE_RETRY_DELAY_MS,
      cleanupGeneration,
      stateContext,
    );
    return;
  }

  // Expiry settles delivery regardless of descendants; failed preparation must not block it.
  const expired = Date.now() >= resolveAnnounceDeliveryDeadline(entry, Date.now());
  // Settled descendant delivery cannot hold this completion for unfinished cleanup.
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
    if (electionCleared && (hasUnresolvedContinuationElection(entry) || durableBracketDecision)) {
      await commit((draft) => {
        recordBracketResolution(draft);
      });
    }
    // A result that missed its turn settles into requester history; nothing retries it.
    await finalizeResumedAnnounceGiveUp(context, {
      entry,
      cleanup,
      cleanupGeneration,
      completedAt: Date.now(),
      stateContext,
      continuationElectionResolved: electionCleared,
    });
    return;
  }
  await commit(
    (draft) => {
      if (electionCleared) {
        recordBracketResolution(draft);
      }
      ensureDeliveryState(draft).lastAttemptAt = Date.now();
      draft.wakeOnDescendantSettle = true;
      draft.cleanupHandled = false;
    },
    () => params.resumedRuns.delete(runtimeKey),
  );
  // Descendants may settle while this attempt still owns the deferred-state write.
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

/** The child's status entry in requester history is the delivery; cleanup then finishes. */
export const finalizeResumedAnnounceGiveUp = async (
  context: SubagentLifecycleAnnounceCleanupContext,
  giveUpParams: {
    entry: SubagentRunRecord;
    cleanup?: "delete" | "keep";
    cleanupGeneration?: number;
    completedAt?: number;
    stateContext?: OpenClawStateWorkerContext;
    continuationElectionResolved?: boolean;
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
  const continuationEnabled =
    params.getRuntimeConfig().agents?.defaults?.continuation?.enabled === true;
  const hasProvedRequesterTuple = Boolean(
    entry.completionRequesterSessionId &&
    entry.completionRequesterLifecycleRevision &&
    entry.completionRequesterContinuationChainId,
  );
  let liveRequesterMatchesOrigin = hasProvedRequesterTuple;
  if (continuationEnabled && hasProvedRequesterTuple) {
    try {
      const requesterAgentId = resolveSubagentRequesterAgentId(params.getRuntimeConfig(), entry);
      const liveRequesterEntry = await loadSessionEntryByKey(
        entry.requesterSessionKey,
        requesterAgentId,
      );
      liveRequesterMatchesOrigin = matchesContinuationRequesterIncarnation(liveRequesterEntry, {
        sessionId: entry.completionRequesterSessionId!,
        lifecycleRevision: entry.completionRequesterLifecycleRevision!,
        chainId: entry.completionRequesterContinuationChainId!,
      });
    } catch {
      liveRequesterMatchesOrigin = false;
    }
  }
  if (continuationEnabled && !liveRequesterMatchesOrigin) {
    await finishSubagentCleanup(context, {
      entry,
      cleanup: "keep",
      cleanupGeneration,
      completedAt,
      stateContext,
      isCurrent,
      skipRequesterSettleWake: true,
      completionReason: entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE,
      finalizeDelivery: (draft) => {
        clearSubagentPendingDelivery(draft);
        const delivery = ensureDeliveryState(draft);
        if (delivery.status !== "delivered") {
          delivery.status = "not_required";
          delivery.disposition = undefined;
        }
        if (giveUpParams.continuationElectionResolved) {
          clearUnresolvedContinuationElection(draft, true);
        }
      },
      ...(giveUpParams.continuationElectionResolved ? { durableBracketDecision: true } : {}),
    });
    return;
  }
  const settled = await settleSubagentCompletionInHistory({ subagent: entry });
  entry = getCurrentSubagentRunOwner(params.runs, entry) ?? entry;
  if (!settled) {
    if (entry.delivery?.status === "delivered") {
      if (giveUpParams.continuationElectionResolved && hasUnresolvedContinuationElection(entry)) {
        await finishSubagentCleanup(context, {
          entry,
          cleanup: cleanup ?? entry.cleanup,
          cleanupGeneration,
          completedAt,
          stateContext,
          isCurrent,
          completionReason: entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE,
          finalizeDelivery: (draft) => clearUnresolvedContinuationElection(draft, true),
          durableBracketDecision: true,
        });
      }
      return;
    }
    throw new Error(`subagent completion settlement lost its owner: ${entry.runId}`);
  }
  await finishSubagentCleanup(context, {
    entry,
    cleanup: cleanup ?? entry.cleanup,
    cleanupGeneration,
    completedAt,
    stateContext,
    isCurrent,
    completionReason: entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE,
    ...(giveUpParams.continuationElectionResolved
      ? {
          finalizeDelivery: (draft) => clearUnresolvedContinuationElection(draft, true),
          durableBracketDecision: true,
        }
      : {}),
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
    durableBracketDecision?: boolean;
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
  const sweepNeedsCustody = async (target: SubagentRunRecord): Promise<boolean> => {
    try {
      // Pass target directly (preserving its runtimeOwner symbol) so isSameSubagentRunOwner
      // succeeds and ordinary bracket-free replies are never falsely retained.
      const raw = await readSubagentRunAnnounceResult(target, () =>
        getCurrentSubagentRunOwner(context.options.runs, target),
      );
      if (raw.authoritativeSourceUnavailable || !raw.continuationParts?.length) {
        return true;
      }
      return raw.continuationParts.some(
        (part) => stripContinuationSignal(part).signal?.kind === "delegate",
      );
    } catch {
      return true;
    }
  };
  const shouldSweepTarget = (target: SubagentRunRecord): boolean =>
    args.durableBracketDecision !== true &&
    target.execution.outcome?.status === "ok" &&
    target.continuationBracketResolvedAt === undefined &&
    isContinuationCustodyApplicable(target);
  const hadSweepTarget = shouldSweepTarget(entry);
  const reopenIncompleteForCustody = async (): Promise<void> => {
    entry = await commitSubagentLifecycleMutation(context, {
      entry,
      stateContext,
      assertCurrent: () => {
        assertSubagentRegistryWriteSourceCurrent(stateContext);
        const current = getCurrentSubagentRunOwner(context.options.runs, entry);
        assertSubagentRegistryWriteOutcomeKnown(
          [current?.runId ?? entry.runId],
          stateContext.admission,
        );
        if (current) {
          entry = current;
        }
      },
      mutate: (draft) => {
        draft.continuationElectionPending = true;
        draft.cleanupHandled = false;
        draft.cleanupCompletedAt = undefined;
      },
    });
    scheduleResumeSubagentRun(
      context,
      entry,
      MIN_ANNOUNCE_RETRY_DELAY_MS,
      cleanupGeneration,
      stateContext,
    );
  };
  // Pre-commit custody sweep: decide custody BEFORE publishing cleanupCompletedAt or
  // retiring the row. If a committed bracket is present or the sweep fails/is unavailable,
  // never publish completion — even if the reopening write fails, cleanup stays incomplete.
  if (shouldSweepTarget(entry) && cleanupOwnerCurrent() && (await sweepNeedsCustody(entry))) {
    if (cleanupOwnerCurrent()) {
      await reopenIncompleteForCustody();
    }
    return;
  }
  // Hook loading is best-effort; durable delivery and cleanup must already
  // be terminal before plugin code can fail or stall.
  try {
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
  } catch (err) {
    if (String(err).includes(SUBAGENT_CLEANUP_LATE_BRACKET_CONFLICT_MARKER)) {
      // A writer committed a raw delegate bracket between the pre-commit sweep and
      // state.db's BEGIN IMMEDIATE lock; writeSubagentRunValuesInDatabase rolled back
      // cleanupCompletedAt so completion was never published. Reopen for custody.
      if (cleanupOwnerCurrent()) {
        await reopenIncompleteForCustody();
      }
      return;
    }
    throw err;
  }
  entry = getCurrentSubagentRunOwner(context.options.runs, entry) ?? entry;
  // Post-commit sweep (covers a writer that won the state.db fence between the pre-commit
  // sweep and completeCleanupBookkeeping; never skips memory-compacted resident rows).
  if (
    typeof entry.cleanupCompletedAt === "number" &&
    entry.execution.outcome?.status === "ok" &&
    entry.continuationBracketResolvedAt === undefined &&
    (hadSweepTarget || shouldSweepTarget(entry)) &&
    cleanupOwnerCurrent()
  ) {
    if (await sweepNeedsCustody(entry)) {
      if (cleanupOwnerCurrent()) {
        await reopenIncompleteForCustody();
      }
      return;
    }
    // Authoritative raw transcript is proven readable and bracket-free after cleanupCommittedAt:
    // stamp continuationBracketResolvedAt so future restarts do not rescan.
    const verifiedAt = entry.cleanupCompletedAt;
    if (cleanupOwnerCurrent()) {
      entry = await commitSubagentLifecycleMutation(context, {
        entry,
        stateContext,
        assertCurrent: () => {
          assertSubagentRegistryWriteSourceCurrent(stateContext);
          const current = getCurrentSubagentRunOwner(context.options.runs, entry);
          if (current) {
            entry = current;
          }
        },
        mutate: (draft) => {
          if (draft.continuationBracketResolvedAt === undefined) {
            draft.continuationBracketResolvedAt = verifiedAt;
          }
        },
      });
    }
  }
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
