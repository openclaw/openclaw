import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { MsgContext } from "../../auto-reply/templating.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveConversationLabel } from "../../channels/conversation-label.js";
import { getLoadedChannelPlugin, normalizeChannelId } from "../../channels/plugins/index.js";
import { deriveGoalSessionTitle } from "../../gateway/derive-goal-session-title.js";
import { sanitizeChatDisplayText } from "../../shared/text/chat-display.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isInternalNonDeliveryChannel,
} from "../../utils/message-channel-constants.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";
import { WEBCHAT_PROMPT_REACTIONS_CAPABILITY } from "./client-capabilities.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import { resolveGroupSessionKey } from "./group.js";
import {
  mergeSessionOrigin,
  projectSessionMetaPatch,
  type PreparedSessionMetaPatch,
} from "./metadata-projection.js";
import {
  directThreadTitleRef,
  privateTitleRegistryQuery,
  supportsPrivateThreadTitles,
} from "./thread-title.js";
import type { GroupKeyResolution, SessionEntry, SessionOrigin } from "./types.js";

export function deriveSessionOrigin(
  ctx: MsgContext,
  opts?: { skipSystemEventOrigin?: boolean },
): SessionOrigin | undefined {
  if (opts?.skipSystemEventOrigin && ctx.InternalTurnSource !== undefined) {
    return undefined;
  }
  const providerRaw =
    (typeof ctx.OriginatingChannel === "string" && ctx.OriginatingChannel) ||
    ctx.Surface ||
    ctx.Provider;
  return mergeSessionOrigin(undefined, {
    label: normalizeOptionalString(resolveConversationLabel(ctx)),
    provider: normalizeMessageChannel(providerRaw),
    surface: normalizeOptionalLowercaseString(ctx.Surface),
    chatType: normalizeChatType(ctx.ChatType),
    from: normalizeOptionalString(ctx.From),
    to: normalizeOptionalString(typeof ctx.OriginatingTo === "string" ? ctx.OriginatingTo : ctx.To),
    nativeChannelId: normalizeOptionalString(ctx.NativeChannelId),
    nativeDirectUserId: normalizeOptionalString(ctx.NativeDirectUserId),
    avatar: normalizeOptionalString(ctx.ConversationAvatar),
    accountId: normalizeOptionalString(ctx.AccountId),
    threadId: ctx.MessageThreadId,
  });
}

function xOpeningTitle(ctx: MsgContext): string | undefined {
  if (ctx.InboundEventKind !== "user_request" || !ctx.RawBody) {
    return undefined;
  }
  const body = ctx.RawBody.trim();
  const prefix = /^(?:@[A-Za-z0-9_]{1,15}(?:[,:]\s*|\s+|$))+/u.exec(body)?.[0];
  if (prefix === body) {
    return undefined;
  }
  const recipient = normalizeOptionalLowercaseString(ctx.ChannelContext?.chat?.botUsername);
  const handles = prefix?.toLowerCase().match(/@[a-z0-9_]+/gu);
  return deriveGoalSessionTitle(
    prefix && recipient && handles?.includes(`@${recipient}`) ? body.slice(prefix.length) : body,
  );
}

function prepareGroupSessionPatch(params: {
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
}) {
  const resolution = params.groupResolution ?? resolveGroupSessionKey(params.ctx);
  if (!resolution?.channel) {
    return null;
  }

  const channel = resolution.channel;
  const subject = normalizeOptionalString(params.ctx.GroupSubject);
  const topicName = normalizeOptionalString(params.ctx.TopicName);
  const space = params.ctx.GroupSpace?.trim();
  const explicitChannel = params.ctx.GroupChannel?.trim();
  const subjectLooksChannel = Boolean(subject?.startsWith("#"));
  const normalizedChannel =
    subjectLooksChannel && resolution.chatType !== "channel" ? normalizeChannelId(channel) : null;
  const isChannelProvider = Boolean(
    normalizedChannel &&
    getLoadedChannelPlugin(normalizedChannel)?.capabilities.chatTypes.includes("channel"),
  );
  const nextGroupChannel =
    explicitChannel ??
    (subjectLooksChannel && subject && (resolution.chatType === "channel" || isChannelProvider)
      ? subject
      : undefined);
  const nextSubject = nextGroupChannel ? undefined : subject;
  const title = channel === "x" ? xOpeningTitle(params.ctx) : undefined;

  return {
    resolution,
    nextSubject,
    nextGroupChannel,
    topicName,
    space,
    ...(title && { openingTitle: sanitizeChatDisplayText(title) }),
  };
}

