import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import { resolveSessionConversation } from "../channels/plugins/session-conversation.js";
import type { CronFailureDestinationConfig } from "../config/types.cron.js";
import { resolveTargetPrefixedChannel } from "../infra/outbound/channel-target-prefix.js";
import { stripNormalizedTargetProviderPrefixes } from "../infra/outbound/target-normalization.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import {
  cronDeliveryUsesDefaultDestination,
  resolveCronDeliveryFields,
  type CronDeliveryDefaultsScope,
} from "./delivery-defaults.js";
import { hasExplicitCronDeliveryTarget } from "./delivery-target-validation.js";
import { stripTelegramCarriedTopic } from "./service/delivery-merge.js";
import { hasCanonicalCronDeliveryMode } from "./store/delivery-codec.js";
import type { CronDelivery, CronDeliveryPlan, CronJob, CronMessageChannel } from "./types.js";
import { normalizeHttpWebhookUrl } from "./webhook-url.js";

export type { CronDeliveryPlan } from "./types.js";

function resolveAnnounceChannel(params: {
  channel?: CronMessageChannel;
  to?: string;
}): CronMessageChannel {
  if (params.channel && params.channel !== "last") {
    return params.channel;
  }
  return resolveTargetPrefixedChannel(params.to) ?? params.channel ?? "last";
}

export function resolveCronPlanChannel<T extends CronDeliveryPlan>(plan: T) {
  if (plan.mode === "announce") {
    return { ...plan, channel: resolveAnnounceChannel(plan) };
  }
  return plan;
}

export function resolveCronDeliveryPlan(
  job: Pick<CronJob, "delivery"> & Partial<Pick<CronJob, "payload" | "sessionTarget">>,
  defaults?: CronDeliveryDefaultsScope,
): CronDeliveryPlan {
  return resolveCronPlanChannel(resolveCronDeliveryFields(job, defaults));
}

export function resolveCronDeliveryAccountRoute(job: Pick<CronJob, "delivery">) {
  if (!hasCanonicalCronDeliveryMode(job.delivery)) {
    return null;
  }
  const plan = resolveCronDeliveryPlan(job);
  return { channel: plan.mode === "none" ? resolveAnnounceChannel(plan) : plan.channel };
}

export function usesLastCronChannel(job: Pick<CronJob, "delivery">) {
  return resolveCronDeliveryAccountRoute(job)?.channel === "last";
}

export function withKnownLastChannel<T extends Pick<CronJob, "delivery">>(
  job: T,
  next: Pick<CronJob, "delivery">,
  channel: string | undefined,
): T {
  return channel && job.delivery && usesLastCronChannel(job) && !usesLastCronChannel(next)
    ? { ...job, delivery: { ...job.delivery, channel } }
    : job;
}

type CronFailureDeliveryPlan = CronFailureDestinationInput & {
  mode: "announce" | "webhook";
};

type CronFailureDestinationInput = NonNullable<CronDelivery["failureDestination"]>;

function clearCarriedFailureTopic(to: string, channel: CronMessageChannel | undefined): string {
  const raw = stripNormalizedTargetProviderPrefixes(to, ["telegram", "tg"]);
  if (resolveAnnounceChannel({ channel, to }) !== "telegram" && raw === to) {
    return to;
  }
  const stripped = stripTelegramCarriedTopic(raw);
  if (stripped !== raw) {
    return stripped;
  }
  const conversation = resolveSessionConversation({
    channel: "telegram",
    kind: "group",
    rawId: raw,
  });
  return conversation?.threadId !== undefined ? conversation.baseConversationId : to;
}

function normalizeFailureMode(value: unknown): "announce" | "webhook" | undefined {
  const trimmed = normalizeOptionalLowercaseString(value);
  if (trimmed === "announce" || trimmed === "webhook") {
    return trimmed;
  }
  return undefined;
}

