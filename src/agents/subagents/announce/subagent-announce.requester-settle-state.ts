import { resumeParkedGoal } from "../../../auto-reply/reply/goal-continuation.js";
import {
  isRestartResumeEntryOutOfScope,
  restartResumeMarkerMatchesRun,
} from "../../../config/sessions/session-restart-resume-scope.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import { hasSessionControllerRestartTurn } from "../../../sessions/session-controller.context.js";
import {
  deliveryContextKey,
  type DeliveryContext,
} from "../../../utils/delivery-context.shared.js";
import { getFollowupCohortOwner } from "../completion/session-followup-cohort.js";
import { hasSubagentControllerInput } from "../registry/subagent-controller-inputs.js";
import {
  hasConsumedRequesterInput,
  isSubagentDeliveryClosed,
} from "../registry/subagent-delivery-state.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { hasRequesterWakeForRun } from "../registry/subagent-registry-read.js";
import type {
  RequesterSettleWakeState,
  SubagentRunRecord,
} from "../registry/subagent-registry.types.js";
import { isSubagentObligationRetired } from "../registry/subagent-requester-settle-identity.js";
import { isClaimedByLiveRequesterTurn } from "../registry/subagent-requester-turn-liveness.js";
import { isSameSubagentRun, isSameSubagentRunOwner } from "../registry/subagent-run-generation.js";
import { isRequesterSettleMemberReady } from "../registry/subagent-run-liveness.js";
import { finalizeRequesterFinalAttachment } from "../requester-final-attachment.js";
import type { loadRequesterSessionEntry } from "./subagent-announce-delivery.js";
import type { SubagentAnnounceDeliveryResult } from "./subagent-announce-dispatch.js";

export function needsRequesterSettleFindings(entry: SubagentRunRecord): boolean {
  return entry.delivery?.status !== "delivered";
}

function isRestartResumePending(entry: InternalSessionEntry): boolean {
  const marker = entry.resumeAfterRestart;
  return Boolean(
    marker &&
    !isRestartResumeEntryOutOfScope(entry) &&
    restartResumeMarkerMatchesRun(marker, entry.lifecycleRunId ?? entry.lastRunId),
  );
}

export function isRequesterStopped({
  agentId,
  canonicalKey,
  entry,
  storePath,
}: Awaited<ReturnType<typeof loadRequesterSessionEntry>>): boolean {
  if (!entry?.abortedLastRun || entry.status === "interrupted") {
    return false;
  }
  if (isRestartResumePending(entry)) {
    return false;
  }
  return (
    !storePath ||
    !hasSessionControllerRestartTurn(storePath, [canonicalKey, entry.sessionId], agentId)
  );
}

function isDeliveredAfter(entry: SubagentRunRecord, other: SubagentRunRecord): boolean {
  const difference = (entry.delivery?.deliveredAt ?? 0) - (other.delivery?.deliveredAt ?? 0);
  return difference > 0 || (difference === 0 && entry.runId > other.runId);
}

function isDelivered({ delivery }: SubagentRunRecord): boolean {
  return delivery?.status === "delivered" && delivery.deliveredAt !== undefined;
}

type DeliveredYieldWake = { entries: SubagentRunRecord[]; newest: SubagentRunRecord };

function readDeliveredYieldWakes(rows: readonly SubagentRunRecord[]): DeliveredYieldWake[] {
  const batches = new Map<string, SubagentRunRecord[]>();
  for (const entry of rows) {
    const wake = entry.requesterSettleWake;
    if (!wake?.requesterYieldBatch || wake.rearmGeneration === undefined) {
      continue;
    }
    if (wake.batchRunIds?.length) {
      const key = JSON.stringify([wake.rearmGeneration, wake.batchRunIds.toSorted()]);
      const batch = batches.get(key);
      if (batch) {
        batch.push(entry);
      } else {
        batches.set(key, [entry]);
      }
    }
  }
  return [...batches.values()].flatMap((entries) => {
    const required = entries.filter((entry) => entry.expectsCompletionMessage === true);
    return required.length > 0 &&
      required.every(isDelivered) &&
      entries.every(
        (entry) =>
          isRequesterSettleMemberReady(entry) &&
          !entry.killIntent &&
          !subagentRuns.isCompletionAuthorityRetired(entry),
      )
      ? [
          {
            entries,
            newest: required.reduce((last, entry) =>
              isDeliveredAfter(entry, last) ? entry : last,
            ),
          },
        ]
      : [];
  });
}

