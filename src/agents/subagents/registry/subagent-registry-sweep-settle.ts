import { getRuntimeConfig } from "../../../config/config.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import {
  hasSessionRestartResume,
  isRestartRecoveryPending,
} from "../../../config/sessions/session-restart-recovery.js";
import {
  resolvePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../../../config/sessions/session-store-path.js";
import { isTerminalSessionStatus } from "../../../config/sessions/types.js";
import { persistGatewaySessionLifecycleEvent } from "../../../gateway/session-lifecycle-state.js";
import { isAgentEventLifecycleGenerationCurrent } from "../../../infra/agent-events.js";
import { retryAsync } from "../../../infra/retry.js";
import { isStateDatabaseAdmissionClosedError } from "../../../infra/sqlite-error-diagnostics.js";
import { hasSessionControllerQueuedWork } from "../../../sessions/session-controller.context.js";
import { isSessionControllerWorkActive } from "../../../sessions/session-controller.lifecycle-observation.js";
import { sanitizeAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import { loadSessionEntryByKey } from "../announce/subagent-announce-delivery.runtime.js";
import { readSubagentRunFinalAnswerEvidence } from "../announce/subagent-announce-output.js";
import {
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
} from "./subagent-lifecycle-events.js";
import type { createSubagentRegistryCompletionRuntime } from "./subagent-registry-completion-runtime.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { resolveSubagentYieldWaitSource } from "./subagent-registry-read.js";
import { resolveYieldedRunContinuation } from "./subagent-registry-run-pause.js";
import type { createSubagentSweepContext } from "./subagent-registry-sweep-cleanup.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";
import {
  hasSubagentRunEnded,
  isSubagentRunLive,
  isSubagentRunQueued,
  isYieldedSubagentRun,
} from "./subagent-run-liveness.js";

type CompleteRun = ReturnType<
  typeof createSubagentRegistryCompletionRuntime
>["completeSubagentRunWithRecovery"];
type SweepReadScope = ReturnType<typeof createSubagentSweepContext>;

/**
 * Settles a yielded run that no continuation can reach (see
 * `resolveYieldedRunContinuation`) through the completion owner. Returns whether it did.
 */
export async function settleUnreachableYieldedSubagentRun(params: {
  runId: string;
  entry: SubagentRunRecord;
  readScope?: Pick<SweepReadScope, "completionCurrent">;
  complete: CompleteRun;
  processStartedAt?: number;
}): Promise<boolean> {
  const { runId, entry, readScope, complete } = params;
  const processStartedAt = params.processStartedAt ?? performance.timeOrigin;
  let requesterEnded = false;
  if (isYieldedSubagentRun(entry) && entry.waitForMessage) {
    // An unclaimed wait belongs to the session across turns. Only a real
    // continuation claim makes the requester's committed turn end close it.
    const requester = await loadSessionEntryByKey(
      entry.requesterSessionKey,
      entry.requesterAgentId,
    );
    const requesterCompletion = subagentRuns.getRequesterCompletion(entry);
    requesterEnded =
      requesterCompletion?.ended === true ||
      !requester ||
      requester.archivedAt !== undefined ||
      (requesterCompletion !== undefined &&
        isTerminalSessionStatus(requester.status) &&
        requester.lastRunId === requesterCompletion.runId);
  }
  const retired = subagentRuns.isCompletionAuthorityRetired(entry);
  if (requesterEnded && !retired && isYieldedSubagentRun(entry) && entry.waitForMessage) {
    // The parent may finish before its retained send replays after a plugin reload.
    // Both lifecycle events and periodic sweeps consume that handoff owner's live fact.
    const { hasRetainedSessionSendForSubagent } =
      await import("../../tools/sessions-send-self-hold.js");
    if (hasRetainedSessionSendForSubagent(entry)) {
      return false;
    }
  }
  const fromPreviousProcess =
    retired ||
    (entry.createdAt < processStartedAt &&
      !(
        entry.execution.lifecycleGeneration !== undefined &&
        isAgentEventLifecycleGenerationCurrent(entry.execution.lifecycleGeneration)
      ));
  let continuation = isYieldedSubagentRun(entry)
    ? resolveYieldedRunContinuation(entry, requesterEnded)
    : undefined;
  if (
    continuation?.state === "continuable" &&
    fromPreviousProcess &&
    !entry.collect &&
    !resolveSubagentYieldWaitSource(entry)
  ) {
    // Fresh requester custody owns the notice; the retired process cannot send it.
    if (retired && entry.expectsCompletionMessage === true) {
      return false;
    }
    if (await hasStartupRecoveryCustody(entry)) {
      return false;
    }
    continuation = {
      state: "unreachable",
      error: "Descendant completion can no longer continue this yielded requester.",
    };
  }
  if (continuation?.state !== "unreachable") {
    return false;
  }
  subagentRegistryLog.warn("Settling unreachable yielded subagent", {
    runId,
    requesterSessionKey: entry.requesterSessionKey,
    reason: continuation.error,
    yieldedAt: entry.execution.endedAt,
  });
  // An outcome the yield already recorded is kept, as a collector that yields now ends with its
  // yielded turn as its result; only a run with no recorded outcome takes the diagnostic error.
  const outcome = entry.execution.outcome ?? {
    status: "error" as const,
    error: continuation.error,
  };
  await complete(
    {
      runId,
      expectedEntry: entry,
      recoveryCurrent: readScope?.completionCurrent,
      // The run ended when it yielded; settling now must not rewrite that time.
      endedAt: entry.execution.endedAt,
      outcome,
      reason:
        outcome.status === "error" ? SUBAGENT_ENDED_REASON_ERROR : SUBAGENT_ENDED_REASON_COMPLETE,
      settleYielded: true,
      sendFarewell: true,
      accountId: entry.requesterOrigin?.accountId,
      triggerCleanup: true,
    },
    "sweeper-unreachable-yield",
  );
  // A restored task has no live continuation owner. Close only its exact parked
  // lifecycle through the system projection; never revive its execution or tools.
  if (fromPreviousProcess) {
    const authority = resolveSubagentChildAuthority(entry);
    const settled = subagentRuns.get(runId);
    if (
      authority.status === "verified" &&
      isSameSubagentRunOwner(settled, entry) &&
      settled?.endedReason === SUBAGENT_ENDED_REASON_ERROR
    ) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey: entry.childSessionKey,
        agentId: authority.childAgentId,
        expectedWriter: { ...authority.sessionIdentity, runId, requireYielded: true },
        event: {
          runId,
          sessionId: authority.sessionIdentity.sessionId,
          ts: Date.now(),
          data: { phase: "error", error: outcome.status === "error" ? outcome.error : undefined },
        },
      });
    }
  }
  return true;
}

