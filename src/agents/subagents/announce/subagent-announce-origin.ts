import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveInboundConversationResolution } from "../../../channels/conversation-resolution.js";
import { getLoadedChannelPluginForRead } from "../../../channels/plugins/registry-loaded.js";
import type { ChannelId } from "../../../channels/plugins/types.public.js";
import { deliveryContextFromConversation } from "../../../channels/route-projection.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveBoundDeliveryDestination } from "../../../infra/outbound/bound-delivery-router.js";
import {
  stripOutboundTargetKindPrefix,
  stripTargetProviderPrefix,
} from "../../../infra/outbound/channel-target-prefix.js";
import { resolveConversationIdFromTargets } from "../../../infra/outbound/conversation-id.js";
import type { ConversationRef } from "../../../infra/outbound/session-binding-service.js";
import type { SessionDeliveryRoute } from "../../../infra/session-delivery-queue.records.js";
import { stringifyRouteThreadId } from "../../../plugin-sdk/channel-route.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import { classifySessionKeyShape, normalizeAccountId } from "../../../routing/session-key.js";
import { deriveSessionChatTypeFromKey } from "../../../sessions/session-chat-type-shared.js";
import { deliveryContextFromSession } from "../../../utils/delivery-context.read.js";
import {
  mergeDeliveryContext,
  normalizeDeliveryContext,
} from "../../../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
  isGatewayMessageChannel,
  isInternalMessageChannel,
  normalizeMessageChannel,
} from "../../../utils/message-channel.js";
import type { SpawnSubagentMode } from "../spawn/subagent-spawn.types.js";

export type { DeliveryContext } from "../../../utils/delivery-context.types.js";

function normalizeAnnounceRouteTarget(
  context?: DeliveryContext,
  fallbackChannel?: string,
): { id: string; threadId?: string } | undefined {
  const rawTo = context?.to;
  if (!rawTo) {
    return undefined;
  }
  const channel = context.channel ?? fallbackChannel;
  const messaging = channel
    ? getLoadedChannelPluginForRead(channel as ChannelId)?.messaging
    : undefined;
  const stripPrefixes = (value: string) =>
    stripOutboundTargetKindPrefix(stripTargetProviderPrefix(value, channel ?? ""), [
      "group",
      "channel",
    ]);
  const target = stripPrefixes(rawTo);
  const normalized = messaging?.normalizeTarget?.(target) ?? target;
  const rawId = stripPrefixes(normalized);
  if (!rawId) {
    return undefined;
  }
  const conversation = messaging?.resolveSessionConversation?.({
    kind: inferDeliveryTargetChatType({ channel, to: rawTo }) === "group" ? "group" : "channel",
    rawId,
  });
  const id = normalizeOptionalString(conversation?.id);
  return {
    id: id ?? (messaging?.targetIdComparison === "lowercase" ? rawId.toLowerCase() : rawId),
    threadId: id ? normalizeOptionalString(conversation?.threadId) : undefined,
  };
}

function shouldStripThreadFromAnnounceFallback(
  normalizedRequester?: DeliveryContext,
  normalizedEntry?: DeliveryContext,
): boolean {
  if (
    !normalizedRequester?.to ||
    normalizedRequester.threadId != null ||
    normalizedEntry?.threadId == null
  ) {
    return false;
  }
  const requesterTarget = normalizeAnnounceRouteTarget(
    normalizedRequester,
    normalizedEntry.channel,
  );
  const entryTarget = normalizeAnnounceRouteTarget(normalizedEntry, normalizedRequester.channel);
  if (requesterTarget && entryTarget) {
    return (
      requesterTarget.id !== entryTarget.id ||
      (requesterTarget.threadId !== undefined &&
        requesterTarget.threadId !== stringifyRouteThreadId(normalizedEntry.threadId))
    );
  }
  return false;
}

function mergeAnnounceDeliveryContext(
  primary?: DeliveryContext,
  fallback?: DeliveryContext,
): DeliveryContext | undefined {
  const normalizedPrimary = normalizeDeliveryContext(primary);
  const normalizedFallback = normalizeDeliveryContext(fallback);
  if (
    normalizedFallback &&
    shouldStripThreadFromAnnounceFallback(normalizedPrimary, normalizedFallback)
  ) {
    const { threadId: _ignore, ...rest } = normalizedFallback;
    return mergeDeliveryContext(normalizedPrimary, rest);
  }
  return mergeDeliveryContext(normalizedPrimary, normalizedFallback);
}

