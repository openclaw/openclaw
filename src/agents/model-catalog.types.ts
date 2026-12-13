import type {
  ModelCatalogContextWindowOption,
  ModelCatalogStatus,
  ModelInferenceCapabilities,
} from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelDataMediaInputConfig as ModelMediaInputConfig } from "../../packages/llm-core/src/model-data.js";
import type { ModelApi } from "../config/model-config-vocabulary.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import type { OpenAIResponsesCompat, ThinkingLevelMap } from "../llm/types.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog-outcome.js";
import type { ModelServingContextLimit } from "./model-serving-context.js";

export type ModelInputType = "text" | "image" | "audio" | "video" | "document";

export type ModelCatalogEntry = {
  nativeRuntime?: string;
  id: string;
  name: string;
  provider: string;
  providerOrder?: number;
  alias?: string;
  api?: ModelApi;
  inference?: ModelInferenceCapabilities;
  baseUrl?: string;
  contextWindow?: number;
  contextWindows?: ModelCatalogContextWindowOption[];
  contextWindowDefault?: string;
  contextTokens?: number;
  servingContextLimit?: ModelServingContextLimit;
  parameterCount?: number;
  family?: string;
  contextCapacitySource?: "unaccepted-starter";
  contextWindowSource?: "synthetic";
  reasoning?: boolean;
  configuredReasoning?: boolean;
  thinkingPolicyProvider?: string;
  thinkingLevelMap?: ThinkingLevelMap;
  /**
   * Reasoning effort metadata came from the provider's live model catalog, not
   * operator config; internal provenance, never projected to clients. Providers
   * that own a runtime capability cache may replace those fields with currently
   * loaded capabilities.
   */
  catalogReasoningEfforts?: boolean;
  input?: ModelInputType[];
  params?: Record<string, unknown>;
  compat?: ModelCompatConfig & Pick<OpenAIResponsesCompat, "supportedServiceTiers">;
  mediaInput?: ModelMediaInputConfig;
  status?: ModelCatalogStatus;
  statusReason?: string;
  replaces?: string[];
  replacedBy?: string;
};

export type ModelCatalogSnapshot = {
  entries: ModelCatalogEntry[];
  routeVariants: ModelCatalogEntry[];
  providerOutcomes?: readonly ProviderCatalogOutcome[];
  acceptedDiscoveryOrigins?: readonly Pick<ProviderCatalogOutcome, "provider" | "profileId">[];
  nativeProviderOutcomes?: Readonly<Record<string, readonly ProviderCatalogOutcome[]>>;
  nativeHostRows?: Readonly<Record<string, readonly ModelCatalogEntry[]>>;
  refreshFailed?: boolean;
  refreshFailures?: readonly {
    acquisition: "provider" | "native";
    provider?: string;
  }[];
  pendingProviders?: readonly string[];
  staticEntries?: ModelCatalogEntry[];
  authoritative?: boolean;
};
