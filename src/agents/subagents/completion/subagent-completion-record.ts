import { resolveSubagentChildAuthority } from "../registry/subagent-child-owner-match.js";
import {
  clearSubagentPendingDelivery,
  ensureDeliveryState,
  recordPrivateConsumption,
} from "../registry/subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "../registry/subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { isSubagentPausedByYield } from "../registry/subagent-requester-turn-custody.js";

const SUSPENDED_RETENTION_MS = 7 * 24 * 60 * 60_000;

export function retiredCancellationEndedAt(
  subagent: SubagentRunRecord,
  now: number,
): number | undefined {
  const endedAt = subagent.execution.endedAt;
  if (
    resolveSubagentChildAuthority(subagent).status === "mismatch" ||
    subagent.execution.status !== "terminal" ||
    subagent.execution.outcome?.status !== "error" ||
    subagent.endedReason !== SUBAGENT_ENDED_REASON_KILLED ||
    typeof endedAt !== "number" ||
    !Number.isFinite(endedAt) ||
    typeof subagent.cleanupCompletedAt !== "number" ||
    !Number.isFinite(subagent.cleanupCompletedAt) ||
    subagent.cleanupCompletedAt < endedAt ||
    subagent.pauseReason ||
    subagent.killIntent ||
    subagent.suppressAnnounceReason === "steer-restart" ||
    subagent.expectsCompletionMessage !== true ||
    subagent.completion?.required !== true ||
    !subagent.requesterSettleWake ||
    subagent.delivery?.status !== "pending" ||
    subagent.delivery.queueId ||
    endedAt + SUSPENDED_RETENTION_MS > now
  ) {
    return undefined;
  }
  return endedAt;
}

export function markDelivered(subagent: SubagentRunRecord, deliveredAt: number): void {
  Object.assign(ensureDeliveryState(subagent), {
    status: "delivered",
    disposition: "delivered",
    deliveredAt,
    announcedAt: deliveredAt,
    lastDropReason: undefined,
  });
  clearSubagentPendingDelivery(subagent);
}

export function settleRequesterBatchMemberDelivery(
  subagent: SubagentRunRecord,
  at: number,
  visibleFinalDelivered?: boolean,
): void {
  if (
    !isSubagentPausedByYield(subagent) &&
    subagent.expectsCompletionMessage !== false &&
    ["pending", "in_progress", "failed", "suspended"].includes(
      subagent.delivery?.status ?? "pending",
    )
  ) {
    markDelivered(subagent, at);
    recordPrivateConsumption(subagent, visibleFinalDelivered);
  }
}
