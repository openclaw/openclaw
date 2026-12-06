// Validation helpers for cron delivery targets before jobs enter runtime dispatch.
import { resolveTargetPrefixedChannel } from "../infra/outbound/channel-target-prefix.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import type { CronMessageChannel } from "./types.js";

/** A provider-prefixed recipient selects its channel even when the job leaves it at last. */
export function resolveAnnounceChannel(
  params: { channel?: CronMessageChannel; to?: string },
  fallbackChannel: CronMessageChannel = "last",
): CronMessageChannel {
  const channel = normalizeMessageChannel(params.channel);
  if (channel && channel !== "last") {
    return channel;
  }
  return resolveTargetPrefixedChannel(params.to) ?? fallbackChannel;
}

/** Returns whether a delivery plan names a concrete channel, recipient, thread, or account. */
export function hasExplicitCronDeliveryTarget(plan: {
  target?: "owner";
  channel?: string;
  to?: string;
  threadId?: string | number;
  accountId?: string;
}): boolean {
  return Boolean(
    plan.target ||
    (plan.channel && plan.channel !== "last") ||
    plan.to ||
    plan.threadId != null ||
    plan.accountId,
  );
}

function assertNonBlankStringField(field: string, value: unknown) {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== "string" || !value.trim()) {
    const objectField = field.slice(0, field.lastIndexOf("."));
    throw new Error(
      `${field} must be a non-empty string; omit ${objectField} if unused, or supply a valid target. No changes were saved. Retry with corrected arguments; do not report success unless the retry succeeds. If you cannot retry, tell the user the reminder was not saved.`,
    );
  }
}

export function assertCronDeliveryInputNonBlankFields(delivery: unknown, fieldPrefix = "delivery") {
  if (!delivery || typeof delivery !== "object") {
    return;
  }
  const deliveryRecord = delivery as {
    channel?: unknown;
    to?: unknown;
    failureDestination?: unknown;
    completionDestination?: unknown;
  };
  assertNonBlankStringField(`${fieldPrefix}.channel`, deliveryRecord.channel);
  assertNonBlankStringField(`${fieldPrefix}.to`, deliveryRecord.to);

  const failureDestination = deliveryRecord.failureDestination;
  if (failureDestination && typeof failureDestination === "object") {
    const failureRecord = failureDestination as { channel?: unknown; to?: unknown };
    assertNonBlankStringField(`${fieldPrefix}.failureDestination.channel`, failureRecord.channel);
    assertNonBlankStringField(`${fieldPrefix}.failureDestination.to`, failureRecord.to);
  }

  const completionDestination = deliveryRecord.completionDestination;
  if (completionDestination && typeof completionDestination === "object") {
    const completionRecord = completionDestination as { to?: unknown };
    assertNonBlankStringField(`${fieldPrefix}.completionDestination.to`, completionRecord.to);
  }
}