export function deriveSessionMetaPatch(params: {
  ctx: MsgContext;
  sessionKey: string;
  existing?: SessionEntry;
  groupResolution?: GroupKeyResolution | null;
  skipSystemEventOrigin?: boolean;
  keepDeliveryRoute?: boolean;
}): Partial<SessionEntry> | null {
  return projectSessionMetaPatch({
    ...params,
    prepared: prepareSessionMetaPatch(params),
  });
}

export function prepareSessionMetaPatch(params: {
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
  skipSystemEventOrigin?: boolean;
  keepDeliveryRoute?: boolean;
  matchExistingThread?: boolean;
}): PreparedSessionMetaPatch {
  const sourceChannel = normalizeMessageChannel(
    params.ctx.Provider ?? params.ctx.Surface ?? params.ctx.OriginatingChannel,
  );
  const clientChannel = normalizeMessageChannel(
    params.ctx.OriginatingChannel ?? params.ctx.Surface ?? params.ctx.Provider,
  );
  const caps = params.ctx.GatewayClientCaps;
  const { ctx } = params;
  const confirmedForumEdit =
    params.keepDeliveryRoute &&
    sourceChannel === "telegram" &&
    ctx.ChatType === "group" &&
    ctx.MessageThreadId != null &&
    ctx.TopicName;
  const expectedForum =
    confirmedForumEdit && ctx.ConversationRouteThreadOwnerId !== undefined
      ? buildConversationIdentity({
          channel: sourceChannel,
          kind: "group",
          accountId: ctx.AccountId,
          peerId: ctx.From,
          deliveryTarget: ctx.From,
          threadId: ctx.MessageThreadId,
          metadata: { threadOwnerId: ctx.ConversationRouteThreadOwnerId },
        })
      : undefined;
  const titleAddress = {
    channel: sourceChannel,
    accountId: ctx.AccountId,
    peerId: ctx.NativeDirectUserId ?? ctx.OriginatingTo ?? ctx.To,
    threadId: ctx.MessageThreadId,
  };
  const privateTitle =
    params.ctx.ChatType === "direct" &&
    params.ctx.MessageThreadId != null &&
    supportsPrivateThreadTitles(sourceChannel)
      ? {
          name: normalizeOptionalString(params.ctx.ThreadLabel),
          source: params.ctx.ThreadLabelSource,
          route: directThreadTitleRef({
            ...titleAddress,
            threadOwnerId: params.ctx.ConversationRouteThreadOwnerId,
          }),
          matchExisting: params.matchExistingThread || params.keepDeliveryRoute,
          registryQuery:
            (params.matchExistingThread || params.keepDeliveryRoute) &&
            ctx.ThreadLabelSource === "explicit"
              ? privateTitleRegistryQuery(titleAddress)
              : undefined,
        }
      : undefined;
  return {
    clientCapabilities:
      caps !== undefined &&
      params.ctx.InternalTurnSource === undefined &&
      (params.ctx.InputProvenance === undefined ||
        params.ctx.InputProvenance.kind === "external_user") &&
      clientChannel !== undefined &&
      !isInternalNonDeliveryChannel(clientChannel)
        ? [
            ...new Set([
              ...caps.filter((cap) => cap !== WEBCHAT_PROMPT_REACTIONS_CAPABILITY),
              ...(sourceChannel === INTERNAL_MESSAGE_CHANNEL
                ? [WEBCHAT_PROMPT_REACTIONS_CAPABILITY]
                : []),
            ]),
          ].toSorted()
        : undefined,
    group: confirmedForumEdit && !expectedForum ? null : prepareGroupSessionPatch(params),
    expectedForumRef: expectedForum?.conversationRef,
    privateThreadTitle: privateTitle,
    clearAvatar: params.ctx.ConversationAvatar === "",
    origin: params.keepDeliveryRoute
      ? undefined
      : deriveSessionOrigin(
          privateTitle?.name ? { ...params.ctx, ThreadLabel: undefined } : params.ctx,
          { skipSystemEventOrigin: params.skipSystemEventOrigin },
        ),
    internalTurn:
      params.ctx.InternalTurnSource !== undefined ||
      sourceChannel === INTERNAL_MESSAGE_CHANNEL ||
      (sourceChannel != null && isInternalNonDeliveryChannel(sourceChannel)),
  };
}
