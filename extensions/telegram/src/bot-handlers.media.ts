import type { Message } from "grammy/types";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";

export const TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB = 20;

const MB = 1024 * 1024;
const CHANNEL_MEDIA_MAX_KEY = "channels.telegram.mediaMaxMb";

export function resolveTelegramInboundMediaLimit(
  cfg: OpenClawConfig,
  accountId: string,
  cloudApi: boolean,
): { maxBytes: number; configKey?: string } {
  const channel = cfg.channels?.telegram;
  const accountKey = resolveAccountKey(channel?.accounts, accountId, normalizeAccountId);
  const accountMb =
    accountKey === undefined ? undefined : channel?.accounts?.[accountKey]?.mediaMaxMb;
  const configured =
    typeof accountMb === "number"
      ? { mb: accountMb, key: `channels.telegram.accounts.${accountKey}.mediaMaxMb` }
      : { mb: channel?.mediaMaxMb, key: CHANNEL_MEDIA_MAX_KEY };
  const toBytes = (mb: number | undefined) =>
    typeof mb === "number" && Number.isFinite(mb) && mb > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(mb * MB))
      : undefined;
  const configuredBytes = toBytes(configured.mb);
  const maxBytes = configuredBytes ?? toBytes(cfg.agents?.defaults?.mediaMaxMb);
  const cloudMaxBytes = TELEGRAM_BOT_API_FILE_DOWNLOAD_LIMIT_MB * MB;
  if (cloudApi && (maxBytes === undefined || maxBytes >= cloudMaxBytes)) {
    return { maxBytes: cloudMaxBytes };
  }
  return {
    maxBytes: maxBytes ?? 100 * MB,
    configKey:
      configuredBytes !== undefined
        ? configured.key
        : maxBytes !== undefined
          ? "agents.defaults.mediaMaxMb"
          : CHANNEL_MEDIA_MAX_KEY,
  };
}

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
