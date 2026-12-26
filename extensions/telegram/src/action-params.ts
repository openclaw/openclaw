import {
  readPositiveIntegerParam,
  readStringOrNumberParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import {
  asOptionalRecord,
  isRecord,
  normalizeUniqueTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTelegramTargetChatType } from "./targets.js";

const TELEGRAM_FORUM_TOPIC_ICON_COLORS = [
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

export function readTelegramThreadId(params: Record<string, unknown>) {
  return (
    readTelegramPositiveIntegerParam(params, "messageThreadId") ??
    readTelegramPositiveIntegerParam(params, "threadId")
  );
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

/**
 * `ephemeralTo`: a group member's numeric user id. The message is shown to that member
 * only (Bot API ephemeral_message_parameters.receiver_user_id); groups only, and the
 * bot must be an administrator there.
 */
export function readTelegramEphemeralReceiver(
  params: Record<string, unknown>,
  to: string,
): number | undefined {
  const raw = params.ephemeralTo;
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!/^[1-9][0-9]{0,15}$/u.test(text)) {
    throw new Error("ephemeralTo must be a Telegram user id (digits).");
  }
  if (resolveTelegramTargetChatType(to) !== "group") {
    throw new Error("ephemeralTo works only in groups; a private chat is already private.");
  }
  return Number(text);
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
