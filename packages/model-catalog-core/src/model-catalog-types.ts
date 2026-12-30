import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  MODEL_DATA_APIS,
  MODEL_DATA_THINKING_FORMATS,
  MODEL_DATA_THINKING_LEVELS,
  type ModelDataCostRates,
  type ModelDataImageInputConfig,
  type ModelDataMediaInputConfig,
  type ModelDataRawPricingTier,
  type ModelDataThinkingLevelMap,
  type ModelRoutingMaxPrice,
  type ModelRoutingPercentiles,
  type ModelRoutingSortConfig,
} from "../../llm-core/src/model-data.js";
import type { ModelInferenceCapabilities } from "./model-inference-capabilities.js";

export type { DecisionAnswerCapabilities } from "./decision-answer-capabilities.js";

export type {
  ModelInferenceCapabilities,
  ModelDecisionCapabilities,
} from "./model-inference-capabilities.js";

const OPENAI_ULTRAFAST_CONTEXT_TOKENS = 260_000;

export function resolveModelServiceTierContextTokens(
  provider: string | undefined,
  serviceTier: string | undefined,
): number | undefined {
  return provider === "openai" && serviceTier === "ultrafast"
    ? OPENAI_ULTRAFAST_CONTEXT_TOKENS
    : undefined;
}

export const MODEL_CATALOG_APIS = [...MODEL_DATA_APIS] as const;

export type ModelCatalogApi = (typeof MODEL_CATALOG_APIS)[number];

export const MODEL_CATALOG_THINKING_FORMATS = [...MODEL_DATA_THINKING_FORMATS] as const;

export type ModelCatalogThinkingFormat = (typeof MODEL_CATALOG_THINKING_FORMATS)[number];

export function isModelCatalogThinkingFormat(value: string): value is ModelCatalogThinkingFormat {
  return (MODEL_CATALOG_THINKING_FORMATS as readonly string[]).includes(value);
}

export type ModelCatalogCompatConfig = {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsTemperature?: boolean;
  supportsTopP?: boolean;
  supportsInstructions?: boolean;
  cachesInstructions?: boolean;
  supportsUsageInStreaming?: boolean;
  supportsStrictMode?: boolean;
  supportsJsonSchemaResponseFormat?: boolean;
  maxTokensField?: "max_completion_tokens" | "max_tokens";
  seedField?: "seed" | "random_seed";
  emitsDsmlToolCalls?: boolean;
  emitsReasoningInContent?: boolean;
  requiresTypedUnionBranches?: boolean;
  requiresNonEmptyUserOrAssistantMessage?: boolean;
  cacheControlSystemOnly?: boolean;
  cacheControlSharedSystem?: boolean;
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  openRouterRouting?: ModelCatalogOpenRouterRouting;
  vercelGatewayRouting?: ModelCatalogVercelGatewayRouting;
  zaiToolStream?: boolean;
  cacheControlFormat?: "anthropic";
  sendSessionAffinityHeaders?: boolean;
  sendSessionIdHeader?: boolean;
  supportsEagerToolInputStreaming?: boolean;
  supportsLongCacheRetention?: boolean;
  supportsPromptCacheKey?: boolean;
  supportsResponsesContinuation?: boolean;
  supportsTools?: boolean;
  codeMode?: "preferred" | "capable";
  requiresStringContent?: boolean;
  strictMessageKeys?: boolean;
  toolSchemaProfile?: string;
  unsupportedToolSchemaKeywords?: string[];
  toolCallArgumentsEncoding?: string;
  requiresOpenAiAnthropicToolPayload?: boolean;
  thinkingFormat?: ModelCatalogThinkingFormat;
  supportedReasoningEfforts?: string[];
  supportedServiceTiers?: string[];
  reasoningEffortMap?: Record<string, string>;
  visibleReasoningDetailTypes?: string[];
  defaultThinkingLevel?: string;
  thinkingLevels?: string[];
  adaptiveThinking?: boolean;
  thinkingRequired?: boolean;
  thinkingLevelLabels?: Record<string, string>;
};

export type ModelCatalogOpenRouterRouting = {
  allow_fallbacks?: boolean;
  require_parameters?: boolean;
  data_collection?: "deny" | "allow";
  zdr?: boolean;
  enforce_distillable_text?: boolean;
  order?: string[];
  only?: string[];
  ignore?: string[];
  quantizations?: string[];
  sort?: string | ModelRoutingSortConfig;
  max_price?: ModelRoutingMaxPrice;
  preferred_min_throughput?: number | ModelRoutingPercentiles;
  preferred_max_latency?: number | ModelRoutingPercentiles;
};

