import type { ModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { ModelInferenceCapabilities } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelApi } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

/** Pure provider facts used before the host selects one model profile. */
export type ProviderModelProfileClassesContext = Readonly<{
  provider: string;
  modelId: string;
  runtime: string;
  task: "chat";
  classes: readonly string[];
}>;

/** Validated portable defaults; the provider owns their request-field spelling. */
export type ProviderModelProfileExtraParamsContext = Readonly<{
  defaults?: Readonly<{
    generation?: Readonly<{ verbosity?: "low" | "medium" | "high" }>;
    tools?: Readonly<{ parallelCalls?: boolean }>;
  }>;
  extraParams: Readonly<Record<string, unknown>>;
}>;

/** Private selected-request facts; omission means the host cannot establish applicability. */
export type ProviderFastModePolicyContext = {
  provider: string;
  modelId: string;
  api?: string;
  baseUrl?: string;
  authMode?: string;
  runtimeId?: string;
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

/** A concrete provider route. Order expresses provider default, never credential precedence. */
export type ProviderModelRouteAuthRequirement = "api-key" | "subscription";
/** Secret-free credential facts used by the provider to select and constrain its route. */
export type ProviderModelAuthPolicyContext = {
  provider: string;
  mode?: string;
  authFlow?: string;
  /** Requested non-chat operation (for example, image-generation or embedding). */
  capability?: string;
  api?: string;
  baseUrl?: string;
};

export type ProviderModelAuthPolicy = {
  /** Null means this credential has no inference authorization. */
  authRequirement: ProviderModelRouteAuthRequirement | null;
  compatible: boolean;
  incompatibilityReason?: string;
};
export type ProviderRouteOverridePresence = "none" | "present";
export type ProviderModelRouteRuntimePolicy = {
  /** Agent runtime ids that can reproduce this route without losing transport behavior. */
  compatibleIds: readonly string[];
};

export type ProviderModelRouteCandidate = {
  api: ModelApi;
  baseUrl: string;
  authRequirement: ProviderModelRouteAuthRequirement;
  /** Capabilities of this exact physical route, not inherited chat or billing facts. */
  inference?: ModelInferenceCapabilities;
  /** Secret-free summary of request behavior the selected runtime must reproduce. */
  requestTransportOverrides: ProviderRouteOverridePresence;
  /** Provider-owned native-runtime compatibility for this concrete route. */
  runtimePolicy?: ProviderModelRouteRuntimePolicy;
};

export type ProviderModelRouteResolution =
  | {
      kind: "routes";
      routes: readonly [ProviderModelRouteCandidate, ...ProviderModelRouteCandidate[]];
      /** Preference for automatic selection only when both authentication classes are eligible. */
      preferredAuthRequirement?: ProviderModelRouteAuthRequirement;
      /** Automatic selection stays on one authentication class; crossing classes requires an explicit auth order. */
      keepAuthRequirement?: boolean;
      /** Advisory only; authored agentRuntime policy remains authoritative. */
      defaultRuntimeId?: string;
    }
  | {
      kind: "indeterminate";
      /** Advisory only; preserves the provider's implicit runtime while route facts are absent. */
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
  /** Requested non-chat operation; resolve its route before credential selection. */
  capability?: string;
  /** Effective secret-free request behavior for this provider/model pair. */
  requestTransportOverrides?: ProviderRouteOverridePresence;
  configuredModel?: ProviderModelRouteSource;
  configuredProvider?: ProviderModelRouteSource;
  /** Prepared consumer intent; credentials and runtime compatibility remain independently owned. */
  routeIntent?: {
    runtimeId?: string;
    authRequirement?: ProviderModelRouteAuthRequirement;
    source: "explicit" | "inherited";
  };
  /** Environment view; the provider owns interpretation of its variables. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Physical route facts for one logical model; input order is not preference. */
  observedRoutes?: readonly ProviderModelRouteSource[];
};

export type ProviderNormalizeModelCatalogIdContext = ModelCatalogRef;

/** Compares reported response identity without rewriting authored route identity. */
export type ProviderResponseModelEquivalenceContext = {
  provider: string;
  requestedModelId: string;
  responseModelId: string;
};

/** Provider-owned default for one resolved inference route; never an authored config setting. */
export type ProviderToolSearchPolicyContext = {
  provider: string;
  modelId: string;
  api: string;
  baseUrl?: string;
};

/** Provider-owned hosted search eligibility for one resolved inference route. */
export type ProviderNativeWebSearchPolicyContext = {
  config?: OpenClawConfig;
  provider: string;
  modelId?: string;
  api?: string;
  baseUrl?: string;
  /** Secret-free selected-route facts; omission cannot establish eligibility. */
  modelParams?: Record<string, unknown>;
};