export function resolveAnnounceOrigin(
  entry?: Pick<SessionEntry, "delivery">,
  requesterOrigin?: DeliveryContext,
): DeliveryContext | undefined {
  const normalizedRequester = normalizeDeliveryContext(requesterOrigin);
  const normalizedEntry = deliveryContextFromSession(entry);
  return mergeAnnounceDeliveryContext(normalizedRequester, normalizedEntry);
}

function resolveBoundConversationOrigin(params: {
  bindingConversation: ConversationRef & { parentConversationId?: string };
  requesterConversation?: ConversationRef;
  requesterOrigin?: DeliveryContext;
}) {
  const conversation = params.bindingConversation;
  const conversationId = conversation.conversationId?.trim() ?? "";
  const parentConversationId = conversation.parentConversationId?.trim() ?? "";
  const requesterConversationId = params.requesterConversation?.conversationId.trim() ?? "";
  const requesterTo = params.requesterOrigin?.to?.trim();
  const boundTarget = deliveryContextFromConversation(conversation);
  const inferredThreadId =
    boundTarget?.threadId ??
    (parentConversationId && parentConversationId !== conversationId ? conversationId : undefined);
  return mergeAnnounceDeliveryContext(
    {
      channel: conversation.channel,
      accountId: conversation.accountId,
      to:
        requesterTo && conversationId && conversationId === requesterConversationId
          ? requesterTo
          : boundTarget?.to,
      threadId: inferredThreadId,
    },
    params.requesterOrigin,
  );
}

function resolveAnnounceConversation(
  requesterOrigin?: DeliveryContext,
): ConversationRef | undefined {
  const channel = requesterOrigin?.channel;
  const to = requesterOrigin?.to;
  const accountId = normalizeAccountId(requesterOrigin?.accountId);
  const conversationId =
    stringifyRouteThreadId(requesterOrigin?.threadId) ||
    resolveConversationIdFromTargets([to]) ||
    "";
  return channel && conversationId ? { channel, accountId, conversationId } : undefined;
}

export async function resolveBoundCompletionOrigin(
  targetSessionKeys: readonly string[],
  requesterOrigin?: DeliveryContext,
  options?: { requireExactMatch: true; cfg: OpenClawConfig },
) {
  const requesterConversation = options?.requireExactMatch
    ? resolveInboundConversationResolution({ cfg: options.cfg, ...requesterOrigin })
    : resolveAnnounceConversation(requesterOrigin);
  if (!requesterConversation) {
    return undefined;
  }
  for (const targetSessionKey of targetSessionKeys) {
    const binding = await resolveBoundDeliveryDestination({
      targetSessionKey,
      requester: requesterConversation,
    });
    if (
      binding &&
      (!options?.requireExactMatch ||
        binding.conversation.conversationId === requesterConversation.conversationId)
    ) {
      return resolveBoundConversationOrigin({
        bindingConversation: binding.conversation,
        requesterConversation,
        requesterOrigin,
      });
    }
  }
  return undefined;
}

export async function resolveSubagentCompletionOrigin(params: {
  childSessionKey: string;
  requesterSessionKey: string;
  requesterOrigin?: DeliveryContext;
  childRunId?: string;
  spawnMode?: SpawnSubagentMode;
  expectsCompletionMessage: boolean;
}): Promise<DeliveryContext | undefined> {
  const requesterOrigin = normalizeDeliveryContext(params.requesterOrigin);
  const boundOrigin = await resolveBoundCompletionOrigin(
    [params.requesterSessionKey, params.childSessionKey],
    requesterOrigin,
  );
  if (boundOrigin) {
    return boundOrigin;
  }
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("subagent_delivery_target")) {
    return requesterOrigin;
  }
  try {
    const result = await hookRunner.runSubagentDeliveryTarget(
      {
        childSessionKey: params.childSessionKey,
        requesterSessionKey: params.requesterSessionKey,
        requesterOrigin,
        childRunId: params.childRunId,
        spawnMode: params.spawnMode,
        expectsCompletionMessage: params.expectsCompletionMessage,
      },
      {
        runId: params.childRunId,
        childSessionKey: params.childSessionKey,
        requesterSessionKey: params.requesterSessionKey,
      },
    );
    const hookOrigin = normalizeDeliveryContext(result?.origin);
    return !hookOrigin || (hookOrigin.channel && isInternalMessageChannel(hookOrigin.channel))
      ? requesterOrigin
      : mergeAnnounceDeliveryContext(hookOrigin, requesterOrigin);
  } catch {
    return requesterOrigin;
  }
}

