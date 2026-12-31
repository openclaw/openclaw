import { isDeepStrictEqual } from "node:util";
import { subagentCompletionForOutcome } from "../../../shared/subagent-completion.js";
import { buildAnnounceIdempotencyKey } from "../../announce-idempotency.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import { isTerminalDiscardedSubagentRun } from "./subagent-delivery-state.js";
import {
  SUBAGENT_ENDED_REASON_KILLED,
  subagentWorkerOutcomeStatus,
} from "./subagent-lifecycle-events.js";
import type { RequesterSettleWakeState, SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  compareSubagentRunGeneration,
  isSameSubagentRun,
  isSameSubagentRunOwner,
} from "./subagent-run-generation.js";
import { isRequesterSettleMemberReady } from "./subagent-run-liveness.js";

type RequesterSettleWakeBatch = {
  requesterSessionKey: string;
  batchRunIds: readonly string[];
  rearmGeneration?: number;
  pause?: boolean;
};

export function prepareRequesterSettleWakeBatchKey(params: RequesterSettleWakeBatch) {
  const suffix = [
    `${params.requesterSessionKey}:${params.batchRunIds.toSorted().join(",")}`,
    params.rearmGeneration === undefined ? undefined : `yield-${params.rearmGeneration}`,
    params.pause ? "pause" : undefined,
  ]
    .filter(Boolean)
    .join(":");
  return (agentId?: string) => `requester-settle:${agentId ?? "unknown"}:${suffix}`;
}

export function buildRequesterSettleWakeIdentity(
  params: RequesterSettleWakeBatch & {
    requesterAgentId?: string;
    retainedWake?: Pick<RequesterSettleWakeState, "attemptCount" | "yieldedFinalDeliverable"> &
      Partial<Pick<RequesterSettleWakeState, "status" | "nextAttemptAt">>;
    hasPrivateCompletion?: boolean;
  },
): { batchKey: string; runId: string; retainedRunId?: string } {
  const batchKey = prepareRequesterSettleWakeBatchKey(params)(params.requesterAgentId);
  const previousAttempt = Math.max(0, (params.retainedWake?.attemptCount ?? 0) - 1);
  const nextAttempt =
    params.retainedWake?.status === "pending" && params.retainedWake.nextAttemptAt !== undefined;
  const separateAttempts =
    params.pause ||
    !params.hasPrivateCompletion ||
    params.retainedWake?.yieldedFinalDeliverable === true;
  const attemptRunId = (attempt: number) =>
    buildAnnounceIdempotencyKey(
      separateAttempts && attempt > 0 ? `${batchKey}:retry-${attempt}` : batchKey,
    );
  const runId = attemptRunId(
    nextAttempt ? (params.retainedWake?.attemptCount ?? 0) : previousAttempt,
  );
  const previousRunId = nextAttempt && separateAttempts ? attemptRunId(previousAttempt) : runId;
  const retainedRunId = nextAttempt && previousRunId !== runId ? previousRunId : undefined;
  return { batchKey, runId, retainedRunId };
}

type RequesterSettleWakeScope = {
  requesterSessionKey: string;
  requesterAgentId?: string;
  runsById: ReadonlyMap<string, SubagentRunRecord>;
};

export function isRequesterSettleWakeForRun(
  params: RequesterSettleWakeScope & {
    entry: SubagentRunRecord;
    runId: string;
  },
): boolean {
  return createRequesterSettleWakeMatcher(params)(params.entry, params.runId);
}

export function createRequesterSettleWakeMatcher(params: RequesterSettleWakeScope) {
  const resolveRunId = createRequesterSettleWakeRunIdResolver(params);
  return (entry: SubagentRunRecord, runId: string): boolean => resolveRunId(entry) === runId;
}

