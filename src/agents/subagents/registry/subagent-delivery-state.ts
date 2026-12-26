import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeAgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.js";
import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import type {
  PendingFinalDeliveryPayload,
  SubagentCompletionDeliveryState,
  SubagentRunReadRecord,
} from "./subagent-registry-read.types.js";
import type {
  RequesterSettleWakeState,
  SubagentCompletionState,
  SubagentRunMaintenanceRecord,
  SubagentRunRecord,
} from "./subagent-registry.types.js";
import {
  hasPendingRequesterTurnResult,
  isSubagentPausedByYield,
} from "./subagent-requester-turn-custody.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";

export function resetRequesterSettleWakeRetry(
  wake?: RequesterSettleWakeState,
): RequesterSettleWakeState {
  return {
    ...wake,
    status: "pending",
    attemptCount: 0,
    privateInput: undefined,
    nextAttemptAt: undefined,
    lastError: undefined,
  };
}

export function consumeSubagentPauseNotice(entry: SubagentRunRecord): boolean {
  const wake = entry.requesterSettleWake;
  if (!isSubagentPausedByYield(entry) || !wake?.pauseNotice) {
    return false;
  }
  const { pauseNotice: _notice, ...completionWake } = wake;
  entry.requesterSettleWake = resetRequesterSettleWakeRetry(completionWake);
  return true;
}

export function projectSubagentRunForSessionList(entry: SubagentRunRecord): SubagentRunReadRecord {
  return {
    runId: entry.runId,
    taskRunId: entry.taskRunId,
    pauseReason: entry.pauseReason || undefined,
    swarmRunId: entry.swarmRunId || undefined,
    schedulerSlotId: entry.schedulerSlotId || undefined,
    swarmLaunchReplayKey: entry.swarmLaunchReplayKey || undefined,
    childSessionKey: entry.childSessionKey,
    childAgentId: entry.childAgentId || undefined,
    controllerSessionKey: entry.controllerSessionKey || undefined,
    requesterSessionKey: entry.requesterSessionKey,
    requesterStorePath: entry.requesterStorePath,
    controllerStorePath: entry.controllerStorePath,
    collect: entry.collect || undefined,
    groupId: entry.collect ? entry.groupId : undefined,
    swarmRequesterSessionKey: entry.collect ? entry.swarmRequesterSessionKey : undefined,
    collectorCompletion: entry.collectorCompletion && { status: entry.collectorCompletion.status },
    requesterAgentId: entry.requesterAgentId || undefined,
    model: entry.model || undefined,
    generation: entry.generation,
    createdAt: entry.createdAt,
    execution: {
      status: entry.execution.status,
      startedAt: entry.execution.startedAt,
      endedAt: entry.execution.endedAt,
      outcome: entry.execution.outcome && { status: entry.execution.outcome.status },
    },
    sessionStartedAt: entry.sessionStartedAt,
    accumulatedRuntimeMs: entry.accumulatedRuntimeMs,
    runTimeoutSeconds: entry.runTimeoutSeconds,
    endedReason: entry.endedReason || undefined,
    cleanupCompletedAt: entry.cleanupCompletedAt,
    pendingResult: getPendingSubagentResultState(entry),
    delivery: entry.delivery && {
      status: entry.delivery.status,
      requesterDelivery: entry.delivery.requesterDelivery,
      disposition: entry.delivery.disposition || undefined,
      suspendedAt: entry.delivery.suspendedAt,
    },
    continuationLineageMissing: entry.continuationLineageMissing,
  };
}

export function shouldPreserveSubagentForMaintenance(entry: SubagentRunMaintenanceRecord): boolean {
  if (isDeliverySuspendedUnbound(entry)) {
    // Continuation: its child session entry is gone and nothing at its requester key is owed it.
    return false;
  }
  if (
    entry.killReconciliation ||
    entry.killIntent ||
    entry.requesterSettleWake ||
    (entry.lateExecCompletion && !entry.lateExecCompletion.settled)
  ) {
    return true;
  }
  if (typeof entry.cleanupCompletedAt === "number") {
    return false;
  }
  return (
    typeof entry.execution.endedAt !== "number" ||
    (entry.expectsCompletionMessage === true && entry.delivery?.status !== "delivered") ||
    entry.delivery?.status === "pending" ||
    isDeliverySuspended(entry)
  );
}