const SUBAGENT_RESTART_INTERRUPTED_ERROR =
  "The Gateway restarted without confirming this subagent's result. Remote work may still be running or may have finished. Check the original worker and its saved work before retrying.";

/** A child marked for restart resume stays open: its resumed run takes over or a refusal settles it. */
export async function hasRestartResumeCustody(entry: SubagentRunRecord): Promise<boolean> {
  const agentId = resolveSubagentChildAgentId(entry);
  const sessionId = entry.childSessionIdentity?.sessionId;
  if (!agentId || !sessionId) {
    return false;
  }
  const sessionKey = entry.childSessionKey;
  return hasSessionRestartResume(
    {
      agentId,
      sessionKey,
      sessionId,
      storePath: resolvePhysicalSessionStorePath({ agentId, sessionKey }, getRuntimeConfig()),
    },
    entry.runId,
  );
}

/**
 * Startup restart recovery still owns an earlier process's child until it rules on the child's
 * orphaned run and the accepted resume input takes over the row.
 */
async function hasStartupRecoveryCustody(entry: SubagentRunRecord): Promise<boolean> {
  if (await hasRestartResumeCustody(entry)) {
    return true;
  }
  const agentId = resolveSubagentChildAgentId(entry);
  const sessionId = entry.childSessionIdentity?.sessionId;
  if (!agentId || !sessionId) {
    return false;
  }
  const sessionKey = entry.childSessionKey;
  const storePath = resolveSessionStorePathForScope({ agentId, sessionKey }, getRuntimeConfig());
  if (
    isSessionControllerWorkActive(storePath, [sessionKey, sessionId], agentId) ||
    hasSessionControllerQueuedWork(storePath, [sessionKey, sessionId], agentId)
  ) {
    return true;
  }
  const session = await readSessionEntryReadOnlyInWorker({
    agentId,
    sessionKey,
    storePath,
    readConsistency: "latest",
    hydrateSkillPromptRefs: false,
  });
  return isRestartRecoveryPending(session, { runId: entry.runId, sessionId });
}

