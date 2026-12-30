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
const CHANGED_MESSAGE_ID_KEYS = [
  ...MESSAGE_ID_KEYS,
  ...REPLY_ID_KEYS,
  "pollId",
  "poll_id",
  "postId",
  "pinnedMessageId",
];
const MESSAGE_CHANGE_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "edit",
  "delete",
  "pin",
  "unpin",
  "react",
  "unsend",
  "poll-vote",
]);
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

function keepsThreadsApart(channel: ChannelId): boolean {
  const threading = getChannelPlugin(channel)?.threading;
  return !threading?.resolveCurrentChannelId && threading?.threadAddressing !== "message";
}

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
  const aliasTargets = readIds(args, ["messageThreadId", "message_thread_id"])
    .flatMap((alias) => resolveThreadTarget(channel, to, alias) ?? [])
    .filter(sameChat);
  if (delivers) {
    return [...(threadTarget ? [threadTarget] : requestedTargets), ...aliasTargets];
  }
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
  return [
    ...(alias ? [alias] : readIds(args, ["chatId", "chat_id"])),
    ...readIds(args, ["roomId", "room_id"]),
  ].filter((chat) => normalizeTarget(channel, chat) !== targetChat);
}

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
  if (
    threadsApart &&
    boundThreadId &&
    boundTargetThreadId &&
    boundThreadId !== boundTargetThreadId
  ) {
    return `is refused, because this call is bound to both thread="${boundTargetThreadId}" and thread="${boundThreadId}",`;
  }
  if (!source.thread && !threadsApart) {
    return undefined;
  }
  const threadId = normalizeOptionalString(args.threadId);

  if (changesMessage) {
    const message = source.thread ? findOutside(readIds(args, CHANGED_MESSAGE_ID_KEYS)) : undefined;
    if (message) {
      return `message="${message}"`;
    }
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
    if (action === "upload-file" && source.thread && carriedThreadId !== source.thread) {
      return `needs a target that itself names thread="${source.thread}", because uploads here can ignore threadId,`;
    }
    if (anchors.length > 0) {
      if (action !== "thread-reply" && replyCanLeaveThread(channel, toolContext)) {
        return `needs threadId="${source.thread}" and no reply id`;
      }
    } else if (source.thread && !threadId && !threading?.resolveAutoThreadId) {
      return `needs threadId="${source.thread}"`;
    }
    const sentThreadId = carriedThreadId ?? threadId;
    if (sentThreadId) {
      return sentThreadId === (source.thread ?? source.message)
        ? undefined
        : `thread="${sentThreadId}"`;
    }
    const optsOut = args.topLevel === true || args.threadId === null;
    if (!source.thread) {
      const inheriting = { ...args, topLevel: undefined, threadId: undefined };
      const opened = optsOut && resolveDelivery({ ...params, args: inheriting }, to).threadId;
      return opened ? "at the top level" : undefined;
    }
    const inherited = resolveDelivery(params, to).threadId;
    if (optsOut || (!inherited && threading?.resolveAutoThreadId)) {
      return "at the top level";
    }
    return inherited && inherited !== source.thread ? `thread="${inherited}"` : undefined;
  }

  const delivery = resolveDelivery(params, to);
  const thread =
    action === "upload-file" && threadId ? threadId : (delivery.replyTo ?? delivery.threadId);
  if (!thread) {
    return "at the top level";
  }
  if (thread !== source.thread) {
    return `thread="${thread}"`;
  }
  return readBooleanParam(args, "replyBroadcast") === true
    ? `thread="${thread}" and at the top level`
    : undefined;
}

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
      (action !== "topic-edit" || isOutside(resolveBaseConversation(channel, target))),
  );
  const placement =
    outsideTarget || (action === "send" && params.text === undefined)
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

export function settleConfinedReply(params: ConfinedAction & { reason: string; text: string }): {
  replyTo?: string;
  toolContext?: InternalChannelThreadingToolContext;
} {
  const { args, channel, text, toolContext } = params;
  const taggedIds = readReplyTagIds(text);
  const replyTo = readToolStringParam(args, "replyTo") ?? taggedIds[0];
  for (const id of new Set([replyTo, ...taggedIds])) {
    enforceConversationConfinement({ ...params, args: id ? { ...args, replyTo: id } : args });
  }
  return {
    replyTo,
    toolContext: replyCanLeaveThread(channel, toolContext)
      ? { ...toolContext, replyToMode: "off" }
      : toolContext,
  };
}