export function projectSubagentRunForMaintenance(
  entry: SubagentRunRecord,
): SubagentRunMaintenanceRecord {
  return {
    runId: entry.runId,
    childSessionKey: entry.childSessionKey,
    ...(entry.childAgentId ? { childAgentId: entry.childAgentId } : {}),
    requesterSessionKey: entry.requesterSessionKey,
    createdAt: entry.createdAt,
    cleanupCompletedAt: entry.cleanupCompletedAt,
    requesterSettleWake: entry.requesterSettleWake
      ? { status: entry.requesterSettleWake.status }
      : undefined,
    lateExecCompletion: entry.lateExecCompletion && { settled: entry.lateExecCompletion.settled },
    expectsCompletionMessage: entry.expectsCompletionMessage,
    killIntent: entry.killIntent ? { ...entry.killIntent } : entry.killIntent,
    killReconciliation: entry.killReconciliation
      ? { ...entry.killReconciliation }
      : entry.killReconciliation,
    execution: { status: entry.execution.status, endedAt: entry.execution.endedAt },
    delivery: entry.delivery
      ? { status: entry.delivery.status, suspendedAt: entry.delivery.suspendedAt }
      : undefined,
    ...(entry.continuationRecipientAuthorityBinding
      ? { continuationRecipientAuthorityBinding: entry.continuationRecipientAuthorityBinding }
      : {}),
    ...(entry.continuationLineageMissing
      ? { continuationLineageMissing: entry.continuationLineageMissing }
      : {}),
  };
}

export function normalizeSubagentRunState(entry: SubagentRunRecord): SubagentRunRecord {
  entry.taskRunId = normalizeOptionalString(entry.taskRunId);
  const requesterTurnRunId = normalizeOptionalString(entry.requesterTurnRunId);
  entry.requesterTurnRunId = requesterTurnRunId;
  entry.requesterTurnYielded =
    requesterTurnRunId && entry.requesterTurnYielded === true ? true : undefined;
  // SAFETY: both fields are optional, read only with `=== true`, and deleted here.
  const legacy = entry as {
    retireAfterRequesterTurn?: boolean;
    requesterSettleWake?: { retireAfterSettle?: boolean };
  };
  entry.retireAfterSettle =
    entry.retireAfterSettle === true ||
    legacy.retireAfterRequesterTurn === true ||
    legacy.requesterSettleWake?.retireAfterSettle === true
      ? true
      : undefined;
  delete legacy.retireAfterRequesterTurn;
  delete legacy.requesterSettleWake?.retireAfterSettle;
  entry.generation = asPositiveSafeInteger(entry.generation);
  entry.deleteCleanupDispatchedAt = Number.isFinite(entry.deleteCleanupDispatchedAt)
    ? entry.deleteCleanupDispatchedAt
    : undefined;
  entry.suppressCompletionDelivery = entry.suppressCompletionDelivery === true ? true : undefined;
  if (entry.completion) {
    entry.completion.terminalReply = normalizeAgentRunTerminalReplySnapshot(
      entry.completion.terminalReply,
    );
  }
  const killReconciliation = entry.killReconciliation;
  if (
    !killReconciliation ||
    typeof killReconciliation !== "object" ||
    !Number.isFinite(killReconciliation.killedAt)
  ) {
    delete entry.killReconciliation;
  } else {
    entry.killReconciliation = {
      killedAt: killReconciliation.killedAt,
      taskCancellationAccepted:
        killReconciliation.taskCancellationAccepted === true ? true : undefined,
      suppressTaskDelivery: killReconciliation.suppressTaskDelivery === true ? true : undefined,
      supersededAt: Number.isFinite(killReconciliation.supersededAt)
        ? killReconciliation.supersededAt
        : undefined,
    };
  }
  const killIntent = entry.killIntent;
  if (
    !killIntent ||
    typeof killIntent !== "object" ||
    !Number.isFinite(killIntent.requestedAt) ||
    typeof killIntent.reason !== "string" ||
    !killIntent.reason.trim()
  ) {
    delete entry.killIntent;
  } else {
    entry.killIntent = {
      requestedAt: killIntent.requestedAt,
      reason: killIntent.reason.trim(),
      lifecycleGeneration: normalizeOptionalString(killIntent.lifecycleGeneration),
      sessionId: normalizeOptionalString(killIntent.sessionId),
      sessionLifecycleRevision: normalizeOptionalString(killIntent.sessionLifecycleRevision),
      suppressTaskDelivery: killIntent.suppressTaskDelivery === true ? true : undefined,
    };
  }
  if (entry.delivery?.status === "in_progress" && !entry.delivery.queueId) {
    entry.delivery = { ...entry.delivery, status: "pending" };
  }
  if (isTerminalDiscardedSubagentRun(entry)) {
    disarmDiscardedRun(entry);
  } else if (entry.cleanupHandled === true && typeof entry.cleanupCompletedAt !== "number") {
    entry.cleanupHandled = false;
  }
  return entry;
}