export function resolveFailureDestination(
  job: Pick<CronJob, "delivery">,
  globalConfig?: CronFailureDestinationConfig,
  jobAlertRoute?: CronFailureDestinationInput,
): CronFailureDeliveryPlan | null {
  const delivery = job.delivery;
  const jobFailureDest = delivery?.failureDestination;

  let channel: CronMessageChannel | undefined;
  let to: string | undefined;
  let accountId: string | undefined;
  let mode: "announce" | "webhook" | undefined;
  let threadId: string | number | undefined;

  if (globalConfig) {
    channel = normalizeMessageChannel(globalConfig.channel);
    to = normalizeOptionalString(globalConfig.to);
    threadId = normalizeOptionalThreadValue(globalConfig.threadId);
    accountId = normalizeOptionalString(globalConfig.accountId);
    mode = normalizeFailureMode(globalConfig.mode);
  }

  for (const routeOverride of [jobFailureDest, jobAlertRoute]) {
    if (!routeOverride || typeof routeOverride !== "object") {
      continue;
    }
    const overrideTo = normalizeOptionalString(routeOverride.to);
    const explicitOverrideChannel = normalizeMessageChannel(routeOverride.channel);
    const overrideChannel =
      explicitOverrideChannel ??
      (overrideTo ? resolveTargetPrefixedChannel(overrideTo) : undefined);
    const overrideAccountId = normalizeOptionalString(routeOverride.accountId);
    const overrideMode = normalizeFailureMode(routeOverride.mode);
    const hasChannelField = Object.hasOwn(routeOverride, "channel");
    const hasToField = Object.hasOwn(routeOverride, "to");
    const hasAccountIdField = Object.hasOwn(routeOverride, "accountId");
    const hasModeField = Object.hasOwn(routeOverride, "mode");
    const hasThreadField = Object.hasOwn(routeOverride, "threadId");
    const recipientChanged =
      (hasAccountIdField && overrideAccountId !== accountId) ||
      (hasToField && overrideTo !== to) ||
      (overrideChannel !== undefined &&
        overrideChannel !== resolveAnnounceChannel({ channel, to }));
    if (hasThreadField) {
      threadId = normalizeOptionalThreadValue(routeOverride.threadId);
    } else if (recipientChanged) {
      threadId = undefined;
    }

    const hasExplicitTo = hasToField && overrideTo !== undefined;
    const globalChannel = resolveAnnounceChannel({ channel, to });

    if (hasChannelField || (overrideChannel && overrideTo)) {
      channel = overrideChannel;
      if (overrideChannel && overrideChannel !== globalChannel) {
        if (!hasToField) {
          to = undefined;
        }
        if (!hasAccountIdField) {
          accountId = undefined;
        }
      }
    }
    if (hasToField) {
      to = overrideTo;
    }
    if (hasAccountIdField) {
      accountId = overrideAccountId;
    }
    const overrideImpliesAnnounce = !hasModeField && overrideChannel !== undefined;
    if (hasModeField || overrideImpliesAnnounce) {
      const effectiveOverrideMode = overrideImpliesAnnounce ? "announce" : overrideMode;
      const globalMode = mode ?? "announce";
      const resolvedOverrideMode = effectiveOverrideMode ?? "announce";
      if (globalMode !== resolvedOverrideMode) {
        const keepConfiguredChat =
          routeOverride === jobFailureDest &&
          globalMode === "webhook" &&
          resolvedOverrideMode === "announce" &&
          to !== undefined &&
          normalizeHttpWebhookUrl(to) === null;
        if (!hasThreadField) {
          threadId = undefined;
        }
        if (keepConfiguredChat) {
          to = clearCarriedFailureTopic(to, channel);
        } else {
          if (!hasChannelField) {
            channel = undefined;
          }
          if (!hasExplicitTo) {
            to = undefined;
          }
        }
        if (!hasAccountIdField) {
          accountId = undefined;
        }
      }
      mode = effectiveOverrideMode;
    }
  }

  const jobAlertOnlySelectsMode =
    jobAlertRoute?.mode !== undefined &&
    jobAlertRoute.channel === undefined &&
    jobAlertRoute.to === undefined &&
    jobAlertRoute.accountId === undefined &&
    jobAlertRoute.threadId === undefined;
  if (
    !channel &&
    !to &&
    !accountId &&
    threadId === undefined &&
    (!mode || jobAlertOnlySelectsMode)
  ) {
    return null;
  }

  if (mode === "webhook") {
    return to ? { mode, channel: undefined, to, accountId } : null;
  }

  // When both routes use defaults, inherit the full primary route, including its topic.
  if (
    delivery?.mode === "announce" &&
    !hasExplicitCronDeliveryTarget({ channel, to, accountId, threadId }) &&
    cronDeliveryUsesDefaultDestination(job, delivery.mode)
  ) {
    return null;
  }

  // resolveFailureAlert compares chats after inheriting the primary account and thread.
  return {
    mode: "announce",
    channel: channel || to ? resolveAnnounceChannel({ channel, to }) : undefined,
    ...(threadId !== undefined ? { threadId } : {}),
    to,
    accountId,
  };
}
