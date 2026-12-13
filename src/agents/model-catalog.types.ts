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
  /** Native catalog owner, not a physical provider route or transferable readiness fact. */
  nativeRuntime?: string;
  id: string;
  name: string;
  provider: string;
  /** Provider-owned strongest-first picker order; internal and never projected to clients. */
  providerOrder?: number;
  alias?: string;
  api?: ModelApi;
  /** Declared task support for the exact physical route; not authorization or readiness. */
  inference?: ModelInferenceCapabilities;
  /** Private transport provenance for route matching; never project directly to clients. */
  baseUrl?: string;
  contextWindow?: number;
  contextWindows?: ModelCatalogContextWindowOption[];
  contextWindowDefault?: string;
  contextTokens?: number;
  /** Private same-route acquisition fact; never projected to clients. */
  servingContextLimit?: ModelServingContextLimit;
  /** Provider/catalog-declared total parameter count. */
  parameterCount?: number;
  /** Provider/catalog-declared developer lineage for this exact route; never inferred from ids. */
  family?: string;
  /** Visible failed-acquisition starter; sizing comes from current static or accepted owner facts. */
  contextCapacitySource?: "unaccepted-starter";
  /** Provider-declared unknown-model estimate; not an authored or curated static limit. */
  contextWindowSource?: "synthetic";
  reasoning?: boolean;
  /** Config-authored reasoning override; internal provenance, never project to clients. */
  configuredReasoning?: boolean;
  /** Concrete runtime owner of thinking policy; internal and never project to clients. */
  thinkingPolicyProvider?: string;
  /** Provider-owned effort support for this exact physical model route. */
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

/** Logical catalog rows plus the physical variants used for route selection. */
export type ModelCatalogSnapshot = {
  entries: ModelCatalogEntry[];
  routeVariants: ModelCatalogEntry[];
  /** Provider-owned outcome of each live catalog request in this generation. */
  providerOutcomes?: readonly ProviderCatalogOutcome[];
  /** Previously accepted inventory remains bound to these provider/profile identities. */
  acceptedDiscoveryOrigins?: readonly Pick<ProviderCatalogOutcome, "provider" | "profileId">[];
  /** Native discovery facts belong to their harness, independently of API-provider auth. */
  nativeProviderOutcomes?: Readonly<Record<string, readonly ProviderCatalogOutcome[]>>;
  /** Untagged harness observations, before API donor enrichment; each runtime owns its scope. */
  nativeHostRows?: Readonly<Record<string, readonly ModelCatalogEntry[]>>;
  /** The current acquisition failed while this published inventory remained available. */
  refreshFailed?: boolean;
  /** Failed discovery scopes, never errors, credentials, endpoints, or account/profile ids. */
  refreshFailures?: readonly {
    acquisition: "provider" | "native";
    /** Omitted when the failed acquisition could not identify its provider scope. */
    provider?: string;
  }[];
  /** Provider discovery is in progress; existing rows remain usable. */
  pendingProviders?: readonly string[];
  /** Static provider-hook rows captured alongside the full lifecycle generation. */
  staticEntries?: ModelCatalogEntry[];
  /**
   * `false` only when this snapshot came from a degraded load (discovery threw,
   * static or empty fallback). Absent/`true` means authoritative — consumers that
   * destroy durable state (e.g. resetting a pinned model override) must treat only
   * an explicit `false` as degraded, so unrelated hand-built snapshots stay safe.
   */
  authoritative?: boolean;
};
