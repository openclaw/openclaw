import type {
  ChannelCommandSource,
  GroupThreadMentionFacts,
  InboundEventKind,
} from "openclaw/plugin-sdk/channel-inbound";
import type {
  ChannelIngressContextBinding,
  ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { OpenClawConfig, ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import type { SessionBindingRecord } from "openclaw/plugin-sdk/conversation-runtime";
import type { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import type { ChannelType, Client, User } from "../internal/discord.js";
import type { DiscordChannelConfigResolved, DiscordGuildEntryResolved } from "./allow-list.js";
import type { DiscordIngressLifecycle, DiscordLiveTransportIdentity } from "./ingress.js";
import type { DiscordLivePolicyReader } from "./live-policy.js";
import type { DiscordAvatarResolver } from "./message-avatar.js";
import type { DiscordChannelInfo } from "./message-channel-info.js";
import type { DiscordHistoryEntry } from "./message-handler.history.js";
import type { DiscordMessageHydrationOutcome } from "./message-handler.hydration.js";
import type { DiscordMediaInfo } from "./message-media.js";
import type { DiscordThreadBindingLookup } from "./reply-delivery.js";
import type { DiscordSenderIdentity } from "./sender-identity.js";
import type { DiscordThreadChannel } from "./threading.js";
import type { VerifiedDiscordSource } from "./verified-discord-source.js";

export type { DiscordSenderIdentity } from "./sender-identity.js";

type BuildChannelInboundContext =
  typeof import("openclaw/plugin-sdk/channel-inbound").buildChannelInboundEventContext;
type RuntimeEnv = import("openclaw/plugin-sdk/runtime-env").RuntimeEnv;

export type DiscordMessageEvent = import("./listeners.js").DiscordMessageEvent;

type DiscordMessagePreflightSharedFields = {
  cfg: OpenClawConfig;
  discordConfig: NonNullable<OpenClawConfig["channels"]>["discord"];
  accountId: string;
  token: string;
  runtime: RuntimeEnv;
  buildContext: BuildChannelInboundContext;
  botUserId?: string;
  abortSignal?: AbortSignal;
  isPolicyCurrent?: () => boolean;
  guildHistories: Map<string, DiscordHistoryEntry[]>;
  historyLimit: number;
  mediaMaxBytes: number;
  textLimit: number;
  replyToMode: ReplyToMode;
  ackReactionScope: "all" | "direct" | "group-all" | "group-mentions" | "off" | "none";
  groupPolicy: "open" | "disabled" | "allowlist";
  turnAdoptionLifecycle?: DiscordIngressLifecycle;
  data: DiscordMessageEvent;
  client: Client;
  threadBindings: DiscordThreadBindingLookup;
  discordRestFetch?: typeof fetch;
};

export type DiscordMessagePreflightContext = DiscordMessagePreflightSharedFields & {
  message: DiscordMessageEvent["message"];
  messageChannelId: string;
  verifiedDiscordSource?: VerifiedDiscordSource;
  author: User;
  sender: DiscordSenderIdentity;
  canonicalMessageId?: string;
  sourceMessageIds?: readonly string[];
  memberRoleIds: string[];

  channelInfo: DiscordChannelInfo | null;
  channelName?: string;

  isGuildMessage: boolean;
  isDirectMessage: boolean;
  isGroupDm: boolean;

  commandAuthorized: boolean;
  resolveChannelIngress: (
    contextBinding: ChannelIngressContextBinding,
    conversation?: { parentId?: string; threadId?: string },
  ) => Promise<ResolvedChannelMessageIngress>;
  baseText: string;
  commandSource: ChannelCommandSource;
  commandBody: string;
  messageText: string;
  preflightAudioTranscript?: string;
  preparedMedia: DiscordMediaInfo[];
  conversationAvatar?: string;

  route: ReturnType<typeof resolveAgentRoute>;
  threadBinding?: SessionBindingRecord;
  boundSessionKey?: string;

  guildInfo: DiscordGuildEntryResolved | null;
  guildSlug: string;

  threadChannel: DiscordThreadChannel | null;
  threadParentId?: string;
  threadParentName?: string;
  threadParentType?: ChannelType;
  threadName?: string | null;

  displayChannelSlug: string;

  baseSessionKey: string;
  channelConfig: DiscordChannelConfigResolved | null;

  shouldRequireMention: boolean;
  groupRequireMention: boolean;
  hasAnyMention: boolean;
  hasControlCommand: boolean;
  shouldBypassMention: boolean;
  effectiveWasMentioned: boolean;
  groupThread?: GroupThreadMentionFacts;
  inboundEventKind: InboundEventKind;
  canDetectMention: boolean;
};

export type DiscordMessagePreflightParams = DiscordMessagePreflightSharedFields & {
  liveIdentity?: DiscordLiveTransportIdentity;
  dmEnabled: boolean;
  groupDmEnabled: boolean;
  groupDmChannels?: string[];
  dmPolicy: "open" | "pairing" | "allowlist" | "disabled";
  allowFrom?: string[];
  guildEntries?: Record<string, DiscordGuildEntryResolved>;
  avatarResolver?: DiscordAvatarResolver;
  readPolicy?: DiscordLivePolicyReader;
  batch?: readonly (
    | DiscordMessageHydrationOutcome
    | { message: DiscordMessageEvent["message"]; kind?: undefined }
  )[];
};
