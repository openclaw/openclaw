import { getRuntimeConfig } from "../../../config/config.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { readUnreadSubagentTask } from "../../../config/sessions/session-pending-input-source.js";
import {
  hasSessionRestartResume,
  isRestartRecoveryPending,
} from "../../../config/sessions/session-restart-recovery.js";
import { restartResumeSkipReason } from "../../../config/sessions/session-run-lifecycle-projection.js";
import {
  resolvePhysicalSessionStorePath,
  resolveSessionStorePathForScope,
} from "../../../config/sessions/session-store-path.js";
import { isTerminalSessionStatus } from "../../../config/sessions/types.js";
import { persistGatewaySessionLifecycleEvent } from "../../../gateway/session-lifecycle-state.js";
import { isAgentEventLifecycleGenerationCurrent } from "../../../infra/agent-events.js";
import { retryAsync } from "../../../infra/retry.js";
import { isStateDatabaseAdmissionClosedError } from "../../../infra/sqlite-error-diagnostics.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { shouldWake } from "../../../sessions/owed.js";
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
import { getSubagentRunsForChildSession, subagentRuns } from "./subagent-registry-memory.js";
import {
  resolveSubagentYieldWaitSource,
  resolveYieldWaitingChild,
} from "./subagent-registry-read.js";
import {
  findLatestRequesterFollowup,
  getHeldSubagentReply,
  hasRequesterFollowupForMessageWait,
  plainReplyPauses,
  resolveYieldedRunContinuation,
} from "./subagent-registry-run-pause.js";
import type { createSubagentSweepContext } from "./subagent-registry-sweep-cleanup.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  isSameSubagentTask,
} from "./subagent-run-generation.js";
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

