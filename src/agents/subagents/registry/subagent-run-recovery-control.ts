import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SubagentRecoveryAction,
  SubagentRecoveryResult,
} from "../../../../packages/gateway-protocol/src/schema/subagent-recovery.js";
import type { SessionTranscriptBoundedMessageTailPage } from "../../../config/sessions/session-accessor.sqlite-projection-read.js";
import { selectBySessionId } from "../../../config/sessions/session-entry-view.js";
import { matchTranscriptRun } from "../../../config/sessions/transcript-message-identity.js";
import { readToolStringParam } from "../../tools/common.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { SUBAGENT_ENDED_REASON_ERROR } from "./subagent-lifecycle-events.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  SubagentRegistryMutationRejectedError,
} from "./subagent-registry-persistence.js";
import { getLatestLiveSubagentRunByChildSessionKey } from "./subagent-registry-read.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSameSubagentRun, isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { isSubagentResumeStopped } from "./subagent-stop-mark.js";

type Target = NonNullable<SubagentRecoveryResult["target"]>;
type Attempt = NonNullable<SubagentRunRecord["recoveryAttempt"]>;

type Receipt = NonNullable<SubagentRunRecord["recoveryReceipts"]>[number];

function settledRecoveryReceipt(run: SubagentRunRecord): Receipt | undefined {
  const attempt = run.recoveryAttempt;
  if (
    !attempt?.admission ||
    (attempt.admission === "accepted" &&
      !isSameSubagentRunOwner(subagentRuns.get(attempt.successorRunId), run))
  ) {
    return undefined;
  }
  return [attempt.runId, attempt.generation, attempt.createdAt, attempt.action, attempt.admission];
}

export function retainedRecoveryReceipts(
  run: SubagentRunRecord,
): SubagentRunRecord["recoveryReceipts"] {
  let receipt = settledRecoveryReceipt(run);
  if (!receipt && run.recoveryAttempt?.successorRunId === run.runId) {
    const pending = pendingRecoveryAttempt(run);
    if (pending) {
      const { runId, generation, createdAt } = pending.target;
      receipt = [runId, generation, createdAt, pending.operation, "unconfirmed"];
    }
  }
  return receipt ? [...(run.recoveryReceipts ?? []), receipt] : run.recoveryReceipts;
}

export function reconcileRecovery(
  run: SubagentRunRecord,
  target: Target,
  operation: SubagentRecoveryAction,
): SubagentRecoveryResult {
  const current = recoveryTarget(run);
  const result = { actions: [], target, operation };
  if (
    operation === "takeover" &&
    run.recovery === "takeover" &&
    isDeepStrictEqual(current, target)
  ) {
    return { ...result, status: "accepted" };
  }
  if (current) {
    const matches = ([runId, generation, createdAt, action]: Receipt) =>
      action === operation &&
      isDeepStrictEqual(target, { runId, generation, createdAt, taskRunId: current.taskRunId });
    const latest = settledRecoveryReceipt(run);
    const receipt = latest && matches(latest) ? latest : run.recoveryReceipts?.find(matches);
    if (receipt?.[4] === "rejected") {
      return {
        ...result,
        status: "rejected",
        reason: "The recovery did not start. Check the latest task progress.",
      };
    }
    if (receipt?.[4] === "accepted" && isSameSubagentRunOwner(subagentRuns.get(run.runId), run)) {
      return { ...result, status: "accepted" };
    }
  }
  return { ...result, status: "unconfirmed" };
}

export async function confirmRecoveryAdmission(
  adopted: SubagentRunRecord,
  attempt: Attempt,
  receipt: { status: string; runId: string; taskRunId?: string },
) {
  const { status, runId, taskRunId } = receipt;
  if (
    !isDeepStrictEqual(
      { status, runId, taskRunId },
      {
        status: "accepted",
        runId: attempt.successorRunId,
        taskRunId: adopted.taskRunId,
      },
    )
  ) {
    return false;
  }
  return mutateSubagentRuns(
    [runId],
    (rows) => {
      const current = rows.get(runId);
      if (
        !current ||
        !isSameSubagentRunOwner(current, adopted) ||
        !isDeepStrictEqual(current.recoveryAttempt, attempt) ||
        attempt.admission
      ) {
        return { value: false };
      }
      const next: SubagentRunRecord = {
        ...current,
        recoveryAttempt: { ...attempt, admission: "accepted" },
      };
      return { value: true, postimages: new Map([[runId, next]]) };
    },
    { runs: subagentRuns },
  );
}

function isOriginalTask(run: SubagentRunRecord) {
  const target = recoveryTarget(run);
  return Boolean(
    target &&
    isSameSubagentRun(target, {
      runId: run.runId,
      taskRunId: run.runId,
      generation: 1,
      createdAt: run.createdAt,
    }),
  );
}