export type ModelCatalogVercelGatewayRouting = {
  only?: string[];
  order?: string[];
};

export type ModelCatalogImageInputConfig = ModelDataImageInputConfig;

export type ModelCatalogMediaInputConfig = ModelDataMediaInputConfig;

const MODEL_FAMILY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MODEL_FAMILY_MAX_LENGTH = 64;

export function normalizeModelFamily(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const family = value.trim().toLowerCase();
  return family.length <= MODEL_FAMILY_MAX_LENGTH && MODEL_FAMILY_PATTERN.test(family)
    ? family
    : undefined;
}

export const MODEL_CATALOG_INPUTS = ["text", "image", "video", "document"] as const;
export type ModelCatalogInput = (typeof MODEL_CATALOG_INPUTS)[number];
export const MODEL_CATALOG_THINKING_LEVELS = [...MODEL_DATA_THINKING_LEVELS] as const;
export type ModelCatalogThinkingLevel = (typeof MODEL_CATALOG_THINKING_LEVELS)[number];
export type ModelCatalogThinkingLevelMap = ModelDataThinkingLevelMap;

const OPENAI_THINKING_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "openai-chatgpt-responses",
  "azure-openai-responses",
]);

export function resolveOpenAIThinkingApi(api: unknown): string | undefined {
  if (typeof api !== "string") {
    return undefined;
  }
  const sourceApi = api.replace(/^openclaw-(.+)-transport$/u, "$1");
  return OPENAI_THINKING_APIS.has(sourceApi) ? sourceApi : undefined;
}

export const THINKING_PROFILE_COMPAT_FIELDS = [
  "defaultThinkingLevel",
  "thinkingLevels",
  "adaptiveThinking",
  "thinkingRequired",
  "thinkingLevelLabels",
] as const satisfies readonly (keyof ModelCatalogCompatConfig)[];

export function ownsThinkingProfile(
  compat: { defaultThinkingLevel?: string; thinkingLevels?: readonly string[] } | null | undefined,
): boolean {
  return compat?.defaultThinkingLevel !== undefined || (compat?.thinkingLevels?.length ?? 0) > 0;
}

