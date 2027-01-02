import { resolveCronDeliverySessionKey } from "./session-target.js";
import type { CronDelivery, CronDeliveryPlan, CronStoredJob } from "./types.js";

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

export function shouldResolveCronChatTarget(delivery: CronDelivery): boolean {
  return (
    delivery.mode !== "webhook" &&
    (delivery.mode !== "none" || hasExplicitCronDeliveryTarget(delivery))
  );
}

export function cronChatTarget(
  job: Pick<CronStoredJob, "sessionTarget" | "sessionKey" | "sourceConversation" | "payload">,
  plan: CronDeliveryPlan,
) {
  return {
    ...plan,
    sessionTarget: job.payload.kind === "agentTurn" ? job.sessionTarget : undefined,
    sourceConversation: plan.mode === "announce" ? job.sourceConversation : undefined,
    sessionKey: resolveCronDeliverySessionKey(job),
  };
}

export type CronDeliveryChannelRead = {
  target: { agentId: string; route: ReturnType<typeof cronChatTarget> };
  resolution?: { ok: boolean; channel?: string };
};

export type CronReportSnapshotPlan = CronDeliveryPlan & { onlyIfEmbedded: boolean };

export type CronReportDestination = Required<Pick<CronDelivery, "channel" | "to" | "accountId">> &
  Pick<CronDelivery, "threadId">;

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
