import type { ContextVisibilityMode, GroupPolicy } from "./types.base.js";
import type { ChannelBotLoopProtectionConfig } from "./types.bot-loop-protection.js";
import type { ChannelHeartbeatVisibilityConfig } from "./types.channel-health.js";
import type { DiscordConfig } from "./types.discord.js";
import type { GoogleChatConfig } from "./types.googlechat.js";
import type { IMessageConfig } from "./types.imessage.js";
import type { ChannelImplicitMentionsConfig } from "./types.implicit-mentions.js";
import type { IrcConfig } from "./types.irc.js";
import type { MSTeamsConfig } from "./types.msteams.js";
import type { SignalConfig } from "./types.signal.js";
import type { SlackConfig } from "./types.slack.js";
import type { TelegramConfig } from "./types.telegram.js";
import type { WhatsAppConfig } from "./types.whatsapp.js";

export type {
  ChannelHealthMonitorConfig,
  ChannelHeartbeatVisibilityConfig,
} from "./types.channel-health.js";
export type { ChannelBotLoopProtectionConfig } from "./types.bot-loop-protection.js";
export type { ChannelImplicitMentionsConfig } from "./types.implicit-mentions.js";

export type ChannelDefaultsConfig = {
  /** @deprecated Doctor-only legacy input. */
  heartbeat?: ChannelHeartbeatVisibilityConfig;
  groupPolicy?: GroupPolicy;
  contextVisibility?: ContextVisibilityMode;
  /** @deprecated Doctor input only; use automation delivery policy. */
  heartbeatVisibility?: ChannelHeartbeatVisibilityConfig;
  botLoopProtection?: ChannelBotLoopProtectionConfig;
  implicitMentions?: ChannelImplicitMentionsConfig;
};

export type ChannelModelByChannelConfig = Record<string, Record<string, string>>;

type OpenWorldChannelConfig = ReturnType<typeof JSON.parse>;

export interface ChannelsConfig {
  defaults?: ChannelDefaultsConfig;
  modelByChannel?: ChannelModelByChannelConfig;
  discord?: DiscordConfig;
  googlechat?: GoogleChatConfig;
  imessage?: IMessageConfig;
  irc?: IrcConfig;
  msteams?: MSTeamsConfig;
  signal?: SignalConfig;
  slack?: SlackConfig;
  telegram?: TelegramConfig;
  whatsapp?: WhatsAppConfig;
  [key: string]: OpenWorldChannelConfig;
}
