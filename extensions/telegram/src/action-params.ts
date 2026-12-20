import {
  readPositiveIntegerParam,
  readStringOrNumberParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import {
  asOptionalRecord,
  isRecord,
  normalizeUniqueTrimmedStringList,
  parseStrictPositiveInteger,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { TelegramThreadControl } from "./action-names.js";
import { parseTelegramOutboundThread } from "./outbound-params.js";
import {
  normalizeTelegramLookupTarget,
  parseTelegramTarget,
  resolveTelegramTargetChatType,
} from "./targets.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./thread-spec.js";
import { resolveTelegramDeliveryRoute } from "./topic-conversation.js";

export const TELEGRAM_FORUM_TOPIC_ICON_COLORS = [
  0x6fb9f0, 0xffd67e, 0xcb86db, 0x8eee98, 0xff93b2, 0xfb6f5f,
] as const;
type TelegramForumTopicIconColor = (typeof TELEGRAM_FORUM_TOPIC_ICON_COLORS)[number];
const SEND_MEDIA_FIELDS = ["mediaUrl", "media", "path", "filePath", "fileUrl"];
const ATTACHMENT_MEDIA_FIELDS = ["media", "mediaUrl", "path", "filePath", "fileUrl", "url"];
const TELEGRAM_MESSAGE_EFFECT_ID_RE = /^\d+$/;

export function readTelegramPositiveIntegerParam(params: Record<string, unknown>, key: string) {
  return readPositiveIntegerParam(params, key, { message: `${key} must be a positive integer.` });
}

export function readTelegramForumTopicIconColor(
  params: Record<string, unknown>,
): TelegramForumTopicIconColor | undefined {
  const iconColor = readPositiveIntegerParam(params, "iconColor", {
    message: "iconColor must be one of Telegram's supported forum topic colors.",
  });
  const supportedColor = TELEGRAM_FORUM_TOPIC_ICON_COLORS.find((color) => color === iconColor);
  if (iconColor != null && supportedColor === undefined) {
    throw new Error("iconColor must be one of Telegram's supported forum topic colors.");
  }
  return supportedColor;
}

export function readTelegramChatId(params: Record<string, unknown>) {
  return (
    readStringOrNumberParam(params, "chatId") ??
    readStringOrNumberParam(params, "channelId") ??
    readStringOrNumberParam(params, "to", { required: true })
  );
}

// Topic actions act on readTelegramChatId's chat. Without a core destination it becomes the
// target; next to one, core keeps the target and checks this chat on its own as well.
export function resolveTelegramChatIdDeliveryTarget({ args }: { args: Record<string, unknown> }) {
  if (readStringParam(args, "target") ?? readStringParam(args, "to")) {
    return undefined;
  }
  return readStringParam(args, "channelId")
    ? undefined
    : (readStringOrNumberParam(args, "chatId") ?? readStringOrNumberParam(args, "channelId"));
}

function readTelegramThreadNumber(params: Record<string, unknown>, key: string) {
  const raw = readStringParam(params, key);
  if (raw === undefined) {
    return readTelegramPositiveIntegerParam(params, key);
  }
  const id = parseStrictPositiveInteger(raw);
  if (id === undefined) {
    throw new Error(`${key} must be a positive integer.`);
  }
  return id;
}

function readTelegramNativeThreadId(params: Record<string, unknown>, key: string) {
  const id = readTelegramPositiveIntegerParam(params, key);
  const raw = readStringParam(params, key);
  if (id !== undefined && raw && /[.eE]/.test(raw)) {
    // Native actions accept integral decimal and exponent strings. Check the
    // original digits because Number can round a fraction into another topic.
    const [mantissa = "", exponent] = raw.split(/[eE]/);
    const point = mantissa.indexOf(".");
    const scale = (point < 0 ? 0 : mantissa.length - point - 1) - Number(exponent ?? 0);
    if (scale > 0 && /[1-9]/.test(mantissa.replace(".", "").slice(-scale))) {
      throw new Error(`${key} must be a positive integer.`);
    }
  }
  return id;
}

export function readTelegramThreadId(params: Record<string, unknown>) {
  return (
    readTelegramNativeThreadId(params, "messageThreadId") ??
    readTelegramNativeThreadId(params, "threadId")
  );
}

export function readTelegramTopicEditThreadId(params: Record<string, unknown>) {
  const target = readTelegramChatId(params);
  if (
    (target && parseTelegramTarget(target).directMessagesTopicId !== undefined) ||
    params.directMessagesTopicId !== undefined ||
    params.direct_messages_topic_id !== undefined
  ) {
    throw new Error("Telegram topic edits require a forum or private topic, not a channel inbox.");
  }
  return readTelegramThreadId(params);
}

export function readTelegramDeliveryThreadId(
  params: Record<string, unknown>,
  source: "action" | "transport" = "action",
) {
  const raw = readStringOrNumberParam(params, "threadId");
  const readId = source === "transport" ? readTelegramThreadNumber : readTelegramNativeThreadId;
  const selected =
    readId(params, "messageThreadId") ?? (raw?.includes(":") ? raw : readId(params, "threadId"));
  if (selected === undefined) {
    return undefined;
  }
  const { messageThreadId: id, expectedThreadChatId } = parseTelegramOutboundThread(selected);
  if (
    typeof selected === "string" &&
    (!expectedThreadChatId || !id || id < 0 || !Number.isSafeInteger(id))
  ) {
    throw new Error("Use a positive Telegram topic ID scoped to the selected chat.");
  }
  const resolve = (to: string) => {
    const target = parseTelegramTarget(to);
    const { threadId } = resolveTelegramDeliveryRoute(target, selected);
    if (
      threadId === undefined ||
      (expectedThreadChatId &&
        !normalizeTelegramLookupTarget(target.chatId)?.startsWith("@") &&
        expectedThreadChatId !== target.chatId)
    ) {
      throw new Error("Use a positive Telegram topic ID scoped to the selected chat.");
    }
    return threadId;
  };
  if (typeof selected === "string") {
    resolve.scopedThreadId = selected;
  }
  return resolve;
}

export function readTelegramThreadControlTarget(
  params: Record<string, unknown>,
  action: TelegramThreadControl | "thread-delete",
) {
  const targets = ["target", "to", "chatId", "chat_id", "channelId", "channel_id"]
    .map((key) => readStringOrNumberParam(params, key))
    .flatMap((value) => (value === undefined ? [] : [parseTelegramTarget(value)]));
  const chatId = targets[0]?.chatId;
  const ids = [
    ...targets.map((target) => target.messageThreadId),
    ...["threadId", "thread_id", "messageThreadId", "message_thread_id"].map((key) =>
      readTelegramNativeThreadId(params, key),
    ),
  ].filter((id): id is number => id !== undefined);
  const threadId = ids[0];
  if (
    !chatId ||
    !/^-?[1-9]\d*$/.test(chatId) ||
    (action !== "thread-delete" && !chatId.startsWith("-")) ||
    !Number.isSafeInteger(Number(chatId)) ||
    !threadId ||
    !Number.isSafeInteger(threadId) ||
    ids.some((id) => id !== threadId) ||
    targets.some(
      (target) => target.chatId !== chatId || target.directMessagesTopicId !== undefined,
    ) ||
    params.directMessagesTopicId !== undefined ||
    params.direct_messages_topic_id !== undefined
  ) {
    throw new Error(
      "Select one Telegram forum topic with a numeric chat ID, for example -1001:topic:23.",
    );
  }
  if (
    action === "thread-delete" &&
    chatId.startsWith("-") &&
    threadId === TELEGRAM_GENERAL_TOPIC_ID
  ) {
    throw new Error("Telegram does not support deleting General. Select a non-General topic.");
  }
  if (
    (action === "thread-hide" || action === "thread-unhide") &&
    threadId !== TELEGRAM_GENERAL_TOPIC_ID
  ) {
    throw new Error(
      "Telegram only supports hiding and unhiding General. Use the group target ending in :topic:1.",
    );
  }
  return { chatId, threadId };
}

export function readTelegramReplyToMessageId(params: Record<string, unknown>) {
  return (
    readTelegramPositiveIntegerParam(params, "replyToMessageId") ??
    readTelegramPositiveIntegerParam(params, "replyTo")
  );
}

export function normalizeTelegramDeliveryPin(params: Record<string, unknown>) {
  const delivery = asOptionalRecord(params.delivery);
  const pin = delivery ? delivery.pin : params.pin === true ? true : undefined;
  if (pin === true) {
    return { enabled: true } as const;
  }
  const raw = asOptionalRecord(pin);
  if (raw?.enabled !== true) {
    return undefined;
  }
  return {
    enabled: true,
    ...(raw.notify === true ? { notify: true } : {}),
    ...(raw.required === true ? { required: true } : {}),
  } as const;
}

export function readTelegramMessageEffectId(params: Record<string, unknown>, to: string) {
  const effectId = readStringParam(params, "effectId") ?? readStringParam(params, "effect");
  if (
    !effectId ||
    !TELEGRAM_MESSAGE_EFFECT_ID_RE.test(effectId) ||
    resolveTelegramTargetChatType(to) !== "direct"
  ) {
    return undefined;
  }
  return effectId;
}

export function readTelegramSendMediaUrls(params: Record<string, unknown>) {
  const attachments = Array.isArray(params.attachments) ? params.attachments.filter(isRecord) : [];
  return normalizeUniqueTrimmedStringList([
    ...SEND_MEDIA_FIELDS.map((field) => params[field]),
    ...(Array.isArray(params.mediaUrls) ? params.mediaUrls : []),
    ...attachments.flatMap((attachment) =>
      ATTACHMENT_MEDIA_FIELDS.map((field) => attachment[field]),
    ),
  ]);
}
