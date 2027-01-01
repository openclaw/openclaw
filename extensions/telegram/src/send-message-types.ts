import type { MessageReceipt } from "openclaw/plugin-sdk/channel-outbound";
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
  /** @internal Require the selected client to own the private topic. */
  expectedBotUserId?: number;
  expectedApiEndpointId?: string;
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
  linkPreview?: boolean;
  tableMode?: MarkdownTableMode;
  textLimit?: number;
  chunkMode?: ChunkMode;
  asVoice?: boolean;
  asVideoNote?: boolean;
  silent?: boolean;
  promptContextProjectionPlan?: {
    cursor: ReturnType<typeof createTelegramPromptContextProjectionCursor>;
    finalPart: boolean;
  };
  replyToMessageId?: number;
  replyToIdSource?: "explicit" | "implicit";
  replyToMode?: ReplyToMode;
  quoteText?: string;
  quotePosition?: number;
  quoteEntities?: unknown[];
  messageEffectId?: string;
  messageThreadId?: number;
  expectedThreadChatId?: string;
  directMessagesTopicId?: number;
  buttons?: TelegramInlineButtons;
  forceDocument?: boolean;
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
  Pick<
    TelegramSendOpts,
    "replyToMessageId" | "messageThreadId" | "expectedThreadChatId" | "assertPlatformSendAuthorized"
  >;

export type TelegramMessageActionOpts = TelegramApiCallOpts &
  Pick<TelegramSendOpts, "signal" | "expectedThreadChatId" | "assertPlatformSendAuthorized"> & {
    notify?: boolean;
  };

export type TelegramSendResult = {
  messageId: string;
  chatId: string;
  receipt?: MessageReceipt;
  meta?: {
    telegramDeliveredText?: string;
    telegramHasInlineKeyboard?: boolean;
    telegramPreparedRoute?: Readonly<{
      requestedTo: string;
      requestedThreadId?: number;
      chatId: string;
      threadId?: number;
      threadScope?: "direct-messages" | "dm" | "forum" | "none";
    }>;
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
