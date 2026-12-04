import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import type { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type {
  ChannelIngressContextBinding,
  ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { OpenClawConfig, DmPolicy } from "openclaw/plugin-sdk/config-contracts";
import type { recordInboundSession } from "openclaw/plugin-sdk/conversation-runtime";
import type { PluginCommandDispatch } from "openclaw/plugin-sdk/plugin-command-runtime";
import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import type { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import type { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import type {
  readAmbientTranscriptWatermarkAsync,
  readSessionUpdatedAtAsync,
  resolveAmbientTranscriptWatermarkKey,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import type { TelegramMediaKind } from "./bot/body-helpers.js";
import type { TelegramThreadSpec } from "./bot/helpers.js";
import type { StickerMetadata, TelegramContext } from "./bot/types.js";
import type { TelegramGroupConfigResolver } from "./group-config-helpers.js";
import type { TelegramReplyChainEntry } from "./message-cache-codec.js";
import type { TelegramSendChatActionHandler } from "./sendchataction-401-backoff.js";

export type TelegramMediaRef = {
  kind: TelegramMediaKind;
  path?: string;
  contentType?: string;
  fileName?: string;
  /** Telegram source identity, stable across file-id changes and local restaging. */
  fileUniqueId?: string;
  stickerMetadata?: StickerMetadata;
  sourceMessageId?: string;
  unavailable?: { reason: "oversize"; limit: string } | { reason: "download-failed" };
};

export type TelegramChannelIngressResolver = (
  contextBinding: ChannelIngressContextBinding,
) => Promise<ResolvedChannelMessageIngress>;

export type TelegramMessageContextOptions = {
  threadSpec?: TelegramThreadSpec;
  /** Telegram delivered this request as one original message from an identified human. */
  directUserMessage?: boolean;
  commandSource?: "text" | "native";
  forceWasMentioned?: boolean;
  messageIdOverride?: string;
  receivedAtMs?: number;
  ingressBuffer?: "inbound-debounce" | "text-batch";
  promptContextMinTimestampMs?: number;
  promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
  ambientTranscriptBody?: string;
  bufferedMessages?: readonly Message[];
  spooledReplay?: boolean;
  /** Use an attempt-local participant so an outer retry loop owns final spool settlement. */
  isolateSpooledReplaySettlement?: boolean;
  channelIngressResolvers?: readonly TelegramChannelIngressResolver[];
  /** A native plugin command that already ran and continued; the reply pipeline applies its result. */
  pluginCommandDispatch?: PluginCommandDispatch;
  /** Batched messages an authorized Stop dropped from this sender's buffer before dispatch. */
  cancelledQueuedCount?: number;
};

export type TelegramPromptContextEntry = NonNullable<
  MsgContext["ChannelStructuredContext"]
>[number];

export type TelegramAmbientTranscriptWatermark = {
  messageId: string;
  timestampMs?: number;
};

export type TelegramLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
};

type TelegramMessageContextRuntimeOverrides = Partial<
  typeof import("./bot-message-context.runtime.js")
>;

export type TelegramMessageContextSessionRuntime = {
  buildChannelInboundEventContext: typeof buildChannelInboundEventContext;
  readAmbientTranscriptWatermarkAsync: typeof readAmbientTranscriptWatermarkAsync;
  readSessionUpdatedAtAsync: typeof readSessionUpdatedAtAsync;
  resolveAmbientTranscriptWatermarkKey: typeof resolveAmbientTranscriptWatermarkKey;
  resolveStorePath: typeof resolveStorePath;
  recordInboundSession: typeof recordInboundSession;
  resolveInboundLastRouteSessionKey: typeof resolveInboundLastRouteSessionKey;
  resolvePinnedMainDmOwnerFromAllowlist: typeof resolvePinnedMainDmOwnerFromAllowlist;
};

export type BuildTelegramMessageContextParams = {
  nativeCommandNames?: ReadonlyMap<string, string>;
  primaryCtx: TelegramContext;
  allMedia: TelegramMediaRef[];
  replyMedia?: TelegramMediaRef[];
  replyChain?: TelegramReplyChainEntry[];
  promptContext?: TelegramPromptContextEntry[];
  /** Hydrates images the sender posted just before addressing the bot in a mention-gated group. */
  resolveSenderMedia?: () => Promise<
    { media: TelegramMediaRef[]; promptContext: TelegramPromptContextEntry[] } | undefined
  >;
  storeAllowFrom: string[];
  options?: TelegramMessageContextOptions;
  bot: Bot;
  resolveDirectAvatar?: (ctx: TelegramContext, cfg: OpenClawConfig) => string | undefined;
  cfg: OpenClawConfig;
  account: { accountId: string };
  ownerAgentId?: string;
  historyLimit: number;
  dmHistoryLimit: number;
  dmPolicy: DmPolicy;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  ackReactionScope: "off" | "none" | "group-mentions" | "group-all" | "direct" | "all";
  logger: TelegramLogger;
  resolveGroupActivation: (params: {
    agentId?: string;
    sessionKey: string;
    cfg: OpenClawConfig;
  }) => boolean | undefined | Promise<boolean | undefined>;
  resolveGroupRequireMention: (chatId: string | number, cfg: OpenClawConfig) => boolean;
  resolveTelegramGroupConfig: TelegramGroupConfigResolver;
  runtime?: TelegramMessageContextRuntimeOverrides;
  sessionRuntime: TelegramMessageContextSessionRuntime;
  upsertPairingRequest?: typeof import("openclaw/plugin-sdk/conversation-runtime").upsertChannelPairingRequest;
  /** Global (per-account) handler for sendChatAction 401 backoff. */
  sendChatActionHandler: TelegramSendChatActionHandler;
};
