import type { ReactionLevel } from "../utils/reaction-level.js";
import type { ReplyToMode } from "./types.base.js";
import type {
  ChannelReactionConfig,
  ChannelReadReceiptConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";
import type { ChannelImplicitMentionsConfig } from "./types.implicit-mentions.js";

export type SignalReactionNotificationMode = "off" | "own" | "all" | "allowlist";
export type SignalReactionLevel = ReactionLevel;
export type SignalTransportConfig =
  | {
      kind: "managed-native";
      configPath?: string;
      socketPath?: string;
      url?: string;
      httpHost?: string;
      httpPort?: number;
      cliPath?: string;
      startupTimeoutMs?: number;
      receiveMode?: "on-start" | "manual";
      ignoreStories?: boolean;
    }
  | {
      kind: "external-native";
      url: string;
    }
  | {
      kind: "container";
      url: string;
    };

export type SignalGroupConfig = Pick<
  CommonChannelGroupConfig,
  "requireMention" | "tools" | "toolsBySender"
> & {
  ingest?: boolean;
  includeOtherMembersHistoryImages?: boolean;
};

export type SignalAccountConfig = Omit<CommonChannelMessagingConfig, "mentionPatterns"> &
  ChannelReadReceiptConfig &
  ChannelReactionConfig<SignalReactionNotificationMode, SignalReactionLevel, never, true> & {
    account?: string;
    accountUuid?: string;
    transport?: SignalTransportConfig;
    ignoreAttachments?: boolean;
    aliases?: Record<string, string>;
    groups?: Record<string, SignalGroupConfig>;
    implicitMentions?: Pick<ChannelImplicitMentionsConfig, "quotedBot">;
    replyToModeByChatType?: Partial<Record<"direct" | "group", ReplyToMode>>;
    actions?: {
      reactions?: boolean;
    };
  };

export type SignalConfig = MultiAccountChannelConfig<SignalAccountConfig>;
