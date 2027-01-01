import { readScheduledToolTargets } from "../cron/execution-context-registry.js";
import { getActiveAgentRunDelegatedAuthority } from "../infra/agent-run-registry.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  hasCompletionMessageSessionSpawn,
  mergeAcceptedSessionSpawnsForRun,
} from "./accepted-session-spawn.js";
import type { RunEmbeddedAgentParams } from "./embedded-agent-runner/run/params.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { recordModelFallbackStop } from "./failover-error.js";
import { isSchedulerOwnedRequesterYield } from "./openclaw-tools.requester-yield.js";
import { createSessionPlacementSettlementClosedAbortError } from "./run-termination.js";
import { personAwaitsRunReply } from "./subagents/hidden-helper-turn.js";
import {
  markRequesterTurnYielded,
  settleRequesterAfterSessionSpawns,
} from "./subagents/registry/subagent-registry.js";

const settlementFailures = resolveGlobalSingleton(
  Symbol.for("openclaw.requesterSettlementFailures"),
  () => new WeakSet<object>(),
);
type RequesterRunParams = Pick<
  RunEmbeddedAgentParams,
  "sessionKey" | "agentId" | "runId" | "abortSignal" | "admittedRunContext" | "preparedRunAdmission"
> & { implicitChildSettlement?: "turn-end" };

export async function settleFailedRequesterRun(
  params: RequesterRunParams,
  error: unknown,
  assertCurrent?: () => void,
): Promise<unknown> {
  const instance =
    params.admittedRunContext?.operationalRunInstance ??
    params.preparedRunAdmission?.operationalRunInstance;
  if (
    !instance ||
    params.abortSignal?.aborted ||
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && settlementFailures.has(error)) ||
    getActiveAgentRunDelegatedAuthority(instance)?.operationalRunInstance !== instance
  ) {
    return error;
  }
  try {
    assertCurrent?.();
  } catch {
    return error;
  }
  try {
    await settleRequesterRun(params, { meta: { durationMs: 0 } }, () => {
      assertCurrent?.();
      params.preparedRunAdmission?.assertSourceCurrent();
    });
  } catch (settlementError) {
    const failure = new AggregateError(
      [error, settlementError],
      "Agent run failed and requester child settlement failed",
      { cause: error },
    );
    settlementFailures.add(failure);
    recordModelFallbackStop(failure);
    return failure;
  }
  return error;
}

export async function settleRequesterRun(
  params: RequesterRunParams,
  result: EmbeddedAgentRunResult,
  assertCurrent: () => void,
): Promise<void> {
  const instance =
    params.admittedRunContext?.operationalRunInstance ??
    params.preparedRunAdmission?.operationalRunInstance;
  if (instance) {
    const accepted = mergeAcceptedSessionSpawnsForRun(instance, result.acceptedSessionSpawns);
    if (accepted.length > 0) {
      result.acceptedSessionSpawns = accepted;
    }
  }
  if (
    !params.sessionKey ||
    !hasCompletionMessageSessionSpawn(result.acceptedSessionSpawns) ||
    params.abortSignal?.aborted ||
    result.meta.aborted ||
    result.requesterContinuationSettled === true
  ) {
    return;
  }
  const requester = {
    requesterSessionKey: params.sessionKey,
    requesterAgentId: params.agentId,
    requesterTurnRunId: params.runId,
    assertCurrent: () => {
      assertCurrent();
      params.abortSignal?.throwIfAborted();
      if (
        instance &&
        getActiveAgentRunDelegatedAuthority(instance)?.operationalRunInstance !== instance
      ) {
        throw createSessionPlacementSettlementClosedAbortError();
      }
    },
  };
  requester.assertCurrent();
  const requesterYielded =
    result.meta.yielded === true &&
    !isSchedulerOwnedRequesterYield({
      requesterSessionKey: params.sessionKey,
      scheduledToolTargets: readScheduledToolTargets({ operationalRunInstance: instance }),
    });
  try {
    if (
      result.meta.continuationPending &&
      (result.meta.yielded === true || params.implicitChildSettlement !== "turn-end")
    ) {
      if ((await markRequesterTurnYielded(requester)) === 0) {
        throw new Error("accepted continuation children were not durably registered");
      }
      return;
    }
    const settled = await settleRequesterAfterSessionSpawns({
      ...requester,
      requesterYielded,
      personAwaitsReply: personAwaitsRunReply(params.runId),
      acceptedSessionSpawns: result.acceptedSessionSpawns ?? [],
    });
    if (requesterYielded) {
      if (!settled) {
        throw new Error("accepted continuation children could not transfer terminal delivery");
      }
      result.requesterContinuationSettled = true;
    }
  } catch (error) {
    if (typeof error === "object" && error !== null) {
      settlementFailures.add(error);
    }
    if (error instanceof Error) {
      recordModelFallbackStop(error);
    }
    throw error;
  }
}
