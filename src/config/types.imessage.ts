import type {
  ChannelReactionConfig,
  ChannelReadReceiptConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";

export type IMessageActionConfig = {
  reactions?: boolean;
  edit?: boolean;
  unsend?: boolean;
  reply?: boolean;
  sendWithEffect?: boolean;
  renameGroup?: boolean;
  setGroupIcon?: boolean;
  addParticipant?: boolean;
  removeParticipant?: boolean;
  leaveGroup?: boolean;
  sendAttachment?: boolean;
  polls?: boolean;
};

export type IMessageReactionNotificationMode = "off" | "own" | "all";
export type IMessageSendTransport = "auto" | "bridge" | "applescript";

export type IMessageAccountConfig = Omit<
  CommonChannelMessagingConfig,
  "mentionPatterns" | "replyToMode"
> &
  ChannelReadReceiptConfig &
  ChannelReactionConfig<IMessageReactionNotificationMode> & {
    cliPath?: string;
    dbPath?: string;
    /** Remote SSH host token for SCP attachment fetches (`host` or `user@host`). */
    remoteHost?: string;
    actions?: IMessageActionConfig;
    service?: "imessage" | "sms" | "auto";
    sendTransport?: IMessageSendTransport;
    region?: string;
    includeAttachments?: boolean;
    attachmentRoots?: string[];
    remoteAttachmentRoots?: string[];
    probeTimeoutMs?: number;
    groups?: Record<
      string,
      Omit<CommonChannelGroupConfig, "skills" | "enabled" | "allowFrom"> & {
        requireMentionInBotThreads?: boolean;
      }
    >;
    catchup?: {
      enabled?: boolean;
      maxAgeMinutes?: number;
      perRunLimit?: number;
      firstRunLookbackMinutes?: number;
      maxFailureRetries?: number;
    };
  };

export type IMessageConfig = MultiAccountChannelConfig<IMessageAccountConfig>;
