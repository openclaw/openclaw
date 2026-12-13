import type { ChannelPreviewStreamingConfig } from "./types.base.js";
import type {
  ChannelBotInteractionConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
} from "./types.channel-messaging-common.js";
import type { SecretInput } from "./types.secrets.js";

export type MSTeamsWebhookConfig = {
  /** @deprecated Type-only until the next SDK major; Doctor migrates this to legacyWebhook.port. */
  port?: number;
  path?: string;
};

export type MSTeamsCloudName = "Public" | "USGov" | "USGovDoD" | "China";

export type MSTeamsSsoConfig = {
  enabled?: boolean;
  connectionName?: string;
};

export type MSTeamsReplyStyle = "thread" | "top-level";

export type MSTeamsChannelConfig = Pick<
  CommonChannelGroupConfig,
  "requireMention" | "tools" | "toolsBySender"
> & {
  requireMentionInBotThreads?: boolean;
  replyStyle?: MSTeamsReplyStyle;
};

export type MSTeamsTeamConfig = MSTeamsChannelConfig & {
  /** Per-channel overrides. Key is conversation ID (e.g., "19:...@thread.tacv2"). */
  channels?: Record<string, MSTeamsChannelConfig>;
};

export type MSTeamsConfig = Omit<
  CommonChannelMessagingConfig<string[], string, string, ChannelPreviewStreamingConfig>,
  "mentionPatterns" | "name" | "replyToMode"
> &
  Pick<ChannelBotInteractionConfig<boolean>, "dangerouslyAllowNameMatching"> & {
    appId?: string;
    appPassword?: SecretInput;
    tenantId?: string;
    cloud?: MSTeamsCloudName;
    serviceUrl?: string;
    authType?: "secret" | "federated";
    certificatePath?: string;
    certificateThumbprint?: string;
    useManagedIdentity?: boolean;
    managedIdentityClientId?: string;
    webhook?: MSTeamsWebhookConfig;
    legacyWebhook?: false | { port: number; host?: string };
    typingIndicator?: boolean;
    mediaAllowHosts?: Array<string>;
    mediaAuthAllowHosts?: Array<string>;
    graphMediaFallback?: boolean;
    /** Default: require @mention to respond in channels/groups. */
    requireMention?: boolean;
    requireMentionInBotThreads?: boolean;
    replyStyle?: MSTeamsReplyStyle;
    teams?: Record<string, MSTeamsTeamConfig>;
    sharePointSiteId?: string;
    welcomeCard?: boolean;
    promptStarters?: string[];
    groupWelcomeCard?: boolean;
    /** Enable the Teams feedback loop (thumbs up/down) on AI-generated messages. Default: true. */
    feedbackEnabled?: boolean;
    feedbackReflection?: boolean;
    feedbackReflectionCooldownMs?: number;
    delegatedAuth?: {
      enabled?: boolean;
      scopes?: string[];
    };
    sso?: MSTeamsSsoConfig;
    accounts?: Record<
      string,
      Omit<MSTeamsConfig, "accounts" | "defaultAccount"> & { name?: string }
    >;
    defaultAccount?: string;
  };