export async function settleUnreachableYieldedSubagentRun(params: {
  runId: string;
  entry: SubagentRunRecord;
  readScope?: Pick<SweepReadScope, "completionCurrent">;
  complete: CompleteRun;
  detachRequester: (entry: SubagentRunRecord) => Promise<void>;
  processStartedAt?: number;
}): Promise<boolean> {
  const { runId, entry, readScope, complete } = params;
  if (
    isYieldedSubagentRun(entry) &&
    resolveYieldedRunContinuation(
      entry,
      false,
      hasRequesterFollowupForMessageWait(
        entry,
        getSubagentRunsForChildSession(entry.childSessionKey, resolveSubagentChildAgentId(entry)),
      ),
    ).state === "answered"
  ) {
    return settleAnsweredWait(params);
  }
  const processStartedAt = params.processStartedAt ?? performance.timeOrigin;
  let requesterEnded = false;
  if (isYieldedSubagentRun(entry) && entry.waitForMessage) {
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
  const supersededBy =
    continuation?.state === "continuable" && !(retired && entry.expectsCompletionMessage === true)
      ? await resolveSupersedingFollowup(entry)
      : undefined;
  if (
    !supersededBy &&
    continuation?.state === "continuable" &&
    fromPreviousProcess &&
    !entry.collect &&
    !resolveSubagentYieldWaitSource(entry)
  ) {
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
  if (supersededBy?.execution.outcome?.status === "ok") {
    if (getHeldSubagentReply(entry) === undefined) {
      return settleAnsweredWait(params);
    }
    await completeSilently(params, "sweeper-superseded-wait");
    return true;
  }
  if (supersededBy) {
    continuation = {
      state: "unreachable",
      error: "The subagent couldn't finish this task. Check its last result before retrying.",
    };
  }
  const childAgentId = resolveSubagentChildAgentId(entry);
  if (
    continuation?.state === "continuable" &&
    plainReplyPauses
      .get(getSubagentRunRuntimeKey(entry))
      ?.every((command) => command.cancellationRequested) &&
    childAgentId &&
    !resolveYieldWaitingChild(entry.childSessionKey, childAgentId, runId, new Set())
  ) {
    await completeSilently(params, "sweeper-stopped-command");
    return true;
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
  const outcome = entry.execution.outcome ?? {
    status: "error" as const,
    error: continuation.error,
  };
  await complete(
    {
      runId,
      expectedEntry: entry,
      recoveryCurrent: readScope?.completionCurrent,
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

async function resolveSupersedingFollowup(
  entry: SubagentRunRecord,
): Promise<SubagentRunRecord | undefined> {
  const childAgentId = resolveSubagentChildAgentId(entry);
  if (!childAgentId || entry.waitForMessage || entry.collect) {
    return undefined;
  }
  const followup = findLatestRequesterFollowup(
    entry,
    [...getSubagentRunsForChildSession(entry.childSessionKey, childAgentId)].filter(
      (run) => !isSameSubagentTask(run, { runId: run.runId }),
    ),
  );
  if (
    !followup ||
    followup.wakeOnDescendantSettle ||
    isSubagentPausedByYield(followup) ||
    !hasSubagentRunEnded(followup) ||
    resolveSubagentYieldWaitSource(entry)
  ) {
    return undefined;
  }
  const scope = { agentId: childAgentId, sessionKey: entry.childSessionKey };
  const storePath = resolveSessionStorePathForScope(scope, getRuntimeConfig());
  return !(await shouldWake(chatRef({ ...scope, storePath }))) &&
    !(await hasStartupRecoveryCustody(entry)) &&
    !resolveSubagentYieldWaitSource(entry)
    ? followup
    : undefined;
}

function completeSilently(
  params: Pick<
    Parameters<typeof settleUnreachableYieldedSubagentRun>[0],
    "runId" | "entry" | "readScope" | "complete"
  >,
  source: string,
) {
  const { runId, entry, readScope, complete } = params;
  return complete(
    {
      runId,
      expectedEntry: entry,
      recoveryCurrent: readScope?.completionCurrent,
      endedAt: entry.execution.endedAt,
      outcome: { status: "ok" },
      terminalReply: { disposition: "silent" },
      reason: SUBAGENT_ENDED_REASON_COMPLETE,
      settleYielded: true,
      sendFarewell: true,
      accountId: entry.requesterOrigin?.accountId,
      triggerCleanup: true,
    },
    source,
  );
}

const ANSWERED_WAIT_RESULT =
  "The requester answered this wait with a separate follow-up, which carries its result.";

async function settleAnsweredWait(params: {
  runId: string;
  entry: SubagentRunRecord;
  readScope?: Pick<SweepReadScope, "completionCurrent">;
  complete: CompleteRun;
  detachRequester: (entry: SubagentRunRecord) => Promise<void>;
}): Promise<boolean> {
  const { runId, entry, readScope, complete } = params;
  const resultText = entry.pauseMessage ?? ANSWERED_WAIT_RESULT;
  subagentRegistryLog.info("Settling subagent wait answered by a requester follow-up", {
    runId,
    requesterSessionKey: entry.requesterSessionKey,
    yieldedAt: entry.execution.endedAt,
  });
  await params.detachRequester(entry);
  const detached = subagentRuns.get(runId);
  if (!detached || !isSameSubagentRunOwner(detached, entry) || !isYieldedSubagentRun(detached)) {
    return true;
  }
  await complete(
    {
      runId,
      expectedEntry: detached,
      recoveryCurrent: readScope?.completionCurrent,
      endedAt: detached.execution.endedAt,
      outcome: detached.execution.outcome ?? { status: "ok" },
      reason: SUBAGENT_ENDED_REASON_COMPLETE,
      settleYielded: true,
      sendFarewell: false,
      accountId: detached.requesterOrigin?.accountId,
      triggerCleanup: true,
      completionSnapshot: { resultText, capturedAt: Date.now() },
    },
    "sweeper-answered-wait",
  );
  return true;
}

export function restartInterruption(entry: SubagentRunRecord) {
  const next =
    restartResumeSkipReason(entry.childSessionKey) === "external-owner"
      ? "It worked outside the Gateway, and that work may have gone on. Before you repeat it, check what it changed."
      : entry.collect || entry.cleanup === "delete"
        ? "Before you repeat the work, check what it already changed."
        : "Its chat is saved. Send it a message to continue the work.";
  return {
    reason: SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
    outcome: {
      status: "error" as const,
      error: `A Gateway restart interrupted this subagent before it finished. ${next}`,
    },
  };
}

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
  return (
    restartResumeSkipReason(sessionKey, session) !== "external-owner" &&
    (isRestartRecoveryPending(session, { runId: entry.runId, sessionId }) ||
      Boolean(
        await readUnreadSubagentTask(
          { agentId, sessionKey, sessionId, storePath },
          entry.taskRunId ?? entry.runId,
        ),
      ))
  );
}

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
    (subagentRuns.isCompletionAuthorityRetired(entry) && entry.expectsCompletionMessage === true) ||
    (entry.execution.lifecycleGeneration !== undefined &&
      isAgentEventLifecycleGenerationCurrent(entry.execution.lifecycleGeneration)) ||
    !(entry.createdAt < processStartedAt) ||
    isSubagentRunLive(entry) ||
    isSubagentRunQueued(entry) ||
    (await hasStartupRecoveryCustody(entry))
  ) {
    return false;
  }
  let answer;
  if (
    (entry.expectsCompletionMessage === true || entry.collect) &&
    !entry.completion?.terminalReply
  ) {
    try {
      answer = await retryAsync(() => readSubagentRunFinalAnswerEvidence(entry), { attempts: 2 });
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
  const ending = saved
    ? { outcome: { status: "ok" as const }, reason: SUBAGENT_ENDED_REASON_COMPLETE }
    : restartInterruption(entry);
  const noReply = entry.completion?.resultText ? undefined : { disposition: "empty" as const };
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
      ...ending,
      settledByRestart: true,
      terminalReply: saved ? sanitizeAgentRunTerminalReply(saved.text) : noReply,
      sendFarewell: true,
      accountId: entry.requesterOrigin?.accountId,
      triggerCleanup: true,
    },
    "sweeper-restart-interrupted",
  );
  return true;
}