function canShareWake(
  { entries: olderEntries, newest: older }: DeliveredYieldWake,
  { entries: laterEntries, newest: later }: DeliveredYieldWake,
): boolean {
  const entries = [...olderEntries, ...laterEntries];
  return (
    isDeliveredAfter(later, older) &&
    later.requesterSettleWake?.yieldedFinalDeliverable ===
      older.requesterSettleWake?.yieldedFinalDeliverable &&
    later.completionTarget === older.completionTarget &&
    deliveryContextKey(later.requesterOrigin) === deliveryContextKey(older.requesterOrigin) &&
    !entries.some(getFollowupCohortOwner) &&
    subagentRuns.hasSameCompletionRequester(entries)
  );
}

export async function resolveSharedYieldWakes(params: {
  batch: readonly SubagentRunRecord[];
  requester: Awaited<ReturnType<typeof loadRequesterSessionEntry>>;
  readRequesterRuns: () => readonly SubagentRunRecord[];
  hasSettledDescendants: (batch: DeliveredYieldWake) => Promise<boolean>;
  hasUnusedInput: (batch: DeliveredYieldWake) => Promise<boolean>;
  wakeRunIds: readonly (string | undefined)[];
}): Promise<SubagentRunRecord[][] | undefined> {
  const required = params.batch.filter((entry) => entry.expectsCompletionMessage === true);
  const { agentId, canonicalKey, entry: requesterEntry, storePath } = params.requester;
  if (required.length === 0 || !required.every(isDelivered) || !requesterEntry || !storePath) {
    return [];
  }
  const { lastRunId, lifecycleRunId, sessionId } = requesterEntry;
  const turnRunId = lifecycleRunId ?? lastRunId;
  if (turnRunId && params.wakeRunIds.includes(turnRunId)) {
    return [];
  }
  const isRequestedBy = (entries: readonly SubagentRunRecord[], runId: string | undefined) =>
    runId !== undefined && entries.some((entry) => hasRequesterWakeForRun(entry, runId));
  const wakes = readDeliveredYieldWakes(params.readRequesterRuns());
  const own = wakes.find(({ entries }) => entries.includes(required[0]!));
  if (own && !isRequestedBy(own.entries, lifecycleRunId)) {
    for (const later of wakes) {
      if (canShareWake(own, later) && (await params.hasSettledDescendants(later))) {
        return undefined;
      }
    }
  }
  if (
    turnRunId &&
    (isRestartResumePending(requesterEntry) ||
      hasSessionControllerRestartTurn(storePath, [canonicalKey, sessionId], agentId))
  ) {
    return undefined;
  }
  const covered: SubagentRunRecord[][] = [];
  if (!own) {
    return covered;
  }
  if (
    wakes.some(
      (older) => canShareWake(older, own) && older.entries.some(hasSubagentControllerInput),
    )
  ) {
    return undefined;
  }
  for (const older of wakes) {
    if (
      canShareWake(older, own) &&
      !isRequestedBy(older.entries, lifecycleRunId) &&
      !older.entries.some((entry) => isClaimedByLiveRequesterTurn(entry)) &&
      !older.entries.every(hasConsumedRequesterInput) &&
      (await params.hasUnusedInput(older)) &&
      (await params.hasSettledDescendants(older))
    ) {
      covered.push(older.entries);
    }
  }
  return covered;
}

type RequesterSettleWakeBatchCallbacks = {
  recordRequesterDelivery?: (
    batch: readonly SubagentRunRecord[],
    fact: NonNullable<NonNullable<SubagentRunRecord["delivery"]>["requesterDelivery"]>,
    onPublished: (entries: readonly SubagentRunRecord[]) => void,
  ) => Promise<void>;
  transitionBatch: (
    batch: readonly SubagentRunRecord[],
    state: RequesterSettleWakeState,
    onPublished?: (entries: readonly SubagentRunRecord[]) => void,
    requesterDelivery?: NonNullable<SubagentRunRecord["delivery"]>["requesterDelivery"],
  ) => void | Promise<void>;
  completeBatch: (
    batch: readonly SubagentRunRecord[],
    rearmGeneration?: number,
    delivery?: SubagentAnnounceDeliveryResult,
    onCommitted?: () => void | Promise<void>,
  ) => void | Promise<void>;
};

