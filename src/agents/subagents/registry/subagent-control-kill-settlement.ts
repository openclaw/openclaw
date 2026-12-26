import { logVerbose } from "../../../globals.js";
import { isAbortError } from "../../../infra/abort-signal.js";
import { isAgentEventLifecycleGenerationCurrent } from "../../../infra/agent-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { PluginRuntimeCloseCompletedError } from "../../../plugins/runtime-close-error.js";
import {
  getCurrentSessionControllerOwner,
  isCurrentSessionControllerTurnInput,
} from "../../../sessions/session-controller.context.js";
import {
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
  waitForSessionControllerSettlement,
} from "../../../sessions/session-controller.lifecycle.js";
import type { RpcSourceRef } from "../../../sessions/session-controller.rpc-sources.js";
import type { SessionControllerStopCapture } from "../../../sessions/session-controller.stop.js";
import type { captureWaitingRestartTurns } from "../../../sessions/session-restart-waiting-turns.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { matchesSubagentKillIntent } from "./subagent-control-kill-intent.js";
import type { SubagentKillSession } from "./subagent-control-session.js";
import {
  SUBAGENT_KILL_TASK_ERROR,
  type SubagentRunKillResult,
  type SubagentKillTargetState,
} from "./subagent-control.types.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRetirementBatch } from "./subagent-registry-persistence.js";
import {
  claimSubagentRunKill,
  markSubagentRunTerminated,
  retireSubagentObligations,
} from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentObligationRetired } from "./subagent-requester-settle-identity.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";

type SubagentKillClaim = NonNullable<Awaited<ReturnType<typeof claimSubagentRunKill>>>;

type SubagentKillSettlementOwnerParams = {
  retirementBatch?: SubagentRetirementBatch;
  currentEntry: () => SubagentRunRecord | undefined;
  isCurrent: () => boolean;
  assertState: () => void;
  assertCancellationCurrent: () => void;
  targetState: () => SubagentKillTargetState | undefined;
  getClaim: () => SubagentKillClaim | undefined;
  session: SubagentKillSession;
  stateContext: OpenClawStateWorkerContext;
  stopAcceptance: { accepted: boolean; queuedOnly?: boolean };
  suppressTaskDelivery?: boolean;
  keepUndeliveredResults?: boolean;
  withdrawQueuedReservation: () => void;
};

export function isKilledSubagentTarget(state: SubagentKillTargetState | undefined): boolean {
  return (
    state?.state === "terminal" &&
    state.task.status === "cancelled" &&
    state.task.error === SUBAGENT_KILL_TASK_ERROR
  );
}

export function createSubagentKillSettlementOwner(params: SubagentKillSettlementOwnerParams) {
  const ownsIntent = (current: SubagentRunRecord | undefined, claim: SubagentKillClaim) =>
    matchesSubagentKillIntent(current?.killIntent, claim);

  const isCurrent = () => {
    const current = params.currentEntry();
    const claim = params.getClaim();
    return (
      current !== undefined &&
      params.isCurrent() &&
      (!claim ||
        ((ownsIntent(current, claim) ||
          (!current.killIntent &&
            current.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
            current.killReconciliation?.killedAt === claim.requestedAt &&
            current.killReconciliation.taskCancellationAccepted === true &&
            current.execution.lifecycleGeneration === claim.lifecycleGeneration)) &&
          (claim.lifecycleGeneration === undefined ||
            isAgentEventLifecycleGenerationCurrent(claim.lifecycleGeneration))))
    );
  };

  const assertClaimCurrent = () => {
    params.assertState();
    if (!isCurrent()) {
      throw new Error("Subagent kill lost its original claim.");
    }
  };

  const canRetireObligations = (entry: SubagentRunRecord) =>
    params.isCurrent() &&
    (isSubagentObligationRetired(entry) ||
      (params.suppressTaskDelivery === true &&
        entry.execution.status === "terminal" &&
        !isSubagentPausedByYield(entry)));

  const retireObligations = async (
    result: SubagentRunKillResult,
  ): Promise<SubagentRunKillResult> => {
    const current = params.currentEntry();
    if (result.superseded || result.declined || !current || !canRetireObligations(current)) {
      return result;
    }
    const retiringCompletion = current.endedReason !== SUBAGENT_ENDED_REASON_KILLED;
    try {
      const continuationRetired = await retireSubagentObligations(
        current,
        () => {
          params.assertState();
          if (retiringCompletion) {
            params.assertCancellationCurrent();
          }
          const selected = getCurrentSubagentRunOwner(subagentRuns, current);
          if (!selected || !canRetireObligations(selected)) {
            throw new Error("Subagent row changed before obligation retirement.");
          }
        },
        {
          requesterNotified: params.suppressTaskDelivery,
          retirePendingDelivery: params.suppressTaskDelivery,
          keepUndeliveredResult: params.keepUndeliveredResults,
          retirementBatch: params.retirementBatch,
        },
      );
      return continuationRetired ? { ...result, continuationRetired: true } : result;
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      const failure = `Subagent obligation retirement failed: ${formatErrorMessage(error)}`;
      return { ...result, error: [result.error, failure].filter(Boolean).join(" ") };
    }
  };

  const settleKill = async (claim: SubagentKillClaim): Promise<SubagentRunKillResult> => {
    if (!isCurrent()) {
      return { killed: false, superseded: true };
    }
    const selected = params.currentEntry();
    if (!selected) {
      return { killed: false, superseded: true };
    }
    let marked = 0;
    try {
      marked = await markSubagentRunTerminated({
        runId: selected.runId,
        suppressSessionEffects: params.stopAcceptance.queuedOnly,
        session: params.session,
        killClaim: claim,
        withdrawQueuedReservation: params.withdrawQueuedReservation,
        reason: "killed",
        suppressTaskDelivery: params.suppressTaskDelivery,
        context: params.stateContext,
        assertCurrent: assertClaimCurrent,
        assertPublicationCurrent: assertClaimCurrent,
        onPublished: (count) => {
          marked = count;
        },
      });
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      const action =
        marked > 0 ? "finish subagent kill cleanup" : "persist subagent kill tombstone";
      return {
        killed: marked > 0,
        error: `Failed to ${action}: ${formatErrorMessage(error)}`,
      };
    }
    if (marked === 0) {
      params.assertState();
      if (!params.isCurrent()) {
        return { killed: false, superseded: true };
      }
      return {
        killed: false,
        targetState: params.targetState(),
      };
    }
    return { killed: true };
  };
  const settle = async (claim: SubagentKillClaim) => retireObligations(await settleKill(claim));

  return {
    assertClaimCurrent,
    isCurrent,
    ownsIntent,
    retireObligations,
    settle,
  };
}

