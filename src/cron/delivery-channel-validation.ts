import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listConfiguredMessageChannels } from "../infra/outbound/channel-selection.js";
import {
  resolveTargetPrefixedChannel,
  validateTargetProviderPrefix,
} from "../infra/outbound/channel-target-prefix.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import { resolveCronDeliveryDefaultsScope } from "./delivery-defaults.js";
import {
  hasCronFailureAlertRoute,
  isFailureAlertEnabled,
  resolveFailureAlertRoute,
} from "./service/failure-alerts.js";
import { resolveCronFailureAlertSessionRoute } from "./service/notification-intents.js";
import { assertCanonicalCronDeliveryMode } from "./store/delivery-codec.js";
import type { CronDelivery, CronFailureAlert, CronJobCreate, CronStoredJob } from "./types.js";
import { normalizeHttpWebhookUrl } from "./webhook-url.js";

function hasExplicitChannelConfigEntry(cfg: OpenClawConfig): boolean {
  const channels = cfg.channels;
  if (!channels || typeof channels !== "object" || Array.isArray(channels)) {
    return false;
  }
  return Object.entries(channels).some(([channelId, entry]) => {
    if (channelId === "defaults" || channelId === "modelByChannel") {
      return false;
    }
    return Boolean(
      entry && typeof entry === "object" && !Array.isArray(entry) && Object.keys(entry).length > 0,
    );
  });
}

async function assertConfiguredAnnounceChannel(params: {
  cfg: OpenClawConfig;
  configuredChannels?: readonly string[];
  channel?: string;
  field: "delivery.channel" | "delivery.failureDestination.channel" | "failureAlert.channel";
}) {
  if (params.channel === "last") {
    return;
  }
  const normalizedChannel = normalizeMessageChannel(params.channel);
  if (!normalizedChannel && params.field === "delivery.channel") {
    return;
  }
  const configuredChannels = (
    params.configuredChannels ?? (await listConfiguredMessageChannels(params.cfg))
  ).toSorted();
  if (!normalizedChannel) {
    if (configuredChannels.length <= 1) {
      return;
    }
    throw new Error(
      `${params.field} is required when multiple channels are configured: ${configuredChannels.join(", ")}`,
    );
  }
  if (configuredChannels.length === 0) {
    if (!hasExplicitChannelConfigEntry(params.cfg)) {
      if (!isDeliverableMessageChannel(normalizedChannel)) {
        throw new Error(`${params.field} is not a known channel: ${normalizedChannel}`);
      }
      return;
    }
    throw new Error(`${params.field} is not configured: ${normalizedChannel}`);
  }
  if (!configuredChannels.includes(normalizedChannel)) {
    throw new Error(`${params.field} must be one of: ${configuredChannels.join(", ")}`);
  }
}

function assertEnabledAnnounceAccount(params: {
  cfg: OpenClawConfig;
  channel?: string;
  accountId?: string;
  field: "delivery.accountId";
}) {
  if (!params.accountId || !params.channel || params.channel === "last") {
    return;
  }
  const channel = normalizeMessageChannel(params.channel) ?? params.channel;
  const channelConfig = (params.cfg.channels as Record<string, unknown> | undefined)?.[channel];
  if (!channelConfig || typeof channelConfig !== "object" || Array.isArray(channelConfig)) {
    return;
  }
  const accounts = (channelConfig as { accounts?: Record<string, { enabled?: unknown }> }).accounts;
  if (
    resolveChannelAccountEntry(accounts, params.accountId, channel, normalizeAccountId)?.enabled !==
    false
  ) {
    return;
  }
  throw new Error(
    `${params.field}: account "${params.accountId}" is disabled for channel ${channel}`,
  );
}

function resolveAnnounceValidationChannel(params: {
  channel?: string;
  to?: string;
}): string | undefined {
  return params.channel && params.channel !== "last"
    ? params.channel
    : (resolveTargetPrefixedChannel(params.to) ?? params.channel);
}

function assertCompatibleAnnounceTarget(params: {
  channel?: string;
  to?: string;
  field: "delivery.channel" | "delivery.failureDestination.channel" | "failureAlert.channel";
}) {
  if (!params.channel || params.channel === "last") {
    return;
  }
  const error = validateTargetProviderPrefix({ channel: params.channel, to: params.to });
  if (error) {
    throw new Error(`${params.field}: ${error.message}`);
  }
}

type CronDeliveryValidation = {
  cfg: OpenClawConfig;
  replayedFailureChannel?: string;
  configuredChannels?: readonly string[];
  delivery?: CronDelivery;
  failureAlert?: CronFailureAlert | false;
  owner?: Pick<CronJobCreate, "agentId" | "sessionKey" | "sessionTarget"> &
    Partial<
      Pick<CronStoredJob, "createdActor" | "sourceConversation" | "owner" | "payload" | "schedule">
    >;
  defaultAgentId?: string;
};

export function resolveCronFailureValidationRoute(params: CronDeliveryValidation) {
  const route = resolveFailureAlertRoute(
    { deps: { cronConfig: params.cfg.cron, defaultAgentId: params.defaultAgentId } },
    { ...params.owner, delivery: params.delivery, failureAlert: params.failureAlert },
  );
  if (route?.mode !== "announce" || route.channel !== undefined) {
    return route;
  }
  const agentId = resolveCronDeliveryDefaultsScope(
    params.cfg.cron,
    params.owner ?? {},
    params.defaultAgentId,
  ).agentId;
  const saved =
    params.owner && agentId
      ? resolveCronFailureAlertSessionRoute(params.owner, agentId, { ...route, channel: "last" })
      : undefined;
  return { ...route, channel: route.target === "owner" || saved?.sessionKey ? "last" : undefined };
}