export function createRequesterSettleBatchCompletion(params: {
  completeBatch: RequesterSettleWakeBatchCallbacks["completeBatch"];
  requesterAgentId?: string;
  requesterSessionKey: string;
  pause: boolean;
}) {
  return async (
    batch: readonly SubagentRunRecord[],
    state: RequesterSettleWakeState,
    delivery?: SubagentAnnounceDeliveryResult,
    requesterSessionId?: string,
    wakeRunId?: string,
  ): Promise<void> => {
    await params.completeBatch(batch, state.rearmGeneration, delivery, async () => {
      finalizeRequesterFinalAttachment({
        requesterAgentId: params.requesterAgentId,
        requesterSessionKey: params.requesterSessionKey,
        requesterSessionId,
        batchRunIds: batch.map((entry) => entry.runId).toSorted(),
        rearmGeneration: state.rearmGeneration,
        requesterYieldBatch: state.requesterYieldBatch,
        pause: params.pause,
        delivered: delivery?.delivered,
        finalAssistantVisibleText: delivery?.finalAssistantVisibleText,
      });
      if (params.pause || !delivery?.delivered) {
        return;
      }
      const owner = { storePath: batch[0]?.requesterStorePath, agentId: params.requesterAgentId };
      if (wakeRunId) {
        await resumeParkedGoal(params.requesterSessionKey, wakeRunId, owner);
        return;
      }
      await resumeParkedGoal(
        params.requesterSessionKey,
        batch.flatMap((entry) => {
          const receipt = entry.delivery?.requesterDelivery;
          return receipt?.state === "consumed" && receipt.runId ? [receipt.runId] : [];
        }),
        owner,
      );
    });
  };
}

export type RequesterSettleWakeParams = RequesterSettleWakeBatchCallbacks & {
  isRecovering?: (entry: SubagentRunRecord) => boolean;
  requesterSessionKey: string;
  requesterOrigin?: DeliveryContext;
  settledEntry: SubagentRunRecord;
  signal?: AbortSignal;
  onAccepted?: () => void;
  isSourceCurrent: () => boolean;
  onDescendantsPending?: (deadline?: number) => void;
};

export function waitForRequesterDescendants(
  facts: { unsettled: boolean; active: number; deliveryWaitUntil?: number },
  frozen: boolean,
  onPending?: (deadline?: number) => void,
): boolean {
  const active = !frozen || facts.active > 0;
  if (!facts.unsettled || (!active && (facts.deliveryWaitUntil ?? 0) <= Date.now())) {
    return false;
  }
  onPending?.(active ? undefined : facts.deliveryWaitUntil);
  return true;
}

/**
 * Whether a person is owed the reply of a settle wake that answers these batches. One batch owed
 * to a person is enough, because the wake answers every batch it consumes. A yielded batch saved
 * before its owner was recorded keeps the alert it had, so only a batch confirmed as an agent's
 * stays quiet.
 */
export function personAwaitsSettleWakeReply(
  states: readonly (RequesterSettleWakeState | undefined)[],
): boolean {
  return states.some(
    (state) =>
      state?.personAwaitsReply === true ||
      (state?.requesterYieldBatch === true && state.personAwaitsReply === undefined),
  );
}

function readPersonAwaitsReply(
  states: readonly RequesterSettleWakeState[],
): Pick<RequesterSettleWakeState, "personAwaitsReply"> {
  if (personAwaitsSettleWakeReply(states)) {
    return { personAwaitsReply: true };
  }
  return states.some((state) => state.personAwaitsReply === false)
    ? { personAwaitsReply: false }
    : {};
}

