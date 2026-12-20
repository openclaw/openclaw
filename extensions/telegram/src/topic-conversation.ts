import { normalizeAccountId, normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-id";
import { parseStrictNonNegativeInteger } from "openclaw/plugin-sdk/number-runtime";
import { parseTelegramOutboundThread } from "./outbound-params.js";
import {
  normalizeTelegramLookupTarget,
  normalizeTelegramOutboundTarget,
  parseTelegramTarget,
  resolveTelegramChatType,
  stripTelegramInternalPrefixes,
  type TelegramTarget,
} from "./targets.js";
import { resolveTelegramSendThreadSpec, type TelegramThreadSpec } from "./thread-spec.js";

export type ParsedTelegramTopicConversation = {
  chatId: string;
  thread: TelegramThreadSpec;
  canonicalConversationId: string;
};

function serializeTelegramTopicConversation(params: {
  chatId: string;
  thread: TelegramThreadSpec;
}): string | null {
  const chatId = normalizeTelegramLookupTarget(params.chatId);
  const id = params.thread.id == null ? undefined : Math.trunc(params.thread.id);
  if (!chatId || id == null || !Number.isFinite(id)) {
    return null;
  }
  const marker =
    params.thread.scope === "direct-messages" && id > 0
      ? "direct-topic"
      : (params.thread.scope === "forum" || params.thread.scope === "dm") && id >= 0
        ? "topic"
        : null;
  return marker ? `${chatId}:${marker}:${id}` : null;
}

export function buildTelegramConversationId(params: {
  chatId: string | number;
  thread: TelegramThreadSpec;
}): string {
  const chatId = String(params.chatId).trim();
  return serializeTelegramTopicConversation({ chatId, thread: params.thread }) ?? chatId;
}

function normalizeTopicMarker(value: string) {
  return value
    .trim()
    .replace(
      /:(direct-topic|topic):(?=\d+$)/i,
      (_match, marker: string) => `:${marker.toLowerCase()}:`,
    );
}

export function telegramTargetForAccount(
  value: string,
  accountId: string,
  privateParent?: string,
): string | undefined {
  const input = normalizeTopicMarker(value);
  // A public username can also be an account ID. Parse an ordinary topic
  // first so the positive suffix cannot turn into a private chat address.
  const parsed = parseTelegramTarget(input);
  if (
    (parsed.messageThreadId !== undefined || parsed.directMessagesTopicId !== undefined) &&
    normalizeTelegramLookupTarget(parsed.chatId)?.startsWith("@")
  ) {
    // A saved direct address can independently confirm that this is an
    // account-qualified parent peer. Never infer a private chat from a username alone.
    const address = stripTelegramInternalPrefixes(input);
    return privateParent && address.toLowerCase() === `${accountId}:${privateParent}`
      ? privateParent
      : address;
  }
  const [, prefix, target] =
    /^((?:[a-z0-9_-]+:\s*)*?)((?:channel:-\d+|-?\d+|@[a-z0-9_]+|channel)(?::(?:(?:direct-)?topic:)?\d+)?)$/iu.exec(
      input,
    ) ?? [];
  if (prefix === undefined || !target) {
    return input;
  }
  const accounts = prefix
    .toLowerCase()
    .split(/:\s*/u)
    .filter((part) => part && part !== "telegram" && part !== "tg" && part !== "group");
  return accounts.length === 0 ||
    (accounts.length === 1 && normalizeOptionalAccountId(accounts[0]) === accountId)
    ? normalizeTelegramOutboundTarget(target)
    : undefined;
}

export function telegramBindingPeer(value: string, accountId?: string | null) {
  const target = telegramTargetForAccount(value, normalizeAccountId(accountId));
  if (!target) {
    return undefined;
  }
  const topic = parseTelegramTopicConversation({ conversationId: target });
  if (target.startsWith("-")) {
    return topic?.canonicalConversationId ?? normalizeTelegramLookupTarget(target);
  }
  return topic?.thread.scope === "dm"
    ? topic.canonicalConversationId
    : resolveTelegramChatType(target) === "direct"
      ? target
      : undefined;
}

export function parseTelegramTopicConversation(params: {
  conversationId: string;
  parentConversationId?: string;
}): ParsedTelegramTopicConversation | null {
  const conversationId = normalizeTopicMarker(params.conversationId);
  const target = parseTelegramTarget(conversationId);
  let chatId = normalizeTelegramLookupTarget(target.chatId);
  let thread = resolveTelegramTargetThread(target);
  if (!chatId || thread.scope === "none") {
    const parent = params.parentConversationId?.trim();
    if (!/^\d+$/.test(conversationId) || !parent || parent === conversationId) {
      return null;
    }
    chatId = parent;
    thread = resolveTelegramTargetThread({ chatId }, conversationId);
  }
  const canonicalConversationId = serializeTelegramTopicConversation({ chatId, thread });
  return canonicalConversationId ? { chatId, thread, canonicalConversationId } : null;
}

export function resolveTelegramTargetThread(
  target: Pick<TelegramTarget, "chatId" | "messageThreadId" | "directMessagesTopicId">,
  fallbackThreadId?: string | number | null,
): TelegramThreadSpec {
  if (target.directMessagesTopicId != null) {
    return { id: target.directMessagesTopicId, scope: "direct-messages" };
  }
  const id = target.messageThreadId ?? parseStrictNonNegativeInteger(fallbackThreadId);
  return id === undefined
    ? { scope: "none" }
    : { id, scope: resolveTelegramChatType(target.chatId) === "direct" ? "dm" : "forum" };
}

export function resolveTelegramStoredConversation(
  conversation: { target?: string; peerId?: string; threadId?: string },
  accountId: string,
  direct: boolean,
) {
  const address = telegramTargetForAccount(
    conversation.target?.trim() || conversation.peerId || "",
    accountId,
  );
  if (!address) {
    return null;
  }
  const target = parseTelegramTarget(address);
  const chatId = target.chatId.trim();
  const peerId = telegramTargetForAccount(
    conversation.peerId ?? "",
    accountId,
    direct && target.chatType === "direct" ? chatId : undefined,
  );
  if (!chatId || peerId === undefined) {
    return null;
  }
  const threadSpec = resolveTelegramTargetThread(target, conversation.threadId);
  const peer = direct && peerId ? parseTelegramTarget(peerId) : undefined;
  // An ordinary DM can have a separate sender and delivery chat, even
  // with a reply ID. Only an addressed topic requires the same parent.
  const isDmTopic =
    threadSpec.scope === "dm" &&
    (target.messageThreadId !== undefined || peer?.messageThreadId !== undefined);
  if (
    peer &&
    ((isDmTopic && peer.chatId !== chatId) ||
      peer.directMessagesTopicId !== undefined ||
      (peer.messageThreadId !== undefined &&
        (!isDmTopic || peer.messageThreadId !== threadSpec.id)))
  ) {
    return null;
  }
  return { chatId, threadSpec, isDmTopic, senderId: peer?.chatId };
}

export function resolveTelegramDeliveryThread(
  target: TelegramTarget,
  messageThreadId?: number | null,
): TelegramThreadSpec {
  return (
    resolveTelegramSendThreadSpec({
      targetMessageThreadId: target.messageThreadId,
      targetDirectMessagesTopicId: target.directMessagesTopicId,
      messageThreadId: messageThreadId ?? undefined,
      chatType: target.chatType,
    }) ?? { scope: "none" }
  );
}

export function resolveTelegramDeliveryRoute(
  target: TelegramTarget,
  threadId?: string | number | null,
) {
  const { expectedThreadChatId, messageThreadId } = parseTelegramOutboundThread(threadId);
  const thread = resolveTelegramDeliveryThread(target, messageThreadId);
  const scoped = expectedThreadChatId && target.chatType === "unknown" ? threadId : undefined;
  return {
    thread,
    threadId:
      scoped && thread.scope === "direct-messages"
        ? `${expectedThreadChatId}:${thread.id}`
        : (scoped ?? thread.id),
  };
}

export function formatTelegramDeliveryTarget(to: string, messageThreadId?: number | null): string {
  const parsed = parseTelegramTarget(to);
  const thread = resolveTelegramDeliveryThread(parsed, messageThreadId);
  return thread.scope === "none"
    ? to
    : buildTelegramConversationId({ chatId: parsed.chatId, thread });
}

export function resolveTelegramConversationRef(params: {
  to?: string;
  conversationId?: string;
  parentConversationId?: string;
  threadId?: string | number | null;
}): { chatId: string; thread: TelegramThreadSpec; conversationId: string } | null {
  const topic =
    params.conversationId &&
    parseTelegramTopicConversation({
      conversationId: params.conversationId,
      parentConversationId: params.parentConversationId,
    });
  if (topic) {
    return {
      chatId: topic.chatId,
      thread: topic.thread,
      conversationId: topic.canonicalConversationId,
    };
  }
  const target = parseTelegramTarget(
    params.to || params.parentConversationId || params.conversationId || "",
  );
  const chatId = target.chatId.trim();
  if (!chatId) {
    return null;
  }
  const thread = resolveTelegramTargetThread(target, params.threadId);
  return { chatId, thread, conversationId: buildTelegramConversationId({ chatId, thread }) };
}

export function resolveTelegramDeliveryTarget(params: {
  conversationId: string;
  parentConversationId?: string;
}): { to: string; threadId?: string } | null {
  const ref = resolveTelegramConversationRef({
    to: params.conversationId.trim() || undefined,
    conversationId: params.conversationId,
    parentConversationId: params.parentConversationId,
  });
  if (!ref) {
    return null;
  }
  return ref.thread.id == null
    ? { to: ref.chatId }
    : { to: ref.conversationId, threadId: String(ref.thread.id) };
}
