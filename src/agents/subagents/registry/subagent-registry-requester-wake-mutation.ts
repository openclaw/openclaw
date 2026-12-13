import { persistGatewaySessionLifecycleEvent } from "../../../gateway/session-lifecycle-state.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import { getFollowupForCohort } from "../completion/session-followup-completion.js";
import { mutateRequesterCompletionBatch } from "../completion/subagent-completion-admission.store.js";
import type {
  RequesterWakeCommittedWrite,
  RequesterWakeMutation,
} from "../completion/subagent-completion-mutation.types.js";
import { captureSubagentControllerInputRetirement } from "./subagent-controller-inputs.js";
import { resolveRequesterDeliveryOutcome } from "./subagent-delivery-state.js";
import type { SubagentLifecycleWakeContext } from "./subagent-registry-lifecycle-context.js";
import { assertSubagentRegistryWriteSourceCurrent } from "./subagent-registry-persistence.js";
import { hasRequesterWakeForRun, listSubagentRunsForRequester } from "./subagent-registry-read.js";
import type { RequesterSettleWakeState, SubagentRunRecord } from "./subagent-registry.types.js";
import { sameRequesterSettleRunIdentity } from "./subagent-requester-settle-identity.js";
import { getSubagentRunRuntimeKey, isSameSubagentRunOwner } from "./subagent-run-generation.js";

export type RequesterWakeMutationReceipt = { committed?: RequesterWakeCommittedWrite };

/** A retired peer releases only its own obligation; acknowledged retirements remain reconcilable. */
export function isRetainedRequesterSettleWakeMember(
  context: SubagentLifecycleWakeContext,
  entry: SubagentRunRecord,
  rearmGeneration: number | undefined,
  receipt: RequesterWakeMutationReceipt,
): boolean {
  const current = context.options.runs.get(entry.runId);
  if (!current) {
    return receipt.committed?.result.retiredRunIds.includes(entry.runId) === true;
  }
  return (
    isSameSubagentRunOwner(current, entry) &&
    sameRequesterSettleRunIdentity(current, entry) &&
    ((current.requesterSettleWake !== undefined &&
      current.requesterSettleWake.rearmGeneration === rearmGeneration) ||
      (receipt.committed !== undefined && current.requesterSettleWake === undefined))
  );
}

/** A recorded visible final can finish bookkeeping after its Gateway owner closes. */
export function assertRequesterSettleWakeBatchCurrent(
  context: SubagentLifecycleWakeContext,
  batch: readonly SubagentRunRecord[],
  rearmGeneration: number | undefined,
  visibleFinalDelivered: boolean,
): void {
  for (const entry of batch) {
    const current = context.options.runs.get(entry.runId);
    if (
      !isSameSubagentRunOwner(current, entry) ||
      !current?.requesterSettleWake ||
      current.requesterSettleWake.rearmGeneration !== rearmGeneration ||
      (current.requesterSettleWake.yieldedFinalDeliverable === true) !==
        (entry.requesterSettleWake?.yieldedFinalDeliverable === true)
    ) {
      throw new Error("Requester wake batch changed before its outcome was recorded");
    }
    const resolve = getGatewayContextResolver(entry);
    if (!visibleFinalDelivered && resolve && !resolve()) {
      throw new Error("Requester wake Gateway owner is closed");
    }
  }
}

/** Storage records dispatch and terminal facts; the controller owns when work runs. */
export async function mutateRequesterSettleWakeBatch(
  context: SubagentLifecycleWakeContext,
  batch: readonly SubagentRunRecord[],
  rearmGeneration: number | undefined,
  operation: RequesterWakeMutation | { kind: "settle"; outcome: SubagentAnnounceDeliveryResult },
  stateContext: OpenClawStateWorkerContext,
  receipt: RequesterWakeMutationReceipt,
  onPublished?: (entries: readonly SubagentRunRecord[]) => void,
): Promise<boolean> {
  const visibleFinalDelivered =
    operation.kind === "settle" &&
    operation.outcome.delivered &&
    operation.outcome.requesterVisibleFinalDelivered === true;
  const assertCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    // An acknowledged write must reconcile its own postimages rather than replaying it.
    if (!receipt.committed) {
      assertRequesterSettleWakeBatchCurrent(context, batch, rearmGeneration, visibleFinalDelivered);
    }
  };
  try {
    assertCurrent();
  } catch {
    return false;
  }
  const result = await mutateRequesterCompletionBatch({
    entries: batch,
    operation,
    context: stateContext,
    assertCurrent,
    committed: receipt.committed,
    onCommitted: (write) => {
      receipt.committed = write;
    },
    onPublished: () => {
      onPublished?.(batch.map((entry) => context.options.runs.get(entry.runId) ?? entry));
    },
  });
  return result.applied === true && result.publication === "published";
}

// Observed outcomes belong to the run owner, not the transient evaluation. Weak keys release
// retired owners; the scope keeps a later yield generation from consuming an older receipt.
export const pendingRequesterSettlements = new WeakMap<
  object,
  {
    scope: string;
    rearmGeneration: number | undefined;
    receipt: RequesterWakeMutationReceipt;
    stateContext: OpenClawStateWorkerContext;
    settle: () => Promise<void>;
  }