export function readSharedBatchState(
  batch: readonly SubagentRunRecord[],
): RequesterSettleWakeState {
  const states = batch
    .map((entry) => entry.requesterSettleWake)
    .filter((state): state is RequesterSettleWakeState => Boolean(state));
  const source = states.find((state) => state.status === "dispatching") ?? states[0];
  return {
    status: source?.status ?? "pending",
    attemptCount: Math.max(0, ...states.map((state) => state.attemptCount ?? 0)),
    ...(source?.privateInput ? { privateInput: source.privateInput } : {}),
    ...(source?.nextAttemptAt !== undefined ? { nextAttemptAt: source.nextAttemptAt } : {}),
    ...(source?.lastError !== undefined ? { lastError: source.lastError } : {}),
    ...(source?.progressOperationId ? { progressOperationId: source.progressOperationId } : {}),
    ...(source?.pauseNotice ? { pauseNotice: source.pauseNotice } : {}),
    ...(source?.batchRunIds ? { batchRunIds: [...source.batchRunIds] } : {}),
    ...(source?.requesterRunId ? { requesterRunId: source.requesterRunId } : {}),
    ...(states.some((state) => state.requesterYieldBatch === true)
      ? { requesterYieldBatch: true }
      : {}),
    ...(states.some((state) => state.afterRequesterYield === true)
      ? { afterRequesterYield: true }
      : {}),
    ...readPersonAwaitsReply(states),
    ...(source?.yieldedFinalDeliverable === true ? { yieldedFinalDeliverable: true } : {}),
    ...(source?.rearmGeneration !== undefined ? { rearmGeneration: source.rearmGeneration } : {}),
  };
}

export function isRequesterSettleDeliveryClosed(params: {
  requesterRun: SubagentRunRecord | null | undefined;
  currentRequester: SubagentRunRecord | null | undefined;
  currentRuns: readonly SubagentRunRecord[];
  batch: readonly SubagentRunRecord[];
  requesterYieldBatch: boolean;
}): boolean {
  const { requesterRun, currentRequester, currentRuns } = params;
  const currentBatch = params.batch.map(
    (entry) => currentRuns.find((current) => isSameSubagentRunOwner(current, entry)) ?? entry,
  );
  return (
    isSubagentDeliveryClosed(requesterRun) ||
    isSubagentDeliveryClosed(currentRequester) ||
    (!params.requesterYieldBatch && currentBatch.every(isSubagentObligationRetired))
  );
}

export function captureRequesterRunOwner(requesterRun: SubagentRunRecord | null | undefined) {
  const requesterTaskRunId = requesterRun?.taskRunId ?? requesterRun?.runId;
  return (currentRequester: SubagentRunRecord | null | undefined, continuationRunId: string) => {
    if (!currentRequester || !requesterRun) {
      return !currentRequester && !requesterRun;
    }
    if (isSameSubagentRun(currentRequester, requesterRun)) {
      return isSameSubagentRunOwner(currentRequester, requesterRun);
    }
    return (
      currentRequester.runId === continuationRunId &&
      currentRequester.taskRunId === requesterTaskRunId &&
      currentRequester.requesterSessionKey === requesterRun.requesterSessionKey &&
      currentRequester.requesterAgentId === requesterRun.requesterAgentId
    );
  };
}

export function resolveRequesterSettlePolicy(
  completionRows: readonly SubagentRunRecord[],
  requesterYielded: boolean,
  state: RequesterSettleWakeState,
) {
  const privateRows = completionRows.filter((entry) => entry.completionTarget === "parent");
  const hasPrivateRows = privateRows.length > 0;
  const yieldedFinalDeliverable =
    hasPrivateRows && requesterYielded && state.yieldedFinalDeliverable === true;
  const parentOnly = hasPrivateRows && !yieldedFinalDeliverable;
  const requesterBinding = parentOnly ? { completionTarget: "parent" as const } : {};
  const admissionMarker = yieldedFinalDeliverable ? { yieldedFinalDeliverable: true as const } : {};
  const requireVisibleReply =
    requesterYielded && !hasPrivateRows && completionRows.some(needsRequesterSettleFindings);
  return { privateRows, requireVisibleReply, parentOnly, requesterBinding, admissionMarker };
}
