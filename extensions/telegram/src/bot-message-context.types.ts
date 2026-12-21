import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import type {
  buildChannelInboundEventContext,
  ChannelCommandSource,
} from "openclaw/plugin-sdk/channel-inbound";
import type {
  ChannelIngressContextBinding,
  ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { OpenClawConfig, DmPolicy } from "openclaw/plugin-sdk/config-contracts";
import type { PluginCommandDispatch } from "openclaw/plugin-sdk/plugin-command-runtime";
import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import type { telegramSessionStoreRuntime } from "./bot-message-context.session.runtime.js";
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
  directUserMessage?: boolean;
  commandSource?: "text" | "native";
  preparedCommandSource?: ChannelCommandSource;
  forceWasMentioned?: boolean;
  messageIdOverride?: string;
  receivedAtMs?: number;
  ingressBuffer?: "inbound-debounce" | "text-batch";
  promptContextMinTimestampMs?: number;
  promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
  ambientTranscriptBody?: string;
  bufferedMessages?: readonly Message[];
  /**
   * The collector's join decisions for `bufferedMessages`: index `i` is true
   * when message `i` continues message `i - 1` without a paragraph break
   * (a fragment the platform cut at its length limit).
   */
  bufferedFragmentContinuations?: readonly boolean[];
  spooledReplay?: boolean;
  isolateSpooledReplaySettlement?: boolean;
  channelIngressResolvers?: readonly TelegramChannelIngressResolver[];
  pluginCommandDispatch?: PluginCommandDispatch;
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

export type TelegramMessageContextSessionRuntime = typeof telegramSessionStoreRuntime & {
  buildChannelInboundEventContext: typeof buildChannelInboundEventContext;
};

export type BuildTelegramMessageContextParams = {
  nativeCommandNames?: ReadonlyMap<string, string>;
  primaryCtx: TelegramContext;
  allMedia: TelegramMediaRef[];
  replyMedia?: TelegramMediaRef[];
  replyChain?: TelegramReplyChainEntry[];
  resolveBufferedReplyMedia?: (message: Message) => Promise<TelegramMediaRef | undefined>;
  promptContext?: TelegramPromptContextEntry[];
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
  sendChatActionHandler: TelegramSendChatActionHandler;
};
