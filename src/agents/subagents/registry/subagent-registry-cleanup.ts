import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import { hasConsumedRequesterInput } from "./subagent-delivery-state.js";
import {
  ANNOUNCE_COMPLETION_HARD_EXPIRY_MS,
  resolveAnnounceRetryDelayMs,
} from "./subagent-registry-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isClaimedByLiveRequesterTurn } from "./subagent-requester-turn-liveness.js";

export function resolveAnnounceDeliveryDeadline(entry: SubagentRunRecord, now: number): number {
  const delivery = entry.delivery;
  const deadline =
    delivery?.deadlineAt ??
    (delivery?.windowStartedAt ?? entry.execution.endedAt ?? now) +
      ANNOUNCE_COMPLETION_HARD_EXPIRY_MS;
  return now >= deadline &&
    isClaimedByLiveRequesterTurn(entry, delivery?.requesterDelivery?.blockingRunId ?? "")
    ? now + ANNOUNCE_COMPLETION_HARD_EXPIRY_MS
    : deadline;
}

export function requesterRetryAt(
  members: readonly SubagentRunRecord[],
  outcome: SubagentAnnounceDeliveryResult,
): number | undefined {
  if (
    outcome.retryAfterMs === undefined ||
    outcome.delivered ||
    members.some(hasConsumedRequesterInput)
  ) {
    return undefined;
  }
  const attempts = members[0]?.requesterSettleWake?.attemptCount ?? 0;
  const now = Date.now();
  const retryAt =
    now +
    Math.max(outcome.retryAfterMs, attempts > 1 ? resolveAnnounceRetryDelayMs(attempts - 1) : 0);
  return members.every((member) => retryAt < resolveAnnounceDeliveryDeadline(member, now))
    ? retryAt
    : undefined;
}