export async function recordUndispatchedChildFailure(input: {
  runId: string;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  model: string;
  assertCurrent: () => void;
}) {
  const run = subagentRuns.get(input.runId);
  if (
    !run ||
    !isSameSubagentRunOwner(
      run,
      getLatestLiveSubagentRunByChildSessionKey(input.sessionKey, undefined, input.agentId),
    ) ||
    !isOriginalTask(run) ||
    run.model !== input.model ||
    !selectBySessionId(run.childSessionIdentity, input.sessionId) ||
    run.expectsCompletionMessage !== false ||
    run.cleanup !== "keep" ||
    run.collect ||
    run.attachmentId ||
    run.outputSchema ||
    run.subagentProfile ||
    run.nativePluginOwner
  ) {
    return;
  }
  await mutateSubagentRuns(
    [input.runId],
    (rows) => {
      const current = rows.get(input.runId);
      if (
        !current ||
        !isSameSubagentRunOwner(current, run) ||
        current.execution.status !== "running" ||
        current.killIntent ||
        current.killReconciliation ||
        current.recovery ||
        isSubagentResumeStopped(current)
      ) {
        return { value: undefined };
      }
      const next: SubagentRunRecord = { ...current, recovery: "undispatched" };
      return { value: undefined, postimages: new Map([[input.runId, next]]) };
    },
    { assertCurrent: input.assertCurrent },
  );
}

export function undispatchedFailureState(run: SubagentRunRecord) {
  const eligible =
    (run.recovery === "undispatched" || run.recovery === "retrying") &&
    run.execution.status === "terminal" &&
    run.execution.outcome?.status === "error" &&
    run.endedReason === SUBAGENT_ENDED_REASON_ERROR &&
    isOriginalTask(run) &&
    run.expectsCompletionMessage === false &&
    run.cleanup === "keep" &&
    run.delivery?.status === "not_required" &&
    !run.killIntent &&
    !run.killReconciliation &&
    !run.watchdogStopped &&
    !isSubagentResumeStopped(run) &&
    !run.collect &&
    !run.attachmentId &&
    !run.outputSchema &&
    !run.nativePluginOwner &&
    !run.subagentProfile &&
    !run.pauseReason &&
    !run.suppressAnnounceReason &&
    !run.suppressCompletionDelivery &&
    !run.execution.suppressSessionEffects &&
    !run.lateExecCompletion &&
    !run.completion?.terminalReply &&
    !run.delivery.requesterDelivery &&
    resolveSubagentChildAuthority(run).status === "verified";
  if (!eligible) {
    return undefined;
  }
  if (Number.isFinite(run.cleanupCompletedAt) && !run.requesterSettleWake) {
    return "ready";
  }
  return run.recovery === "undispatched" ? "settling" : undefined;
}

export function isUndispatchedFailure(run: SubagentRunRecord) {
  return undispatchedFailureState(run) === "ready";
}

export async function handBackSubagentCheckpoint(
  run: SubagentRunRecord,
  acknowledgment: string,
  assertCurrent: () => void,
) {
  const { completeSubagentRunWithRecovery } = await import("./subagent-registry.js");
  let committed = false;
  const current = () => {
    if (committed) {
      return true;
    }
    try {
      assertCurrent();
    } catch {
      return false;
    }
    const paused = currentRecoveryPause(run, run.recovery);
    return Boolean(paused && checkpointActions(paused, acknowledgment).includes("takeover"));
  };
  await completeSubagentRunWithRecovery(
    {
      runId: run.runId,
      expectedEntry: run,
      endedAt: run.execution.endedAt,
      outcome: {
        status: "error",
        error: "Parent takeover requested at the child's checkpoint. The task is unfinished.",
      },
      reason: SUBAGENT_ENDED_REASON_ERROR,
      settleYielded: true,
      parentTakeover: true,
      sendFarewell: false,
      triggerCleanup: true,
      completionSnapshot: {
        resultText: acknowledgment,
        capturedAt: run.execution.endedAt ?? Date.now(),
      },
      recoveryCurrent: {
        isHostCurrent: current,
        prepare: async () => current(),
        onPublished: (published) => {
          committed = published.recovery === "takeover";
        },
      },
    },
    "parent-takeover",
  );
  return committed;
}

