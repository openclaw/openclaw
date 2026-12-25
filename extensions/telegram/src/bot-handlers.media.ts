import { GrammyError } from "grammy";
import type { Message } from "grammy/types";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import {
  isRetryableTelegramApiError,
  isTelegramClientRejection,
} from "./network-errors.js";

export const TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB = 20;
const TEMPORARY_TELEGRAM_FILE_RE = /\bfile is temporarily unavailable\b/i;

export class TelegramBotApiFileTooLargeError extends MediaFetchError {
  readonly limitMb = TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB;

  constructor(cause: unknown) {
    super(
      "max_bytes",
      `Telegram Bot API cannot download files larger than ${TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB} MB`,
      { cause, status: 400 },
    );
    this.name = "TelegramBotApiFileTooLargeError";
  }
}

export function isMediaSizeLimitError(err: unknown): boolean {
  if (err instanceof MediaFetchError) {
    return err.code === "max_bytes";
  }
  const errMsg = String(err);
  return errMsg.includes("exceeds") && errMsg.includes("MB limit");
}

function hasTemporaryTelegramFileMessage(err: unknown): boolean {
  if (err instanceof GrammyError) {
    return TEMPORARY_TELEGRAM_FILE_RE.test(err.description);
  }
  if (err instanceof MediaFetchError) {
    return (
      TEMPORARY_TELEGRAM_FILE_RE.test(err.message) ||
      (err.cause instanceof GrammyError && TEMPORARY_TELEGRAM_FILE_RE.test(err.cause.description))
    );
  }
  return false;
}

export function isPermanentTelegramMediaHydrationError(err: unknown): boolean {
  if (!err) {
    return false;
  }
  if (isMediaSizeLimitError(err)) {
    return true;
  }
  if (isRetryableTelegramApiError(err) || hasTemporaryTelegramFileMessage(err)) {
    return false;
  }
  const status =
    err instanceof MediaFetchError && err.code === "http_error"
      ? err.status
      : err instanceof GrammyError
        ? err.error_code
        : undefined;
  if (status !== undefined) {
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
  }
  return isTelegramClientRejection(err);
}

export function hasInboundMedia(msg: Message): boolean {
  return (
    Boolean(msg.media_group_id) ||
    (Array.isArray(msg.photo) && msg.photo.length > 0) ||
    Boolean(
      msg.video ??
      msg.video_note ??
      msg.animation ??
      msg.document ??
      msg.audio ??
      msg.voice ??
      msg.sticker,
    )
  );
}
