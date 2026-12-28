import { isDeepStrictEqual } from "node:util";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { dropParkedGoal } from "../../../auto-reply/reply/goal-continuation.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import { isOperatorAuthorityUnavailable } from "../../../infra/operator-authority-error.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  isSqliteWorkerError,
} from "../../../infra/sqlite-worker-contract.js";
import { isGatewayRestartDrainError } from "../../../process/gateway-work-admission.js";
import { getCurrentSessionControllerOwner } from "../../../sessions/session-controller.context.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "../../../sessions/session-controller.identity.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { AgentDatabaseAdmissionError } from "../../../state/agent-database-admission.js";
import { waitForAgentDatabasePreparation } from "../../../state/agent-database-preparation-context.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import { SubagentAnnouncePreparationConflictError } from "../announce/subagent-announce-result.js";
import { SubagentCompletionSourceChangedError } from "../completion/subagent-completion-admission.store.js";
import { settleRequesterBatchMemberDelivery } from "../completion/subagent-completion-mutation.kernel.js";
import { revokeRequesterCronAuthorityBatch } from "../requester-cron-authority.js";
import { finalizeRequesterFinalAttachment } from "../requester-final-attachment.js";
import { matchesSubagentChildSessionOwner } from "./subagent-child-owner-match.js";
import {
  captureSubagentControllerInputWithdrawal,
  retireSubagentControllerInputs,
} from "./subagent-controller-inputs.js";
import {
  cancelLateExecCompletion,
  hasConsumedRequesterInput,
  hasPendingRequesterDelivery,
  isSubagentDeliveryClosed,
  isTerminalDiscardedSubagentRun,
  pendingLateExecRunId,
} from "./subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { retireSubagentGatewayBinding } from "./subagent-registry-execution-cleanup.js";
import { updateSubagentArchiveAtMs } from "./subagent-registry-helpers.js";
import type {
  RequesterSettleWakeEvaluation,
  RequesterSettleWakeWait,
  SubagentLifecycleWakeContext,
} from "./subagent-registry-lifecycle-context.js";
import { buildSafeLifecycleErrorMeta } from "./subagent-registry-lifecycle-log.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
  mutateSubagentRuns,
  type SubagentRetirementBatch,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import {
  assertRequesterSettleWakeBatchCurrent,
  mutateRequesterSettleWakeBatch,
  createRequesterWakeSettlement,
  hasPendingRequesterSettlement,
  isRetainedRequesterSettleWakeMember,
  pendingRequesterSettlements,
  settleLastRequesterWake,
  type RequesterWakeMutationReceipt,
} from "./subagent-registry-requester-wake-mutation.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  captureRequesterSettleRunIdentity,
  isSubagentObligationRetired,
} from "./subagent-requester-settle-identity.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { isClaimedByLiveRequesterTurn } from "./subagent-requester-turn-liveness.js";
import {
  currentSubagentRunOrObserved,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
} from "./subagent-run-generation.js";
import { hasSubagentRunEnded, isRequesterSettleMemberReady } from "./subagent-run-liveness.js";
import { findSubagentStopMarks, type SubagentStopMark } from "./subagent-stop-mark.js";

const pendingRequesterTransitions = new WeakMap<
  object,
  { scope: string; commit: () => Promise<void> }
>();
const recoveringWakeGenerations = new WeakMap<object, number | null>();

function isRecoveringRequesterWake(entry: SubagentRunRecord): boolean {
  return (
    recoveringWakeGenerations.get(getSubagentRunRuntimeKey(entry)) ===
    (entry.requesterSettleWake?.rearmGeneration ?? null)
  );
}