>();
export function hasPendingRequesterSettlement(
  context: SubagentLifecycleWakeContext,
  entry: SubagentRunRecord,
): boolean {
  const pending = pendingRequesterSettlements.get(getSubagentRunRuntimeKey(entry));
  if (!pending) {
    return false;
  }
  try {
    assertSubagentRegistryWriteSourceCurrent(pending.stateContext);
  } catch {
    return false;
  }
  return isRetainedRequesterSettleWakeMember(
    context,
    entry,
    pending.rearmGeneration,
    pending.receipt,
  );
}

export async function settleLastRequesterWake(
  batch: readonly SubagentRunRecord[],
  wake: RequesterSettleWakeState | undefined,
  error: string,
): Promise<string | undefined> {
  const requester = batch[0];
  const runId = wake?.requesterRunId;
  if (
    !requester ||
    !wake?.requesterYieldBatch ||
    !runId ||
    listSubagentRunsForRequester(requester.requesterSessionKey, {
      requesterAgentId: requester.requesterAgentId,
      requesterStorePath: requester.requesterStorePath ?? null,
    }).some((child) => hasRequesterWakeForRun(child, runId))
  ) {
    return undefined;
  }
  const completion = getFollowupForCohort(batch);
  if (completion?.ownsExecution(runId)) {
    await completion.settle(runId, { status: "error", error });
    completion.finishExecution(runId);
  }
  return runId;
}

/** Retain the observed outcome until its commit and requester lifecycle effect settle. */
export function createRequesterWakeSettlement(params: {
  context: SubagentLifecycleWakeContext;
  scope: string;
  batch: readonly SubagentRunRecord[];
  rearmGeneration: number | undefined;
  outcome: SubagentAnnounceDeliveryResult | undefined;
  onCommitted?: () => void | Promise<void>;
  stateContext: OpenClawStateWorkerContext;
  admittedWake: RequesterSettleWakeState | undefined;
  release: (members: readonly SubagentRunRecord[]) => void;
}): () => Promise<void> {
  const {
    context,
    scope,
    batch,
    rearmGeneration,
    outcome: observedOutcome,
    onCommitted,
    stateContext,
    admittedWake,
    release,
  } = params;
  let outcome = observedOutcome;
  // Retry bookkeeping with the observed outcome, never by replaying delivery or inventing failure.
  const receipt: RequesterWakeMutationReceipt = {};
  const retireInputs = batch.map(captureSubagentControllerInputRetirement);
  const settlement = {
    scope,
    rearmGeneration,
    receipt,
    stateContext,
    settle: async (): Promise<void> => {
      const members = batch.filter(
        (member) =>
          pendingRequesterSettlements.get(getSubagentRunRuntimeKey(member)) === settlement &&
          isRetainedRequesterSettleWakeMember(context, member, rearmGeneration, receipt),
      );
      // A quiet decision needs its whole cohort; a recorded outcome stays with surviving peers.
      const settlesMembers =
        members.length > 0 &&
        (outcome !== undefined ||
          receipt.committed !== undefined ||
          members.length === batch.length);
      if (settlesMembers && outcome && !receipt.committed) {
        outcome = resolveRequesterDeliveryOutcome(
          members.map((member) => context.options.runs.get(member.runId) ?? member),
          outcome,
        );
      }
      if (
        settlesMembers &&
        !(await mutateRequesterSettleWakeBatch(
          context,
          members,
          rearmGeneration,
          outcome ? { kind: "settle", outcome } : { kind: "complete" },
          stateContext,
          receipt,
        ))
      ) {
        return;
      }
      if (settlesMembers) {
        const requester = batch[0];
        const runId = admittedWake?.pauseNotice
          ? undefined
          : await settleLastRequesterWake(
              batch,
              admittedWake,
              outcome?.error ?? "Requester continuation failed before execution.",
            );
        if (runId && requester?.completionRequesterSessionId && outcome?.delivered !== true) {
          // A newer turn, reset, or Stop cannot inherit this batch's terminal.
          await persistGatewaySessionLifecycleEvent({
            sessionKey: requester.requesterSessionKey,
            agentId: requester.requesterAgentId,
            expectedWriter: {
              runId,
              sessionId: requester.completionRequesterSessionId,
              lifecycleRevision: requester.completionRequesterLifecycleRevision,
              requireYielded: true,
            },
            event: {
              runId,
              sessionId: requester.completionRequesterSessionId,
              ts: Date.now(),
              data: { phase: "end" },
            },
          });
        }
        for (const retire of retireInputs) {
          retire();
        }
        await onCommitted?.();
      }
      for (const member of batch) {
        const key = getSubagentRunRuntimeKey(member);
        if (pendingRequesterSettlements.get(key) === settlement) {
          pendingRequesterSettlements.delete(key);
        }
      }
      if (settlesMembers) {
        release(members);
      }
    },
  };
  for (const member of batch) {
    pendingRequesterSettlements.set(getSubagentRunRuntimeKey(member), settlement);
  }
  return settlement.settle;
}