export function readRecoveryCheckpoint(
  run: SubagentRunRecord,
  page: SessionTranscriptBoundedMessageTailPage,
) {
  if (page.omittedOversized || page.hasOversizedMessages || page.newestContiguousEventCount < 2) {
    return undefined;
  }
  const result = asOptionalRecord(asOptionalRecord(page.events.at(-1)?.event)?.message);
  const assistant = asOptionalRecord(asOptionalRecord(page.events.at(-2)?.event)?.message);
  const details = asOptionalRecord(result?.details);
  if (
    !assistant ||
    !result ||
    assistant.role !== "assistant" ||
    !Array.isArray(assistant.content) ||
    matchTranscriptRun(assistant, run.runId) !== "turn" ||
    matchTranscriptRun(result, run.runId) !== "turn" ||
    typeof assistant.provider !== "string" ||
    typeof assistant.model !== "string" ||
    run.model !== [assistant.provider, assistant.model].join("/") ||
    result.role !== "toolResult" ||
    result.toolName !== "sessions_yield" ||
    result.isError !== false ||
    typeof result.toolCallId !== "string" ||
    !result.toolCallId ||
    details?.status !== "yielded" ||
    details.note !== undefined ||
    details.pendingChildren !== undefined
  ) {
    return undefined;
  }
  const calls = assistant.content.map(asOptionalRecord).filter((item) => item?.type === "toolCall");
  const call = calls[0];
  const args = asOptionalRecord(call?.arguments);
  if (
    calls.length !== 1 ||
    !call ||
    call.id !== result.toolCallId ||
    call.name !== result.toolName ||
    !args ||
    readToolStringParam(args, "waitFor") !== "message" ||
    (args.acknowledgment !== undefined && typeof args.acknowledgment !== "string")
  ) {
    return undefined;
  }
  const acknowledgment = readToolStringParam(args, "acknowledgment");
  if (acknowledgment !== details.acknowledgment) {
    return undefined;
  }
  return { acknowledgment };
}

export function recoveryTarget(
  run: Pick<SubagentRunRecord, "runId" | "taskRunId" | "generation" | "createdAt">,
): Target | undefined {
  const { runId, taskRunId, generation, createdAt } = run;
  if (
    !taskRunId ||
    !generation ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 1
  ) {
    return undefined;
  }
  return { runId, taskRunId, generation, createdAt };
}

export function pendingRecoveryCheck(run: SubagentRunRecord, displayedRunId?: string) {
  if (run.recoveryAttempt && !run.recoveryAttempt.admission) {
    return pendingRecoveryAttempt(run, displayedRunId);
  }
  const prior = run.recoveryReceipts?.findLast((receipt) => receipt[4] === "unconfirmed");
  if (!prior || !run.generation || (displayedRunId && displayedRunId !== run.runId)) {
    return undefined;
  }
  const [runId, generation, createdAt, operation] = prior;
  if (runId === run.runId || generation >= run.generation) {
    return undefined;
  }
  const target = recoveryTarget({ runId, generation, createdAt, taskRunId: run.taskRunId });
  return target ? { target, operation } : undefined;
}

function pendingRecoveryAttempt(run: SubagentRunRecord, displayedRunId?: string) {
  const attempt = run.recoveryAttempt;
  if (
    !attempt ||
    attempt.admission ||
    !attempt.successorRunId ||
    attempt.successorRunId === attempt.runId ||
    (displayedRunId &&
      displayedRunId !== attempt.runId &&
      displayedRunId !== attempt.successorRunId)
  ) {
    return undefined;
  }
  const target = recoveryTarget({ ...attempt, taskRunId: run.taskRunId });
  if (!target) {
    return undefined;
  }
  if (attempt.runId === run.runId) {
    if (
      attempt.generation !== run.generation ||
      attempt.createdAt !== run.createdAt ||
      run.recovery !== (attempt.action === "resume" ? "resuming" : "retrying")
    ) {
      return undefined;
    }
  } else if (
    attempt.successorRunId !== run.runId ||
    !run.generation ||
    attempt.generation >= run.generation
  ) {
    return undefined;
  }
  return { target, operation: attempt.action };
}

export function isRecoverablePause(run: SubagentRunRecord) {
  const wake = run.requesterSettleWake;
  const delivery = run.delivery;
  return Boolean(
    run.waitForMessage &&
    run.pauseReason === "sessions_yield" &&
    run.execution.status === "terminal" &&
    run.execution.endedAt &&
    !run.execution.outcome &&
    !run.execution.startedByPluginId &&
    !run.execution.suppressSessionEffects &&
    run.expectsCompletionMessage &&
    !run.nativePluginOwner &&
    !run.subagentProfile &&
    !run.collect &&
    !run.killIntent &&
    !run.killReconciliation &&
    !run.watchdogStopped &&
    !run.endedReason &&
    !run.cleanupHandled &&
    !run.cleanupCompletedAt &&
    !run.deleteCleanupDispatchedAt &&
    !run.suppressAnnounceReason &&
    !run.suppressCompletionDelivery &&
    !run.wakeOnDescendantSettle &&
    !run.lateExecCompletion &&
    !run.completion?.terminalReply &&
    !isSubagentResumeStopped(run) &&
    resolveSubagentChildAuthority(run).status === "verified" &&
    (!delivery ||
      (delivery.status === "pending" &&
        !delivery.requesterDelivery &&
        !delivery.announcedAt &&
        !delivery.deliveredAt &&
        !delivery.enqueuedAt &&
        !delivery.attemptCount)) &&
    (!wake ||
      (wake.status === "pending" &&
        !wake.attemptCount &&
        !wake.privateInput &&
        isDeepStrictEqual(wake.batchRunIds, [run.runId]))),
  );
}

