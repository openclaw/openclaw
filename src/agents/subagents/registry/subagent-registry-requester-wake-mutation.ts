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
import { requesterRetryAt } from "./subagent-registry-cleanup.js";
import type { SubagentLifecycleWakeContext } from "./subagent-registry-lifecycle-context.js";
import { assertSubagentRegistryWriteSourceCurrent } from "./subagent-registry-persistence.js";
import { hasRequesterWakeForRun, listSubagentRunsForRequester } from "./subagent-registry-read.js";
import type { RequesterSettleWakeState, SubagentRunRecord } from "./subagent-registry.types.js";
import { sameRequesterSettleRunIdentity } from "./subagent-requester-settle-identity.js";
import { getSubagentRunRuntimeKey, isSameSubagentRunOwner } from "./subagent-run-generation.js";

export type RequesterWakeMutationReceipt = { committed?: RequesterWakeCommittedWrite };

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
  resume: (entry: SubagentRunRecord) => void;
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
  let retry: RequesterSettleWakeState | undefined;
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
      const settlesMembers =
        members.length > 0 &&
        (outcome !== undefined ||
          receipt.committed !== undefined ||
          members.length === batch.length);
      if (settlesMembers && outcome && !receipt.committed) {
        const current = members.map((member) => context.options.runs.get(member.runId) ?? member);
        outcome = resolveRequesterDeliveryOutcome(current, outcome);
        const wake = current[0]?.requesterSettleWake;
        const nextAttemptAt = requesterRetryAt(current, outcome);
        retry =
          wake?.status === "dispatching" && nextAttemptAt !== undefined
            ? { ...wake, status: "pending", nextAttemptAt }
            : undefined;
      }
      if (
        settlesMembers &&
        !(await mutateRequesterSettleWakeBatch(
          context,
          members,
          rearmGeneration,
          retry
            ? { kind: "transition", state: retry }
            : outcome
              ? { kind: "settle", outcome }
              : { kind: "complete" },
          stateContext,
          receipt,
        ))
      ) {
        return;
      }
      if (settlesMembers && !retry) {
        const requester = batch[0];
        const runId = admittedWake?.pauseNotice
          ? undefined
          : await settleLastRequesterWake(
              batch,
              admittedWake,
              outcome?.error ?? "Requester continuation failed before execution.",
            );
        if (runId && requester?.completionRequesterSessionId && outcome?.delivered !== true) {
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
        if (retry) {
          params.resume(members[0]!);
        } else {
          release(members);
        }
      }
    },
  };
  for (const member of batch) {
    pendingRequesterSettlements.set(getSubagentRunRuntimeKey(member), settlement);
  }
  return settlement.settle;
}
