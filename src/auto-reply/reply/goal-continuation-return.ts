import { AsyncLocalStorage } from "node:async_hooks";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { CurrentInboundPromptContext } from "../../agents/internal-runtime-context.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import { isRequesterYieldCohortMember } from "../../agents/subagents/registry/subagent-requester-settle-identity.js";
import { getSubagentRunRuntimeKey } from "../../agents/subagents/registry/subagent-run-generation.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { registerAgentEventLifecycleRotationHandler } from "../../infra/agent-events.js";
import { getAgentRunLifecycleGeneration } from "../../infra/agent-run-registry.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { runAfterReplyOperationClear } from "../../sessions/session-controller.state.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { GoalContinuation } from "./goal-continuation.types.js";
import { resolveFollowupAbortSignal, type FollowupRun } from "./queue/types.js";

type GoalReturnParams = {
  base: FollowupRun;
  sessionKey: string;
  storePath: string;
  expectedSession: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  initialGoalId?: string;
  operation: ReplyOperation;
  context: (
    continuation: GoalContinuation,
    entry: SessionEntry | undefined,
    existing?: CurrentInboundPromptContext,
  ) => CurrentInboundPromptContext | undefined;
  resume: (params: {
    continuation: GoalContinuation;
    base: FollowupRun;
    runId: string;
    result: EmbeddedAgentRunResult;
    isCurrent: () => boolean;
  }) => Promise<void>;
};
type GoalReturn = {
  params: GoalReturnParams;
  continuation?: GoalContinuation;
  generation: string;
  signal: AbortSignal;
  sourceRunId?: string;
  cohort?: { keys: readonly object[]; rearmGeneration: number };
  release?: () => void;
  closed: boolean;
  close: () => void;
  terminal?: { runId: string; result: EmbeddedAgentRunResult };
};
type GoalSettlement = {
  owner: GoalReturn;
  runId: string;
  isCurrent: () => boolean;
  entry?: SessionEntry;
  admitted?: true;
};

// Weak projection only. The existing Goal queue owner supplies context and decides every enqueue.
const { goalReturns, goalSettlements, cohortReturns, retainedReturns, goalStarters } =
  resolveGlobalSingleton(Symbol.for("openclaw.goalContinuationReturns"), () => ({
    goalReturns: new AsyncLocalStorage<GoalReturn>(),
    goalSettlements: new AsyncLocalStorage<GoalSettlement>(),
    cohortReturns: new WeakMap<object, GoalReturn>(),
    retainedReturns: new Set<GoalReturn>(),
    // Who started each session's current Goal, by canonical session key: the identity admitted
    // for the turn that started it. In memory only; a restart forgets it, and on a miss only an
    // administrator or the session creator can stop that Goal's turns.
    goalStarters: new Map<
      string,
      { sessionId: string; goalId: string; starter: AdmittedRunOperatorAuthority }
    >(),
  }));

type GoalIdentity = { sessionKey: string; sessionId: string; goalId: string };

/** Records who started a Goal; a Goal started with no person leaves none. */
export function recordGoalStarter(
  goal: GoalIdentity,
  starter: AdmittedRunOperatorAuthority | undefined,
): void {
  if (starter) {
    goalStarters.set(goal.sessionKey, { ...goal, starter });
  } else {
    goalStarters.delete(goal.sessionKey);
  }
}

/** The person who started exactly this Goal, if any; every later turn of the Goal carries it. */
export function readGoalStarter(goal: GoalIdentity): AdmittedRunOperatorAuthority | undefined {
  const recorded = goalStarters.get(goal.sessionKey);
  return recorded?.sessionId === goal.sessionId && recorded.goalId === goal.goalId
    ? recorded.starter
    : undefined;
}

/** A completed, cleared or replaced Goal keeps no starter. */
export function forgetGoalStarter(sessionKey: string, goalId?: string): void {
  if (!goalId || goalStarters.get(sessionKey)?.goalId === goalId) {
    goalStarters.delete(sessionKey);
  }
}

function closeGoalReturn(owner: GoalReturn): void {
  if (owner.closed) {
    return;
  }
  owner.closed = true;
  retainedReturns.delete(owner);
  for (const key of owner.cohort?.keys ?? []) {
    if (cohortReturns.get(key) === owner) {
      cohortReturns.delete(key);
    }
  }
  owner.signal.removeEventListener("abort", owner.close);
  owner.release?.();
}

/** Preserve the admitted chat route independently of the expiring settle capability. */
export function createGoalContinuationReturnScope(
  params: GoalReturnParams,
): <T>(run: () => T) => T {
  const sourceSignal = resolveFollowupAbortSignal(params.base);
  const owner: GoalReturn = {
    params,
    continuation: params.initialGoalId
      ? { ...params.expectedSession, goalId: params.initialGoalId }
      : undefined,
    signal: sourceSignal
      ? AbortSignal.any([params.operation.abortSignal, sourceSignal])
      : params.operation.abortSignal,
    generation: getAgentRunLifecycleGeneration(),
    closed: false,
    close: () => closeGoalReturn(owner),
  };
  runAfterReplyOperationClear(params.operation, () => {
    if (params.operation.result?.kind !== "completed") {
      owner.close();
    }
  });
  return (run) => goalReturns.run(owner, run);
}