export function listDeclaredModelThinkingLevels(model: {
  api?: string | null;
  compat?: unknown;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): ModelCatalogThinkingLevel[] {
  const compat = asOptionalRecord(model.compat);
  const format = compat?.thinkingFormat;
  const efforts = compat?.supportedReasoningEfforts;
  if (
    format === "qwen" ||
    format === "zai" ||
    compat?.supportsReasoningEffort === false ||
    (Array.isArray(efforts) ? efforts.length === 0 : format === "qwen-chat-template")
  ) {
    return [];
  }
  const declared = new Set<string>(listMappedModelThinkingLevels(model));
  for (const [level, value] of Object.entries(model.thinkingLevelMap ?? {})) {
    if (value != null) {
      declared.add(level);
    }
  }
  for (const effort of Array.isArray(efforts) ? efforts : []) {
    if (typeof effort === "string") {
      declared.add(effort.trim() === "none" ? "off" : effort.trim());
    }
  }
  return MODEL_CATALOG_THINKING_LEVELS.filter((level) => declared.has(level));
}

export function listMappedModelThinkingLevels(model: {
  api?: string | null;
  compat?: unknown;
}): ModelCatalogThinkingLevel[] {
  const compat = asOptionalRecord(model.compat);
  const efforts = compat?.supportedReasoningEfforts;
  const api = resolveOpenAIThinkingApi(model.api);
  const format = compat?.thinkingFormat;
  const binaryOnly = format === "qwen" || format === "qwen-chat-template" || format === "zai";
  if (
    !api ||
    (api === "openai-completions" && binaryOnly) ||
    compat?.supportsReasoningEffort === false ||
    (Array.isArray(efforts) && efforts.length === 0)
  ) {
    return [];
  }
  const mapping = asOptionalRecord(compat?.reasoningEffortMap);
  const accepted = Array.isArray(efforts)
    ? efforts.flatMap((effort) => (typeof effort === "string" ? [effort.trim()] : []))
    : undefined;
  const canonical = new Map<string, string>();
  for (const [level, effort] of Object.entries(mapping ?? {})) {
    const key = level.trim().toLowerCase();
    if (typeof effort === "string" && (level === key || !canonical.has(key))) {
      canonical.set(key, effort.trim());
    }
  }
  const mapped = new Set(
    [...canonical].flatMap(([level, effort]) =>
      effort && (effort !== "none" || !accepted || accepted.includes(effort)) ? [level] : [],
    ),
  );
  return MODEL_CATALOG_THINKING_LEVELS.filter((level) => mapped.has(level));
}

export function listMappedAdvancedThinkingLevels(
  model: Parameters<typeof listMappedModelThinkingLevels>[0],
) {
  return listMappedModelThinkingLevels(model).filter(
    (level) => level === "xhigh" || level === "max",
  );
}

export type ModelCatalogDiscovery = "static" | "refreshable" | "runtime";
export const MODEL_CATALOG_STATUSES = ["available", "preview", "deprecated", "disabled"] as const;
export type ModelCatalogStatus = (typeof MODEL_CATALOG_STATUSES)[number];
export type ModelCatalogSource =
  | "manifest"
  | "provider-index"
  | "cache"
  | "config"
  | "runtime-refresh";

export type UnifiedModelCatalogKind =
  | "text"
  | "voice"
  | "image_generation"
  | "video_generation"
  | "music_generation";

export type UnifiedModelCatalogSource =
  | "manifest"
  | "provider-index"
  | "static"
  | "live"
  | "cache"
  | "configured"
  | "runtime-refresh";

export type UnifiedModelCatalogEntry<TCapabilities = unknown> = {
  kind: UnifiedModelCatalogKind;
  provider: string;
  model: string;
  label?: string;
  source: UnifiedModelCatalogSource;
  default?: boolean;
  configured?: boolean;
  capabilities?: TCapabilities;
  modes?: readonly string[];
  authEnvVars?: readonly string[];
  docsPath?: string;
  fetchedAt?: number;
  expiresAt?: number;
  warnings?: readonly string[];
};

export type ModelCatalogTieredCost = ModelDataRawPricingTier;

export type ModelCatalogCost = Partial<ModelDataCostRates> & {
  tieredPricing?: ModelCatalogTieredCost[];
};

export type ModelCatalogContextWindowOption = {
  id: string;
  label: string;
  contextWindow: number;
};

export const MODEL_CATALOG_MAX_CONTEXT_WINDOWS = 16;

export type ModelCatalogModel = {
  id: string;
  inference?: ModelInferenceCapabilities;
  name?: string;
  api?: ModelCatalogApi;
  baseUrl?: string;
  headers?: Record<string, string>;
  input?: ModelCatalogInput[];
  reasoning?: boolean;
  contextWindow?: number;
  contextWindows?: ModelCatalogContextWindowOption[];
  contextWindowDefault?: string;
  contextTokens?: number;
  parameterCount?: number;
  family?: string;
  maxTokens?: number;
  thinkingLevelMap?: ModelCatalogThinkingLevelMap;
  cost?: ModelCatalogCost;
  compat?: ModelCatalogCompatConfig;
  upstreamModel?: string;
  mediaInput?: ModelCatalogMediaInputConfig;
  status?: ModelCatalogStatus;
  statusReason?: string;
  replaces?: string[];
  replacedBy?: string;
  tags?: string[];
};

export type ModelCatalogProvider = {
  authScope?: "agent" | "plugin";
  baseUrl?: string;
  api?: ModelCatalogApi;
  headers?: Record<string, string>;
  family?: string;
  defaultModel?: string;
  defaultUtilityModel?: string;
  defaultUtilityModels?: Record<string, string>;
  recommendedModels?: string[];
  models: ModelCatalogModel[];
};

export type ModelCatalogAlias = {
  provider: string;
  api?: ModelCatalogApi;
  baseUrl?: string;
};

export type ModelCatalogSuppression = {
  provider: string;
  model: string;
  reason?: string;
  retirement?: { replacedBy?: string };
  when?: {
    baseUrlHosts?: string[];
    providerConfigApiIn?: string[];
  };
};

export type ModelCatalog = {
  modelsDev?: Record<string, string>;
  providers?: Record<string, ModelCatalogProvider>;
  aliases?: Record<string, ModelCatalogAlias>;
  suppressions?: ModelCatalogSuppression[];
  discovery?: Record<string, ModelCatalogDiscovery>;
  configuredEndpointDiscovery?: string[];
  runtimeAugment?: boolean;
};

export type NormalizedModelCatalogRow = Omit<ModelCatalogModel, "upstreamModel"> & {
  provider: string;
  ref: string;
  mergeKey: string;
  name: string;
  source: ModelCatalogSource;
  input: ModelCatalogInput[];
  reasoning: boolean;
  status: ModelCatalogStatus;
};