export function ensureCompletionState(entry: SubagentRunRecord): SubagentCompletionState {
  entry.completion ??= {
    required: entry.expectsCompletionMessage === true,
  };
  return entry.completion;
}

export function ensureDeliveryState(entry: SubagentRunRecord): SubagentCompletionDeliveryState {
  entry.delivery ??= {
    status: entry.expectsCompletionMessage === false ? "not_required" : "pending",
  };
  return entry.delivery;
}

export function clearDeliveryState(entry: SubagentRunRecord): void {
  entry.delivery = {
    status: entry.expectsCompletionMessage === false ? "not_required" : "pending",
  };
}

export function recordRequesterDelivery(
  entry: SubagentRunRecord,
  fact: NonNullable<SubagentCompletionDeliveryState["requesterDelivery"]>,
): void {
  const delivery = ensureDeliveryState(entry);
  if (delivery.requesterDelivery?.state !== "consumed") {
    delivery.requesterDelivery = fact;
  }
  if (delivery.status === "pending" || delivery.status === "in_progress") {
    delivery.disposition = undefined;
    delivery.lastError = undefined;
  }
}

type WatchdogWork = {
  marker?: Promise<SubagentRunRecord | undefined>;
  links: Set<string>;
};

const pendingWatchdogWork = new WeakMap<object, WatchdogWork>();

export function watchdogWorkFor(entry: SubagentRunRecord): WatchdogWork {
  const owner = getSubagentRunRuntimeKey(entry);
  let work = pendingWatchdogWork.get(owner);
  if (!work) {
    work = { links: new Set() };
    pendingWatchdogWork.set(owner, work);
  }
  return work;
}

export function pendingLateExecRunId(entry: SubagentRunRecord): string | undefined {
  const correction = entry.lateExecCompletion;
  if (correction) {
    return correction.settled ? undefined : correction.runId;
  }
  return pendingWatchdogWork.get(getSubagentRunRuntimeKey(entry))?.links.values().next().value;
}

export function cancelLateExecCompletion(
  entry: SubagentRunRecord,
  owner: SubagentRunRecord,
): boolean {
  const runId = pendingLateExecRunId(owner);
  if (!runId) {
    return false;
  }
  if (entry.lateExecCompletion?.pendingMessage && hasConsumedRequesterInput(entry)) {
    entry.suppressCompletionDelivery = true;
  } else {
    entry.lateExecCompletion = { runId, settled: true };
  }
  return true;
}

export function hasConsumedRequesterInput(entry: SubagentRunRecord): boolean {
  return entry.delivery?.requesterDelivery?.state === "consumed";
}

export function resolveRequesterDeliveryOutcome(
  entries: readonly SubagentRunRecord[],
  outcome: SubagentAnnounceDeliveryResult,
): SubagentAnnounceDeliveryResult {
  return !outcome.delivered && entries.length > 0 && entries.every(hasConsumedRequesterInput)
    ? { delivered: true, path: "direct" }
    : outcome;
}

export function recordRequesterHandoff(entry: SubagentRunRecord, blockingRunId?: string): void {
  recordRequesterDelivery(entry, {
    ...entry.delivery?.requesterDelivery,
    state: "waiting",
    blockingRunId: blockingRunId ?? entry.delivery?.requesterDelivery?.blockingRunId,
  });
}

export function isTerminalDiscardedSubagentRun(
  entry: Pick<SubagentRunRecord, "execution" | "delivery">,
) {
  return entry.execution?.status === "terminal" && entry.delivery?.status === "discarded";
}