/** The reply execution owner supplies its physical run ID before any tools can yield. */
export function bindGoalContinuationExecution(runId: string, sessionKey: string | undefined): void {
  const owner = goalReturns.getStore();
  if (owner && !owner.closed && owner.params.sessionKey === sessionKey) {
    owner.sourceRunId = runId;
  }
}

type GoalToolContinuation = {
  runId?: string;
  sessionKey: string;
  agentId: string;
  storePath: string;
  goalId: string;
};

function activeGoalReturnForTool(params: GoalToolContinuation): GoalReturn | undefined {
  const owner = goalReturns.getStore();
  if (
    !owner ||
    owner.closed ||
    owner.signal.aborted ||
    owner.params.operation.result !== null ||
    owner.generation !== getAgentRunLifecycleGeneration() ||
    !params.runId ||
    owner.sourceRunId !== params.runId ||
    owner.params.sessionKey !== params.sessionKey ||
    owner.params.base.run.agentId !== params.agentId ||
    owner.params.storePath !== params.storePath
  ) {
    return undefined;
  }
  return owner;
}

/** A Goal created by this execution can use its admitted chat return, never another command's. */
export function bindCreatedGoalContinuation(params: GoalToolContinuation): void {
  const owner = activeGoalReturnForTool(params);
  if (!owner) {
    return;
  }
  const { sessionId } = owner.params.expectedSession;
  recordGoalStarter(
    { sessionKey: params.sessionKey, sessionId, goalId: params.goalId },
    owner.params.base.controllerInput?.sourceAdapter?.initiatingPersonalOperator,
  );
  if (!owner.continuation) {
    owner.continuation = { ...owner.params.expectedSession, goalId: params.goalId };
  }
}

/** Only the committed completion of this return's goal permits its next explicit creation. */
export function releaseCompletedGoalContinuation(params: GoalToolContinuation): void {
  forgetGoalStarter(params.sessionKey, params.goalId);
  const owner = activeGoalReturnForTool(params);
  if (owner?.continuation?.goalId === params.goalId) {
    owner.continuation = undefined;
  }
}

/** A created successor overrides the old goal fence only within its own execution. */
export function readCreatedGoalContinuationId(
  runId: string,
  operation: ReplyOperation,
): string | undefined {
  const owner = goalReturns.getStore();
  return owner &&
    !owner.closed &&
    !owner.signal.aborted &&
    owner.generation === getAgentRunLifecycleGeneration() &&
    owner.sourceRunId === runId &&
    owner.params.operation === operation &&
    owner.continuation?.goalId !== owner.params.initialGoalId
    ? owner.continuation?.goalId
    : undefined;
}

/** The committed yield publisher binds the return before the completion wake becomes eligible. */
export function promoteGoalContinuationYield(params: {
  entries: readonly SubagentRunRecord[];
  requesterTurnRunId: string;
  rearmGeneration?: number;
}): void {
  const settlement = goalSettlements.getStore();
  const lendingTurn = goalReturns.getStore();
  const owner =
    settlement?.admitted && settlement.runId === params.requesterTurnRunId
      ? settlement.owner
      : lendingTurn?.sourceRunId === params.requesterTurnRunId
        ? lendingTurn
        : undefined;
  if (
    !owner ||
    owner.closed ||
    owner.signal.aborted ||
    params.rearmGeneration === undefined ||
    !params.entries.length
  ) {
    return;
  }
  if (!owner.continuation) {
    return;
  }
  const { sessionKey, base } = owner.params;
  const batchRunIds = params.entries[0]?.requesterSettleWake?.batchRunIds ?? [];
  if (
    params.entries.some(
      (entry) =>
        entry.requesterSessionKey !== sessionKey ||
        entry.requesterAgentId !== base.run.agentId ||
        !isRequesterYieldCohortMember(entry, batchRunIds, params.rearmGeneration),
    )
  ) {
    return;
  }
  if (!owner.cohort) {
    const source = base.queuedFollowupReplyDisposition;
    if (source?.kind === "drop") {
      owner.close();
      return;
    }
    // Allocate one-shot delivery before the lending source settles.
    owner.params.base = {
      ...base,
      queuedFollowupReplyDisposition:
        source?.kind === "deliver"
          ? { kind: "deliver", deliver: source.deliver.createSourceRetry?.() ?? source.deliver }
          : source,
    };
    owner.release = base.operatorAuthority?.retain?.();
    retainedReturns.add(owner);
    owner.signal.addEventListener("abort", owner.close, { once: true });
  }
  for (const key of owner.cohort?.keys ?? []) {
    cohortReturns.delete(key);
  }
  owner.cohort = {
    keys: params.entries.map(getSubagentRunRuntimeKey),
    rearmGeneration: params.rearmGeneration,
  };
  for (const key of owner.cohort.keys) {
    const previous = cohortReturns.get(key);
    if (previous && previous !== owner) {
      previous.close();
    }
  }
  for (const key of owner.cohort.keys) {
    cohortReturns.set(key, owner);
  }
}

