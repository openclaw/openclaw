import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { mapAllowFromEntries } from "openclaw/plugin-sdk/channel-config-helpers";
import { resolveChannelAllowFrom } from "../../channels/account-resolution.js";
import { hasConfiguredUnavailableCredentialStatus } from "../../channels/account-snapshot-fields.js";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import type { InferredRoutingChatType } from "../../channels/threading-tool-context-internal.js";
import {
  parseAccountQualifiedCommandOwner,
  resolveCommandOwnerEntryForAccount,
} from "../../config/command-owner-selectors.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { channelRouteTargetsMatchExact } from "../../plugin-sdk/channel-route.js";
import { normalizeAccountId } from "../../routing/session-key.js";
import { isSecretOwnerAvailable } from "../../secrets/runtime-degraded-state.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { isDeliverableMessageChannel } from "../../utils/message-channel.js";
import {
  normalizeDeliverableOutboundChannel,
  resolveOutboundChannelPlugin,
} from "./channel-resolution.js";
import {
  resolveTargetPrefixedChannel,
  stripTargetProviderPrefix,
} from "./channel-target-prefix.js";
import { isPotentialConfiguredMessageChannel } from "./message-account-selection.js";
import { resolveOutboundSessionRoute } from "./outbound-session.js";
import { listRuntimeVisibleChannelPlugins } from "./runtime-visible-channels.js";
import { isReservedTargetLiteralError } from "./target-errors.js";
import { resolveChannelTarget, type ResolvedMessagingTarget } from "./target-resolver.js";
import {
  resolveOutboundTargetWithPlugin,
  type OutboundTargetResolution,
  type ResolveOutboundTargetParams,
} from "./targets-resolve-shared.js";
import { resolveSessionDeliveryTarget } from "./targets-session.js";

type OutboundTarget = {
  channel: string;
  to?: string;
  targetSessionKey?: string;
  chatType?: ChatType;
  reason?: string;
  accountId?: string;
  threadId?: string | number;
  lastChannel?: string;
  lastAccountId?: string;
  implicitDefaultRoute?: true;
};

type ProactiveDeliveryPolicy = {
  target?: string;
  channel?: string;
  to?: string;
  accountId?: string;
  directPolicy?: "allow" | "block";
};

type ProactiveDeliveryParams = {
  cfg: OpenClawConfig;
  agentId?: string;
  entry?: SessionEntry;
  policy?: ProactiveDeliveryPolicy;
};

export type { OutboundTargetResolution } from "./targets-resolve-shared.js";
export { resolveSessionDeliveryTarget, type SessionDeliveryTarget } from "./targets-session.js";

export async function resolveOutboundTarget(
  params: ResolveOutboundTargetParams & { plugin?: ChannelPlugin; allowBootstrap?: boolean },
): Promise<OutboundTargetResolution> {
  return (
    (await resolveOutboundTargetWithPlugin({
      plugin:
        params.plugin ??
        resolveOutboundChannelPlugin({
          channel: params.channel,
          cfg: params.cfg,
          allowBootstrap: params.allowBootstrap,
        }),
      target: params,
    })) ?? {
      ok: false,
      error: new Error(`Unsupported channel: ${params.channel}`),
    }
  );
}

function concreteAllowFromEntries(entries: Array<string | number> | null | undefined): string[] {
  return mapAllowFromEntries(entries)
    .map((entry) => entry.trim())
    .filter((entry) => entry && entry !== "*" && !entry.endsWith(":*"));
}

function ownerIdMatchesRoute(plugin: ChannelPlugin, ownerId: string, routeTo: string): boolean {
  const normalize = (value: string) => {
    const prefixedChannel = resolveTargetPrefixedChannel(value);
    return prefixedChannel === plugin.id
      ? stripTargetProviderPrefix(value, plugin.id, ...(plugin.messaging?.targetPrefixes ?? []))
      : value.trim();
  };
  return normalize(ownerId) === normalize(routeTo);
}

function isPositivelyDirectOwnerTarget(params: {
  plugin?: ChannelPlugin;
  to: string;
  chatType?: ChatType;
}): boolean {
  const to = params.plugin
    ? stripTargetProviderPrefix(
        params.to,
        params.plugin.id,
        ...(params.plugin.messaging?.targetPrefixes ?? []),
      )
    : params.to.trim();
  const chatType =
    normalizeChatType(params.chatType) ?? params.plugin?.messaging?.inferTargetChatType?.({ to });
  return chatType === "direct";
}