export function isDeliveryTerminalForRequesterSettle(
  entry: Pick<SubagentRunRecord, "execution" | "delivery" | "pauseReason" | "requesterSettleWake">,
): boolean {
  return (
    entry.delivery?.status === "delivered" ||
    (entry.delivery?.status === "not_required" && !isSubagentPausedByYield(entry)) ||
    isTerminalDiscardedSubagentRun(entry) ||
    entry.delivery?.disposition === "delivered" ||
    entry.requesterSettleWake?.afterRequesterYield === true
  );
}

export function isDeliverySuspended(
  entry: Pick<SubagentRunRecord, "delivery" | "expectsCompletionMessage">,
): boolean {
  return (
    entry.delivery?.status === "suspended" ||
    (entry.delivery?.status === "failed" && entry.expectsCompletionMessage !== false)
  );
}

/**
 * Continuation: a suspended outcome that restart custody recorded with no requester binding
 * (subagent-registry-restart-custody.ts). A session at its recorded requester key is not its
 * requester: no runtime fact, pending-descendant count, reset retention or maintenance protection
 * includes it, and the sweeper never settles it into that session's history. Explicit inspection
 * (`/subagents`, the subagents tool) shows it until the fork's seven-day retention expires.
 */
export function isDeliverySuspendedUnbound(
  entry: Pick<SubagentRunReadRecord, "delivery" | "continuationLineageMissing">,
): boolean {
  return (
    entry.delivery?.status === "suspended" &&
    entry.continuationLineageMissing?.unresolved !== undefined
  );
}

type SubagentDeliverySuppressionFacts = Pick<
  SubagentRunRecord,
  "suppressCompletionDelivery" | "killIntent" | "killReconciliation"
>;

export function isSubagentDeliveryClosed(
  entry: SubagentDeliverySuppressionFacts | null | undefined,
) {
  return (
    entry?.suppressCompletionDelivery === true ||
    entry?.killReconciliation?.suppressTaskDelivery === true
  );
}

export function hasQueuedSubagentCompletion(entry: SubagentRunRecord): boolean {
  return (
    entry.requesterSettleWake !== undefined ||
    entry.delivery?.status === "pending" ||
    entry.delivery?.status === "in_progress"
  );
}

export function hasOutstandingSubagentCompletion(entry: SubagentRunRecord): boolean {
  if (
    entry.execution.status !== "terminal" ||
    !Number.isFinite(entry.execution.endedAt) ||
    isSubagentDeliveryWithheld(entry) ||
    isSubagentPausedByYield(entry)
  ) {
    return false;
  }
  if (entry.requesterSettleWake) {
    return true;
  }
  if (entry.delivery?.status === "failed" && typeof entry.cleanupCompletedAt === "number") {
    return false;
  }
  return (
    entry.completion?.required === true &&
    ["pending", "in_progress", "failed", "suspended"].includes(entry.delivery?.status ?? "pending")
  );
}

export function getPendingSubagentResultState(
  entry: SubagentRunRecord,
): SubagentRunReadRecord["pendingResult"] {
  if (!hasOutstandingSubagentCompletion(entry) || hasConsumedRequesterInput(entry)) {
    return undefined;
  }
  if (
    entry.expectsCompletionMessage === true &&
    !entry.collect &&
    !isTerminalDiscardedSubagentRun(entry) &&
    !isSubagentCompletionCancelled(entry) &&
    hasQueuedSubagentCompletion(entry)
  ) {
    return "queued";
  }
  return entry.delivery?.status === "failed" || entry.delivery?.status === "suspended"
    ? "stalled"
    : "unconfirmed";
}

export function hasPendingRequesterDelivery(entry: SubagentRunRecord): boolean {
  return (
    entry.expectsCompletionMessage !== false &&
    !isSubagentDeliveryClosed(entry) &&
    !hasConsumedRequesterInput(entry) &&
    entry.delivery?.queueId === undefined &&
    entry.delivery?.disposition !== "delivered" &&
    ["pending", "in_progress", "failed", "suspended"].includes(entry.delivery?.status ?? "pending")
  );
}

export function keepsUndeliveredSubagentResult(entry: SubagentRunRecord): boolean {
  return (
    entry.cleanup === "delete" &&
    entry.delivery?.status === "not_required" &&
    entry.delivery.discardedAt !== undefined
  );
}

