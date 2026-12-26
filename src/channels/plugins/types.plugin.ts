import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { OperatorScope } from "../../gateway/operator-scopes.js";
import type { ChannelMessageAdapterShape } from "../message/types.js";
import type { ChannelSetupPlugin } from "./setup-wizard-types.js";
import type {
  ChannelApprovalCapability,
  ChannelAuthAdapter,
  ChannelBotSettingsAdapter,
  ChannelCommandAdapter,
  ChannelConfigAdapter,
  ChannelConversationBindingSupport,
  ChannelDoctorAdapter,
  ChannelDirectoryAdapter,
  ChannelResolverAdapter,
  ChannelElevatedAdapter,
  ChannelGatewayAdapter,
  ChannelGatewayAdapterV2,
  ChannelGroupAdapter,
  ChannelHeartbeatAdapter,
  ChannelLifecycleAdapter,
  ChannelOutboundAdapter,
  ChannelPairingAdapter,
  ChannelSecretsAdapter,
  ChannelSecurityAdapter,
  ChannelStatusAdapter,
  ChannelAllowlistAdapter,
  ChannelConfiguredBindingProvider,
} from "./types.adapters.js";
import type { ChannelConfigSchema } from "./types.config.js";
import type {
  ChannelAgentTool,
  ChannelAgentToolFactory,
  ChannelAgentPromptAdapter,
  ChannelMentionAdapter,
  ChannelMessageActionAdapter,
  ChannelMessagingAdapter,
  ChannelStreamingAdapter,
  ChannelThreadingAdapter,
} from "./types.core.js";

type ChannelGatewayMethodDescriptor = {
  name: string;
  scope?: OperatorScope;
  description?: string;
};

type ChannelIdentityLinkAdapter = {
  prepare: (
    cfg: OpenClawConfig,
    accountId: string,
  ) => Promise<
    | {
        isCurrent: (cfg: OpenClawConfig) => boolean;
        authorizationUrl: (params: { state: string; redirectUri: string }) => string;
        exchange: (params: {
          code: string;
          redirectUri: string;
          signal: AbortSignal;
          assertCurrent: () => void;
        }) => Promise<{ senderId: string }>;
      }
    | undefined
  >;
};

export type ChannelPlugin<
  // oxlint-disable-next-line typescript/no-explicit-any
  ResolvedAccount = any,
  Probe = unknown,
  Audit = unknown,
  GatewayVersion extends 1 | 2 = 1,
> = Omit<ChannelSetupPlugin, "config"> & {
  defaults?: {
    queue?: {
      debounceMs?: number;
    };
  };
  reload?: {
    configPrefixes: string[];
    noopPrefixes?: string[];
    accountScopedRestart?: boolean;
  };
  config: ChannelConfigAdapter<ResolvedAccount>;
  configSchema?: ChannelConfigSchema;
  pairing?: ChannelPairingAdapter;
  security?: ChannelSecurityAdapter<ResolvedAccount>;
  groups?: ChannelGroupAdapter;
  mentions?: ChannelMentionAdapter;
  outbound?: ChannelOutboundAdapter;
  status?: ChannelStatusAdapter<ResolvedAccount, Probe, Audit>;
  gatewayMethods?: string[];
  gatewayMethodDescriptors?: ChannelGatewayMethodDescriptor[];
  gateway?: GatewayVersion extends 2
    ? ChannelGatewayAdapterV2<ResolvedAccount>
    : ChannelGatewayAdapter<ResolvedAccount>;
  auth?: ChannelAuthAdapter;
  identityLink?: ChannelIdentityLinkAdapter;
  approvalCapability?: ChannelApprovalCapability;
  elevated?: ChannelElevatedAdapter;
  commands?: ChannelCommandAdapter;
  lifecycle?: ChannelLifecycleAdapter;
  botSettings?: ChannelBotSettingsAdapter;
  secrets?: ChannelSecretsAdapter;
  allowlist?: ChannelAllowlistAdapter;
  doctor?: ChannelDoctorAdapter;
  bindings?: ChannelConfiguredBindingProvider;
  conversationBindings?: ChannelConversationBindingSupport;
  streaming?: ChannelStreamingAdapter;
  threading?: ChannelThreadingAdapter;
  message?: ChannelMessageAdapterShape;
  messaging?: ChannelMessagingAdapter;
  agentPrompt?: ChannelAgentPromptAdapter;
  directory?: ChannelDirectoryAdapter;
  resolver?: ChannelResolverAdapter;
  actions?: ChannelMessageActionAdapter;
  heartbeat?: ChannelHeartbeatAdapter;
  agentTools?: ChannelAgentToolFactory | ChannelAgentTool[];
};

// oxlint-disable-next-line typescript/no-explicit-any
export type AnyChannelPlugin = ChannelPlugin<any, any, any, 1 | 2>;