function hasLiveCompletionCustody(run: SubagentRunRecord) {
  if (subagentRuns.isCompletionAuthorityRetired(run)) {
    return false;
  }
  try {
    return subagentRuns.runWithCompletionAuthority(run, (authority) => Boolean(authority));
  } catch {
    return false;
  }
}

export function checkpointActions(
  run: SubagentRunRecord,
  acknowledgment?: string,
): SubagentRecoveryAction[] {
  if (isUndispatchedFailure(run) && run.recovery === "undispatched") {
    return ["retry"];
  }
  if (!isRecoverablePause(run)) {
    return [];
  }
  const actions: SubagentRecoveryAction[] = [];
  if (run.recovery === "checkpoint") {
    actions.push("resume");
  } else if (run.recovery === "retryable") {
    actions.push("retry");
  } else if (run.recovery !== "exhausted") {
    return [];
  }
  if (
    acknowledgment &&
    hasLiveCompletionCustody(run) &&
    (!run.requesterSettleWake ||
      run.requesterSettleWake.pauseNotice?.acknowledgment === acknowledgment)
  ) {
    actions.push("takeover");
  }
  return actions;
}

export function currentRecoveryPause(
  expected: SubagentRunRecord,
  state: SubagentRunRecord["recovery"],
) {
  const current = getCurrentSubagentRunOwner(subagentRuns, expected);
  return current &&
    current.recovery === state &&
    (isRecoverablePause(current) || isUndispatchedFailure(current)) &&
    isSameSubagentRunOwner(
      current,
      getLatestLiveSubagentRunByChildSessionKey(
        current.childSessionKey,
        undefined,
        current.childAgentId,
      ),
    )
    ? current
    : undefined;
}

export async function claimRecoveryAttempt(
  expected: SubagentRunRecord,
  action: Attempt["action"],
  successorRunId: string,
  assertCurrent: () => void,
) {
  const target = recoveryTarget(expected);
  if (!target || !checkpointActions(expected).includes(action)) {
    throw new SubagentRegistryMutationRejectedError("The paused task has changed.");
  }
  const attempt: Attempt = {
    runId: target.runId,
    generation: target.generation,
    createdAt: target.createdAt,
    successorRunId,
    action,
  };
  const state = action === "resume" ? "resuming" : "retrying";
  const assertOwner = () => {
    const active = currentRecoveryPause(expected, state);
    if (!active || !isDeepStrictEqual(active.recoveryAttempt, attempt)) {
      throw new SubagentRegistryMutationRejectedError(
        "This recovery attempt no longer owns the paused task.",
      );
    }
  };
  const assertEligible = () => {
    assertCurrent();
    if (!currentRecoveryPause(expected, expected.recovery)) {
      throw new SubagentRegistryMutationRejectedError("The paused task has changed.");
    }
  };
  const write = (rejection?: "retryable" | "exhausted") =>
    mutateSubagentRuns(
      [expected.runId],
      (rows) => {
        const run = rows.get(expected.runId);
        if (!run || !isSameSubagentRunOwner(run, expected)) {
          throw new SubagentRegistryMutationRejectedError("The paused task has changed.");
        }
        const next: SubagentRunRecord = {
          ...run,
          recovery: rejection ?? state,
          recoveryReceipts: retainedRecoveryReceipts(run),
          recoveryAttempt: rejection ? { ...attempt, admission: "rejected" } : attempt,
        };
        return { value: undefined, postimages: new Map([[run.runId, next]]) };
      },
      { runs: subagentRuns, assertCurrent: rejection ? assertOwner : assertEligible },
    );
  await write();
  return {
    attempt,
    assertCurrent: () => {
      assertCurrent();
      assertOwner();
    },
    reject: (cause: "refused" | "preparation-exhausted") =>
      write(cause === "preparation-exhausted" && action === "resume" ? "retryable" : "exhausted"),
  };
}
