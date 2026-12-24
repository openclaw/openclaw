type SynologyChatConfigFields = {
  enabled?: boolean;
  token?: string;
  incomingUrl?: string;
  webhookUrl?: string;
  nasHost?: string;
  webhookPath?: string;
  dangerouslyAllowNameMatching?: boolean;
  dangerouslyAllowInheritedWebhookPath?: boolean;
  dmPolicy?: "open" | "allowlist" | "disabled";
  allowedUserIds?: string | string[];
  rateLimitPerMinute?: number;
  botName?: string;
  allowInsecureSsl?: boolean;
};

export interface SynologyChatChannelConfig extends SynologyChatConfigFields {
  accounts?: Record<string, SynologyChatConfigFields>;
}

export type ResolvedSynologyChatAccount = Required<
  Omit<SynologyChatConfigFields, "allowedUserIds">
> & {
  accountId: string;
  webhookPathSource: "default" | "inherited-base" | "explicit";
  allowedUserIds: string[];
};

export interface SynologyWebhookPayload {
  token: string;
  channel_id?: string;
  channel_name?: string;
  user_id: string;
  username: string;
  post_id?: string;
  timestamp?: string;
  text: string;
  trigger_word?: string;
}