async function resolveProactiveOwnerRoute(
  params: Pick<ProactiveDeliveryParams, "cfg" | "entry" | "policy">,
): Promise<
  | { plugin: ChannelPlugin; accountId: string; ownerId: string; reuseSessionRoute: boolean }
  | undefined
> {
  const session = deliveryContextFromSession(params.entry);
  const plugins: Array<{ plugin: ChannelPlugin; accountId: string }> = [];
  const seen = new Set<string>();
  const add = (plugin: ChannelPlugin | undefined, requestedAccountId?: string) => {
    if (
      !plugin ||
      !isDeliverableMessageChannel(plugin.id) ||
      (params.policy?.channel && params.policy.channel !== plugin.id)
    ) {
      return;
    }
    const accountId =
      requestedAccountId ||
      params.policy?.accountId?.trim() ||
      (session?.channel === plugin.id ? session.accountId : undefined) ||
      resolveChannelDefaultAccountId({ plugin, cfg: params.cfg });
    const key = `${plugin.id}:${normalizeAccountId(accountId)}`;
    if (
      seen.has(key) ||
      (params.policy?.accountId &&
        normalizeAccountId(params.policy.accountId) !== normalizeAccountId(accountId))
    ) {
      return;
    }
    seen.add(key);
    if (!isSecretOwnerAvailable("account", `${plugin.id}:${normalizeAccountId(accountId)}`)) {
      return;
    }
    const inspected = asOptionalRecord(plugin.config.inspectAccount?.(params.cfg, accountId));
    if (
      inspected?.enabled === false ||
      inspected?.configured === false ||
      hasConfiguredUnavailableCredentialStatus(inspected)
    ) {
      return;
    }
    plugins.push({ plugin, accountId });
  };
  if (session?.channel) {
    add(resolveOutboundChannelPlugin({ channel: session.channel, cfg: params.cfg }));
  }
  for (const plugin of listRuntimeVisibleChannelPlugins()) {
    if (await isPotentialConfiguredMessageChannel({ cfg: params.cfg, plugin })) {
      add(plugin);
    }
  }
  for (const entry of params.cfg.commands?.ownerAllowFrom ?? []) {
    const selector = parseAccountQualifiedCommandOwner(String(entry));
    if (selector) {
      add(
        resolveOutboundChannelPlugin({ channel: selector.channelId, cfg: params.cfg }),
        selector.accountId,
      );
    }
  }

  const buildRoute = (plugin: ChannelPlugin, accountId: string, ownerId: string) => ({
    plugin,
    accountId,
    ownerId,
    reuseSessionRoute:
      session?.channel === plugin.id &&
      normalizeAccountId(session.accountId) === normalizeAccountId(accountId) &&
      Boolean(session.to) &&
      normalizeChatType(params.entry?.chatType) === "direct" &&
      ownerIdMatchesRoute(plugin, ownerId, session.to ?? ""),
  });

  const configuredOwners = concreteAllowFromEntries(params.cfg.commands?.ownerAllowFrom);
  const candidates = configuredOwners.some((entry) => parseAccountQualifiedCommandOwner(entry))
    ? configuredOwners.flatMap((entry) =>
        plugins.map(({ plugin, accountId }) => ({ plugin, accountId, entry })),
      )
    : plugins.flatMap(({ plugin, accountId }) =>
        configuredOwners.map((entry) => ({ plugin, accountId, entry })),
      );
  for (const { plugin, accountId, entry } of candidates) {
    const ownerId = resolveCommandOwnerEntryForAccount(entry, {
      channelId: plugin.id,
      accountId,
    });
    if (!ownerId) {
      continue;
    }
    const prefixedChannel = resolveTargetPrefixedChannel(ownerId);
    if (
      (!prefixedChannel || prefixedChannel === plugin.id) &&
      isPositivelyDirectOwnerTarget({ plugin, to: ownerId })
    ) {
      return buildRoute(plugin, accountId, ownerId);
    }
  }
  for (const { plugin, accountId } of plugins) {
    const ownerId = concreteAllowFromEntries(
      await resolveChannelAllowFrom({
        plugin,
        cfg: params.cfg,
        accountId,
      }),
    )[0];
    if (ownerId) {
      return buildRoute(plugin, accountId, ownerId);
    }
  }
  return undefined;
}