export async function assertValidCronAnnounceDelivery(
  params: CronDeliveryValidation & {
    failureDestinationUnchanged?: boolean;
  },
) {
  assertCanonicalCronDeliveryMode(params.delivery);
  if (params.delivery?.mode === "announce") {
    assertCompatibleAnnounceTarget({
      channel: params.delivery.channel,
      to: params.delivery.to,
      field: "delivery.channel",
    });
    await assertConfiguredAnnounceChannel({
      cfg: params.cfg,
      configuredChannels: params.configuredChannels,
      channel: resolveAnnounceValidationChannel(params.delivery),
      field: "delivery.channel",
    });
    assertEnabledAnnounceAccount({
      cfg: params.cfg,
      channel: resolveAnnounceValidationChannel(params.delivery),
      accountId: params.delivery.accountId,
      field: "delivery.accountId",
    });
  }

  if (params.failureDestinationUnchanged) {
    return;
  }
  const failureDestination = params.delivery?.failureDestination;
  if (failureDestination && (failureDestination.mode ?? "announce") === "announce") {
    if (
      failureDestination.channel === undefined &&
      failureDestination.to === undefined &&
      failureDestination.accountId === undefined &&
      failureDestination.mode === undefined
    ) {
      return;
    }
    assertCompatibleAnnounceTarget({
      channel: failureDestination.channel,
      to: failureDestination.to,
      field: "delivery.failureDestination.channel",
    });
    if (
      params.replayedFailureChannel &&
      params.replayedFailureChannel === failureDestination.channel
    ) {
      return;
    }
    let channel = resolveAnnounceValidationChannel(failureDestination);
    if (
      !channel &&
      !failureDestination.to &&
      (failureDestination.mode === "announce" || Object.hasOwn(failureDestination, "threadId"))
    ) {
      const inherited = resolveCronFailureValidationRoute(params);
      if (
        inherited &&
        (inherited.mode === "webhook" || (!inherited.alternateRoute && !inherited.channel))
      ) {
        return;
      }
      channel = inherited?.channel;
    }
    await assertConfiguredAnnounceChannel({
      cfg: params.cfg,
      configuredChannels: params.configuredChannels,
      channel,
      field: "delivery.failureDestination.channel",
    });
  }
}

export async function assertValidCronFailureAlert(
  params: CronDeliveryValidation & {
    previousWebhookTo?: string;
    retainedFrom?: CronStoredJob;
  },
) {
  if (!isFailureAlertEnabled(params.cfg.cron, params.failureAlert)) {
    return;
  }
  const failureAlert = resolveCronFailureValidationRoute(params);
  if (!failureAlert || (!failureAlert.alternateRoute && !failureAlert.channel)) {
    return;
  }
  if (failureAlert.mode === "webhook") {
    const to = params.failureAlert ? params.failureAlert.to : undefined;
    if (to !== undefined && to !== params.previousWebhookTo && !normalizeHttpWebhookUrl(to)) {
      throw new TypeError("failureAlert.to must be a valid HTTP or HTTPS URL for webhook alerts");
    }
    return;
  }
  assertCompatibleAnnounceTarget({
    channel: failureAlert.channel,
    to: failureAlert.to,
    field: "failureAlert.channel",
  });
  const previous = params.retainedFrom;
  if (
    previous &&
    ((previous.failureAlert &&
      (resolveAnnounceValidationChannel(previous.failureAlert) ||
        (previous.failureAlert.to && failureAlert.channel === undefined))) ||
      (params.replayedFailureChannel && params.replayedFailureChannel === failureAlert.channel)) &&
    isDeepStrictEqual(previous.failureAlert, params.failureAlert) &&
    isDeepStrictEqual(
      failureAlert,
      resolveCronFailureValidationRoute({
        cfg: params.cfg,
        defaultAgentId: params.defaultAgentId,
        owner: previous,
        delivery: previous.delivery,
        failureAlert: previous.failureAlert,
      }),
    )
  ) {
    return;
  }
  await assertConfiguredAnnounceChannel({
    cfg: params.cfg,
    configuredChannels: params.configuredChannels,
    channel: failureAlert.channel,
    field: "failureAlert.channel",
  });
}

export async function assertValidCronCreateDelivery(
  cfg: OpenClawConfig,
  job: CronJobCreate & Partial<Pick<CronStoredJob, "createdActor" | "sourceConversation">>,
  defaultAgentId?: string,
  configuredChannels?: readonly string[],
  declaration?: {
    retainedFrom?: CronStoredJob;
    replayedFailureChannel?: string;
    requestedFailureAlert?: CronJobCreate["failureAlert"];
  },
) {
  const { retainedFrom, replayedFailureChannel, requestedFailureAlert } = declaration ?? {};
  const validation = {
    cfg,
    configuredChannels,
    delivery: job.delivery,
    failureAlert: job.failureAlert,
    owner: job,
    defaultAgentId,
  };
  await assertValidCronAnnounceDelivery({ ...validation, replayedFailureChannel });
  const saved = retainedFrom?.failureAlert;
  const retainedBareAlert =
    saved && saved.to && !resolveAnnounceValidationChannel(saved) ? saved : undefined;
  const requestsRoute = hasCronFailureAlertRoute(requestedFailureAlert, retainedBareAlert);
  if (requestsRoute && !isDeepStrictEqual(requestedFailureAlert, job.failureAlert)) {
    await assertValidCronFailureAlert({ ...validation, failureAlert: requestedFailureAlert });
  }
  await assertValidCronFailureAlert({
    ...validation,
    replayedFailureChannel,
    retainedFrom: requestsRoute ? undefined : retainedFrom,
  });
}