function findGoalReturn(entries: readonly SubagentRunRecord[]): GoalReturn | undefined {
  const first = entries[0];
  const owner = first && cohortReturns.get(getSubagentRunRuntimeKey(first));
  const cohort = owner?.cohort;
  const batchRunIds = first?.requesterSettleWake?.batchRunIds ?? [];
  return owner &&
    !owner.closed &&
    owner.generation === getAgentRunLifecycleGeneration() &&
    cohort?.keys.length === entries.length &&
    entries.every(
      (entry) =>
        cohortReturns.get(getSubagentRunRuntimeKey(entry)) === owner &&
        isRequesterYieldCohortMember(entry, batchRunIds, cohort.rearmGeneration),
    )
    ? owner
    : undefined;
}

/** Transient exact-run scope: ordinary commands never acquire a Goal return. */
export function withGoalContinuationSettlement<T>(
  entries: readonly SubagentRunRecord[],
  runId: string,
  isCurrent: () => boolean,
  run: () => T,
): T {
  const owner = isCurrent() ? findGoalReturn(entries) : undefined;
  if (owner && owner.terminal?.runId !== runId) {
    // An ambiguous transport retry may replay the Gateway receipt without rerunning post-run.
    owner.terminal = undefined;
  }
  return owner ? goalSettlements.run({ owner, runId, isCurrent }, run) : run();
}

/** Command preparation captures current Goal facts without injecting them into a native runtime. */
export function prepareGoalContinuationContext(params: {
  runId: string;
  sessionKey?: string;
  sessionEntry?: SessionEntry;
}): void {
  const settlement = goalSettlements.getStore();
  if (
    settlement?.runId === params.runId &&
    settlement.owner.params.sessionKey === params.sessionKey &&
    !settlement.owner.closed &&
    settlement.isCurrent()
  ) {
    settlement.entry = params.sessionEntry;
  }
}

/** Only the actual built-in harness consumes this transient context. */
export function readGoalContinuationContext(params: {
  runId: string;
  sessionKey?: string;
  currentInboundContext?: CurrentInboundPromptContext;
}) {
  const settlement = goalSettlements.getStore();
  if (
    !settlement ||
    settlement.runId !== params.runId ||
    settlement.owner.params.sessionKey !== params.sessionKey ||
    settlement.owner.closed ||
    !settlement.isCurrent()
  ) {
    return undefined;
  }
  const continuation = settlement.owner.continuation;
  const context =
    continuation &&
    settlement.owner.params.context(continuation, settlement.entry, params.currentInboundContext);
  if (!context) {
    return undefined;
  }
  settlement.admitted = true;
  return context;
}

/** Publish the actual command terminal result, never a synthetic success for a failure. */
export function recordGoalContinuationSettlement(params: {
  runId: string;
  sessionKey?: string;
  result: EmbeddedAgentRunResult;
  succeeded: boolean;
}): void {
  const settlement = goalSettlements.getStore();
  if (
    settlement &&
    settlement.runId === params.runId &&
    settlement.owner.params.sessionKey === params.sessionKey &&
    settlement.isCurrent() &&
    !settlement.owner.closed
  ) {
    settlement.owner.terminal = params.succeeded
      ? { runId: params.runId, result: params.result }
      : undefined;
  }
}

/** Run only after the persisted batch commit; waiting inside the command would deadlock. */
export async function finishGoalContinuationSettlement(
  entries: readonly SubagentRunRecord[],
  delivered: boolean,
): Promise<void> {
  const owner = findGoalReturn(entries);
  if (!owner) {
    // A partition settled ahead of its siblings leaves the cohort; the last one resumes the Goal.
    for (const key of entries.map(getSubagentRunRuntimeKey)) {
      const member = cohortReturns.get(key);
      if (member?.cohort) {
        member.cohort = { ...member.cohort, keys: member.cohort.keys.filter((k) => k !== key) };
        cohortReturns.delete(key);
      }
    }
    return;
  }
  try {
    if (delivered && owner.terminal && owner.continuation) {
      await owner.params.resume({
        continuation: owner.continuation,
        base: owner.params.base,
        ...owner.terminal,
        isCurrent: () => !owner.closed && owner.generation === getAgentRunLifecycleGeneration(),
      });
    }
  } catch (error) {
    if (owner.closed) {
      return;
    }
    throw error;
  } finally {
    owner.close();
  }
}

export function revokeGoalContinuationReturn(entry: SubagentRunRecord): void {
  cohortReturns.get(getSubagentRunRuntimeKey(entry))?.close();
}

registerAgentEventLifecycleRotationHandler("goal-continuation-returns", () => {
  for (const owner of retainedReturns) {
    owner.close();
  }
  goalStarters.clear();
});