/**
 * Settles a running row hydrated from an earlier Gateway process. Restore retires its
 * completion authority and no process reconstructs child execution, so without a
 * terminal outcome its requester would wait for a completion that never arrives.
 * Returns whether it did.
 */
export async function settleRestartInterruptedSubagentRun(params: {
  runId: string;
  entry: SubagentRunRecord;
  readScope?: Pick<SweepReadScope, "completionCurrent">;
  complete: CompleteRun;
  processStartedAt?: number;
}): Promise<boolean> {
  const { runId, entry, readScope, complete } = params;
  const processStartedAt = params.processStartedAt ?? performance.timeOrigin;
  if (
    hasSubagentRunEnded(entry) ||
    isYieldedSubagentRun(entry) ||
    // Fresh requester custody owns the notice; the retired process cannot send it.
    (subagentRuns.isCompletionAuthorityRetired(entry) && entry.expectsCompletionMessage === true) ||
    // Wall-clock time alone cannot turn this Gateway's registered child into a crash orphan.
    (entry.execution.lifecycleGeneration !== undefined &&
      isAgentEventLifecycleGenerationCurrent(entry.execution.lifecycleGeneration)) ||
    // Only an earlier process could have owned this execution; this process never did.
    !(entry.createdAt < processStartedAt) ||
    isSubagentRunLive(entry) ||
    isSubagentRunQueued(entry) ||
    (await hasStartupRecoveryCustody(entry))
  ) {
    return false;
  }
  // A recovery claim precedes its transcript write. If only that write committed,
  // the recovery owner must still check the original writer at registry commit.
  const claimed = Boolean(entry.execution.replyRecoveryHarness);
  let answer;
  let checkedTranscript = false;
  if (!claimed && entry.expectsCompletionMessage === true && !entry.completion?.terminalReply) {
    try {
      answer = await retryAsync(() => readSubagentRunFinalAnswerEvidence(entry), { attempts: 2 });
      checkedTranscript = true;
    } catch (error) {
      if (isStateDatabaseAdmissionClosedError(error)) {
        return false;
      }
      subagentRegistryLog.warn(
        "Could not read the saved subagent reply during restart settlement",
        { runId, error },
      );
    }
  }
  const saved = answer?.completedAt !== undefined ? answer : undefined;
  if (!saved && (claimed || checkedTranscript)) {
    if (readScope && entry.expectsCompletionMessage && !entry.nativePluginOwner && !entry.collect) {
      const { recoverInterruptedSubagentReply } = await import("./subagent-restart-reply.js");
      const status = await recoverInterruptedSubagentReply(
        entry,
        readScope.completionCurrent,
        complete,
      );
      if (status) {
        return status === "published";
      }
    } else if (claimed) {
      return false;
    }
  }
  if (!saved) {
    subagentRegistryLog.warn("Settling subagent interrupted by Gateway restart", {
      runId,
      requesterSessionKey: entry.requesterSessionKey,
      createdAt: entry.createdAt,
    });
  }
  await complete(
    {
      runId,
      expectedEntry: entry,
      recoveryCurrent: readScope?.completionCurrent,
      endedAt: saved?.completedAt,
      restartResult: saved ? "confirmed" : "unconfirmed",
      outcome: saved
        ? { status: "ok" }
        : { status: "error", error: SUBAGENT_RESTART_INTERRUPTED_ERROR },
      terminalReply: saved ? sanitizeAgentRunTerminalReply(saved.text) : { disposition: "empty" },
      reason: saved ? SUBAGENT_ENDED_REASON_COMPLETE : SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
      sendFarewell: true,
      accountId: entry.requesterOrigin?.accountId,
      triggerCleanup: true,
    },
    "sweeper-restart-interrupted",
  );
  return true;
}