function releaseRequesterSettleWakeBatch(
  context: SubagentLifecycleWakeContext,
  observedEntries: readonly SubagentRunRecord[],
  rearmGeneration: number | undefined,
): void {
  const params = context.options;
  const entries = observedEntries.map((entry) => currentSubagentRunOrObserved(params.runs, entry));
  revokeRequesterCronAuthorityBatch(entries, rearmGeneration);
  const retiredEntries = entries.filter((entry) => !params.runs.has(entry.runId));
  for (const entry of retiredEntries) {
    subagentRuns.confirmRetirement(entry);
  }
  for (const entry of entries) {
    if (entry.requesterSettleWake === undefined || !params.runs.has(entry.runId)) {
      recoveringWakeGenerations.delete(getSubagentRunRuntimeKey(entry));
      retireSubagentGatewayBinding(entry);
      clearRequesterSettleWait(context, requesterSettleWakeScope(entry));
      params.resumedRuns.delete(getSubagentRunRuntimeKey(entry));
      params.clearPendingLifecycleError(entry.runId);
    }
    if (
      entry.requesterSettleWake === undefined &&
      entry.killReconciliation &&
      params.runs.has(entry.runId)
    ) {
      params.confirmProvisionalKill(entry);
    }
  }
  if (entries[0]) {
    context.resumeAncestorCleanup(entries[0]);
  }
}

