import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType } from "../../channels/chat-type.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import type { GroupKeyResolution, SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  channelRouteTargetsMatchExact,
  channelRouteTargetsShareConversation,
} from "../../plugin-sdk/channel-route.js";
import {
  deliveryContextFromSession,
  sessionDeliveryChannel,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import type { TemplateContext } from "../templating.js";
import {
  normalizeEffectiveReplyTarget,
  resolveEffectiveReplyRoute,
} from "./effective-reply-route.js";
import { extractExplicitGroupId } from "./group-id.js";

type ReplyConversationFields = Pick<
  TemplateContext,
  | "Provider"
  | "Surface"
  | "ChatType"
  | "OriginatingChannel"
  | "OriginatingTo"
  | "AccountId"
  | "MessageThreadId"
  | "GroupSubject"
  | "GroupChannel"
  | "GroupSpace"
>;

export type PreparedReplyConversation = {
  fields: ReplyConversationFields;
  group: {
    channel?: string;
    groupId?: string;
    groupParentId?: string;
    groupChannel?: string;
    groupSpace?: string;
    policyChannel?: string;
    accountId?: string;
  };
  activation?: SessionEntry["groupActivation"];
};

function normalizePromptRouteChannel(raw?: string | null): string | undefined {
  const normalized = normalizeOptionalString(raw);
  return normalized && normalized !== "none" ? normalized : undefined;
}

function isStoredConversationRoute(params: {
  channel?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
  entry?: SessionEntry;
  match?: typeof channelRouteTargetsShareConversation;
}): boolean {
  const { match = channelRouteTargetsMatchExact } = params;
  const channel = normalizeMessageChannel(params.channel);
  const to = normalizeEffectiveReplyTarget(params.to, channel, params.threadId);
  const persisted = deliveryContextFromSession(params.entry);
  const persistedChannel = normalizeMessageChannel(persisted?.channel);
  return Boolean(
    channel &&
    to &&
    match({
      left: { channel, to, accountId: params.accountId, threadId: params.threadId },
      right: {
        channel: persistedChannel,
        to: normalizeEffectiveReplyTarget(persisted?.to, persistedChannel, persisted?.threadId),
        accountId: persisted?.accountId,
        threadId: persisted?.threadId,
      },
    }),
  );
}

export function prepareReplyConversation(params: {
  ctx: ReplyConversationFields &
    Pick<
      TemplateContext,
      "From" | "InternalTurnSource" | "InputProvenance" | "GroupPolicyChannel" | "ThreadParentId"
    >;
  sessionEntry?: SessionEntry;
  groupResolution?: GroupKeyResolution;
}): PreparedReplyConversation {
  const { ctx, sessionEntry, groupResolution } = params;
  const isSystemEvent = ctx.InternalTurnSource !== undefined;
  const route = isSystemEvent
    ? resolveEffectiveReplyRoute({ ctx, entry: sessionEntry })
    : undefined;
  const persisted = deliveryContextFromSession(sessionEntry);
  const hasCurrentRoute = Boolean(groupResolution || ctx.OriginatingChannel || ctx.OriginatingTo);
  const ownsConversation =
    !isSystemEvent ||
    !hasCurrentRoute ||
    isStoredConversationRoute({
      channel: groupResolution?.channel ?? ctx.OriginatingChannel,
      to: groupResolution?.id ?? ctx.OriginatingTo,
      accountId: ctx.AccountId,
      threadId: ctx.MessageThreadId,
      entry: sessionEntry,
    });
  const conversationEntry = ownsConversation ? sessionEntry : undefined;
  const inherited = isSystemEvent ? conversationEntry : undefined;
  const origin = sessionDeliveryOrigin(inherited);
  const chatType =
    normalizeChatType(ctx.ChatType) ??
    groupResolution?.chatType ??
    normalizeChatType(inherited?.chatType) ??
    normalizeChatType(origin?.chatType);
  const isSharedChat = chatType === "group" || chatType === "channel";
  const fields: ReplyConversationFields = {
    Provider: ctx.Provider,
    Surface: ctx.Surface,
    ChatType: ctx.ChatType,
    OriginatingChannel: ctx.OriginatingChannel,
    OriginatingTo: ctx.OriginatingTo,
    AccountId: ctx.AccountId,
    MessageThreadId: ctx.MessageThreadId,
    GroupSubject: ctx.GroupSubject,
    GroupChannel: ctx.GroupChannel,
    GroupSpace: ctx.GroupSpace,
  };
  if (isSystemEvent) {
    const persistedProvider = normalizePromptRouteChannel(sessionDeliveryChannel(inherited));
    const originatingChannel = normalizePromptRouteChannel(ctx.OriginatingChannel);
    fields.Provider =
      normalizePromptRouteChannel(ctx.Provider) ?? originatingChannel ?? persistedProvider;
    fields.Surface =
      normalizePromptRouteChannel(ctx.Surface) ??
      originatingChannel ??
      normalizePromptRouteChannel(origin?.surface) ??
      persistedProvider;
    fields.ChatType = chatType;
    fields.OriginatingChannel ??= inherited ? (route?.channel ?? persisted?.channel) : undefined;
    fields.OriginatingTo ??= inherited ? (route?.to ?? persisted?.to) : undefined;
    fields.AccountId ??= inherited ? (route?.accountId ?? persisted?.accountId) : undefined;
    fields.MessageThreadId ??= inherited ? (persisted?.threadId ?? origin?.threadId) : undefined;
    fields.GroupSubject =
      normalizeOptionalString(ctx.GroupSubject) ??
      (isSharedChat ? normalizeOptionalString(inherited?.subject) : undefined);
    fields.GroupChannel =
      normalizeOptionalString(ctx.GroupChannel) ??
      (isSharedChat ? normalizeOptionalString(inherited?.groupChannel) : undefined);
    fields.GroupSpace =
      normalizeOptionalString(ctx.GroupSpace) ??
      (isSharedChat ? normalizeOptionalString(inherited?.space) : undefined);
  }
  const channel =
    groupResolution?.channel ??
    (isSystemEvent ? fields.OriginatingChannel : undefined) ??
    fields.Provider;
  const rawGroupId = normalizeOptionalString(ctx.From);
  const ownsSavedName =
    inherited ??
    (isStoredConversationRoute({
      channel: ctx.OriginatingChannel,
      to: ctx.OriginatingTo,
      accountId: ctx.AccountId,
      threadId: ctx.MessageThreadId,
      entry: sessionEntry,
    })
      ? sessionEntry
      : undefined);
  const savedParentId =
    origin?.threadId != null && String(origin.threadId) === String(persisted?.threadId)
      ? origin.threadParentId
      : undefined;
  return {
    fields,
    group: {
      channel,
      groupId: isSystemEvent
        ? normalizeEffectiveReplyTarget(
            inherited?.groupId ?? groupResolution?.id ?? fields.OriginatingTo,
            normalizeMessageChannel(channel),
            fields.MessageThreadId,
          )
        : (groupResolution?.id ?? extractExplicitGroupId(rawGroupId) ?? rawGroupId),
      groupParentId: normalizeOptionalString(ctx.ThreadParentId) ?? savedParentId,
      groupChannel:
        normalizeOptionalString(fields.GroupChannel) ??
        normalizeOptionalString(fields.GroupSubject),
      groupSpace: normalizeOptionalString(fields.GroupSpace),
      policyChannel:
        normalizeOptionalString(ctx.GroupPolicyChannel) ??
        sessionDeliveryOrigin(ownsSavedName)?.policyChannel,
      accountId: fields.AccountId,
    },
    activation: conversationEntry?.groupActivation,
  };
}

/** Leaves the thread ID out: the normalized address holds Telegram topics and Discord threads; Slack threads share a rule. */
export function selectSystemPromptConversation(
  conversation: PreparedReplyConversation,
  recorded: PreparedReplyConversation,
  entry?: SessionEntry,
): PreparedReplyConversation {
  const { OriginatingChannel: channel, OriginatingTo: to, ...fields } = conversation.fields;
  return !to ||
    !isDeliverableMessageChannel(normalizeMessageChannel(channel) ?? "") ||
    isStoredConversationRoute({
      channel,
      to,
      accountId: fields.AccountId,
      threadId: fields.MessageThreadId,
      entry,
      match: ({ left, right }) =>
        channelRouteTargetsShareConversation({ left: { ...left, threadId: undefined }, right }),
    })
    ? {
        ...recorded,
        group: {
          ...recorded.group,
          accountId: recorded.group.accountId ?? conversation.group.accountId,
        },
      }
    : conversation;
}

export function resolveConversationSystemPrompt(params: {
  cfg: OpenClawConfig;
  conversation: PreparedReplyConversation;
  recorded: boolean;
  messagePrompt?: string;
}): string | undefined {
  const { fields, group } = params.conversation;
  const channel = normalizeMessageChannel(group.channel);
  const plugin = channel ? getLoadedChannelPluginForRead(channel) : undefined;
  const groups = plugin?.groups;
  if (!groups?.resolveSystemPrompt) {
    return normalizeOptionalString(params.messagePrompt);
  }
  const chatType =
    normalizeChatType(fields.ChatType) ??
    (params.recorded && fields.OriginatingTo
      ? plugin?.messaging?.inferTargetChatType?.({ to: fields.OriginatingTo })
      : undefined);
  return chatType
    ? normalizeOptionalString(
        groups.resolveSystemPrompt({
          cfg: params.cfg,
          chatType,
          recorded: params.recorded,
          accountId: group.accountId,
          groupId: normalizeEffectiveReplyTarget(
            chatType === "direct" ? (fields.OriginatingTo ?? group.groupId) : group.groupId,
            channel,
            fields.MessageThreadId,
          ),
          groupParentId: group.groupParentId,
          groupChannel: group.policyChannel ?? group.groupChannel,
          groupSpace: group.groupSpace,
        }),
      )
    : undefined;
}