export async function resolveProactiveDeliveryTarget(
  params: ProactiveDeliveryParams,
): Promise<OutboundTarget> {
  return resolveDeliveryTargetWithPolicy(params);
}

export async function hasResolvableProactiveOwnerRoute(
  params: ProactiveDeliveryParams,
): Promise<boolean> {
  const delivery = await resolveProactiveDeliveryTarget({
    ...params,
    policy: { ...params.policy, target: "owner" },
  });
  return delivery.channel !== "none" && Boolean(delivery.to);
}

export async function resolveProactiveDeliveryTargetWithSessionRoute(
  params: ProactiveDeliveryParams & { agentId: string; currentSessionKey?: string },
): Promise<OutboundTarget> {
  return resolveDeliveryTargetWithPolicyAndSessionRoute(params);
}

async function resolveDeliveryTargetWithPolicy(
  params: ProactiveDeliveryParams,
): Promise<OutboundTarget> {
  const { cfg, entry } = params;
  const policy = params.policy;
  const rawTarget = policy?.target;
  const implicitDefaultRoute = rawTarget === undefined;
  let target = implicitDefaultRoute ? "owner" : "none";
  let preparedExplicitPlugin: ChannelPlugin | undefined;
  let preparedExplicitTo: string | undefined;
  if (rawTarget === "none" || rawTarget === "last" || rawTarget === "owner") {
    target = rawTarget;
  } else if (typeof rawTarget === "string") {
    const normalized = normalizeDeliverableOutboundChannel(rawTarget);
    if (normalized) {
      target = normalized;
    } else {
      const explicitTo = policy?.to?.trim();
      if (explicitTo) {
        preparedExplicitPlugin = resolveOutboundChannelPlugin({
          channel: rawTarget,
          cfg,
          agentId: params.agentId,
          allowBootstrap: true,
        });
        if (preparedExplicitPlugin) {
          target = preparedExplicitPlugin.id;
          preparedExplicitTo = explicitTo;
        }
      }
    }
  }

  if (target === "none") {
    const base = resolveSessionDeliveryTarget({ entry });
    return buildNoDeliveryTarget({ ...base, reason: "target-none", accountId: undefined });
  }

  const sessionDelivery = deliveryContextFromSession(entry);
  const ownerMode = target === "owner";
  const ownerRoute = ownerMode
    ? await resolveProactiveOwnerRoute({ cfg, entry, policy })
    : undefined;
  if (ownerMode && !ownerRoute) {
    const base = resolveSessionDeliveryTarget({ entry });
    return buildNoDeliveryTarget({ ...base, reason: "no-route", accountId: undefined });
  }
  const ownerSession = ownerRoute?.reuseSessionRoute ? sessionDelivery : undefined;

  const resolvedTarget = resolveSessionDeliveryTarget({
    entry,
    mode: "heartbeat",
    ...(preparedExplicitPlugin && preparedExplicitTo
      ? { requestedChannel: target, explicitTo: preparedExplicitTo }
      : ownerRoute
        ? {
            requestedChannel: ownerRoute.plugin.id,
            explicitTo: ownerSession?.to ?? ownerRoute.ownerId,
            explicitThreadId: ownerSession?.threadId,
          }
        : { requestedChannel: target, explicitTo: policy?.to }),
  });

  const policyAccountId = policy?.accountId?.trim();
  let effectiveAccountId = policyAccountId || ownerRoute?.accountId || resolvedTarget.accountId;
  const rejectDelivery = (reason: string, accountId = effectiveAccountId) =>
    buildNoDeliveryTarget({ ...resolvedTarget, reason, accountId });

  if (!resolvedTarget.channel || !resolvedTarget.to) {
    return rejectDelivery(target === "last" || ownerMode ? "no-route" : "no-target");
  }

  const preparedPlugin = preparedExplicitPlugin ?? ownerRoute?.plugin;
  const plugin =
    resolveOutboundChannelPlugin({
      channel: resolvedTarget.channel,
      cfg,
      agentId: params.agentId,
      allowBootstrap: true,
    }) ?? preparedPlugin;

  const accountToValidate = policyAccountId;
  if (accountToValidate) {
    const listAccountIds = plugin?.config.listAccountIds;
    const accountIds = listAccountIds ? listAccountIds(cfg) : [];
    if (accountIds.length > 0) {
      const normalizedAccountId = normalizeAccountId(accountToValidate);
      const normalizedAccountIds = new Set(
        accountIds.map((accountId) => normalizeAccountId(accountId)),
      );
      if (!normalizedAccountIds.has(normalizedAccountId)) {
        return rejectDelivery(ownerMode ? "no-route" : "unknown-account", normalizedAccountId);
      }
      effectiveAccountId = normalizedAccountId;
    }
  }

  const targetParams: ResolveOutboundTargetParams = {
    channel: resolvedTarget.channel,
    to: resolvedTarget.to,
    cfg,
    accountId: effectiveAccountId,
    channelInferred: target === "last" && !policy?.to?.trim() ? true : undefined,
  };
  const resolved = await resolveOutboundTargetWithPlugin({
    plugin,
    target: {
      ...targetParams,
      allowFrom: ownerRoute ? [ownerRoute.ownerId] : undefined,
      mode: "heartbeat",
    },
  });
  if (!resolved?.ok) {
    return rejectDelivery(ownerMode ? "no-route" : "no-target");
  }

  const sessionChatTypeHint =
    ((target === "last" && !policy?.to) || ownerRoute?.reuseSessionRoute) &&
    channelRouteTargetsMatchExact({
      left: { ...sessionDelivery, threadId: undefined },
      right: {
        channel: resolvedTarget.channel,
        to: resolvedTarget.to,
        accountId: effectiveAccountId,
      },
    })
      ? normalizeChatType(entry?.chatType)
      : undefined;
  const deliveryChatType =
    sessionChatTypeHint ??
    inferChatTypeFromTarget({ channel: resolvedTarget.channel, to: resolved.to, plugin });
  if (deliveryChatType === "direct" && policy?.directPolicy === "block") {
    return rejectDelivery("dm-blocked");
  }
  if (
    ownerMode &&
    !isPositivelyDirectOwnerTarget({
      plugin,
      to: resolved.to,
      chatType: deliveryChatType,
    })
  ) {
    return rejectDelivery("no-route");
  }

  let reason: string | undefined;
  if (plugin?.config.resolveAllowFromAsync || plugin?.config.resolveAllowFrom) {
    const explicit = await resolveOutboundTargetWithPlugin({
      plugin,
      target: { ...targetParams, mode: "explicit" },
    });
    if (explicit?.ok && explicit.to !== resolved.to) {
      reason = "allowFrom-fallback";
    }
  }

  const messaging = plugin
    ? plugin.messaging
    : resolveOutboundChannelPlugin({ channel: resolvedTarget.channel, cfg })?.messaging;
  const inheritedThreadId =
    messaging?.preserveHeartbeatThreadIdForGroupRoute === true &&
    resolvedTarget.threadId == null &&
    target === "last" &&
    !policy?.to &&
    resolvedTarget.channel === resolvedTarget.lastChannel &&
    Boolean(resolvedTarget.to) &&
    Boolean(resolvedTarget.lastTo) &&
    resolvedTarget.to === resolvedTarget.lastTo &&
    normalizeChatType(entry?.chatType) === "group"
      ? resolvedTarget.lastThreadId
      : undefined;

  return {
    channel: resolvedTarget.channel,
    to: resolved.to,
    chatType: deliveryChatType,
    reason,
    accountId: effectiveAccountId,
    threadId: resolvedTarget.threadId ?? inheritedThreadId,
    lastChannel: resolvedTarget.lastChannel,
    lastAccountId: resolvedTarget.lastAccountId,
    ...(implicitDefaultRoute ? { implicitDefaultRoute: true as const } : {}),
  };
}