export function createRequesterSettleWakeRunIdResolver(params: RequesterSettleWakeScope) {
  const { requesterSessionKey, requesterAgentId, runsById } = params;
  const batches = new Map<
    string,
    {
      batchRunIds: string[];
      wake: RequesterSettleWakeState;
      admitted: string;
    }
  >();
  return (entry: SubagentRunRecord): string | undefined => {
    const wake = entry.requesterSettleWake;
    if (
      !wake ||
      entry.requesterSessionKey !== requesterSessionKey ||
      (entry.requesterAgentId && entry.requesterAgentId !== requesterAgentId) ||
      !isSameSubagentRun(runsById.get(entry.runId), entry)
    ) {
      return undefined;
    }
    const pauseNotice = isSubagentPausedByYield(entry) && wake.pauseNotice;
    const batchRunIds = pauseNotice
      ? [entry.runId]
      : wake.batchRunIds?.filter((id) => {
          const member = runsById.get(id);
          return (
            member?.requesterSettleWake !== undefined &&
            member.requesterSessionKey === entry.requesterSessionKey &&
            member.requesterAgentId === entry.requesterAgentId &&
            member.requesterStorePath === entry.requesterStorePath &&
            member.requesterSettleWake.rearmGeneration === wake.rearmGeneration
          );
        });
    if (!batchRunIds?.includes(entry.runId)) {
      return undefined;
    }
    const firstRunId = batchRunIds[0]!;
    const previous = !pauseNotice ? batches.get(firstRunId) : undefined;
    let admitted: string;
    if (
      previous &&
      previous.wake.attemptCount === wake.attemptCount &&
      previous.wake.status === wake.status &&
      (previous.wake.nextAttemptAt !== undefined) === (wake.nextAttemptAt !== undefined) &&
      previous.wake.yieldedFinalDeliverable === wake.yieldedFinalDeliverable &&
      previous.wake.rearmGeneration === wake.rearmGeneration &&
      isDeepStrictEqual(previous.batchRunIds, batchRunIds)
    ) {
      admitted = previous.admitted;
    } else {
      const identity = buildRequesterSettleWakeIdentity({
        requesterSessionKey,
        requesterAgentId,
        batchRunIds,
        rearmGeneration: wake.rearmGeneration,
        pause: Boolean(pauseNotice),
        retainedWake: wake,
        hasPrivateCompletion: batchRunIds.some(
          (id) => runsById.get(id)?.completionTarget === "parent",
        ),
      });
      admitted = identity.retainedRunId ?? identity.runId;
      if (!pauseNotice) {
        batches.set(firstRunId, { batchRunIds, wake, admitted });
      }
    }
    return admitted;
  };
}

export function isSubagentObligationRetired(entry: SubagentRunRecord): boolean {
  return isSubagentCompletionCancelled(entry) || entry.endedReason === SUBAGENT_ENDED_REASON_KILLED;
}

export function owesRequesterCompletion(entry: SubagentRunRecord): boolean {
  return (
    entry.expectsCompletionMessage === true &&
    !isTerminalDiscardedSubagentRun(entry) &&
    !isSubagentObligationRetired(entry)
  );
}

export function captureRequesterSettleRunIdentity(entry: SubagentRunRecord) {
  return {
    runId: entry.runId,
    createdAt: entry.createdAt,
    generation: entry.generation,
    taskRunId: entry.taskRunId,
    childSessionKey: entry.childSessionKey,
    childAgentId: entry.childAgentId,
    completionTarget: entry.completionTarget,
    requesterSessionKey: entry.requesterSessionKey,
    requesterAgentId: entry.requesterAgentId,
    requesterStorePath: entry.requesterStorePath,
    controllerSessionKey: entry.controllerSessionKey,
    controllerStorePath: entry.controllerStorePath,
    requesterTurnRunId: entry.requesterTurnRunId,
  };
}

export function sameRequesterSettleRunIdentity(
  left: SubagentRunRecord,
  right: SubagentRunRecord,
): boolean {
  return isDeepStrictEqual(
    captureRequesterSettleRunIdentity(left),
    captureRequesterSettleRunIdentity(right),
  );
}

export function captureRequesterSettleWakeProgress(entry: SubagentRunRecord) {
  const wake = entry.requesterSettleWake;
  return (
    wake && {
      status: wake.status,
      attemptCount: wake.attemptCount,
      nextAttemptAt: wake.nextAttemptAt,
      privateInput: wake.privateInput,
      lastError: wake.lastError,
      batchRunIds: wake.batchRunIds?.toSorted(),
      rearmGeneration: wake.rearmGeneration,
      requesterYieldBatch: wake.requesterYieldBatch === true,
      requesterRunId: wake.requesterRunId,
      afterRequesterYield: wake.afterRequesterYield === true,
      yieldedFinalDeliverable: wake.yieldedFinalDeliverable === true,
      pauseNotice: wake.pauseNotice,
    }
  );
}

export function hasRequesterCompletionCohort(entry: SubagentRunRecord): boolean {
  const wake = entry.requesterSettleWake;
  return (
    wake?.requesterYieldBatch === true ||
    (wake?.rearmGeneration !== undefined && wake.batchRunIds?.includes(entry.runId) === true)
  );
}

export function isRequesterCompletionCohortCurrent(
  entry: SubagentRunRecord,
  latestForSession: (
    sessionKey: string,
    matches?: (candidate: SubagentRunRecord) => boolean,
    childAgentId?: string,
  ) => SubagentRunRecord | null,
): boolean {
  const taskRunId = entry.taskRunId ?? entry.runId;
  const paused = isSubagentPausedByYield(entry);
  const owner = latestForSession(
    entry.childSessionKey,
    (candidate) =>
      (candidate.taskRunId ?? candidate.runId) === taskRunId ||
      (paused && candidate.expectsCompletionMessage !== true),
    entry.childAgentId,
  );
  return (
    entry.killReconciliation?.supersededAt === undefined &&
    (!owner || compareSubagentRunGeneration(owner, entry) <= 0)
  );
}