export function isSubagentDeliveryWithheld(entry: SubagentDeliverySuppressionFacts) {
  return isSubagentDeliveryClosed(entry) || entry.killIntent?.suppressTaskDelivery === true;
}

export function getDeliveryLastError(entry: SubagentRunRecord): string | undefined {
  const error = entry.delivery?.lastError;
  return typeof error === "string" && error.trim() ? error : undefined;
}

export function disarmDiscardedRun(entry: SubagentRunRecord): void {
  entry.pauseReason = undefined;
  entry.waitForMessage = undefined;
  completeRequesterSettleWakeState(entry);
}

export const clearSubagentPendingDelivery = (entry: SubagentRunRecord) => {
  const delivery = ensureDeliveryState(entry);
  if (delivery.requesterDelivery?.state === "waiting") {
    delivery.requesterDelivery = undefined;
  }
  delivery.payload = undefined;
  delivery.createdAt = undefined;
  delivery.lastAttemptAt = undefined;
  delivery.nextAttemptAt = undefined;
  delivery.attemptCount = undefined;
  delivery.lastError = undefined;
  delivery.suspendedAt = undefined;
  delivery.suspendedReason = undefined;
  if (
    delivery.status !== "delivered" &&
    delivery.status !== "failed" &&
    !keepsUndeliveredSubagentResult(entry)
  ) {
    clearDeliveryState(entry);
  }
};

export const loadPendingFinalDeliveryPayload = (
  entry: SubagentRunRecord,
): PendingFinalDeliveryPayload => {
  return {
    requesterSessionKey: entry.delivery?.payload?.requesterSessionKey ?? entry.requesterSessionKey,
    // Continuation announce routes by these owner agents; keep them on retry payloads.
    requesterAgentId: entry.delivery?.payload?.requesterAgentId ?? entry.requesterAgentId,
    requesterOrigin: entry.delivery?.payload?.requesterOrigin ?? entry.requesterOrigin,
    requesterDisplayKey: entry.delivery?.payload?.requesterDisplayKey ?? entry.requesterDisplayKey,
    childSessionKey: entry.delivery?.payload?.childSessionKey ?? entry.childSessionKey,
    childAgentId: entry.delivery?.payload?.childAgentId ?? entry.agentId,
    childRunId: entry.delivery?.payload?.childRunId ?? entry.runId,
    task: entry.delivery?.payload?.task ?? entry.task,
    label: entry.delivery?.payload?.label ?? entry.label,
    startedAt: entry.delivery?.payload?.startedAt ?? entry.execution.startedAt,
    endedAt: entry.delivery?.payload?.endedAt ?? entry.execution.endedAt,
    outcome: entry.delivery?.payload?.outcome ?? entry.execution.outcome,
    expectsCompletionMessage:
      entry.delivery?.payload?.expectsCompletionMessage ?? entry.expectsCompletionMessage,
    completionTarget: entry.completionTarget,
    completionRequesterSessionId: entry.completionRequesterSessionId,
    spawnMode: entry.delivery?.payload?.spawnMode ?? entry.spawnMode,
    wakeOnDescendantSettle:
      entry.delivery?.payload?.wakeOnDescendantSettle ?? entry.wakeOnDescendantSettle,
    terminalReply: entry.completion?.terminalReply ?? entry.delivery?.payload?.terminalReply,
  };
};

export function transitionRequesterSettleWakeState(
  entry: SubagentRunRecord,
  state: RequesterSettleWakeState,
): void {
  entry.requesterSettleWake = {
    ...state,
    ...(entry.requesterSettleWake?.progressOperationId
      ? { progressOperationId: entry.requesterSettleWake.progressOperationId }
      : {}),
  };
}

export function isSubagentRetirementSettled(entry: SubagentRunRecord): boolean {
  return (
    entry.retireAfterSettle === true &&
    entry.requesterSettleWake === undefined &&
    !hasPendingRequesterTurnResult(entry)
  );
}

export function completeRequesterSettleWakeState(entry: SubagentRunRecord): boolean {
  entry.requesterSettleWake = undefined;
  return !isSubagentPausedByYield(entry) && isSubagentRetirementSettled(entry);
}