function buildNoDeliveryTarget(params: {
  reason: string;
  accountId?: string;
  lastChannel?: string;
  lastAccountId?: string;
}): OutboundTarget {
  return {
    channel: "none",
    reason: params.reason,
    accountId: params.accountId,
    lastChannel: params.lastChannel,
    lastAccountId: params.lastAccountId,
  };
}

async function resolveDeliveryTargetWithPolicyAndSessionRoute(
  params: ProactiveDeliveryParams & { agentId: string; currentSessionKey?: string },
): Promise<OutboundTarget> {
  const delivery = await resolveDeliveryTargetWithPolicy(params);
  const policy = params.policy;
  const ownerRouteMustBeDirect = policy?.target === undefined || policy.target === "owner";
  if (delivery.channel === "none" || !delivery.to) {
    return delivery;
  }
  const rejectDelivery = (reason: string) => buildNoDeliveryTarget({ ...delivery, reason });
  const deliveryTo = delivery.to;
  const plugin = resolveOutboundChannelPlugin({
    channel: delivery.channel,
    cfg: params.cfg,
    agentId: params.agentId,
    allowBootstrap: true,
  });
  const resolveSessionRoute = plugin?.messaging?.resolveOutboundSessionRoute;
  const isRejectedOwnerTarget = (to: string, chatType?: ChatType) =>
    ownerRouteMustBeDirect && !isPositivelyDirectOwnerTarget({ plugin, to, chatType });
  if (isRejectedOwnerTarget(deliveryTo, delivery.chatType)) {
    return rejectDelivery("no-route");
  }
  if (!resolveSessionRoute && !plugin?.messaging?.targetResolver) {
    return delivery;
  }
  let routeResolvedTarget: ResolvedMessagingTarget | undefined;
  const targetResolution = await resolveChannelTarget({
    cfg: params.cfg,
    channel: delivery.channel as ChannelId,
    input: deliveryTo,
    accountId: delivery.accountId,
    unknownTargetMode: "normalized",
    plugin,
  }).catch(() => null);
  if (targetResolution?.ok) {
    routeResolvedTarget = targetResolution.target;
  } else if (targetResolution && isReservedTargetLiteralError(targetResolution.error)) {
    return rejectDelivery(ownerRouteMustBeDirect ? "no-route" : "no-target");
  }
  if (routeResolvedTarget?.kind === "user" && policy?.directPolicy === "block") {
    return rejectDelivery("dm-blocked");
  }
  if (isRejectedOwnerTarget(routeResolvedTarget?.to ?? deliveryTo)) {
    return rejectDelivery("no-route");
  }
  if (!resolveSessionRoute) {
    return delivery;
  }
  const route = await resolveOutboundSessionRoute({
    cfg: params.cfg,
    channel: delivery.channel as ChannelId,
    plugin,
    agentId: params.agentId,
    accountId: delivery.accountId,
    target: routeResolvedTarget?.to ?? deliveryTo,
    ...(ownerRouteMustBeDirect ? { deliveryPurpose: "heartbeat-owner" as const } : {}),
    resolvedTarget: routeResolvedTarget,
    currentSessionKey: params.currentSessionKey,
    threadId: delivery.threadId,
  }).catch(() => undefined);
  if (!route) {
    return delivery;
  }
  if (route.chatType === "direct" && policy?.directPolicy === "block") {
    return rejectDelivery("dm-blocked");
  }
  if (isRejectedOwnerTarget(route.to, normalizeChatType(route.chatType))) {
    return rejectDelivery("no-route");
  }
  const refinedDelivery = {
    ...delivery,
    to: route.to,
    chatType: route.chatType,
    threadId: route.threadId ?? delivery.threadId,
    ...(route.recipientSessionExact === true ? { targetSessionKey: route.sessionKey } : {}),
  };
  return refinedDelivery;
}