export async function markSubagentRunTerminatedBestEffort(
  params: Parameters<typeof markSubagentRunTerminated>[0],
): Promise<number> {
  try {
    return await markSubagentRunTerminated(params);
  } catch (error) {
    if (hasSqliteWorkerOutcomeUnknown(error)) {
      throw error;
    }
    logVerbose(
      `subagents control kill: failed to persist ${params.runId ?? params.childSessionKey ?? "unknown"}: ${formatErrorMessage(error)}`,
    );
    return 0;
  }
}

export async function settleSubagentKillSources(params: {
  cleanup?: SessionControllerStopCapture;
  execution?: RpcSourceRef;
  waitingTurns?: ReturnType<typeof captureWaitingRestartTurns>;
}): Promise<{ failure?: { error: unknown; cleanupCompleted: boolean } }> {
  const current = getCurrentSessionControllerOwner();
  const inputs = new Set(
    [
      ...(params.cleanup?.inputs ?? []).filter(
        (input) =>
          input.abortSignal.aborted ||
          input.retirementRequested ||
          input.custody.failure !== undefined ||
          Boolean(input.claim?.operation?.result),
      ),
      ...(params.execution ? [params.execution.input] : []),
    ].filter((input) => !isCurrentSessionControllerTurnInput(input)),
  );
  const operations = new Set(
    [
      ...(params.cleanup?.operations ?? []),
      ...(params.cleanup?.activeInputs.flatMap((input) => input.claim?.operation ?? []) ?? []),
    ].filter(
      (operation) =>
        operation !== current && (operation.abortSignal.aborted || Boolean(operation.result)),
    ),
  );
  const result = Promise.allSettled([
    ...[...inputs].map((input) =>
      input.settlement.promise.catch((error: unknown) => {
        if (!input.abortSignal.aborted || !isAbortError(error)) {
          throw error;
        }
      }),
    ),
    ...[...operations].map((operation) => operation.ownerSettlement),
    params.waitingTurns?.settle(),
  ]);
  if (
    !(await waitForSessionControllerSettlement(
      result.then(() => undefined),
      SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
    ))
  ) {
    return {
      failure: {
        error: new Error("Subagent execution cleanup remains pending after its drain deadline."),
        cleanupCompleted: false,
      },
    };
  }
  const failures = (await result).flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );
  const completedFailure = (error: unknown): boolean =>
    error instanceof PluginRuntimeCloseCompletedError ||
    (error instanceof AggregateError &&
      error.errors.length > 0 &&
      error.errors.every(completedFailure));
  return failures.length
    ? {
        failure: {
          error:
            failures.length === 1
              ? failures[0]
              : new AggregateError(failures, "Subagent source cleanup failed"),
          cleanupCompleted: failures.every(completedFailure),
        },
      }
    : {};
}
