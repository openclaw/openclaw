import type { MessageReceipt } from "openclaw/plugin-sdk/channel-outbound";
import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-send-result";
import type {
  MarkdownTableMode,
  OpenClawConfig,
  ReplyToMode,
} from "openclaw/plugin-sdk/config-contracts";
import type { OutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import type { ChunkMode } from "openclaw/plugin-sdk/reply-chunking";
import type { RetryConfig } from "openclaw/plugin-sdk/retry-runtime";
import type { TelegramInlineButtons } from "./button-types.js";
import type { createTelegramPromptContextProjectionCursor } from "./prompt-context-projection.js";
import type { TelegramApiOverride } from "./send-context.js";

export type TelegramSendOpts = {
  preparedText?: Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0]["preparedText"];
  cfg: OpenClawConfig;
  token?: string;
  accountId?: string;
  verbose?: boolean;
  mediaUrl?: string;
  mediaUrls?: readonly string[];
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  gatewayClientScopes?: readonly string[];
  maxBytes?: number;
  api?: TelegramApiOverride;
  retry?: RetryConfig;
  textMode?: "markdown" | "html";
  /** Per-message link-preview override for literal copied content. */
  linkPreview?: boolean;
  tableMode?: MarkdownTableMode;
  textLimit?: number;
  chunkMode?: ChunkMode;
  /** Send audio as voice message instead of audio file. Defaults to false. */
  asVoice?: boolean;
  /** Send video as video note instead of regular video. Defaults to false. */
  asVideoNote?: boolean;
  /** Send message silently (no notification). Defaults to false. */
  silent?: boolean;
  /** Shared cursor keeps one transcript projection contiguous across concrete sends. */
  promptContextProjectionPlan?: {
    cursor: ReturnType<typeof createTelegramPromptContextProjectionCursor>;
    finalPart: boolean;
  };
  /** Message ID to reply to (for threading) */
  replyToMessageId?: number;
  /** Whether replyToMessageId came from ambient context or explicit payload/action input. */
  replyToIdSource?: "explicit" | "implicit";
  /** Controls whether replyToMessageId is applied to every internal text chunk. */
  replyToMode?: ReplyToMode;
  /** Quote text for Telegram reply_parameters. */
  quoteText?: string;
  quotePosition?: number;
  quoteEntities?: unknown[];
  /** Bot API message_effect_id for the first sent message; private chats only. */
  messageEffectId?: string;
  /** Forum topic thread ID (for forum supergroups) */
  messageThreadId?: number;
  /** Channel Direct Messages topic ID. */
  directMessagesTopicId?: number;
  /** Inline keyboard buttons (reply markup). */
  buttons?: TelegramInlineButtons;
  /** Send image as document to avoid Telegram compression. Defaults to false. */
  forceDocument?: boolean;
  /** Persist each concrete platform send before any later chunk can fail. */
  onDeliveryResult?: (result: TelegramSendResult) => Promise<void> | void;
  /** @internal Cancel remaining physical sends for the current delivery. */
  signal?: AbortSignal;
  /** @internal Revalidate durable custody before a send operation, not after throttle waits. */
  onPlatformSendDispatch?: () => Promise<void>;
  /** @internal Synchronously fence custody after refresh and immediately before Telegram I/O. */
  assertPlatformSendAuthorized?: () => void;
};

export type TelegramApiCallOpts = Pick<
  TelegramSendOpts,
  "cfg" | "token" | "accountId" | "verbose" | "api" | "retry" | "gatewayClientScopes"
>;

export type TelegramThreadedSendOpts = TelegramApiCallOpts &
  Pick<TelegramSendOpts, "replyToMessageId" | "messageThreadId" | "assertPlatformSendAuthorized">;

export type TelegramMessageActionOpts = TelegramApiCallOpts &
  Pick<TelegramSendOpts, "signal" | "assertPlatformSendAuthorized"> & { notify?: boolean };

export type TelegramSendResult = {
  outcome?: "not_sent";
  messageId: string;
  chatId: string;
  receipt?: MessageReceipt;
  meta?: {
    telegramDeliveredText?: string;
    telegramSkippedText?: string;
    telegramHasInlineKeyboard?: boolean;
  };
};

export type TelegramLocationSendOpts = TelegramThreadedSendOpts &
  Pick<
    TelegramSendOpts,
    | "buttons"
    | "quoteText"
    | "quotePosition"
    | "quoteEntities"
    | "messageEffectId"
    | "promptContextProjectionPlan"
    | "silent"
    | "onDeliveryResult"
    | "onPlatformSendDispatch"
    | "assertPlatformSendAuthorized"
  >;