function inferChatTypeFromTarget(params: {
  channel: string;
  to: string;
  plugin?: ChannelPlugin;
}): ChatType | undefined {
  const to = params.to.trim();
  if (!to) {
    return undefined;
  }

  if (/^user:/i.test(to)) {
    return "direct";
  }
  if (/^(channel:|thread:)/i.test(to)) {
    return "channel";
  }
  if (/^group:/i.test(to)) {
    return "group";
  }
  const plugin =
    params.plugin ??
    resolveOutboundChannelPlugin({
      channel: params.channel,
    });
  return plugin?.messaging?.inferTargetChatType?.({ to }) ?? undefined;
}

export function inferRoutingChatType(channel: string, to: string): InferredRoutingChatType {
  try {
    const messaging = resolveOutboundChannelPlugin({ channel })?.messaging;
    const providers = [channel, ...(messaging?.targetPrefixes ?? [])];
    let address = to.trim();
    let previous: string;
    do {
      previous = address;
      address = stripTargetProviderPrefix(previous, ...providers);
    } while (address !== previous);
    const chatType = inferChatTypeFromTarget({ channel, to: address });
    const recipient = messaging?.normalizeTarget?.(address);
    const confirmed =
      chatType === "direct" &&
      recipient !== undefined &&
      inferChatTypeFromTarget({ channel, to: recipient }) === "direct" &&
      messaging?.targetResolver?.looksLikeId?.(address, recipient) === true;
    return { chatType, confirmed };
  } catch {
    return { confirmed: false };
  }
}
