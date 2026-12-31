import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listConfiguredMessageChannels } from "../infra/outbound/channel-selection.js";
import {
  resolveTargetPrefixedChannel,
  validateTargetProviderPrefix,
} from "../infra/outbound/channel-target-prefix.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import {
  resolveCronDeliveryDefaultsScope,
  resolveCronDeliveryFields,
  resolveCronFailureAlertDefaults,
} from "./delivery-defaults.js";
import { resolveFailureAlert, resolveFailureAlertRoute } from "./service/failure-alerts.js";
import { resolveCronDeliverySessionKey } from "./session-target.js";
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
  const configuredChannels = (await listConfiguredMessageChannels(params.cfg)).toSorted();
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
  delivery?: CronDelivery;
  failureAlert?: CronFailureAlert | false;
  owner?: Pick<CronJobCreate, "agentId" | "sessionKey" | "sessionTarget"> &
    Partial<Pick<CronStoredJob, "createdActor">>;
  defaultAgentId?: string;
};

function failureAlertValidationJob(params: CronDeliveryValidation) {
  return {
    agentId: params.owner?.agentId,
    sessionKey: params.owner?.sessionKey,
    sessionTarget: params.owner?.sessionTarget,
    createdActor: params.owner?.createdActor,
    delivery: params.delivery,
    failureAlert: params.failureAlert,
  };
}

function inheritedFailureRoute(
  params: CronDeliveryValidation,
  route = resolveFailureAlertRoute(
    { deps: { cronConfig: params.cfg.cron, defaultAgentId: params.defaultAgentId } },
    failureAlertValidationJob(params),
  ),
) {
  if (route?.mode !== "announce" || route.channel !== "last") {
    return route;
  }
  const scope = resolveCronDeliveryDefaultsScope(
    params.cfg.cron,
    params.owner ?? {},
    params.defaultAgentId,
  );
  const defaults = resolveCronFailureAlertDefaults(scope);
  const primary = resolveCronDeliveryFields({ delivery: params.delivery }, scope);
  const selectedLast =
    resolveCronDeliverySessionKey(params.owner ?? {}) ||
    (params.failureAlert && normalizeMessageChannel(params.failureAlert.channel) === "last") ||
    (primary.mode === "announce" && resolveAnnounceValidationChannel(primary) === "last") ||
    (defaults?.mode !== "webhook" &&
      normalizeMessageChannel(defaults?.channel) === "last" &&
      !Object.hasOwn(params.delivery?.failureDestination ?? {}, "channel"));
  return { ...route, channel: selectedLast ? "last" : undefined };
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

  if (
    params.failureDestinationUnchanged &&
    (params.failureAlert === false ||
      (!params.failureAlert && params.cfg.cron?.failureAlert?.enabled === false))
  ) {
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
    let channel = resolveAnnounceValidationChannel(failureDestination);
    if (
      !channel &&
      !failureDestination.to &&
      (failureDestination.mode === "announce" || Object.hasOwn(failureDestination, "threadId"))
    ) {
      const inherited = inheritedFailureRoute(params);
      if (inherited?.mode === "webhook") {
        return;
      }
      channel = inherited?.channel;
    }
    await assertConfiguredAnnounceChannel({
      cfg: params.cfg,
      channel,
      field: "delivery.failureDestination.channel",
    });
  }
}

export async function assertValidCronFailureAlert(
  params: CronDeliveryValidation & {
    previousWebhookTo?: string;
  },
) {
  const failureAlert = resolveFailureAlert(
    { deps: { cronConfig: params.cfg.cron, defaultAgentId: params.defaultAgentId } },
    failureAlertValidationJob(params),
  );
  if (!failureAlert) {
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
  await assertConfiguredAnnounceChannel({
    cfg: params.cfg,
    channel: inheritedFailureRoute(params, failureAlert)?.channel,
    field: "failureAlert.channel",
  });
}

export async function assertValidCronCreateDelivery(
  cfg: OpenClawConfig,
  job: CronJobCreate & Partial<Pick<CronStoredJob, "createdActor">>,
  defaultAgentId?: string,
) {
  const validation = {
    cfg,
    delivery: job.delivery,
    failureAlert: job.failureAlert,
    owner: job,
    defaultAgentId,
  };
  await assertValidCronAnnounceDelivery(validation);
  await assertValidCronFailureAlert(validation);
}
