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
    action !== "react" &&
    action !== "unsend" &&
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

function resolveSource(channel: ChannelId, toolContext: ChannelThreadingToolContext | undefined) {
  const message = normalizeOptionalStringifiedId(toolContext?.currentMessageId);
  const thread =
    normalizeOptionalString(toolContext?.currentThreadTs) ??
    resolveTargetThreadId(channel, toolContext?.currentChannelId) ??
    resolveTargetThreadId(channel, toolContext?.currentMessagingTarget);
  const inside = thread !== message || toolContext?.sameChannelThreadRequired === true;
  return { message, thread: inside ? thread : undefined };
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
  const source = resolveSource(channel, toolContext);
  const known = new Set([source.message, source.thread]);
  const threadId = normalizeOptionalString(args.threadId);
  const messageAddressed = threading?.threadAddressing === "message";
  const threadsApart = !threading?.resolveCurrentChannelId && !messageAddressed;
  if (resolveChannelMessageActionFacts(action)?.crossContext !== "marker") {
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
  if (!source.thread && !threadsApart) {
    return undefined;
  }

  if (!messageAddressed) {
    const answers = action === "thread-reply" || action === "reply";
    const anchor = readIds(
      args,
      answers ? [...MESSAGE_ID_KEYS, ...REPLY_ID_KEYS] : REPLY_ID_KEYS,
    ).find((id) => !known.has(id));
    if (anchor) {
      return `reply to message="${anchor}"`;
    }
    if (!threadsApart) {
      return undefined;
    }
    if (threadId) {
      return threadId === (source.thread ?? source.message) ? undefined : `thread="${threadId}"`;
    }
    return source.thread && (args.topLevel === true || args.threadId === null)
      ? "at the top level"
      : undefined;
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
  request: ConfinedAction & { reason: string; text?: string },
): void {
  const args = Object.fromEntries(
    Object.entries(request.args).map(([key, value]) => [
      key,
      typeof value === "number" ? String(value) : value,
    ]),
  );
  const params = { ...request, args };
  const { action, channel, reason, toolContext } = params;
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

export function settleConfinedReply(
  params: ConfinedAction & { reason: string; text: string },
): string | undefined {
  const { args, text } = params;
  const taggedIds = readReplyTagIds(text);
  const replyTo = readToolStringParam(args, "replyTo") ?? taggedIds[0];
  for (const id of new Set([replyTo, ...taggedIds])) {
    enforceConversationConfinement({ ...params, args: id ? { ...args, replyTo: id } : args });
  }
  return replyTo;
}
