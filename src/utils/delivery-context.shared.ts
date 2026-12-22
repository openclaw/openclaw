import type { SessionDeliveryState, SessionOrigin } from "../config/sessions/types.js";
import {
  channelRouteCompactKey,
  channelRouteThreadId,
  channelRouteTarget,
  normalizeChannelRouteRef,
  normalizeChannelRouteTarget,
  type ChannelRouteRef,
} from "../plugin-sdk/channel-route.js";
import { normalizeOptionalAccountId } from "../routing/account-id.js";
import type { DeliveryContext } from "./delivery-context.types.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalNonDeliveryChannel,
} from "./message-channel-constants.js";
import { isNormalizedMessageChannel, normalizeMessageChannel } from "./message-channel-core.js";
export type { DeliveryContext } from "./delivery-context.types.js";

export function normalizeDeliveryContext(context?: DeliveryContext): DeliveryContext | undefined {
  if (!context) {
    return undefined;
  }
  const route = normalizeChannelRouteTarget({
    channel:
      typeof context.channel === "string"
        ? (normalizeMessageChannel(context.channel) ?? context.channel.trim())
        : undefined,
    to: context.to,
    accountId: context.accountId,
    threadId: context.threadId,
  });
  if (!route) {
    return undefined;
  }
  const normalized: DeliveryContext = {
    channel: route.channel,
    to: channelRouteTarget(route),
    accountId: normalizeOptionalAccountId(route.accountId),
  };
  const threadId = channelRouteThreadId(route);
  if (threadId != null) {
    normalized.threadId = threadId;
  }
  return normalized;
}

export function hasDeliveryTargetFields(
  context?: DeliveryContext,
): context is DeliveryContext & { channel: string; to: string } {
  return Boolean(context?.channel && context?.to);
}

export function normalizeDeliveryChannelRoute(route?: unknown): ChannelRouteRef | undefined {
  if (!route || typeof route !== "object" || Array.isArray(route)) {
    return undefined;
  }
  const candidate = route as ChannelRouteRef;
  return normalizeChannelRouteRef({
    channel: candidate.channel,
    to: candidate.target?.to,
    rawTo: candidate.target?.rawTo,
    chatType: candidate.target?.chatType,
    accountId: candidate.accountId,
    threadId: candidate.thread?.id,
    threadKind: candidate.thread?.kind,
    threadSource: candidate.thread?.source,
  });
}

export function deliveryContextFromChannelRoute(
  route?: ChannelRouteRef,
): DeliveryContext | undefined {
  const normalized = normalizeDeliveryChannelRoute(route);
  return normalizeDeliveryContext({
    channel: normalized?.channel,
    to: channelRouteTarget(normalized),
    accountId: normalized?.accountId,
    threadId: channelRouteThreadId(normalized),
  });
}

export function isInternalRouteContext(context?: DeliveryContext): boolean {
  const channel = context?.channel;
  return Boolean(
    channel && (channel === INTERNAL_MESSAGE_CHANNEL || isInternalNonDeliveryChannel(channel)),
  );
}

export function hasExternalDeliveryTarget(context?: DeliveryContext): boolean {
  const channel = context?.channel;
  return Boolean(
    channel &&
    isNormalizedMessageChannel(channel) &&
    !isInternalNonDeliveryChannel(channel) &&
    context?.to,
  );
}

export function mergeExternalDeliveryContextOverInternalRoute(
  deliveryContext?: DeliveryContext,
  internalContext?: DeliveryContext,
): DeliveryContext | undefined {
  return normalizeDeliveryContext({
    channel: deliveryContext?.channel,
    to: deliveryContext?.to,
    accountId: deliveryContext?.accountId ?? internalContext?.accountId,
    threadId: deliveryContext?.threadId ?? internalContext?.threadId,
  });
}

export type SessionDeliveryProjection = {
  route?: ChannelRouteRef;
  deliveryContext?: DeliveryContext;
  origin?: SessionOrigin;
  channel?: string;
  lastChannel?: string;
  lastTo?: string;
  lastAccountId?: string;
  lastThreadId?: string | number;
};

