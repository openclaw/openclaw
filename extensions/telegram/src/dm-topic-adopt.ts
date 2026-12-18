import type { Message } from "grammy/types";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isTelegramForumServiceMessage } from "./forum-service-message.js";

const TELEGRAM_DM_TOPIC_ADOPT_WINDOW_SEC = 3;
const TELEGRAM_DM_TOPIC_ADOPT_MAX_ENTRIES = 512;

type PendingDmTopic = {
  threadId: number;
  date: number;
  createdMessageId: number;
};

export type TelegramDmTopicAdoptState = {
  pending: Map<string, PendingDmTopic>;
  consumed: Map<string, number>;
  adopted: Map<string, number>;
};

type TelegramDmTopicMessage = Pick<
  Message,
  "chat" | "date" | "forum_topic_created" | "from" | "message_id" | "message_thread_id"
>;

const log = createSubsystemLogger("telegram/dm-topic-adopt");
const ADOPTED_DM_THREAD_ID = Symbol("telegramAdoptedDmThreadId");
type AdoptedDmTopicCarrier = { [ADOPTED_DM_THREAD_ID]?: number };
const adoptedDmThreadIds = new WeakMap<object, number>();

function recordTelegramAdoptedDmThreadId(message: object, threadId: number): void {
  adoptedDmThreadIds.set(message, threadId);
  if (Object.isExtensible(message)) {
    // SAFETY: Only the module-private symbol key is written onto the message.
    (message as AdoptedDmTopicCarrier)[ADOPTED_DM_THREAD_ID] = threadId;
  }
}

export function createTelegramDmTopicAdoptState(): TelegramDmTopicAdoptState {
  return { pending: new Map(), consumed: new Map(), adopted: new Map() };
}

export function getTelegramAdoptedDmThreadId(message: object): number | undefined {
  // SAFETY: Only the module-private symbol key is read from the message.
  const carried = (message as AdoptedDmTopicCarrier)[ADOPTED_DM_THREAD_ID];
  return typeof carried === "number" ? carried : adoptedDmThreadIds.get(message);
}

// A reply can carry the same message_thread_id as a private topic. While
// queued, an adopted topic has its ID in the payload instead of on the message.
export function isTelegramDmTopicMessage(message: unknown, adoptedDmThreadId?: unknown): boolean {
  return (
    isRecord(message) &&
    isRecord(message.chat) &&
    message.chat.type === "private" &&
    (message.is_topic_message === true ||
      isTelegramForumServiceMessage(message) ||
      getTelegramAdoptedDmThreadId(message) !== undefined ||
      parseStrictPositiveInteger(adoptedDmThreadId) !== undefined)
  );
}

export function withoutTelegramDmTopicMarker(message: Message): Message {
  if (!(ADOPTED_DM_THREAD_ID in message)) {
    return message;
  }
  // The state store rejects symbol keys. Keep the live marker for later routing
  // and persist the topic only in the message's thread binding.
  const copy = { ...message };
  delete copy[ADOPTED_DM_THREAD_ID];
  return copy;
}

function resolveTelegramUpdateMessage(update: unknown): object | undefined {
  // SAFETY: Spooled updates are untyped JSON; only an object-valued `message` is used.
  const message = (update as { message?: unknown } | null)?.message;
  return message !== null && typeof message === "object" ? message : undefined;
}

export function readTelegramAdoptedDmThreadId(update: unknown): number | undefined {
  const message = resolveTelegramUpdateMessage(update);
  return message ? getTelegramAdoptedDmThreadId(message) : undefined;
}

export function restoreTelegramAdoptedDmThreadId(update: unknown, threadId: unknown): void {
  const message = resolveTelegramUpdateMessage(update);
  const parsed = parseStrictPositiveInteger(threadId);
  if (message && parsed !== undefined && getTelegramAdoptedDmThreadId(message) === undefined) {
    recordTelegramAdoptedDmThreadId(message, parsed);
  }
}

export function adoptTelegramDmTopicUpdate(
  update: unknown,
  state: TelegramDmTopicAdoptState,
): number | undefined {
  const message = resolveTelegramUpdateMessage(update);
  if (!message) {
    return undefined;
  }
  // SAFETY: Every field read below is type-checked before use (chat, from, ids, date).
  return adoptTelegramDmTopicMessage(message as TelegramDmTopicMessage, state);
}

function adoptTelegramDmTopicMessage(
  message: TelegramDmTopicMessage,
  state: TelegramDmTopicAdoptState,
): number | undefined {
  const recorded = getTelegramAdoptedDmThreadId(message);
  if (recorded !== undefined) {
    return recorded;
  }
  const chat = message.chat;
  if (chat?.type !== "private" || typeof chat.id !== "number") {
    return undefined;
  }
  const from = message.from;
  if (!from || typeof from.id !== "number" || from.is_bot) {
    return undefined;
  }
  const messageId = message.message_id;
  if (!Number.isSafeInteger(messageId)) {
    return undefined;
  }
  const decided = state.adopted.get(`${chat.id}:${messageId}`);
  if (decided !== undefined) {
    recordTelegramAdoptedDmThreadId(message, decided);
    return decided;
  }
  const userKey = `${chat.id}:${from.id}`;
  const ownThreadId = parseStrictPositiveInteger(message.message_thread_id);
  if (ownThreadId !== undefined) {
    if (message.forum_topic_created && typeof message.date === "number") {
      if (!state.consumed.has(`${chat.id}:${messageId}`)) {
        state.pending.set(userKey, {
          threadId: ownThreadId,
          date: message.date,
          createdMessageId: messageId,
        });
        pruneMapToMaxSize(state.pending, TELEGRAM_DM_TOPIC_ADOPT_MAX_ENTRIES);
      }
    } else {
      const pending = state.pending.get(userKey);
      if (pending?.threadId === ownThreadId) {
        state.pending.delete(userKey);
        state.consumed.set(`${chat.id}:${pending.createdMessageId}`, messageId);
        pruneMapToMaxSize(state.consumed, TELEGRAM_DM_TOPIC_ADOPT_MAX_ENTRIES);
      }
    }
    return undefined;
  }
  const pending = state.pending.get(userKey);
  if (!pending || typeof message.date !== "number") {
    return undefined;
  }
  const delaySec = message.date - pending.date;
  if (
    delaySec < 0 ||
    delaySec > TELEGRAM_DM_TOPIC_ADOPT_WINDOW_SEC ||
    messageId <= pending.createdMessageId
  ) {
    return undefined;
  }
  state.pending.delete(userKey);
  state.consumed.set(`${chat.id}:${pending.createdMessageId}`, messageId);
  pruneMapToMaxSize(state.consumed, TELEGRAM_DM_TOPIC_ADOPT_MAX_ENTRIES);
  state.adopted.set(`${chat.id}:${messageId}`, pending.threadId);
  pruneMapToMaxSize(state.adopted, TELEGRAM_DM_TOPIC_ADOPT_MAX_ENTRIES);
  recordTelegramAdoptedDmThreadId(message, pending.threadId);
  log.debug("adopted root DM message into client-created topic", {
    chatId: chat.id,
    messageId,
    threadId: pending.threadId,
    topicCreatedMessageId: pending.createdMessageId,
    delaySec,
  });
  return pending.threadId;
}
