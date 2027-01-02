import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { normalizeAgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.js";
import { isSubagentCompletionCancelled } from "./subagent-control-kill-intent.js";
import { subagentStoppedWithGateway } from "./subagent-lifecycle-events.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import type {
  SubagentCompletionState,
  SubagentRunMaintenanceRecord,
  SubagentRunRecord,
} from "./subagent-registry.types.js";
import {
  hasPendingRequesterTurnResult,
  isSubagentPausedByYield,
} from "./subagent-requester-turn-custody.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";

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
      outcome: subagentStoppedWithGateway(entry.execution.outcome)
        ? entry.execution.outcome
        : entry.execution.outcome && { status: entry.execution.outcome.status },
    },
    sessionStartedAt: entry.sessionStartedAt,
    accumulatedRuntimeMs: entry.accumulatedRuntimeMs,
    runTimeoutSeconds: entry.runTimeoutSeconds,
    endedReason: entry.endedReason || undefined,
    cleanupCompletedAt: entry.cleanupCompletedAt,
    pendingResult: getPendingSubagentResultState(entry),
    delivery: entry.delivery && { status: entry.delivery.status },
  };
}

export function shouldPreserveSubagentForMaintenance(entry: SubagentRunMaintenanceRecord): boolean {
  if (
    entry.killReconciliation ||
    entry.killIntent ||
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
    entry.delivery?.status === "pending"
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
    lateExecCompletion: entry.lateExecCompletion && { settled: entry.lateExecCompletion.settled },
    expectsCompletionMessage: entry.expectsCompletionMessage,
    killIntent: entry.killIntent ? { ...entry.killIntent } : entry.killIntent,
    killReconciliation: entry.killReconciliation
      ? { ...entry.killReconciliation }
      : entry.killReconciliation,
    execution: { status: entry.execution.status, endedAt: entry.execution.endedAt },
    delivery: entry.delivery && { status: entry.delivery.status },
  };
}

type LegacyResultFields = {
  retireAfterRequesterTurn?: boolean;
  requesterSettleWake?: {
    retireAfterSettle?: boolean;
    status?: string;
    batchRunIds?: string[];
    requesterYieldBatch?: boolean;
    requesterRunId?: string;
    pauseNotice?: { acknowledgment?: unknown };
  };
  delivery?: {
    status?: string;
    announcedAt?: number;
    deliveredAt?: number;
    discardedAt?: number;
    requesterDelivery?: { state?: string; runId?: string };
    readByRunId?: string;
  };
};

export function capPauseMessage(text: unknown): string | undefined {
  const message = normalizeOptionalString(text);
  return message && Buffer.from(truncateUtf16Safe(message, 12_000), "utf16le").toString("utf16le");
}

function convertLegacyResult(entry: SubagentRunRecord): void {
  // SAFETY: only optional fields that older versions wrote; each is checked before use.
  const legacy = entry as LegacyResultFields;
  const { delivery, requesterSettleWake: wake } = legacy;
  entry.retireAfterSettle =
    entry.retireAfterSettle === true ||
    legacy.retireAfterRequesterTurn === true ||
    wake?.retireAfterSettle === true
      ? true
      : undefined;
  if (delivery) {
    const discarded = delivery.status === "discarded";
    const read = delivery.requesterDelivery;
    const readByRunId =
      delivery.readByRunId ?? (read?.state === "consumed" ? read.runId : undefined);
    const parentStillPaused =
      !readByRunId &&
      wake?.requesterYieldBatch === true &&
      wake.status === "pending" &&
      wake.batchRunIds?.at(-1) === entry.runId;
    const delivered =
      !parentStillPaused &&
      (delivery.status === "delivered" ||
        typeof delivery.announcedAt === "number" ||
        read?.state === "consumed");
    const closed =
      discarded ||
      delivery.status === "not_required" ||
      (delivery.status === "failed" && entry.cleanupCompletedAt !== undefined);
    entry.delivery = {
      status: delivered ? "delivered" : closed ? "not_required" : "pending",
      deliveredAt: delivered ? (delivery.deliveredAt ?? delivery.announcedAt) : undefined,
      discardedAt: delivery.discardedAt,
      readByRunId,
    };
    if (discarded) {
      entry.suppressCompletionDelivery = true;
      entry.pauseReason = undefined;
      entry.waitForMessage = undefined;
      entry.pauseMessage = undefined;
    }
  }
  if (wake?.requesterYieldBatch === true && entry.delivery?.status === "pending") {
    entry.requesterTurnRunId ??= normalizeOptionalString(wake.requesterRunId);
    entry.requesterTurnYielded = entry.requesterTurnRunId ? true : undefined;
    entry.cleanupCompletedAt = undefined;
  }
  if (isSubagentPausedByYield(entry)) {
    entry.pauseMessage ??= capPauseMessage(wake?.pauseNotice?.acknowledgment);
  }
  delete legacy.retireAfterRequesterTurn;
  delete legacy.requesterSettleWake;
}

