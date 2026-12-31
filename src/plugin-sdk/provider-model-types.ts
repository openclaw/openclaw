import type { ModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { ModelInferenceCapabilities } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelApi } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export type {
  ProviderModelProfileClassesContext,
  ProviderModelProfileExtraParamsContext,
} from "../agents/model-profile.types.js";

export type ProviderFastModePolicyContext = {
  provider: string;
  modelId: string;
  api?: string;
  baseUrl?: string;
  authMode?: string;
  runtimeId?: string;
  supportedServiceTiers?: readonly string[];
  modelParams?: Record<string, unknown>;
  params?: Record<string, unknown>;
  requestCapabilities: {
    endpointClass: string;
    allowsAnthropicServiceTier: boolean;
  };
};

export type {
  ModelApi,
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "../config/types.models.js";
export type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";

export type ProviderModelRouteSource = {
  api?: ModelApi | null;
  baseUrl?: unknown;
};

export type ProviderModelRouteAuthRequirement = "api-key" | "subscription";
export type ProviderModelAuthPolicyContext = {
  provider: string;
  mode?: string;
  authFlow?: string;
  capability?: string;
  api?: string;
  baseUrl?: string;
};

export type ProviderModelAuthPolicy = {
  authRequirement: ProviderModelRouteAuthRequirement | null;
  compatible: boolean;
  incompatibilityReason?: string;
};
export type ProviderRouteOverridePresence = "none" | "present";
export type ProviderModelRouteRuntimePolicy = {
  compatibleIds: readonly string[];
};

export type ProviderModelRouteCandidate = {
  api: ModelApi;
  baseUrl: string;
  authRequirement: ProviderModelRouteAuthRequirement;
  inference?: ModelInferenceCapabilities;
  requestTransportOverrides: ProviderRouteOverridePresence;
  runtimePolicy?: ProviderModelRouteRuntimePolicy;
};

export type ProviderModelRouteResolution =
  | {
      kind: "routes";
      routes: readonly [ProviderModelRouteCandidate, ...ProviderModelRouteCandidate[]];
      preferredAuthRequirement?: ProviderModelRouteAuthRequirement;
      keepAuthRequirement?: boolean;
      defaultRuntimeId?: string;
    }
  | {
      kind: "indeterminate";
      defaultRuntimeId?: string;
    }
  | {
      kind: "incompatible";
      code: string;
      message: string;
    };

export type ProviderResolveModelRoutesContext = {
  provider: string;
  modelId?: string;
  capability?: string;
  requestTransportOverrides?: ProviderRouteOverridePresence;
  configuredModel?: ProviderModelRouteSource;
  configuredProvider?: ProviderModelRouteSource;
  routeIntent?: {
    runtimeId?: string;
    authRequirement?: ProviderModelRouteAuthRequirement;
    source: "explicit" | "inherited";
  };
  env?: Readonly<Record<string, string | undefined>>;
  observedRoutes?: readonly ProviderModelRouteSource[];
};

export type ProviderNormalizeModelCatalogIdContext = ModelCatalogRef;

export type ProviderResponseModelEquivalenceContext = {
  provider: string;
  requestedModelId: string;
  responseModelId: string;
};

export type ProviderToolSearchPolicyContext = {
  provider: string;
  modelId: string;
  api: string;
  baseUrl?: string;
};

export type ProviderNativeWebSearchPolicyContext = {
  config?: OpenClawConfig;
  provider: string;
  modelId?: string;
  api?: string;
  baseUrl?: string;
  modelParams?: Record<string, unknown>;
};
