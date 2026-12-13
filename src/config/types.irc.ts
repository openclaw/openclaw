import type {
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";

export type IrcAccountConfig = Omit<CommonChannelMessagingConfig, "mentionPatterns"> & {
  host?: string;
  port?: number;
  tls?: boolean;
  nick?: string;
  username?: string;
  realname?: string;
  password?: string;
  passwordFile?: string;
  nickserv?: {
    enabled?: boolean;
    service?: string;
    password?: string;
    passwordFile?: string;
    register?: boolean;
    registerEmail?: string;
  };
  channels?: string[];
  textChunkLimit?: number;
  groups?: Record<string, CommonChannelGroupConfig>;
};

export type IrcConfig = MultiAccountChannelConfig<IrcAccountConfig>;
