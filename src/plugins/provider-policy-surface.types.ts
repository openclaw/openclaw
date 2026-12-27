import type { ProviderModelProfilePolicy } from "../agents/model-profile.types.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ProviderFastModePolicyContext,
  ProviderModelAuthPolicy,
  ProviderModelAuthPolicyContext,
  ProviderModelRouteResolution,
  ProviderNativeWebSearchPolicyContext,
  ProviderNormalizeModelCatalogIdContext,
  ProviderResponseModelEquivalenceContext,
  ProviderResolveModelRoutesContext,
  ProviderToolSearchPolicyContext,
} from "../plugin-sdk/provider-model-types.js";
import type {
  ProviderApplyConfigDefaultsContext,
  ProviderNormalizeConfigContext,
  ProviderResolveConfigApiKeyContext,
} from "./provider-config-context.types.js";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "./provider-thinking.types.js";

type ProviderProjectRealtimeVoicePublicConfigContext = {
  providerConfig: Record<string, unknown>;
  config: Record<string, unknown>;
};

export type RealtimeVoicePublicClientHints = {
  modelSource?: "gateway";
  gatewayRelaySupported?: boolean;
};

export type RealtimeVoicePublicProjection = {
  config: Record<string, unknown>;
  clientHints?: RealtimeVoicePublicClientHints;
};

type EmbeddingProviderSetupInspection = {
  provider: string;
  reason: string;
  requirement?: string;
  fixHint?: string;
};

export type InspectEmbeddingProviderSetup = (params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  agentId: string;
  provider: string;
}) => EmbeddingProviderSetupInspection | null | Promise<EmbeddingProviderSetupInspection | null>;

export type ProviderPolicySurface = ProviderModelProfilePolicy & {
  resolveModelAuthPolicy?: (
    ctx: ProviderModelAuthPolicyContext,
  ) => ProviderModelAuthPolicy | undefined;
  resolveFastModeSupport?: (ctx: ProviderFastModePolicyContext) => boolean | undefined;
  resolveServiceTiers?: (ctx: ProviderFastModePolicyContext) => readonly string[] | undefined;
  deprecatedProfileIds?: readonly string[];
  normalizeConfig?: (ctx: ProviderNormalizeConfigContext) => ModelProviderConfig | null | undefined;
  applyConfigDefaults?: (
    ctx: ProviderApplyConfigDefaultsContext,
  ) => OpenClawConfig | null | undefined;
  resolveProactiveCadenceMs?: (ctx: ProviderApplyConfigDefaultsContext) => number | undefined;
  resolveConfigApiKey?: (ctx: ProviderResolveConfigApiKeyContext) => string | null | undefined;
  resolveThinkingProfile?: (
    ctx: ProviderDefaultThinkingPolicyContext,
  ) => ProviderThinkingProfile | null | undefined;
  resolveNativeWebSearch?: (ctx: ProviderNativeWebSearchPolicyContext) => boolean;
  resolveToolSearchMode?: (ctx: ProviderToolSearchPolicyContext) => "tools" | false | undefined;
  resolveModelRoutes?: (
    ctx: ProviderResolveModelRoutesContext,
  ) => ProviderModelRouteResolution | null | undefined;
  normalizeModelCatalogId?: (
    ctx: ProviderNormalizeModelCatalogIdContext,
  ) => string | null | undefined;
  isResponseModelEquivalent?: (
    ctx: ProviderResponseModelEquivalenceContext,
  ) => boolean | null | undefined;
  inspectEmbeddingProviderSetup?: InspectEmbeddingProviderSetup;
};

export type BundledProviderPolicySurface = ProviderPolicySurface & {
  supportsNativeAudioInput?: (ctx: {
    provider: string;
    modelId: string;
    api: string;
    baseUrl?: string;
  }) => boolean;
  supportsNativeVideoInput?: (ctx: {
    provider: string;
    modelId: string;
    api: string;
    baseUrl?: string;
    mimeType?: string;
    forDescriptionSkip?: boolean;
    catalogRoute?: { providerConfig?: ModelProviderConfig };
  }) => boolean;
  projectRealtimeVoicePublicProjection?: (
    ctx: ProviderProjectRealtimeVoicePublicConfigContext,
  ) => RealtimeVoicePublicProjection | null | undefined;
};