export async function retireSubagentObligationsInContext(
  context: SubagentLifecycleWakeContext,
  entry: SubagentRunRecord,
  assertCurrent: () => void,
  options: {
    requesterNotified?: boolean;
    detachRequester?: boolean;
    retirePendingDelivery?: boolean;
    keepUndeliveredResult?: boolean;
    retirementBatch?: SubagentRetirementBatch;
    withdrawal?: ReturnType<typeof captureSubagentControllerInputWithdrawal>;
  } = {},
): Promise<boolean> {
  assertCurrent();
  let withdrawal = options.withdrawal;
  const ordinaryPending =
    options.retirePendingDelivery === true &&
    !entry.requesterSettleWake &&
    !pendingLateExecRunId(entry) &&
    hasPendingRequesterDelivery(entry);
  if (!ordinaryPending) {
    retireSubagentControllerInputs(entry);
  }
  const detach = options.detachRequester === true;
  const requesterNotified =
    detach || options.requesterNotified === true || isRetiredByLiveRequesterTurn(entry);
  // A completion may still be reading its requester before it reserves an input.
  if (
    !detach &&
    !entry.requesterSettleWake &&
    !pendingLateExecRunId(entry) &&
    !(options.retirePendingDelivery && requesterNotified && hasPendingRequesterDelivery(entry))
  ) {
    withdrawal?.release();
    return false;
  }
  const batch = options.retirementBatch;
  const workerContext = batch?.context ?? captureOpenClawStateWorkerContext();
  const resumeRetiredDeliveryCleanup = (stateContext = workerContext) => {
    const current = getCurrentSubagentRunOwner(context.options.runs, entry);
    if (
      current &&
      current.execution.status === "terminal" &&
      isSubagentDeliveryClosed(current) &&
      !current.cleanupCompletedAt &&
      !current.cleanupHandled
    ) {
      context.scheduleResume(current, 0, stateContext, { waitForRegistryOutcome: true });
    }
  };
  let uncertain = false;
  let retiredPendingDelivery = false;
  const retirement = await mutateSubagentRuns(
    [entry.runId],
    (rows) => {
      const current = rows.get(entry.runId);
      const wake = current?.requesterSettleWake;
      if (
        !current ||
        !isSameSubagentRunOwner(current, entry) ||
        (!detach && (current.execution.status !== "terminal" || isSubagentPausedByYield(current)))
      ) {
        return { value: undefined };
      }
      const next = { ...current };
      const cancelled = cancelLateExecCompletion(next, current);
      const newlyCancelled = cancelled && !isSubagentDeliveryClosed(current);
      let pendingDelivery =
        options.retirePendingDelivery === true &&
        requesterNotified &&
        !wake &&
        hasPendingRequesterDelivery(current);
      if (pendingDelivery) {
        withdrawal ??= captureSubagentControllerInputWithdrawal(current);
        pendingDelivery = withdrawal !== undefined;
      }
      if (!wake && !detach && !pendingDelivery) {
        return {
          value: cancelled
            ? {
                wake,
                keepsCohort: false,
                scope: requesterSettleWakeScope(current),
                continuationRetired: newlyCancelled,
                pendingDelivery: false,
              }
            : undefined,
          ...(cancelled ? { postimages: new Map([[next.runId, next]]) } : {}),
        };
      }
      if (current.delivery && hasConsumedRequesterInput(current)) {
        next.delivery = { ...current.delivery };
        settleRequesterBatchMemberDelivery(next, Date.now());
      }
      const keepsCohort =
        !requesterNotified &&
        wake?.requesterYieldBatch === true &&
        Boolean(wake.batchRunIds?.length);
      const delivered =
        hasConsumedRequesterInput(next) ||
        next.delivery?.status === "delivered" ||
        next.delivery?.disposition === "delivered";
      const continuationRetired =
        newlyCancelled ||
        (requesterNotified && wake?.requesterYieldBatch === true) ||
        (requesterNotified &&
          !isSubagentDeliveryClosed(current) &&
          !delivered &&
          Boolean(wake || pendingDelivery));
      if (pendingDelivery) {
        // Stop cancels remaining delivery; history already appended stays recorded.
        retiredPendingDelivery = true;
        next.delivery = { ...next.delivery, status: "not_required", disposition: undefined };
      }
      if (
        options.keepUndeliveredResult &&
        continuationRetired &&
        !delivered &&
        current.cleanup === "delete" &&
        current.endedReason !== SUBAGENT_ENDED_REASON_KILLED
      ) {
        next.delivery = {
          ...next.delivery,
          status: "not_required",
          disposition: undefined,
          discardedAt: Date.now(),
        };
        next.retireAfterSettle = undefined;
        updateSubagentArchiveAtMs(next, context.options.getRuntimeConfig());
      }
      if (options.retirePendingDelivery && continuationRetired && current.killReconciliation) {
        // A later completion must retain this decision when it replaces a provisional kill.
        next.killReconciliation = { ...current.killReconciliation, suppressTaskDelivery: true };
      }
      if (detach) {
        next.expectsCompletionMessage = false;
        next.requesterTurnYielded = undefined;
        next.completion = { ...current.completion, required: false };
        if (next.delivery?.status !== "delivered") {
          next.delivery = { status: "not_required" };
        }
      }
      if (
        (requesterNotified || keepsCohort) &&
        current.execution.status === "terminal" &&
        !isSubagentPausedByYield(current)
      ) {
        next.suppressCompletionDelivery = true;
      }
      if (keepsCohort && wake) {
        const { pauseNotice: _retiredNotice, ...cohortWake } = wake;
        next.requesterSettleWake = cohortWake;
      } else {
        next.requesterSettleWake = undefined;
      }
      return {
        value: {
          wake,
          keepsCohort,
          scope: requesterSettleWakeScope(current),
          continuationRetired,
          pendingDelivery,
        },
        postimages: new Map([[next.runId, next]]),
      };
    },
    {
      runs: context.options.runs,
      context: workerContext,
      commit: batch?.commit,
      assertCurrent,
      onCommitted: (retired) => {
        if (retired?.pendingDelivery) {
          withdrawal?.commit(new Error("Subagent obligation retired"));
        }
      },
      onUncertain: () => {
        uncertain = true;
      },
      onReconciled: (rows, stateContext) => {
        const current = rows.get(entry.runId);
        try {
          if (
            current &&
            isSameSubagentRunOwner(current, entry) &&
            isSubagentDeliveryClosed(current)
          ) {
            withdrawal?.commit(new Error("Subagent obligation retired"));
          } else {
            withdrawal?.release();
          }
        } catch (error) {
          context.options.warn("failed to settle reconciled completion withdrawal", {
            runId: entry.runId,
            error,
          });
        } finally {
          withdrawal = undefined;
        }
        if (retiredPendingDelivery) {
          resumeRetiredDeliveryCleanup(stateContext);
        }
      },
      onPublished: (postimages, retired) => {
        const published = postimages.get(entry.runId);
        if (retired?.pendingDelivery) {
          resumeRetiredDeliveryCleanup();
        }
        if (!retired?.wake || !published) {
          return;
        }
        const { wake, keepsCohort, scope } = retired;
        if (keepsCohort) {
          scheduleRequesterSettleWake(context, published.runId, published, workerContext);
          return;
        }
        clearRequesterSettleWait(context, scope);
        dropParkedGoal(published.requesterSessionKey, {
          storePath: published.requesterStorePath,
          agentId: published.requesterAgentId,
        });
        finalizeRequesterFinalAttachment({
          requesterAgentId: resolveSubagentRequesterAgentId(
            context.options.getRuntimeConfig(),
            published,
          ),
          requesterSessionKey: published.requesterSessionKey,
          batchRunIds: [published.runId],
          rearmGeneration: wake.rearmGeneration,
          requesterYieldBatch: wake.requesterYieldBatch,
          pause: false,
          delivered: false,
        });
        if (
          detach &&
          (published.execution.status !== "terminal" || isSubagentPausedByYield(published))
        ) {
          revokeRequesterCronAuthorityBatch([published], wake.rearmGeneration);
        } else {
          releaseRequesterSettleWakeBatch(context, [published], wake.rearmGeneration);
        }
      },
    },
  ).finally(() => {
    if (!uncertain) {
      withdrawal?.release();
    }
  });
  if (retirement && !retirement.keepsCohort) {
    await settleLastRequesterWake([entry], retirement.wake, "aborted");
  }
  return retirement?.continuationRetired === true;
}

