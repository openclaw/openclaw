import { isDeepStrictEqual } from "node:util";
import { resumeParkedGoal } from "../../../auto-reply/reply/goal-continuation.js";
import {
  isRestartResumeEntryOutOfScope,
  restartResumeMarkerMatchesRun,
} from "../../../config/sessions/session-restart-resume-scope.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import {
  hasSessionControllerRestartTurn,
  isCompetingSessionControllerWorkActive,
} from "../../../sessions/session-controller.context.js";
import {
  deliveryContextKey,
  type DeliveryContext,
} from "../../../utils/delivery-context.shared.js";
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

export async function resolveDeliveredYieldWake(params: {
  batch: readonly SubagentRunRecord[];
  batchRunIds: readonly string[];
  requester: Awaited<ReturnType<typeof loadRequesterSessionEntry>>;
  readRequesterRuns: () => readonly SubagentRunRecord[];
  hasSettledDescendants: (
    entry: SubagentRunRecord,
    batch: readonly SubagentRunRecord[],
  ) => Promise<boolean>;
  state: RequesterSettleWakeState;
  wakeRunIds: readonly (string | undefined)[];
}): Promise<"wake" | "wait" | "covered"> {
  const { batch, state } = params;
  const isDelivered = ({ delivery }: SubagentRunRecord) =>
    delivery?.status === "delivered" && delivery.deliveredAt !== undefined;
  if (batch.length === 0 || !batch.every(isDelivered)) {
    return "wake";
  }
  const { agentId, canonicalKey, entry: requesterEntry, storePath } = params.requester;
  if (!requesterEntry || !storePath) {
    return "wake";
  }
  const { lastRunId, lifecycleRunId, sessionId } = requesterEntry;
  const isRequestedBy = (runId: string) =>
    batch.some((entry) => hasRequesterWakeForRun(entry, runId));
  const newest = batch.reduce((last, entry) => (isDeliveredAfter(entry, last) ? entry : last));
  const replyRoute = deliveryContextKey(newest.requesterOrigin);
  const requesterRuns = params.readRequesterRuns();
  const unsettledRunIds = new Set(
    requesterRuns.flatMap((entry) =>
      entry.requesterSettleWake && !isRequesterSettleMemberReady(entry) ? [entry.runId] : [],
    ),
  );
  const isLaterWake = (entry: SubagentRunRecord) => {
    const wake = entry.requesterSettleWake;
    return (
      wake?.requesterYieldBatch === true &&
      wake.rearmGeneration !== undefined &&
      Boolean(wake.batchRunIds?.length) &&
      !wake.batchRunIds?.some((runId) => unsettledRunIds.has(runId)) &&
      wake.yieldedFinalDeliverable === state.yieldedFinalDeliverable &&
      entry.completionTarget === newest.completionTarget &&
      deliveryContextKey(entry.requesterOrigin) === replyRoute &&
      isDeepStrictEqual(entry.requesterOperatorSource, newest.requesterOperatorSource) &&
      entry.expectsCompletionMessage === true &&
      !entry.killIntent &&
      !params.batchRunIds.includes(entry.runId) &&
      isDelivered(entry) &&
      isDeliveredAfter(entry, newest) &&
      isRequesterSettleMemberReady(entry) &&
      !hasConsumedRequesterInput(entry) &&
      !subagentRuns.isCompletionAuthorityRetired(entry)
    );
  };
  if (!lifecycleRunId || !isRequestedBy(lifecycleRunId)) {
    for (const entry of requesterRuns.filter(isLaterWake)) {
      const laterRunIds = entry.requesterSettleWake?.batchRunIds;
      const laterBatch = requesterRuns.filter(({ runId }) => laterRunIds?.includes(runId));
      if (await params.hasSettledDescendants(entry, laterBatch)) {
        return "covered";
      }
    }
  }
  const turnRunId = lifecycleRunId ?? lastRunId;
  if (!turnRunId || params.wakeRunIds.includes(turnRunId)) {
    return "wake";
  }
  const identities = [canonicalKey, sessionId];
  return isRestartResumePending(requesterEntry) ||
    hasSessionControllerRestartTurn(storePath, identities, agentId) ||
    (!isRequestedBy(turnRunId) &&
      isCompetingSessionControllerWorkActive(storePath, identities, agentId))
    ? "wait"
    : "wake";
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
      if (wakeRunId) {
        await resumeParkedGoal(params.requesterSessionKey, wakeRunId);
        return;
      }
      await resumeParkedGoal(
        params.requesterSessionKey,
        batch.flatMap((entry) => {
          const receipt = entry.delivery?.requesterDelivery;
          return receipt?.state === "consumed" && receipt.runId ? [receipt.runId] : [];
        }),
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