export function normalizeSessionDeliveryState(params?: {
  route?: ChannelRouteRef;
  context?: DeliveryContext;
  origin?: SessionOrigin;
}): SessionDeliveryState {
  if (!params) {
    return { kind: "none" };
  }

  const normalizedRoute = normalizeDeliveryChannelRoute(params.route);
  const routeContext = deliveryContextFromChannelRoute(normalizedRoute);
  const originContext = normalizeDeliveryContext({
    channel: params.origin?.provider,
    to: params.origin?.to,
    accountId: params.origin?.accountId,
    threadId: params.origin?.threadId,
  });
  const context = normalizeDeliveryContext(params.context);
  const fallbackContext = mergeDeliveryContext(context, originContext);
  const routeIsInternalFallback =
    isInternalRouteContext(routeContext) && hasExternalDeliveryTarget(context);
  const internalContext = routeIsInternalFallback
    ? mergeDeliveryContext(routeContext, originContext)
    : undefined;
  const merged = routeIsInternalFallback
    ? mergeExternalDeliveryContextOverInternalRoute(context, internalContext)
    : mergeDeliveryContext(routeContext, fallbackContext);

  if (!merged) {
    return { kind: "none" };
  }
  if (isInternalRouteContext(merged)) {
    return { kind: "internal" };
  }
  const deliveryRoute = routeIsInternalFallback ? undefined : normalizedRoute;
  const route = deliveryRoute
    ? normalizeChannelRouteRef({
        channel: deliveryRoute.channel ?? merged.channel,
        to: deliveryRoute.target?.to ?? merged.to,
        rawTo: deliveryRoute.target?.rawTo,
        chatType: deliveryRoute.target?.chatType,
        accountId: deliveryRoute.accountId ?? merged.accountId,
        threadId: deliveryRoute.thread?.id ?? merged.threadId,
        threadKind: deliveryRoute.thread?.kind,
        threadSource: deliveryRoute.thread?.source,
      })
    : normalizeChannelRouteTarget(normalizeDeliveryContext(merged));
  if (!route) {
    return { kind: "none" };
  }
  const origin: SessionOrigin = { ...params.origin };
  origin.provider ??= merged.channel;
  origin.to ??= merged.to;
  origin.accountId ??= merged.accountId;
  origin.threadId ??= merged.threadId;
  origin.chatType ??= route.target?.chatType;
  return { kind: "external", route, context: merged, origin };
}

export function projectSessionDeliveryFields(
  delivery?: SessionDeliveryState,
): SessionDeliveryProjection {
  if (delivery?.kind !== "external") {
    return {};
  }
  return {
    route: delivery.route,
    deliveryContext: delivery.context,
    origin: delivery.origin,
    channel: delivery.context.channel ?? delivery.origin.provider,
    lastChannel: delivery.context.channel,
    lastTo: delivery.context.to,
    lastAccountId: delivery.context.accountId,
    lastThreadId: delivery.context.threadId,
  };
}

export function mergeDeliveryContext(
  primary?: DeliveryContext,
  fallback?: DeliveryContext,
): DeliveryContext | undefined {
  const normalizedPrimary = normalizeDeliveryContext(primary);
  const normalizedFallback = normalizeDeliveryContext(fallback);
  if (!normalizedPrimary && !normalizedFallback) {
    return undefined;
  }
  const channelsConflict =
    normalizedPrimary?.channel &&
    normalizedFallback?.channel &&
    normalizedPrimary.channel !== normalizedFallback.channel;
  const accountsConflict =
    normalizedPrimary?.accountId &&
    normalizedFallback?.accountId &&
    normalizedPrimary.accountId !== normalizedFallback.accountId;
  const routesConflict = channelsConflict || accountsConflict;
  return normalizeDeliveryContext({
    channel: accountsConflict
      ? normalizedPrimary?.channel
      : (normalizedPrimary?.channel ?? normalizedFallback?.channel),
    to: routesConflict ? normalizedPrimary?.to : (normalizedPrimary?.to ?? normalizedFallback?.to),
    accountId: routesConflict
      ? normalizedPrimary?.accountId
      : (normalizedPrimary?.accountId ?? normalizedFallback?.accountId),
    threadId: routesConflict
      ? normalizedPrimary?.threadId
      : (normalizedPrimary?.threadId ?? normalizedFallback?.threadId),
  });
}

export function deliveryContextKey(context?: DeliveryContext): string | undefined {
  return channelRouteCompactKey(normalizeDeliveryContext(context));
}
