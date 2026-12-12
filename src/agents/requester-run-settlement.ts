import { readScheduledToolTargets } from "../cron/execution-context-registry.js";
import { getActiveAgentRunDelegatedAuthority } from "../infra/agent-run-registry.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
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
import { listSubagentRunsForRequester } from "./subagents/registry/subagent-registry-read.js";
import {
  markRequesterTurnYielded,
  settleRequesterAfterSessionSpawns,
} from "./subagents/registry/subagent-registry.js";

// A fallback stop can also mean unrelated CLI cleanup failed. Only our failed
// registry commit must suppress a second requester-settlement attempt.
const settlementFailures = resolveGlobalSingleton(
  Symbol.for("openclaw.requesterSettlementFailures"),
  () => new WeakSet<object>(),
);
type RequesterRunParams = Pick<
  RunEmbeddedAgentParams,
  "sessionKey" | "agentId" | "runId" | "abortSignal" | "admittedRunContext" | "preparedRunAdmission"
> & { implicitChildSettlement?: "turn-end" };

/** Failure cleanup belongs to the whole fallback chain, while its admission is still live. */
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
  // Authority loss is an intentional non-action. Required persistence failure
  // remains part of the terminal error alongside the original run failure.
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

/** Transfers the complete logical run's children only after retries have finished. */
export async function settleRequesterRun(
  params: RequesterRunParams,
  result: EmbeddedAgentRunResult,
  assertCurrent: () => void,
): Promise<void> {
  const requesterSessionKey = params.sessionKey;
  // Only a requester with children can be owed a completion; others never touch the inbox.
  if (requesterSessionKey && listSubagentRunsForRequester(requesterSessionKey).length > 0) {
    // The drain is queued work admitted when it starts, never under this ending turn's scope.
    void runInDetachedAsyncContext(async () =>
      (await import("./subagents/subagent-completion-inbox.js")).drainSubagentCompletionInbox({
        requesterSessionKey,
        requesterAgentId: params.agentId,
      }),
    );
  }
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
  // An automation yield records no requester claim, so it settles as an ordinary turn end.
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
      // Keep child custody for explicit yields and the foreground waiting-status outbox.
      // A separate queued tool handoff can continue after ordinary child settlement.
      if ((await markRequesterTurnYielded(requester)) === 0) {
        throw new Error("accepted continuation children were not durably registered");
      }
      return;
    }
    const settled = await settleRequesterAfterSessionSpawns({
      ...requester,
      requesterYielded,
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
