import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  stripOutboundTargetKindPrefix,
  stripTargetProviderPrefix,
} from "../../infra/outbound/channel-target-prefix.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
  sessionDeliveryRoute,
} from "../../utils/delivery-context.read.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import type { FinalizedMsgContext } from "../templating.js";

type EffectiveReplyRouteEntry = Pick<SessionEntry, "delivery" | "chatType">;

export type EffectiveReplyRoute = {
  channel?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
  chatType?: ChatType;
  inheritedExternalRoute?: boolean;
};

export function normalizeEffectiveReplyTarget(
  raw: string | undefined,
  channel: string | null | undefined,
  threadId?: string | number,
): string | undefined {
  let target = normalizeOptionalString(raw);
  if (target && channel && threadId != null) {
    target =
      getLoadedChannelPluginForRead(channel)?.threading?.resolveCurrentChannelId?.({
        to: target,
        threadId,
      }) ?? target;
  }
  return target
    ? normalizeOptionalString(
        stripOutboundTargetKindPrefix(stripTargetProviderPrefix(target, channel ?? "")),
      )
    : undefined;
}

function isSessionsSendInterSessionHandoff(inputProvenance: InputProvenance | undefined): boolean {
  return (
    inputProvenance?.kind === "inter_session" &&
    inputProvenance.sourceTool?.toLowerCase() === "sessions_send"
  );
}

function resolveTrustedInheritedThreadId(
  entry: EffectiveReplyRouteEntry | undefined,
): string | number | undefined {
  const deliveryThreadId = deliveryContextFromSession(entry)?.threadId;
  if (deliveryThreadId == null) {
    return undefined;
  }
  const routeThread = sessionDeliveryRoute(entry)?.thread;
  if (
    routeThread?.id != null &&
    (routeThread.source === "explicit" ||
      routeThread.source === "target" ||
      routeThread.source === "turn") &&
    stringifyRouteThreadId(routeThread.id) === stringifyRouteThreadId(deliveryThreadId)
  ) {
    return deliveryThreadId;
  }
  return undefined;
}

export function resolveEffectiveReplyRoute(params: {
  ctx: Pick<
    FinalizedMsgContext,
    | "Provider"
    | "Surface"
    | "OriginatingChannel"
    | "OriginatingTo"
    | "MessageThreadId"
    | "AccountId"
    | "InputProvenance"
    | "InternalTurnSource"
    | "ChatType"
  >;
  entry?: EffectiveReplyRouteEntry;
}): EffectiveReplyRoute {
  const currentSurface =
    normalizeMessageChannel(params.ctx.Provider) ??
    normalizeMessageChannel(params.ctx.Surface) ??
    normalizeMessageChannel(params.ctx.OriginatingChannel);
  const persistedDeliveryContext = deliveryContextFromSession(params.entry);
  const persistedRoute = sessionDeliveryRoute(params.entry);
  const persistedOrigin = sessionDeliveryOrigin(params.entry);
  const persistedDeliveryChannel = normalizeMessageChannel(persistedDeliveryContext?.channel);
  const liveChatType = normalizeChatType(params.ctx.ChatType);
  const persistedChatType =
    persistedRoute?.target?.chatType ??
    params.entry?.chatType ??
    normalizeChatType(persistedOrigin?.chatType);
  if (
    isSessionsSendInterSessionHandoff(params.ctx.InputProvenance) &&
    currentSurface === INTERNAL_MESSAGE_CHANNEL &&
    persistedDeliveryChannel &&
    persistedDeliveryChannel !== INTERNAL_MESSAGE_CHANNEL &&
    persistedDeliveryContext?.to
  ) {
    const inheritedThreadId = resolveTrustedInheritedThreadId(params.entry);
    return {
      channel: persistedDeliveryChannel,
      to: persistedDeliveryContext.to,
      accountId: persistedDeliveryContext.accountId,
      ...(inheritedThreadId !== undefined ? { threadId: inheritedThreadId } : {}),
      ...(persistedChatType ? { chatType: persistedChatType } : {}),
      inheritedExternalRoute: true,
    };
  }
  const liveChannel = params.ctx.OriginatingChannel;
  const canInheritPersistedTuple =
    params.ctx.InternalTurnSource !== undefined &&
    (!liveChannel || normalizeMessageChannel(liveChannel) === persistedDeliveryChannel);
  const chatType = liveChatType ?? (canInheritPersistedTuple ? persistedChatType : undefined);
  return {
    channel:
      params.ctx.InternalTurnSource === undefined
        ? liveChannel
        : (liveChannel ?? persistedDeliveryContext?.channel),
    to:
      params.ctx.OriginatingTo ??
      (canInheritPersistedTuple ? persistedDeliveryContext?.to : undefined),
    accountId:
      params.ctx.AccountId ??
      (canInheritPersistedTuple ? persistedDeliveryContext?.accountId : undefined),
    ...(params.ctx.MessageThreadId !== undefined ? { threadId: params.ctx.MessageThreadId } : {}),
    ...(chatType ? { chatType } : {}),
  };
}

export function resolveReplyRecoveryRoute(
  ctx: Pick<FinalizedMsgContext, "ExplicitDeliverRoute"> & { ReplyDeliveryTo?: string },
  route: EffectiveReplyRoute,
): DeliveryContext {
  return ctx.ExplicitDeliverRoute === false && !route.inheritedExternalRoute
    ? { channel: INTERNAL_MESSAGE_CHANNEL }
    : {
        channel: route.channel,
        to: ctx.ReplyDeliveryTo ?? route.to,
        accountId: route.accountId,
        threadId: route.threadId,
      };
}