export function normalizeSubagentRunState(entry: SubagentRunRecord): SubagentRunRecord {
  convertLegacyResult(entry);
  entry.taskRunId = normalizeOptionalString(entry.taskRunId);
  const requesterTurnRunId = normalizeOptionalString(entry.requesterTurnRunId);
  entry.requesterTurnRunId = requesterTurnRunId;
  entry.requesterTurnYielded =
    requesterTurnRunId && entry.requesterTurnYielded === true ? true : undefined;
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
  if (entry.cleanupHandled === true && typeof entry.cleanupCompletedAt !== "number") {
    entry.cleanupHandled = false;
  }
  return entry;
}

export function isRequesterAnnouncementWithheld(entry: SubagentRunRecord): boolean {
  return entry.expectsCompletionMessage === false && entry.completion?.required === true;
}

export function ensureCompletionState(entry: SubagentRunRecord): SubagentCompletionState {
  entry.completion ??= {
    required: entry.expectsCompletionMessage === true,
  };
  return entry.completion;
}

export function resolveSubagentDeliveryStatus(entry: SubagentRunRecord) {
  return entry.delivery?.status === "delivered" && entry.delivery.consumedPrivately
    ? "consumed_privately"
    : entry.delivery?.status;
}

export function clearDeliveryState(entry: SubagentRunRecord): void {
  entry.delivery = {
    status: entry.expectsCompletionMessage === false ? "not_required" : "pending",
  };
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
  entry.lateExecCompletion = { runId, settled: true };
  return true;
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

export function isSubagentResultSettled(
  entry: Pick<SubagentRunRecord, "delivery" | "pauseReason">,
): boolean {
  return (
    entry.delivery?.status === "delivered" ||
    (entry.delivery?.status === "not_required" && !isSubagentPausedByYield(entry))
  );
}

export const resultsBeingRead = new Set<string>();
export const resultTurnEnds = new Map<string, "silent" | "stopped">();

export function hasQueuedSubagentCompletion(entry: SubagentRunRecord): boolean {
  return !resultsBeingRead.has(entry.runId) && entry.delivery?.status === "pending";
}

export function hasOutstandingSubagentCompletion(entry: SubagentRunRecord): boolean {
  return (
    entry.execution.status === "terminal" &&
    entry.completion?.required === true &&
    (entry.delivery?.status ?? "pending") === "pending" &&
    !isSubagentDeliveryWithheld(entry) &&
    !isSubagentPausedByYield(entry) &&
    Number.isFinite(entry.execution.endedAt)
  );
}

export function getPendingSubagentResultState(
  entry: SubagentRunRecord,
): SubagentRunReadRecord["pendingResult"] {
  return hasOutstandingSubagentCompletion(entry) &&
    entry.expectsCompletionMessage === true &&
    !entry.collect &&
    !isSubagentCompletionCancelled(entry) &&
    hasQueuedSubagentCompletion(entry)
    ? "queued"
    : undefined;
}

export function keepsUndeliveredSubagentResult(entry: SubagentRunRecord): boolean {
  return (
    entry.cleanup === "delete" &&
    entry.delivery?.status === "not_required" &&
    entry.delivery.discardedAt !== undefined
  );
}

function isSubagentDeliveryWithheld(entry: SubagentDeliverySuppressionFacts) {
  return isSubagentDeliveryClosed(entry) || entry.killIntent?.suppressTaskDelivery === true;
}

export function isSubagentRetirementSettled(entry: SubagentRunRecord): boolean {
  return entry.retireAfterSettle === true && !hasPendingRequesterTurnResult(entry);
}
