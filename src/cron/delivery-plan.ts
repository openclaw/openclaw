import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import type { CronFailureDestinationConfig } from "../config/types.cron.js";
import { resolveTargetPrefixedChannel } from "../infra/outbound/channel-target-prefix.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import {
  cronDeliveryUsesDefaultDestination,
  resolveCronDefaultDeliveryDestination,
  resolveCronDeliveryMode,
  type CronDeliveryDefaultsScope,
} from "./delivery-defaults.js";
import { hasCanonicalCronDeliveryMode } from "./store/delivery-codec.js";
import type { CronDelivery, CronJob, CronMessageChannel } from "./types.js";

export type CronDeliveryPlan = Pick<
  CronDelivery,
  "mode" | "target" | "directPolicy" | "channel" | "to" | "threadId" | "accountId"
> & {
  source: "delivery";
  requested: boolean;
};

function resolveAnnounceChannel(params: {
  channel?: CronMessageChannel;
  to?: string;
}): CronMessageChannel {
  if (params.channel && params.channel !== "last") {
    return params.channel;
  }
  return resolveTargetPrefixedChannel(params.to) ?? params.channel ?? "last";
}

export function resolveCronDeliveryPlan(
  job: Pick<CronJob, "delivery"> & Partial<Pick<CronJob, "payload" | "sessionTarget">>,
  defaults?: CronDeliveryDefaultsScope,
): CronDeliveryPlan {
  const delivery = job.delivery;
  const resolvedMode = resolveCronDeliveryMode(job);

  const defaultDestination = resolveCronDefaultDeliveryDestination(defaults);
  if (defaultDestination && cronDeliveryUsesDefaultDestination(job, resolvedMode)) {
    const to = normalizeOptionalString(defaultDestination.to);
    return {
      mode: "announce",
      directPolicy: delivery?.directPolicy,
      channel: resolveAnnounceChannel({
        channel: normalizeMessageChannel(defaultDestination.channel),
        to,
      }),
      to,
      threadId: normalizeOptionalThreadValue(defaultDestination.threadId),
      accountId: normalizeOptionalString(defaultDestination.accountId),
      source: "delivery",
      requested: true,
    };
  }

  const deliveryChannel = normalizeMessageChannel(delivery?.channel);
  const to = normalizeOptionalString(delivery?.to);
  const deliveryThreadId = normalizeOptionalThreadValue(delivery?.threadId);
  const deliveryAccountId = normalizeOptionalString(delivery?.accountId);
  if (delivery) {
    const channel =
      resolvedMode === "announce"
        ? resolveAnnounceChannel({ channel: deliveryChannel, to })
        : deliveryChannel;
    return {
      mode: resolvedMode,
      target: delivery.target,
      directPolicy: delivery.directPolicy,
      channel: resolvedMode === "webhook" ? undefined : channel,
      to,
      threadId: resolvedMode === "webhook" ? undefined : deliveryThreadId,
      accountId: deliveryAccountId,
      source: "delivery",
      requested: resolvedMode === "announce",
    };
  }

  return {
    mode: resolvedMode,
    channel: resolvedMode === "announce" ? "last" : undefined,
    to: undefined,
    threadId: undefined,
    source: "delivery",
    requested: resolvedMode === "announce",
  };
}

export function resolveCronDeliveryAccountRoute(job: Pick<CronJob, "delivery">) {
  if (!hasCanonicalCronDeliveryMode(job.delivery)) {
    return null;
  }
  const plan = resolveCronDeliveryPlan(job);
  return { channel: plan.mode === "none" ? resolveAnnounceChannel(plan) : plan.channel };
}

type CronFailureDeliveryPlan = CronFailureDestinationInput & {
  mode: "announce" | "webhook";
};

type CronFailureDestinationInput = NonNullable<CronDelivery["failureDestination"]>;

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
        if (!hasThreadField) {
          threadId = undefined;
        }
        if (!hasChannelField) {
          channel = undefined;
        }
        if (!hasExplicitTo) {
          to = undefined;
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

  const resolvedMode = mode ?? "announce";
  if (resolvedMode === "webhook" && !to) {
    return null;
  }

  const result: CronFailureDeliveryPlan = {
    mode: resolvedMode,
    channel: resolvedMode === "announce" ? resolveAnnounceChannel({ channel, to }) : undefined,
    ...(resolvedMode === "announce" && threadId !== undefined ? { threadId } : {}),
    to,
    accountId,
  };

  if (delivery && isSameDeliveryTarget(delivery, result)) {
    return null;
  }

  return result;
}

function isSameDeliveryTarget(
  delivery: CronDelivery,
  failurePlan: CronFailureDeliveryPlan,
): boolean {
  const primaryMode = delivery.mode;
  if (!hasCanonicalCronDeliveryMode(delivery) || primaryMode === "none") {
    return false;
  }

  const primaryTo = normalizeOptionalString(delivery.to);
  const primaryAccountId = normalizeOptionalString(delivery.accountId);
  const primaryThreadId = normalizeOptionalStringifiedId(delivery.threadId);

  if (failurePlan.mode === "webhook") {
    return primaryMode === "webhook" && primaryTo === failurePlan.to;
  }

  const primaryChannelNormalized = resolveAnnounceChannel({
    channel: normalizeMessageChannel(delivery.channel),
    to: primaryTo,
  });
  const failureChannelNormalized = failurePlan.channel ?? "last";

  return (
    failureChannelNormalized === primaryChannelNormalized &&
    failurePlan.to === primaryTo &&
    failurePlan.accountId === primaryAccountId &&
    normalizeOptionalStringifiedId(failurePlan.threadId) === primaryThreadId
  );
}
