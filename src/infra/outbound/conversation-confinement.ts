import {
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
} from "@openclaw/normalization-core/string-coerce";
import { readToolStringParam } from "../../agents/tools/common.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import { stripLeadingInboundMetadata } from "../../auto-reply/reply/strip-inbound-meta.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import { resolveSessionConversation } from "../../channels/plugins/session-conversation.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { InternalChannelThreadingToolContext } from "../../channels/threading-tool-context-internal.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageToolsConfig } from "../../config/types.tools.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { stripUnsupportedCitationControlMarkers } from "../../shared/text/citation-control-markers.js";
import { parseInlineDirectives } from "../../utils/directive-tags.js";
import { stripTargetProviderPrefix } from "./channel-target-prefix.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { resolveActionDeliveryTargetAlias } from "./message-action-spec.js";
import {
  matchesCurrentTarget,
  normalizeTarget,
  resolveAndApplyOutboundThreadId,
} from "./message-action-threading.js";

type ConfinedAction = {
  channel: ChannelId;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  toolContext?: InternalChannelThreadingToolContext;
  cfg: OpenClawConfig;
};

const REPLY_ID_KEYS = ["replyTo", "reply_to", "replyToMessageId", "reply_to_message_id"];
const MESSAGE_ID_KEYS = ["messageId", "message_id"];
// Mattermost reactions, Teams unpins and votes also name their message by these.
const CHANGED_MESSAGE_ID_KEYS = [
  ...MESSAGE_ID_KEYS,
  ...REPLY_ID_KEYS,
  "pollId",
  "poll_id",
  "postId",
  "pinnedMessageId",
];
// These change an existing message named by id, which providers find anywhere in the chat.
const MESSAGE_CHANGE_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "edit",
  "delete",
  "pin",
  "unpin",
  "react",
  "unsend",
  "poll-vote",
]);
// Delivery sends these into the conversation their thread selects.
const THREAD_DELIVERY_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "send",
  "upload-file",
  "poll",
  "thread-reply",
]);

export function resolveConfinementReason(
  action: ChannelMessageActionName,
  crossContext: MessageToolsConfig["crossContext"],
  toolContext: InternalChannelThreadingToolContext | undefined,
): string | undefined {
  const confinedTypes = crossContext?.confineChatTypes;
  if (!confinedTypes?.length) {
    return undefined;
  }
  // Reactions and unsends reach other chats too; the `allow*` settings do not cover them.
  if (
    !MESSAGE_CHANGE_ACTIONS.has(action) &&
    !resolveChannelMessageActionFacts(action)?.crossContext
  ) {
    return undefined;
  }
  const sourceType = toolContext?.currentChatType;
  const routing = sourceType === undefined ? toolContext?.inferredRoutingChatType : undefined;
  const chatType = sourceType ?? routing?.chatType;
  if (chatType !== undefined && confinedTypes.includes(chatType)) {
    return `tools.message.crossContext.confineChatTypes keeps ${chatType} turns in their current conversation.`;
  }
  // That reading can miss a DM addressed by its conversation id (Slack `D...`, a Matrix DM room),
  // so an unconfirmed one is confined under any listed type.
  return routing && !routing.confirmed
    ? `tools.message.crossContext.confineChatTypes confines this call because the kind of the conversation its headers bind could not be confirmed (its target reads as ${chatType ?? "unknown"}).`
    : undefined;
}

function readIds(args: Record<string, unknown>, keys: readonly string[]): string[] {
  return keys.flatMap((key) => normalizeOptionalStringifiedId(args[key]) ?? []);
}

function resolveBaseConversation(channel: ChannelId, target: string): string {
  const rawId = stripTargetProviderPrefix(target, channel);
  return resolveSessionConversation({ channel, kind: "group", rawId })?.baseConversationId ?? rawId;
}

function resolveTargetThreadId(channel: ChannelId, target: string | undefined) {
  const rawId = target?.trim();
  return rawId
    ? resolveSessionConversation({ channel, kind: "group", rawId })?.threadId
    : undefined;
}