const requesterRetirementCustody = (current: SubagentRunRecord) => ({
  requester: captureRequesterSettleRunIdentity(current),
  expectsCompletionMessage: current.expectsCompletionMessage === true,
  suppressCompletionDelivery: current.suppressCompletionDelivery === true,
  retireAfterSettle: current.retireAfterSettle === true,
  hasRequesterSettleWake: current.requesterSettleWake !== undefined,
  killIntent: current.killIntent && {
    requestedAt: current.killIntent.requestedAt,
    reason: current.killIntent.reason,
    lifecycleGeneration: current.killIntent.lifecycleGeneration,
    sessionId: current.killIntent.sessionId,
    sessionLifecycleRevision: current.killIntent.sessionLifecycleRevision,
    suppressTaskDelivery: current.killIntent.suppressTaskDelivery === true,
  },
  killReconciliation: current.killReconciliation && {
    killedAt: current.killReconciliation.killedAt,
    supersededAt: current.killReconciliation.supersededAt,
    taskCancellationAccepted: current.killReconciliation.taskCancellationAccepted === true,
    suppressTaskDelivery: current.killReconciliation.suppressTaskDelivery === true,
  },
  batchRunIds: current.requesterSettleWake?.batchRunIds?.toSorted(),
  requesterRunId: current.requesterSettleWake?.requesterRunId,
  rearmGeneration: current.requesterSettleWake?.rearmGeneration,
  requesterYieldBatch: current.requesterSettleWake?.requesterYieldBatch === true,
  yieldedFinalDeliverable: current.requesterSettleWake?.yieldedFinalDeliverable === true,
});

export function isRequesterRetirementCustodyCurrent(
  current: SubagentRunRecord,
  expected: SubagentRunRecord,
): boolean {
  return isDeepStrictEqual(
    requesterRetirementCustody(current),
    requesterRetirementCustody(expected),
  );
}

export function sameRequesterSettleBatch(
  left: readonly SubagentRunRecord[],
  right: readonly SubagentRunRecord[],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry) => right.some((candidate) => isSameSubagentRunOwner(candidate, entry)))
  );
}

export function resolveCurrentRequesterSettleBatch(
  observed: readonly SubagentRunRecord[],
  runs: ReadonlyMap<string, SubagentRunRecord>,
): SubagentRunRecord[] | undefined {
  const batch: SubagentRunRecord[] = [];
  for (const entry of observed) {
    const current = runs.get(entry.runId);
    if (!current || !isSameSubagentRunOwner(current, entry)) {
      return undefined;
    }
    batch.push(current);
  }
  return batch;
}

export function resolveCurrentRequesterSettleWakeBatch(params: {
  observed: readonly SubagentRunRecord[];
  currentRuns: readonly SubagentRunRecord[];
  rearmGeneration: number | undefined;
  pause: boolean;
  isClaimedByLiveRequesterTurn: (entry: SubagentRunRecord) => boolean;
}): SubagentRunRecord[] | undefined {
  const batch: SubagentRunRecord[] = [];
  for (const observed of params.observed) {
    const entry = params.currentRuns.find((candidate) =>
      isSameSubagentRunOwner(candidate, observed),
    );
    const wake = entry?.requesterSettleWake;
    if (
      !entry ||
      params.isClaimedByLiveRequesterTurn(entry) ||
      !sameRequesterSettleRunIdentity(entry, observed) ||
      (wake?.yieldedFinalDeliverable === true) !==
        (observed.requesterSettleWake?.yieldedFinalDeliverable === true) ||
      !wake ||
      wake.rearmGeneration !== params.rearmGeneration ||
      (params.pause
        ? !isSubagentPausedByYield(entry) || !wake.pauseNotice
        : !isRequesterSettleMemberReady(entry))
    ) {
      return undefined;
    }
    batch.push(entry);
  }
  return batch;
}

export function settledCompletions(rows: readonly SubagentRunRecord[]) {
  return rows.map((entry) => {
    const child = { runId: entry.runId, sessionKey: entry.childSessionKey, label: entry.label };
    const status = subagentWorkerOutcomeStatus(entry.endedReason, entry.execution.outcome);
    return (
      subagentCompletionForOutcome(child, status) ?? {
        ...child,
        outcome: status === "interrupted" ? ("interrupted" as const) : ("update" as const),
      }
    );
  });
}