function stripNonDeliverableChannel(context?: DeliveryContext): DeliveryContext | undefined {
  const normalized = normalizeDeliveryContext(context);
  if (!normalized?.channel || isDeliverableMessageChannel(normalized.channel)) {
    return normalized;
  }
  const { channel: _channel, ...rest } = normalized;
  return normalizeDeliveryContext(rest);
}

/**
 * A session key is an internal address (WebChat's own `to`), never an external chat target. A
 * stored route can carry one next to an external channel; trusting it makes the channel reject
 * the completion.
 */
function dropSessionKeyTarget(context?: DeliveryContext): DeliveryContext | undefined {
  const normalized = normalizeDeliveryContext(context);
  if (
    !normalized?.to ||
    !normalized.channel ||
    !isDeliverableMessageChannel(normalized.channel) ||
    classifySessionKeyShape(normalized.to) !== "agent"
  ) {
    return normalized;
  }
  const { to: _to, threadId: _threadId, ...rest } = normalized;
  return normalizeDeliveryContext(rest);
}

/** Resolve normalized session and external completion origins once for every delivery path. */
export function resolveCompletionDeliveryOrigins(params: {
  expectsCompletionMessage: boolean;
  completionDirectOrigin?: DeliveryContext;
  directOrigin?: DeliveryContext;
  requesterSessionOrigin?: DeliveryContext;
}) {
  const directOrigin = dropSessionKeyTarget(params.directOrigin);
  const requesterSessionOrigin = dropSessionKeyTarget(params.requesterSessionOrigin);
  const completionFallbackOrigin = mergeAnnounceDeliveryContext(
    directOrigin,
    requesterSessionOrigin,
  );
  return {
    directOrigin,
    requesterSessionOrigin,
    effectiveDirectOrigin: params.expectsCompletionMessage
      ? mergeAnnounceDeliveryContext(
          stripNonDeliverableChannel(dropSessionKeyTarget(params.completionDirectOrigin)),
          completionFallbackOrigin,
        )
      : directOrigin,
  };
}

export function inferDeliveryTargetChatType(target: {
  channel?: string;
  to?: string;
}): "direct" | "group" | "channel" | undefined {
  const normalizedTo = normalizeOptionalLowercaseString(target.to);
  if (!normalizedTo) {
    return undefined;
  }
  if (
    normalizedTo.startsWith("dm:") ||
    normalizedTo.startsWith("direct:") ||
    normalizedTo.startsWith("user:") ||
    normalizedTo.includes(":dm:") ||
    normalizedTo.includes(":direct:")
  ) {
    return "direct";
  }
  if (normalizedTo.startsWith("channel:") || normalizedTo.startsWith("thread:")) {
    return "channel";
  }
  if (normalizedTo.startsWith("group:")) {
    return "group";
  }
  const channel = normalizeMessageChannel(target.channel);
  return channel
    ? getLoadedChannelPluginForRead(channel as ChannelId)?.messaging?.inferTargetChatType?.({
        to: target.to ?? "",
      })
    : undefined;
}

export function resolveGeneratedMediaSessionDeliveryRoute(params: {
  sessionKey: string;
  completionDirectOrigin?: DeliveryContext;
  directOrigin?: DeliveryContext;
  requesterSessionOrigin?: DeliveryContext;
}): { route: SessionDeliveryRoute; deliveryContext?: DeliveryContext } {
  const { effectiveDirectOrigin: deliveryContext } = resolveCompletionDeliveryOrigins({
    ...params,
    expectsCompletionMessage: true,
  });
  const channel = deliveryContext?.channel;
  const to = deliveryContext?.to;
  const inferredRouteChatType = inferDeliveryTargetChatType({ channel, to });
  const derivedChatType = deriveSessionChatTypeFromKey(params.sessionKey);
  const chatType =
    inferredRouteChatType ?? (derivedChatType === "unknown" ? "direct" : derivedChatType);
  if (channel && isGatewayMessageChannel(channel) && to) {
    return {
      route: {
        channel,
        to,
        ...(deliveryContext.accountId ? { accountId: deliveryContext.accountId } : {}),
        ...(deliveryContext.threadId != null
          ? { threadId: stringifyRouteThreadId(deliveryContext.threadId) }
          : {}),
        chatType,
      },
      deliveryContext,
    };
  }
  return {
    route: { channel: INTERNAL_MESSAGE_CHANNEL, to: params.sessionKey, chatType },
    deliveryContext,
  };
}
