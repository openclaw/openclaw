import type { ReactionLevel } from "../utils/reaction-level.js";
import type {
  ChannelPreviewStreamingConfig,
  DmPolicy,
  GroupPolicy,
  SessionThreadBindingsConfig,
} from "./types.base.js";
import type {
  ChannelExecApprovalConfig,
  ChannelReactionConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";
import type { ProviderCommandsConfig } from "./types.messages.js";
import type { SecretInput } from "./types.secrets.js";

export type TelegramActionConfig = {
  reactions?: boolean;
  sendMessage?: boolean;
  poll?: boolean;
  deleteMessage?: boolean;
  editMessage?: boolean;
  sticker?: boolean;
  createForumTopic?: boolean;
  editForumTopic?: boolean;
};

export type TelegramThreadBindingsConfig = SessionThreadBindingsConfig;

export type TelegramNetworkConfig = {
  autoSelectFamily?: boolean;
  dnsResultOrder?: "ipv4first" | "verbatim";
  dangerouslyAllowPrivateNetwork?: boolean;
};

export type TelegramInlineButtonsScope = "off" | "dm" | "group" | "all" | "allowlist";

export type TelegramPreviewStreamingConfig = ChannelPreviewStreamingConfig;

export type TelegramExecApprovalConfig = ChannelExecApprovalConfig;

export type TelegramCapabilitiesConfig =
  | string[]
  | {
      inlineButtons?: TelegramInlineButtonsScope;
    };

export type TelegramCustomCommand = {
  command: string;
  description: string;
};

export type TelegramAccountConfig = CommonChannelMessagingConfig<
  TelegramCapabilitiesConfig,
  string | number,
  string | number,
  TelegramPreviewStreamingConfig
> &
  ChannelReactionConfig<"off" | "own" | "all", ReactionLevel, string> & {
    // Spelled out like the Discord sibling: importing AckReactionScope from channels/ would put
    // config types into a type-import cycle that the state read registry test forbids.
    ackReactionScope?: "group-mentions" | "group-all" | "direct" | "all" | "off" | "none";
    joinIntro?: boolean;
    execApprovals?: TelegramExecApprovalConfig;
    commands?: ProviderCommandsConfig;
    customCommands?: TelegramCustomCommand[];
    botToken?: SecretInput;
    tokenFile?: string;
    groups?: Record<string, TelegramGroupConfig>;
    direct?: Record<string, TelegramDirectConfig>;
    richMessages?: boolean;
    widgets?: boolean;
    network?: TelegramNetworkConfig;
    proxy?: string;
    webhookUrl?: string;
    webhookSecret?: string;
    webhookPath?: string;
    legacyWebhook?: false | { port: number; host?: string };
    /** @deprecated Legacy input only; Doctor migrates this to legacyWebhook.host. */
    webhookHost?: string;
    /** @deprecated Legacy input only; Doctor migrates this to legacyWebhook.port. */
    webhookPort?: number;
    webhookCertPath?: string;
    actions?: TelegramActionConfig;
    threadBindings?: TelegramThreadBindingsConfig;
    linkPreview?: boolean;
    silentErrorReplies?: boolean;
    errorPolicy?: "always" | "once" | "silent";
    apiRoot?: string;
    trustedLocalFileRoots?: string[];
    autoTopicLabel?: AutoTopicLabelConfig;
  };

export type TelegramTopicConfig = Omit<CommonChannelGroupConfig, "tools" | "toolsBySender"> & {
  requireMentionInBotThreads?: boolean;
  ingest?: boolean;
  groupPolicy?: GroupPolicy;
  disableAudioPreflight?: boolean;
  agentId?: string;
  errorPolicy?: "always" | "once" | "silent";
};

export type TelegramGroupConfig = Omit<TelegramTopicConfig, "agentId"> &
  Pick<CommonChannelGroupConfig, "tools" | "toolsBySender"> & {
    topics?: Record<string, TelegramTopicConfig>;
  };

export type AutoTopicLabelConfig =
  | boolean
  | {
      enabled?: boolean;
      prompt?: string;
    };

export type TelegramDirectConfig = Omit<CommonChannelGroupConfig, "requireMention"> & {
  dmPolicy?: DmPolicy;
  topics?: Record<string, Omit<TelegramTopicConfig, "requireMentionInBotThreads">>;
  requireTopic?: boolean;
  errorPolicy?: "always" | "once" | "silent";
  autoTopicLabel?: AutoTopicLabelConfig;
};

export type TelegramConfig = MultiAccountChannelConfig<TelegramAccountConfig>;