/** Asked without a turn, the channel names only the thread a target carries, as Teams' can. */
function resolveCarriedThreadId(params: ConfinedAction, target: string | undefined) {
  return target
    ? getChannelPlugin(params.channel)?.threading?.resolveAutoThreadId?.({
        cfg: params.cfg,
        accountId: readToolStringParam(params.args, "accountId"),
        to: target,
      })
    : undefined;
}

function resolveSource(
  channel: ChannelId,
  toolContext: ChannelThreadingToolContext | undefined,
  carriedThreadId?: string,
) {
  const message = normalizeOptionalStringifiedId(toolContext?.currentMessageId);
  const thread =
    normalizeOptionalString(toolContext?.currentThreadTs) ??
    carriedThreadId ??
    resolveTargetThreadId(channel, toolContext?.currentChannelId) ??
    resolveTargetThreadId(channel, toolContext?.currentMessagingTarget);
  // A thread that is the turn's own message is one a top-level turn would open, unless the channel
  // says posting at the top level would leave it (a Slack Agent View root).
  const inside = thread !== message || toolContext?.sameChannelThreadRequired === true;
  return { message, thread: inside ? thread : undefined };
}

function readReplyAnchors(action: ChannelMessageActionName, args: Record<string, unknown>) {
  return readIds(
    args,
    action === "thread-reply" || action === "reply"
      ? [...MESSAGE_ID_KEYS, ...REPLY_ID_KEYS]
      : REPLY_ID_KEYS,
  );
}

/** A channel that neither folds threads into its targets nor addresses them by message. */
function keepsThreadsApart(channel: ChannelId): boolean {
  const threading = getChannelPlugin(channel)?.threading;
  return !threading?.resolveCurrentChannelId && threading?.threadAddressing !== "message";
}

/**
 * A channel that places replies itself but reports no inherited thread. Feishu then posts in the
 * group when the message a reply names was withdrawn.
 */
function replyCanLeaveThread(
  channel: ChannelId,
  toolContext: ChannelThreadingToolContext | undefined,
): boolean {
  const threading = getChannelPlugin(channel)?.threading;
  return (
    keepsThreadsApart(channel) &&
    Boolean(threading?.resolveReplyTransport) &&
    !threading?.resolveAutoThreadId &&
    resolveSource(channel, toolContext).thread !== undefined
  );
}