function isRetiredByLiveRequesterTurn(entry: SubagentRunRecord): boolean {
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

function awaitsStoppedPauseRetirement(entry: SubagentRunRecord): boolean {
  return (
    !isSubagentPausedByYield(entry) &&
    entry.requesterSettleWake?.pauseNotice !== undefined &&
    isSubagentObligationRetired(entry)
  );
}

type RequesterSettleBatchScopes = Map<string, Array<{ batch: readonly string[]; scope: string }>>;

function requesterSettleWakeScope(
  entry: SubagentRunRecord,
  batchScopes?: RequesterSettleBatchScopes,
): string {
  const wake = entry.requesterSettleWake;
  const owner = `${entry.requesterStorePath ?? ""}\0${entry.requesterAgentId ?? ""}\0${entry.requesterSessionKey}`;
  const generation = String(wake?.rearmGeneration ?? "");
  if (isSubagentPausedByYield(entry) && wake?.pauseNotice) {
    return `${owner}\0pause\0${entry.runId}\0${generation}`;
  }
  const batch = wake?.batchRunIds;
  if (!batchScopes || !batch?.length) {
    return `${owner}\0${batch?.toSorted().join(",") ?? ""}\0${generation}`;
  }
  const signature = JSON.stringify([owner, generation, batch.length, batch[0]]);
  const candidates = batchScopes.get(signature) ?? [];
  const existing = candidates.find(
    (candidate) =>
      candidate.batch === batch || candidate.batch.every((id, index) => id === batch[index]),
  );
  if (existing) {
    return existing.scope;
  }
  const scope = `${owner}\0${batch.toSorted().join(",")}\0${generation}`;
  candidates.push({ batch, scope });
  batchScopes.set(signature, candidates);
  return scope;
}

function clearRequesterSettleWait(context: SubagentLifecycleWakeContext, scope: string): void {
  const waiting = context.waitingRequesterSettleWakes.get(scope);
  if (waiting?.timer) {
    clearTimeout(waiting.timer);
  }
  context.waitingRequesterSettleWakes.delete(scope);
}

export function scheduleRequesterSettleWakes(
  context: SubagentLifecycleWakeContext,
  candidates: Iterable<SubagentRunRecord>,
): void {
  const batchScopes: RequesterSettleBatchScopes = new Map();
  for (const entry of candidates) {
    scheduleRequesterSettleWake(context, entry.runId, entry, undefined, false, batchScopes);
  }
}

export function scheduleRequesterSettleWake(
  context: SubagentLifecycleWakeContext,
  runId: string,
  observedEntry: SubagentRunRecord,
  originalContext?: OpenClawStateWorkerContext,
  resume = false,
  batchScopes?: RequesterSettleBatchScopes,
): void {
  const params = context.options;
  const published = params.runs.get(runId);
  let entry = published ?? observedEntry;
  // G2 (H1): the requester is not woken for an unconfirmed spawn; the
  // confirmation flush replays the wake, a rollback suppresses it.
  if ((published && !isSameSubagentRunOwner(published, observedEntry)) || entry.spawnAcceptance) {
    return;
  }
  const runtimeKey = getSubagentRunRuntimeKey(entry);
  const pendingSettlement = pendingRequesterSettlements.get(runtimeKey);
  const admittedWake = isTerminalDiscardedSubagentRun(entry)
    ? undefined
    : entry.requesterSettleWake;
  const resetRetentionPending = () =>
    (admittedWake?.batchRunIds ?? [entry.runId]).some(
      (id) => params.runs.get(id)?.continuationResetRetention?.state === "pending",
    );
  // A reset still deciding the successor owns this completion obligation. Its resolution
  // resumes this wake after the retained mark commits.
  if (resetRetentionPending()) {
    return;
  }
  const scope = admittedWake
    ? requesterSettleWakeScope(entry, batchScopes)
    : pendingSettlement?.scope;
  if (scope === undefined) {
    return;
  }
  if (resume && admittedWake) {
    recoveringWakeGenerations.set(runtimeKey, admittedWake.rearmGeneration ?? null);
  }
  for (const [waitingScope, waiting] of context.waitingRequesterSettleWakes) {
    if (waitingScope !== scope && isSameSubagentRunOwner(waiting.entry, entry)) {
      clearRequesterSettleWait(context, waitingScope);
    }
  }
  const pendingTransition = pendingRequesterTransitions.get(runtimeKey);
  const pendingWait = context.waitingRequesterSettleWakes.get(scope);
  if (pendingWait) {
    if (
      resume &&
      isSameSubagentRunOwner(params.runs.get(pendingWait.entry.runId), pendingWait.entry) &&
      pendingSettlement?.scope !== scope &&
      pendingTransition?.scope !== scope
    ) {
      return;
    }
    clearRequesterSettleWait(context, scope);
  }
  const requesterSessionKey = entry.requesterSessionKey?.trim();
  if (
    entry.collect ||
    entry.killIntent ||
    !requesterSessionKey ||
    entry.execution.status === "running" ||
    !hasSubagentRunEnded(entry) ||
    awaitsStoppedPauseRetirement(entry) ||
    isClaimedByLiveRequesterTurn(entry)
  ) {
    return;
  }
  let waitsForStop = false;
  const resumeAfterStop = (marks: readonly SubagentStopMark[]) => {
    if (waitsForStop) {
      return;
    }
    waitsForStop = true;
    void Promise.all(marks.map((mark) => mark.lifted)).then(() => {
      const current = getCurrentSubagentRunOwner(params.runs, entry);
      if (current) {
        scheduleRequesterSettleWake(context, current.runId, current, originalContext, resume);
      }
    });
  };
  const stopMarks = findSubagentStopMarks(entry);
  if (stopMarks.length > 0) {
    resumeAfterStop(stopMarks);
    return;
  }
  const active = context.activeRequesterSettleWakes.get(scope);
  if (
    active &&
    (isSameSubagentRunOwner(params.runs.get(active.entry.runId), active.entry) ||
      hasPendingRequesterSettlement(context, active.entry))
  ) {
    const satisfied =
      active.entry.runId === entry.runId &&
      (active.evaluated === undefined || (resume && active.evaluated === entry));
    if (!satisfied) {
      active.rearm = entry;
    }
    return;
  }
  const evaluation: RequesterSettleWakeEvaluation = { entry };
  let descendantWait: RequesterSettleWakeWait | undefined;
  context.activeRequesterSettleWakes.set(scope, evaluation);
  const stateContext = originalContext ?? captureOpenClawStateWorkerContext();
  const admittedIdentity = captureRequesterSettleRunIdentity(entry);
  const isSourceCurrent = () => {
    try {
      if (resetRetentionPending()) {
        return false;
      }
      assertSubagentRegistryWriteSourceCurrent(stateContext);
      entry = currentSubagentRunOrObserved(params.runs, entry);
      assertSubagentRegistryWriteOutcomeKnown(
        admittedWake?.batchRunIds ?? [entry.runId],
        stateContext.admission,
      );
      if (pendingSettlement?.scope === scope && pendingSettlement.receipt.committed) {
        return hasPendingRequesterSettlement(context, entry);
      }
      const accepted = findSubagentStopMarks(entry).filter((mark) => mark.accepted);
      if (accepted.length > 0) {
        resumeAfterStop(accepted);
        return false;
      }
      return (
        params.runs.get(entry.runId) === entry &&
        isDeepStrictEqual(captureRequesterSettleRunIdentity(entry), admittedIdentity)
      );
    } catch {
      return false;
    }
  };
  const resumeCurrentWake = () => {
    if (isSourceCurrent()) {
      scheduleRequesterSettleWake(context, entry.runId, entry, stateContext);
    }
  };
  const pauseNotice = isSubagentPausedByYield(entry) && admittedWake?.pauseNotice;
  const offeredBatch = (pauseNotice ? [runId] : (admittedWake?.batchRunIds ?? [runId])).flatMap(
    (id) => {
      const member = params.runs.get(id);
      return member?.requesterSettleWake &&
        !isTerminalDiscardedSubagentRun(member) &&
        member.requesterSettleWake.rearmGeneration === admittedWake?.rearmGeneration &&
        (pauseNotice || isRequesterSettleMemberReady(member))
        ? [member]
        : [];
    },
  );
  const admittedBatch = subagentRuns.selectCompletionAuthorityBatch(offeredBatch, entry);
  let settleObserved = pendingSettlement?.scope === scope ? pendingSettlement.settle : undefined;
  let publishDispatch = pendingTransition?.scope === scope ? pendingTransition.commit : undefined;
  const completeBatch = async (
    batch: readonly SubagentRunRecord[],
    rearmGeneration: number | undefined,
    outcome?: SubagentAnnounceDeliveryResult,
    onCommitted?: () => void | Promise<void>,
  ) => {
    entry = currentSubagentRunOrObserved(params.runs, entry);
    if (Boolean(admittedWake?.pauseNotice) !== Boolean(entry.requesterSettleWake?.pauseNotice)) {
      return;
    }
    const covered = batch.some((member) => isSameSubagentRunOwner(member, entry))
      ? undefined
      : batch[0];
    const settle = createRequesterWakeSettlement({
      context,
      scope: covered ? requesterSettleWakeScope(covered) : scope,
      batch,
      rearmGeneration,
      outcome,
      onCommitted,
      stateContext,
      admittedWake: covered ? covered.requesterSettleWake : admittedWake,
      release: (members) => releaseRequesterSettleWakeBatch(context, members, rearmGeneration),
    });
    if (!covered) {
      settleObserved = settle;
    }
    await settle();
  };
  runWithoutOwnedSessionTranscriptWrites(() => {
    void context
      .runRequesterSettleWake(
        entry,
        async (releasePreparation) => {
          if (awaitsStoppedPauseRetirement(entry)) {
            return;
          }
          try {
            if (settleObserved || !admittedWake) {
              await settleObserved?.();
              return;
            }
            if (publishDispatch) {
              await publishDispatch();
            }
            for (let preparationAttempt = 0; ; preparationAttempt++) {
              evaluation.evaluated = entry;
              const observedBatch = admittedBatch.map((member) => params.runs.get(member.runId));
              try {
                await params.maybeWakeRequesterAfterAllChildrenSettled({
                  isRecovering: isRecoveringRequesterWake,
                  requesterSessionKey,
                  requesterOrigin: entry.requesterOrigin,
                  settledEntry: entry,
                  isSourceCurrent,
                  onAccepted: releasePreparation,
                  recordRequesterDelivery: async (batch, fact, onPublished) => {
                    await mutateRequesterSettleWakeBatch(
                      context,
                      batch,
                      admittedWake.rearmGeneration,
                      { kind: "requesterDelivery", fact },
                      stateContext,
                      {},
                      onPublished,
                    );
                  },
                  onDescendantsPending: (deadline) => {
                    descendantWait = { entry, deadline };
                  },
                  transitionBatch: async (batch, state, onPublished, requesterDelivery) => {
                    if (!isSourceCurrent()) {
                      return;
                    }
                    try {
                      assertRequesterSettleWakeBatchCurrent(
                        context,
                        batch,
                        state.rearmGeneration,
                        false,
                      );
                    } catch {
                      return;
                    }
                    const retainReplay =
                      state.nextAttemptAt !== undefined &&
                      batch.every((member) => {
                        const current = params.runs.get(member.runId);
                        return (
                          isSameSubagentRunOwner(current, member) &&
                          current?.requesterSettleWake?.status === "dispatching"
                        );
                      });
                    const receipt: RequesterWakeMutationReceipt = {};
                    const transition = {
                      scope,
                      commit: async () => {
                        let retainOnFailure = false;
                        try {
                          const members = batch.filter(
                            (member) =>
                              pendingRequesterTransitions.get(getSubagentRunRuntimeKey(member)) ===
                                transition &&
                              isRetainedRequesterSettleWakeMember(
                                context,
                                member,
                                state.rearmGeneration,
                                receipt,
                              ),
                          );
                          if (members.length === 0) {
                            return;
                          }
                          const committed = await mutateRequesterSettleWakeBatch(
                            context,
                            members,
                            state.rearmGeneration,
                            { kind: "transition", state, requesterDelivery },
                            stateContext,
                            receipt,
                            onPublished,
                          );
                          if (!committed) {
                            throw new Error("Requester dispatch awaits its current publication");
                          }
                        } catch (error) {
                          retainOnFailure =
                            receipt.committed !== undefined ||
                            hasSqliteWorkerOutcomeUnknown(error) ||
                            (retainReplay &&
                              !(error instanceof SubagentCompletionSourceChangedError));
                          throw error;
                        } finally {
                          if (!retainOnFailure) {
                            for (const member of batch) {
                              const key = getSubagentRunRuntimeKey(member);
                              if (pendingRequesterTransitions.get(key) === transition) {
                                pendingRequesterTransitions.delete(key);
                              }
                            }
                            publishDispatch = undefined;
                          }
                        }
                      },
                    };
                    for (const member of batch) {
                      pendingRequesterTransitions.set(getSubagentRunRuntimeKey(member), transition);
                    }
                    publishDispatch = transition.commit;
                    await publishDispatch();
                  },
                  completeBatch,
                });
                break;
              } catch (error: unknown) {
                if (
                  preparationAttempt === 0 &&
                  !settleObserved &&
                  error instanceof SubagentAnnouncePreparationConflictError &&
                  isSourceCurrent() &&
                  admittedBatch.some(
                    (member, index) => params.runs.get(member.runId) !== observedBatch[index],
                  )
                ) {
                  continue;
                }
                throw error;
              }
            }
          } catch (error: unknown) {
            if (isGatewayRestartDrainError(error)) {
              return;
            }
            if (error instanceof SubagentCompletionSourceChangedError) {
              for (const member of admittedBatch) {
                const key = getSubagentRunRuntimeKey(member);
                if (pendingRequesterSettlements.get(key)?.settle === settleObserved) {
                  pendingRequesterSettlements.delete(key);
                }
              }
              return;
            }
            if (publishDispatch) {
              params.warn("failed to publish requester settle dispatch", {
                error: buildSafeLifecycleErrorMeta(error),
                runId,
              });
              return;
            }
            const retryPreparation =
              !settleObserved &&
              ((error instanceof AgentDatabaseAdmissionError &&
                error.refusal.code === "agent-database-inspection-pending") ||
                error instanceof SubagentAnnouncePreparationConflictError ||
                (error instanceof WorkerTaskError && error.code === "overloaded") ||
                (error instanceof SubagentRegistryWriteError &&
                  error.outcome === "not-committed" &&
                  isSqliteWorkerError(error.cause, "overloaded")) ||
                isOperatorAuthorityUnavailable(error));
            const safeError = buildSafeLifecycleErrorMeta(error);
            if (retryPreparation) {
              if (!isSourceCurrent()) {
                return;
              }
              const ready =
                error instanceof AgentDatabaseAdmissionError
                  ? waitForAgentDatabasePreparation(error.refusal.agentId)
                  : error instanceof WorkerTaskError
                    ? error.capacityAvailable
                    : undefined;
              if (ready) {
                void ready
                  .then(resumeCurrentWake, resumeCurrentWake)
                  .catch((resumeError: unknown) => {
                    params.warn("requester settle wake readiness continuation failed", {
                      error: buildSafeLifecycleErrorMeta(resumeError),
                      runId,
                    });
                  });
              } else {
                params.warn(
                  "requester settle wake preparation deferred until its next lifecycle event",
                  {
                    error: safeError,
                    runId,
                  },
                );
              }
              return;
            }
            params.warn("requester settle wake failed", {
              error: safeError,
              runId,
              requesterSessionKey,
            });
            if (!isSourceCurrent()) {
              return;
            }
            await (
              settleObserved?.() ??
              completeBatch(admittedBatch, admittedWake?.rearmGeneration, {
                delivered: false,
                path: "none",
                error: safeError.message,
              })
            ).catch((settleError: unknown) => {
              params.warn("failed to persist requester settle wake rejection", {
                error: buildSafeLifecycleErrorMeta(settleError),
                runId,
              });
            });
          }
        },
        isSourceCurrent,
      )
      .catch((error: unknown) => {
        if (!isGatewayRestartDrainError(error)) {
          params.warn("requester settle wake admission failed", {
            error: buildSafeLifecycleErrorMeta(error),
            runId,
          });
        }
      })
      .finally(() => {
        if (context.activeRequesterSettleWakes.get(scope) !== evaluation) {
          return;
        }
        context.activeRequesterSettleWakes.delete(scope);
        const rearm = evaluation.rearm;
        if (rearm) {
          scheduleRequesterSettleWake(context, rearm.runId, rearm, stateContext);
        } else if (descendantWait && isSourceCurrent()) {
          const waiting = descendantWait;
          context.waitingRequesterSettleWakes.set(scope, waiting);
          if (waiting.deadline !== undefined) {
            waiting.timer = setTimeout(
              () => {
                if (context.waitingRequesterSettleWakes.get(scope) !== waiting) {
                  return;
                }
                clearRequesterSettleWait(context, scope);
                resumeCurrentWake();
              },
              Math.max(0, waiting.deadline - Date.now()),
            );
            waiting.timer.unref();
          }
        }
      });
  });
}
