import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import {
  ensureCompletionState,
  keepsUndeliveredSubagentResult,
} from "./subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_COMPLETE } from "./subagent-lifecycle-events.js";
import {
  safeRemoveAttachmentsDir,
  shouldRemoveSubagentAttachments,
} from "./subagent-registry-helpers.js";
import { retireSupersededCleanupIfNeeded } from "./subagent-registry-lifecycle-cleanup.js";
import type { SubagentLifecycleAnnounceCleanupContext } from "./subagent-registry-lifecycle-context.js";
import { createSubagentChildSessionCleanup } from "./subagent-registry-lifecycle-session-cleanup.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import { assertSubagentRegistryWriteSourceCurrent } from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function closeDelivery(draft: SubagentRunRecord): void {
  if (draft.delivery?.status !== "delivered") {
    draft.delivery = { ...draft.delivery, status: "not_required" };
  }
  draft.suppressCompletionDelivery = undefined;
  draft.wakeOnDescendantSettle = undefined;
  const completion = ensureCompletionState(draft);
  completion.fallbackResultText = undefined;
  completion.fallbackCapturedAt = undefined;
}

/** Closes a run whose result was read, or that owes none. */
export async function finalizeSubagentCleanup(
  context: SubagentLifecycleAnnounceCleanupContext,
  observedEntry: SubagentRunRecord,
  cleanupGeneration: number,
  stateContext: OpenClawStateWorkerContext,
): Promise<void> {
  const params = context.options;
  let entry = observedEntry;
  const isCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    entry = getCurrentSubagentRunOwner(params.runs, entry) ?? entry;
    return context.isCleanupAttemptCurrent(entry, cleanupGeneration);
  };
  const cleanup = keepsUndeliveredSubagentResult(entry) ? "keep" : entry.cleanup;
  const session = createSubagentChildSessionCleanup(
    context,
    entry,
    cleanupGeneration,
    stateContext,
  );
  if (!(await session.cleanupChildSession())) {
    return;
  }
  const sessionEffectsCurrent = () => isCurrent() && context.sessionEffectsHostCurrent(entry);
  if (shouldRemoveSubagentAttachments(entry, cleanup) && sessionEffectsCurrent()) {
    await safeRemoveAttachmentsDir(entry, sessionEffectsCurrent);
  }
  if (!isCurrent()) {
    await retireSupersededCleanupIfNeeded(context, entry, cleanupGeneration);
    return;
  }
  const ownerCurrent = () =>
    context.isCleanupGeneration(entry, cleanupGeneration) && context.isCleanupOwnerCurrent(entry);
  await context.completeCleanupBookkeeping({
    runId: entry.runId,
    entry,
    cleanup,
    completedAt: Date.now(),
    stateContext,
    isCurrent: ownerCurrent,
    finalizeDelivery: closeDelivery,
  });
  entry = getCurrentSubagentRunOwner(params.runs, entry) ?? entry;
  const hookCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    return ownerCurrent() && context.sessionEffectsHostCurrent(entry);
  };
  const prepareHook = async () =>
    !(await context.shouldSuppressSessionEffects(entry)) && hookCurrent();
  const reason = entry.endedReason ?? SUBAGENT_ENDED_REASON_COMPLETE;
  if ((await prepareHook()) && params.shouldEmitEndedHookForRun({ entry, reason })) {
    await params.emitSubagentEndedHookForRun({
      entry,
      reason,
      sendFarewell: true,
      isCurrent: hookCurrent,
      prepareCurrent: prepareHook,
    });
  }
}
