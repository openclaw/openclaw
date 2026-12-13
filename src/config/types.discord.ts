import type { ChannelPreviewStreamingConfig, SessionThreadBindingsConfig } from "./types.base.js";
import type {
  ChannelBotInteractionConfig,
  ChannelExecApprovalConfig,
  ChannelGroupDmConfig,
  ChannelReactionConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";
import type { ProviderCommandsConfig } from "./types.messages.js";
import type { SecretInput } from "./types.secrets.js";
import type { TtsConfig } from "./types.tts.js";

export type DiscordChannelStreamingConfig = ChannelPreviewStreamingConfig;

export type DiscordPluralKitConfig = {
  enabled?: boolean;
  token?: string;
};

export type DiscordMentionAliasesConfig = Record<string, string>;

export type DiscordDmConfig = ChannelGroupDmConfig<string>;

export type DiscordGuildChannelConfig = Omit<CommonChannelGroupConfig, "allowFrom"> & {
  requireMentionInBotThreads?: boolean;
  /**
   * If true, drop messages addressed to another identity by mention or bot reply, but not this
   * bot (not @everyone/@here).
   * Default: false.
   */
  ignoreOtherMentions?: boolean;
  users?: string[];
  roles?: string[];
  includeThreadStarter?: boolean;
  autoThread?: boolean;
  autoArchiveDuration?: "60" | "1440" | "4320" | "10080" | 60 | 1440 | 4320 | 10080;
  /** Naming strategy for auto-created threads. "message" uses message text; "generated" renames with an LLM title. */
  autoThreadName?: "message" | "generated";
};

export type DiscordReactionNotificationMode = "off" | "own" | "all" | "allowlist";

export type DiscordGuildEntry = Pick<
  DiscordGuildChannelConfig,
  | "requireMention"
  | "requireMentionInBotThreads"
  | "ignoreOtherMentions"
  | "tools"
  | "toolsBySender"
  | "users"
  | "roles"
> & {
  slug?: string;
  reactionNotifications?: DiscordReactionNotificationMode;
  presenceEvents?: {
    enabled?: boolean;
    channelId: string;
    users?: string[];
    reconnectSuppressSeconds?: number;
    burstLimit?: number;
    burstWindowSeconds?: number;
  };
  channels?: Record<string, DiscordGuildChannelConfig>;
};

export type DiscordActionConfig = {
  reactions?: boolean;
  stickers?: boolean;
  polls?: boolean;
  permissions?: boolean;
  messages?: boolean;
  threads?: boolean;
  pins?: boolean;
  search?: boolean;
  memberInfo?: boolean;
  roleInfo?: boolean;
  roles?: boolean;
  channelInfo?: boolean;
  voiceStatus?: boolean;
  events?: boolean;
  moderation?: boolean;
  emojiUploads?: boolean;
  stickerUploads?: boolean;
  channels?: boolean;
  presence?: boolean;
};

export type DiscordIntentsConfig = {
  messageContent?: boolean;
  presence?: boolean;
  guildMembers?: boolean;
  voiceStates?: boolean;
};

export type DiscordVoiceAutoJoinConfig = DiscordVoiceAllowedChannelConfig & {
  whenOccupied?: boolean;
};

export type DiscordVoiceAllowedChannelConfig = {
  guildId: string;
  channelId: string;
};

export type DiscordVoiceMode = "stt-tts" | "agent-proxy" | "bidi";

export type DiscordVoiceRealtimeConsultPolicy = "auto" | "always";

export type DiscordVoiceRealtimeToolPolicy = "safe-read-only" | "owner" | "none";

export type DiscordVoiceRealtimeBootstrapContextFile = "IDENTITY.md" | "USER.md" | "SOUL.md";

export type DiscordVoiceRealtimeConfig = {
  provider?: string;
  model?: string;
  speakerVoice?: string;
  speakerVoiceId?: string;
  instructions?: string;
  toolPolicy?: DiscordVoiceRealtimeToolPolicy;
  consultPolicy?: DiscordVoiceRealtimeConsultPolicy;
  requireWakeName?: boolean;
  wakeNames?: string[];
  bootstrapContextFiles?: DiscordVoiceRealtimeBootstrapContextFile[];
  bargeIn?: boolean;
  minBargeInAudioEndMs?: number;
  debounceMs?: number;
  providers?: Record<string, Record<string, unknown> | undefined>;
};

export type DiscordVoiceAgentSessionConfig = {
  mode?: "voice" | "target";
  target?: string;
};

export type DiscordVoiceConfig = {
  enabled?: boolean;
  mode?: DiscordVoiceMode;
  agentSession?: DiscordVoiceAgentSessionConfig;
  model?: string;
  realtime?: DiscordVoiceRealtimeConfig;
  autoJoin?: DiscordVoiceAutoJoinConfig[];
  followUsersEnabled?: boolean;
  followUsers?: string[];
  allowedChannels?: DiscordVoiceAllowedChannelConfig[];
  daveEncryption?: boolean;
  decryptionFailureTolerance?: number;
  /** Initial @discordjs/voice Ready wait in milliseconds (default: 30000). */
  connectTimeoutMs?: number;
  reconnectGraceMs?: number;
  captureSilenceGraceMs?: number;
  tts?: TtsConfig;
};

export type DiscordExecApprovalConfig = ChannelExecApprovalConfig<string> & {
  cleanupAfterResolve?: boolean;
};

export type DiscordAgentComponentsConfig = {
  enabled?: boolean;
  ttlMs?: number;
};

export type DiscordThreadBindingsConfig = SessionThreadBindingsConfig;

export type DiscordSlashCommandConfig = {
  ephemeral?: boolean;
};

export type DiscordThreadConfig = {
  inheritParent?: boolean;
};

export type DiscordAutoPresenceConfig = {
  enabled?: boolean;
  intervalMs?: number;
  minUpdateIntervalMs?: number;
  /** @deprecated Doctor-only legacy input. */
  exhaustedText?: string;
};

export type DiscordAccountConfig = Omit<
  CommonChannelMessagingConfig<string[], string, string, DiscordChannelStreamingConfig>,
  "groupAllowFrom"
> &
  ChannelBotInteractionConfig &
  ChannelReactionConfig<never, never, string> & {
    joinIntro?: boolean;
    commands?: ProviderCommandsConfig;
    token?: SecretInput;
    applicationId?: string;
    activities?: { clientSecret?: string; applicationId?: string };
    proxy?: string;
    /**
     * Deterministic outbound @handle rewrites for known Discord users.
     * Keys are handles without the leading @; values are Discord user IDs.
     */
    mentionAliases?: DiscordMentionAliasesConfig;
    /**
     * Suppress Discord-generated link embeds for outbound messages. Default: true.
     * Explicit `embeds` payloads are still sent normally.
     */
    suppressEmbeds?: boolean;
    maxLinesPerMessage?: number;
    actions?: DiscordActionConfig;
    thread?: DiscordThreadConfig;
    dm?: DiscordDmConfig;
    guilds?: Record<string, DiscordGuildEntry>;
    execApprovals?: DiscordExecApprovalConfig;
    agentComponents?: DiscordAgentComponentsConfig;
    slashCommand?: DiscordSlashCommandConfig;
    threadBindings?: DiscordThreadBindingsConfig;
    intents?: DiscordIntentsConfig;
    voice?: DiscordVoiceConfig;
    pluralkit?: DiscordPluralKitConfig;
    ackReactionScope?: "group-mentions" | "group-all" | "direct" | "all" | "off" | "none";
    activity?: string;
    status?: "online" | "dnd" | "idle" | "invisible";
    autoPresence?: DiscordAutoPresenceConfig;
    activityType?: 0 | 1 | 2 | 3 | 4 | 5;
    activityUrl?: string;
    inboundWorker?: {
      runTimeoutMs?: number;
    };
  };

export type DiscordConfig = MultiAccountChannelConfig<DiscordAccountConfig>;
