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

export const TELEGRAM_PREVIEW_VIEWS = ["front", "side", "top"] as const;
type TelegramPreviewView = (typeof TELEGRAM_PREVIEW_VIEWS)[number];

export function readTelegramPreview3d(raw: unknown, mediaCount: number) {
  if (raw === undefined) {
    return undefined;
  }
  const preview = asOptionalRecord(raw);
  const portalId = typeof preview?.portalId === "string" ? preview.portalId.trim() : "";
  const dimensions = typeof preview?.dimensions === "string" ? preview.dimensions.trim() : "";
  const views = preview?.views === undefined ? [] : preview.views;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(portalId) || !dimensions || dimensions.length > 100) {
    throw new Error("Telegram preview3d requires a Portal ID (not a URL) and short dimensions.");
  }
  if (
    !Array.isArray(views) ||
    !views.every((view: unknown): view is TelegramPreviewView =>
      TELEGRAM_PREVIEW_VIEWS.some((name) => name === view),
    ) ||
    new Set(views).size !== views.length ||
    mediaCount !== views.length + 1
  ) {
    throw new Error(
      "Telegram preview3d requires one render, then one image per distinct front, side, or top view.",
    );
  }
  return { portalId, dimensions, views };
}

export type TelegramPreview3d = NonNullable<ReturnType<typeof readTelegramPreview3d>>;
