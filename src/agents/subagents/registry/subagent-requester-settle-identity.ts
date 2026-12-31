import { isDeepStrictEqual } from "node:util";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { compareSubagentRunGeneration } from "./subagent-run-generation.js";

export function isSubagentObligationRetired(entry: SubagentRunRecord): boolean {
  return isSubagentCompletionCancelled(entry) || entry.endedReason === SUBAGENT_ENDED_REASON_KILLED;
}

export function owesRequesterCompletion(entry: SubagentRunRecord): boolean {
  return entry.expectsCompletionMessage === true && !isSubagentObligationRetired(entry);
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

const requesterFacts = (run: SubagentRunRecord) => ({
  runId: run.runId,
  createdAt: run.createdAt,
  generation: run.generation,
  taskRunId: run.taskRunId,
  childSessionKey: run.childSessionKey,
  childAgentId: run.childAgentId,
  completionTarget: run.completionTarget,
  requesterSessionKey: run.requesterSessionKey,
  requesterAgentId: run.requesterAgentId,
  requesterStorePath: run.requesterStorePath,
  controllerSessionKey: run.controllerSessionKey,
  controllerStorePath: run.controllerStorePath,
  requesterTurnRunId: run.requesterTurnRunId,
});

const retirementFacts = (run: SubagentRunRecord) => ({
  ...requesterFacts(run),
  requesterTurnYielded: run.requesterTurnYielded === true,
  expectsCompletionMessage: run.expectsCompletionMessage === true,
  suppressCompletionDelivery: run.suppressCompletionDelivery === true,
  retireAfterSettle: run.retireAfterSettle === true,
  killIntent: run.killIntent && {
    requestedAt: run.killIntent.requestedAt,
    reason: run.killIntent.reason,
    lifecycleGeneration: run.killIntent.lifecycleGeneration,
    sessionId: run.killIntent.sessionId,
    sessionLifecycleRevision: run.killIntent.sessionLifecycleRevision,
    suppressTaskDelivery: run.killIntent.suppressTaskDelivery === true,
  },
  killReconciliation: run.killReconciliation && {
    killedAt: run.killReconciliation.killedAt,
    supersededAt: run.killReconciliation.supersededAt,
    taskCancellationAccepted: run.killReconciliation.taskCancellationAccepted === true,
    suppressTaskDelivery: run.killReconciliation.suppressTaskDelivery === true,
  },
});

/** Nothing about whom this run answers to, or how it was stopped, changed since `expected`. */
export function isRequesterRetirementCustodyCurrent(
  current: SubagentRunRecord,
  expected: SubagentRunRecord,
): boolean {
  return isDeepStrictEqual(retirementFacts(current), retirementFacts(expected));
}

export function hasSameRequester(left: SubagentRunRecord, right: SubagentRunRecord): boolean {
  return isDeepStrictEqual(requesterFacts(left), requesterFacts(right));
}
