import type {
  ChannelStreamingConfig,
  ChannelStreamingProgressConfig,
  ReplyToMode,
} from "./types.base.js";
import type { ChannelBotLoopProtectionConfig } from "./types.bot-loop-protection.js";
import type {
  ChannelBotInteractionConfig,
  ChannelExecApprovalConfig,
  ChannelGroupDmConfig,
  ChannelReactionConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";
import type { ChannelImplicitMentionsConfig } from "./types.implicit-mentions.js";
import type { ProviderCommandsConfig } from "./types.messages.js";
import type { SecretInput } from "./types.secrets.js";

export type SlackDmConfig = ChannelGroupDmConfig;

export type SlackChannelConfig = Omit<CommonChannelGroupConfig, "allowFrom"> & {
  requireMentionInBotThreads?: boolean;
  ignoreOtherMentions?: boolean;
  replyToMode?: ReplyToMode;
  /** Allow bot-authored messages to trigger replies (default: true). Set to "mentions" to only allow bot messages that @mention this bot. */
  allowBots?: boolean | "mentions";
  botLoopProtection?: ChannelBotLoopProtectionConfig;
  users?: Array<string | number>;
  presenceEvents?: SlackPresenceEventsConfig;
};

type SlackPresenceEventsConfig = {
  mode?: "off" | "auto" | "on";
  prompt?: string;
};

export type SlackReactionNotificationMode = "off" | "own" | "all" | "allowlist";
export type SlackStreamingProgressConfig = ChannelStreamingProgressConfig & {
  style?: "card" | "compact";
  nativeTaskCards?: boolean;
};
export type SlackChannelStreamingConfig = ChannelStreamingConfig<SlackStreamingProgressConfig>;
export type SlackExecApprovalConfig = ChannelExecApprovalConfig;
export type SlackCapabilitiesConfig = string[];

export type SlackActionConfig = {
  reactions?: boolean;
  channels?: boolean;
  messages?: boolean;
  pins?: boolean;
  search?: boolean;
  permissions?: boolean;
  memberInfo?: boolean;
  channelInfo?: boolean;
  emojiList?: boolean;
};

export type SlackSlashCommandConfig = {
  enabled?: boolean;
  name?: string;
  sessionPrefix?: string;
  ephemeral?: boolean;
};

export type SlackThreadConfig = {
  historyScope?: "thread" | "channel";
  inheritParent?: boolean;
  initialHistoryLimit?: number;
};

export type SlackRelayConfig = {
  url?: string;
  authToken?: SecretInput;
  gatewayId?: string;
};

export type SlackAccountConfig = Omit<
  CommonChannelMessagingConfig<
    SlackCapabilitiesConfig,
    string | number,
    string,
    SlackChannelStreamingConfig
  >,
  "groupAllowFrom"
> &
  ChannelBotInteractionConfig &
  ChannelReactionConfig<SlackReactionNotificationMode, never, string, true> & {
    joinIntro?: boolean;
    /** @deprecated Doctor-only legacy input. */
    identity?: "bot" | "user";
    /** @deprecated Doctor-only legacy input. */
    socketMode?: {
      clientPingTimeout?: number;
      serverPingTimeout?: number;
      pingPongLoggingEnabled?: boolean;
    };
    postAs?: "bot" | "user";
    mode?: "socket" | "http" | "relay";
    relay?: SlackRelayConfig;
    signingSecret?: SecretInput;
    webhookPath?: string;
    execApprovals?: SlackExecApprovalConfig;
    commands?: ProviderCommandsConfig;
    botToken?: SecretInput;
    appToken?: SecretInput;
    userToken?: SecretInput;
    userTokenReadOnly?: boolean;
    requireMention?: boolean;
    requireMentionInBotThreads?: boolean;
    implicitMentions?: ChannelImplicitMentionsConfig;
    unfurlLinks?: boolean;
    unfurlMedia?: boolean;
    replyToModeByChatType?: Partial<Record<"direct" | "group" | "channel", ReplyToMode>>;
    thread?: SlackThreadConfig;
    presenceEvents?: SlackPresenceEventsConfig;
    actions?: SlackActionConfig;
    slashCommand?: SlackSlashCommandConfig;
    dm?: SlackDmConfig;
    channels?: Record<string, SlackChannelConfig>;
    typingReaction?: string;
  };

export type SlackConfig = MultiAccountChannelConfig<SlackAccountConfig>;