/** Runs before targets are resolved, so policy, delivery and the provider act on the same ids. */
export function settleConfinedIds(
  params: Pick<ConfinedAction, "action" | "args">,
): Record<string, unknown> {
  const { action } = params;
  const args = { ...params.args };
  for (const key of ["target", "to", "channelId", "channel_id", "threadId", "thread_id"]) {
    const value = args[key];
    if (typeof value !== "number") {
      continue;
    }
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Action ${action} received a numeric ${key} that is not an exact id.`);
    }
    args[key] = String(value);
  }
  const alias = normalizeOptionalString(args.thread_id);
  if (alias) {
    const canonical = normalizeOptionalString(args.threadId);
    // An explicit null opts out of threading, so another spelling contradicts it.
    if (args.threadId === null || (canonical && canonical !== alias)) {
      throw new Error(`Action ${action} received conflicting thread id values.`);
    }
    args.threadId = alias;
    delete args.thread_id;
  }
  return args;
}

function resolveDelivery(params: ConfinedAction, to: string) {
  const args = { ...params.args };
  const threading = getChannelPlugin(params.channel)?.threading;
  const threadId = resolveAndApplyOutboundThreadId(args, {
    cfg: params.cfg,
    to,
    accountId: readToolStringParam(params.args, "accountId"),
    toolContext: params.toolContext,
    resolveAutoThreadId: threading?.resolveAutoThreadId,
    resolveReplyTransport: threading?.resolveReplyTransport,
    replyToIsExplicit: readToolStringParam(params.args, "replyTo") !== undefined,
  });
  return { threadId, replyTo: readToolStringParam(args, "replyTo") };
}

function resolveThreadTarget(channel: ChannelId, to: string, threadId: string): string | undefined {
  const targetThread = resolveTargetThreadId(channel, to);
  // Telegram delivers into an explicit thread ahead of the topic its target names.
  const replacesThread =
    targetThread !== undefined &&
    targetThread !== threadId &&
    !targetThread.endsWith(`:${threadId}`);
  return getChannelPlugin(channel)?.threading?.resolveCurrentChannelId?.({
    to: replacesThread ? resolveBaseConversation(channel, to) : to,
    threadId,
  });
}

function resolveReachedTargets(
  params: ConfinedAction,
  requested: string | undefined,
  current: string,
): string[] {
  const { action, args, channel } = params;
  const threading = getChannelPlugin(channel)?.threading;
  const to = requested ?? current;
  const requestedTargets = requested ? [requested] : [];
  if (action === "topic-create") {
    // A new topic is a sibling conversation in the parent chat, whatever topic the target names.
    return [resolveBaseConversation(channel, to), ...requestedTargets];
  }
  const delivers =
    THREAD_DELIVERY_ACTIONS.has(action) ||
    (action === "sticker" && Boolean(threading?.isThreadAddressedByTarget));
  if (
    !threading?.resolveCurrentChannelId ||
    (!delivers && action !== "sticker" && action !== "topic-edit")
  ) {
    return requestedTargets;
  }
  const sameChat = (target: string) =>
    resolveBaseConversation(channel, target) === resolveBaseConversation(channel, to);
  const threadId = resolveDelivery(params, to).threadId;
  const threadTarget = threadId ? resolveThreadTarget(channel, to, threadId) : undefined;
  // Telegram reads `messageThreadId` ahead of `threadId`. Discord never reads it, and a thread it
  // resolves is a channel of its own, so only one inside the target's chat counts.
  const aliasTargets = readIds(args, ["messageThreadId", "message_thread_id"])
    .flatMap((alias) => resolveThreadTarget(channel, to, alias) ?? [])
    .filter(sameChat);
  if (delivers) {
    return [...(threadTarget ? [threadTarget] : requestedTargets), ...aliasTargets];
  }
  // Telegram's stickers and topic edits use both the target's chat and the thread.
  return [
    ...requestedTargets,
    ...(threadTarget && sameChat(threadTarget) ? [threadTarget] : []),
    ...aliasTargets,
  ];
}

function resolveNativeChatTargets(params: ConfinedAction, to: string): string[] {
  const { action, channel } = params;
  const { target: _target, to: _to, ...args } = params.args;
  const aliasSpec = getChannelPlugin(channel)?.actions?.messageActionTargetAliases?.[action];
  const alias = aliasSpec
    ? resolveActionDeliveryTargetAlias(action, args, { channel, aliasSpec })
    : undefined;
  const targetChat = normalizeTarget(channel, resolveBaseConversation(channel, to));
  // Telegram and Feishu read a chat id ahead of the target, Matrix a room id.
  return [
    ...(alias ? [alias] : readIds(args, ["chatId", "chat_id"])),
    ...readIds(args, ["roomId", "room_id"]),
  ].filter((chat) => normalizeTarget(channel, chat) !== targetChat);
}

/**
 * Core cannot see which conversation holds a message. Where the target does not settle that, only
 * the turn's own message and its thread's root are known to be inside.
 */
function describeOutsidePlacement(params: ConfinedAction, to: string): string | undefined {
  const { action, args, channel, toolContext } = params;
  const threading = getChannelPlugin(channel)?.threading;
  const boundThreadId = normalizeOptionalString(toolContext?.currentThreadTs);
  const boundTargetThreadId = resolveCarriedThreadId(
    params,
    normalizeOptionalString(toolContext?.currentChannelId),
  );
  const source = resolveSource(channel, toolContext, boundTargetThreadId);
  const known = new Set([source.message, source.thread]);
  const findOutside = (ids: string[]) => ids.find((id) => !known.has(id));
  const messageAddressed = threading?.threadAddressing === "message";
  const threadsApart = keepsThreadsApart(channel);
  const changesMessage = MESSAGE_CHANGE_ACTIONS.has(action);
  if (!changesMessage && resolveChannelMessageActionFacts(action)?.crossContext !== "marker") {
    return undefined;
  }
  // `/tools/invoke` headers can name one thread and a target that carries another. Neither is known
  // to be the turn's own.
  if (
    threadsApart &&
    boundThreadId &&
    boundTargetThreadId &&
    boundThreadId !== boundTargetThreadId
  ) {
    return `is refused, because this call is bound to both thread="${boundTargetThreadId}" and thread="${boundThreadId}",`;
  }
  // From the top level these channels keep every thread and reply inside the target, judged above.
  if (!source.thread && !threadsApart) {
    return undefined;
  }
  const threadId = normalizeOptionalString(args.threadId);

  if (changesMessage) {
    // A provider looks the message up in the target's chat, so only a thread turn can leave.
    const message = source.thread ? findOutside(readIds(args, CHANGED_MESSAGE_ID_KEYS)) : undefined;
    if (message) {
      return `message="${message}"`;
    }
    // Zalo Personal reads a reaction's thread id as the chat.
    return threadsApart &&
      threadId &&
      !known.has(threadId) &&
      !matchesCurrentTarget({
        channel,
        target: threadId,
        toolContext,
        matchesToolContextTarget: threading?.matchesToolContextTarget,
      })
      ? `thread="${threadId}"`
      : undefined;
  }

  if (!messageAddressed) {
    const anchors = readReplyAnchors(action, args);
    const anchor = findOutside(anchors);
    if (anchor) {
      return `reply to message="${anchor}"`;
    }
    if (!threadsApart) {
      return undefined;
    }
    const carriedThreadId = resolveCarriedThreadId(params, to);
    // An upload handler can ignore `threadId`, as Teams' does.
    if (action === "upload-file" && source.thread && carriedThreadId !== source.thread) {
      return `needs a target that itself names thread="${source.thread}", because uploads here can ignore threadId,`;
    }
    if (anchors.length > 0) {
      if (action !== "thread-reply" && replyCanLeaveThread(channel, toolContext)) {
        return `needs threadId="${source.thread}" and no reply id`;
      }
    } else if (source.thread && !threadId && !threading?.resolveAutoThreadId) {
      // Nothing says which thread this send inherits, and Feishu can post it in the group.
      return `needs threadId="${source.thread}"`;
    }
    // Teams delivers into the thread its target carries ahead of `threadId`.
    const sentThreadId = carriedThreadId ?? threadId;
    if (sentThreadId) {
      return sentThreadId === (source.thread ?? source.message)
        ? undefined
        : `thread="${sentThreadId}"`;
    }
    const optsOut = args.topLevel === true || args.threadId === null;
    if (!source.thread) {
      // This turn would open a thread, and a send that declines it can land in another one: Teams
      // then uses the thread it last saved for the channel.
      const inheriting = { ...args, topLevel: undefined, threadId: undefined };
      const opened = optsOut && resolveDelivery({ ...params, args: inheriting }, to).threadId;
      return opened ? "at the top level" : undefined;
    }
    // A channel that names the thread a send inherits reports none only for a top-level post (a
    // Teams route with the top-level reply style).
    const inherited = resolveDelivery(params, to).threadId;
    if (optsOut || (!inherited && threading?.resolveAutoThreadId)) {
      return "at the top level";
    }
    return inherited && inherited !== source.thread ? `thread="${inherited}"` : undefined;
  }

  // Slack posts into the replied message's thread: a send takes a usable `replyTo` ahead of
  // `threadId`, an upload the reverse.
  const delivery = resolveDelivery(params, to);
  const thread =
    action === "upload-file" && threadId ? threadId : (delivery.replyTo ?? delivery.threadId);
  if (!thread) {
    return "at the top level";
  }
  // Only the root names the thread; a reply's own id can post outside it.
  if (thread !== source.thread) {
    return `thread="${thread}"`;
  }
  return readBooleanParam(args, "replyBroadcast") === true
    ? `thread="${thread}" and at the top level`
    : undefined;
}

/** `/tools/invoke` can bind chat and thread separately; matchers then also accept the parent chat. */
function resolveThreadedContext(
  channel: ChannelId,
  toolContext: ChannelThreadingToolContext | undefined,
): ChannelThreadingToolContext | undefined {
  const threadId = toolContext?.currentThreadTs?.trim();
  const resolveCurrentChannelId = getChannelPlugin(channel)?.threading?.resolveCurrentChannelId;
  if (!toolContext || !threadId || !resolveCurrentChannelId) {
    return toolContext;
  }
  const withThread = (current: string | undefined) => {
    const to = current?.trim();
    return to ? (resolveCurrentChannelId({ to, threadId }) ?? to) : undefined;
  };
  return {
    ...toolContext,
    currentChannelId: withThread(toolContext.currentChannelId),
    currentMessagingTarget: withThread(toolContext.currentMessagingTarget),
  };
}

/** Core reads a send's reply tag after routing, and the tag can settle where the send lands. */
function hasUnreadReplyTag({ action, args }: ConfinedAction): boolean {
  return (
    action === "send" &&
    !args.replyTo &&
    [args.message, args.SendMessage, args.content, args.text, args.caption].some(
      (text) => typeof text === "string" && parseInlineDirectives(text).hasReplyTag,
    )
  );
}

/** Without `text`, a tagged send's placement is left to `settleConfinedReply`, which passes it. */
export function enforceConversationConfinement(
  params: ConfinedAction & { reason: string; text?: string },
): void {
  const { action, args, channel, reason, toolContext } = params;
  const currentProvider = toolContext?.currentChannelProvider;
  if (currentProvider && currentProvider !== channel) {
    throw new MessageActionDeniedError(
      `Cross-context messaging denied: action=${action} target provider "${channel}" while bound to "${currentProvider}". ${reason}`,
      "message_cross_context_denied",
      "message-cross-context:provider",
    );
  }
  const context = resolveThreadedContext(channel, toolContext);
  const current =
    normalizeOptionalString(context?.currentChannelId) ??
    normalizeOptionalString(context?.currentMessagingTarget);
  if (!current) {
    return;
  }

  const requested = (
    action === "thread-reply" || action === "thread-create"
      ? [args.channelId, args.to]
      : [args.to, args.channelId]
  )
    .map(normalizeOptionalString)
    .find((target) => target !== undefined);
  const to = requested ?? current;
  const isOutside = (target: string) =>
    !matchesCurrentTarget({
      channel,
      target,
      toolContext: context,
      matchesToolContextTarget: getChannelPlugin(channel)?.threading?.matchesToolContextTarget,
    });
  const outsideTarget = [
    ...resolveReachedTargets(params, requested, current),
    ...resolveNativeChatTargets(params, to),
  ].find(
    (target) =>
      isOutside(target) &&
      // Renaming a topic changes the chat that holds it, so a turn bound to that chat may.
      (action !== "topic-edit" || isOutside(resolveBaseConversation(channel, target))),
  );
  const placement =
    outsideTarget || (params.text === undefined && hasUnreadReplyTag(params))
      ? undefined
      : describeOutsidePlacement(params, to);
  if (!outsideTarget && !placement) {
    return;
  }

  const thread = placement && normalizeOptionalString(toolContext?.currentThreadTs);
  throw new MessageActionDeniedError(
    `Cross-context messaging denied: action=${action} target="${outsideTarget ?? to}"${placement ? ` ${placement}` : ""} while bound to "${current}"${thread ? ` thread="${thread}"` : ""} (channel=${channel}). ${reason}`,
    "message_cross_context_denied",
    "message-cross-context:target",
  );
}

/**
 * Core delivery parses the text more than once, and each cleanup can leave a new tag in it. This
 * reads the text until nothing is left to remove, so it sees every id delivery can.
 */
function readReplyTagIds(text: string): string[] {
  const ids: string[] = [];
  let remaining = text;
  let previous: string;
  do {
    previous = remaining;
    const parsed = parseReplyDirectives(stripLeadingInboundMetadata(previous));
    if (parsed.replyToId) {
      ids.push(parsed.replyToId);
    }
    remaining = stripUnsupportedCitationControlMarkers(parsed.text);
  } while (remaining !== previous);
  return ids;
}

/**
 * Judges the reply ids a send's text names, once they are parsed. Returns the context to thread the
 * send with, which adds no implicit reply where a reply id can take the send out of its thread.
 */
export function settleConfinedReply(
  params: ConfinedAction & { reason: string; text: string },
): InternalChannelThreadingToolContext | undefined {
  const { args, channel, text, toolContext } = params;
  enforceConversationConfinement(params);
  for (const replyTo of readReplyTagIds(text)) {
    enforceConversationConfinement({ ...params, args: { ...args, replyTo } });
  }
  return replyCanLeaveThread(channel, toolContext)
    ? { ...toolContext, replyToMode: "off" }
    : toolContext;
}
