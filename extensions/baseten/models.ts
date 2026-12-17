import {
  buildManifestModelProviderConfig,
  readManifestProviderDefaultModelRef,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import {
  resolveDefaultModelMaxTokens,
  type ModelCompatConfig,
  type ModelDefinitionConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  asNonArrayRecord,
  asOptionalRecord,
  asPositiveSafeInteger,
  filterStringEntries,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { BASETEN_BINARY_TEMPLATE_DEFAULT_THINKING_LEVEL } from "./model-profiles/binary-template.generated.js";
import { BASETEN_GLM_52_DEFAULT_THINKING_LEVEL } from "./model-profiles/glm-5-2.generated.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { BASETEN_GLM_52_MODEL_IDS, BASETEN_NEMOTRON_ID } from "./provider-policy-api.js";

const declaredCatalog = manifest.modelCatalog.providers.baseten;
export const BASETEN_DECISION_MODEL_IDS = new Set(
  declaredCatalog.models
    .filter((model) => model.inference?.chat === false)
    .map((model) => model.id),
);
const BASETEN_MANIFEST_CATALOG = {
  ...declaredCatalog,
  models: declaredCatalog.models.filter((model) => model.inference?.chat !== false),
};
const BASETEN_MODEL_COMPAT = new Map(
  buildManifestModelProviderConfig({
    providerId: "baseten",
    catalog: BASETEN_MANIFEST_CATALOG,
  }).models.map(({ id, compat }) => [id, compat]),
);
const DEFAULT_CONTEXT_WINDOW = 128_000;

// Account-only template IDs share the transport default. Only the exact
// bundled Nemotron ID also has profile ownership during model selection.
const BINARY_TEMPLATE_MODEL_IDS = new Set([
  "zai-org/glm-4.7",
  "moonshotai/kimi-k2.6",
  "moonshotai/kimi-k2.7-code",
  BASETEN_NEMOTRON_ID.toLowerCase(),
]);

const GLM_52_IDS = new Set(BASETEN_GLM_52_MODEL_IDS.map((id) => id.toLowerCase()));
const BINARY_PROFILE = {
  levels: [{ id: "off" }, { id: "low", label: "on" }],
  defaultLevel: BASETEN_BINARY_TEMPLATE_DEFAULT_THINKING_LEVEL,
} as const;
const GLM_52_PROFILE = {
  levels: [{ id: "off" }, { id: "high" }, { id: "max" }],
  defaultLevel: BASETEN_GLM_52_DEFAULT_THINKING_LEVEL,
} as const;

const BASE_COMPAT: ModelCompatConfig = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: true,
  supportsTools: true,
  maxTokensField: "max_tokens",
};

export const BASETEN_BASE_URL = BASETEN_MANIFEST_CATALOG.baseUrl;
export const BASETEN_DEFAULT_MODEL_ID = BASETEN_MANIFEST_CATALOG.defaultModel;
export const BASETEN_DEFAULT_MODEL_REF = readManifestProviderDefaultModelRef(manifest, "baseten")!;
export const BASETEN_MODEL_CATALOG = BASETEN_MANIFEST_CATALOG.models;

export function basetenChatTemplateProfile(modelId: string) {
  const id = modelId.trim().toLowerCase();
  if (GLM_52_IDS.has(id)) {
    return GLM_52_PROFILE;
  }
  return BINARY_TEMPLATE_MODEL_IDS.has(id) ? BINARY_PROFILE : undefined;
}

export function usesBasetenChatTemplateThinking(modelId: string): boolean {
  return basetenChatTemplateProfile(modelId) !== undefined;
}

export function buildBasetenModelCompat(modelId: string): ModelCompatConfig {
  return {
    ...BASE_COMPAT,
    ...BASETEN_MODEL_COMPAT.get(modelId),
  };
}

export function buildStaticBasetenModels(): ModelDefinitionConfig[] {
  return buildManifestModelProviderConfig({
    providerId: "baseten",
    catalog: BASETEN_MANIFEST_CATALOG,
  }).models.map((model) => Object.assign(model, { compat: buildBasetenModelCompat(model.id) }));
}

function readPerTokenPrice(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
    return undefined;
  }
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number >= 0
    ? Number((number * 1_000_000).toFixed(9))
    : undefined;
}

function projectLiveModel(
  row: Record<string, unknown>,
  fallback: ModelDefinitionConfig | undefined,
): ModelDefinitionConfig | undefined {
  if (row.object !== undefined && row.object !== "model") {
    return undefined;
  }
  const id = normalizeOptionalString(row.id);
  if (!id || id.startsWith("decision-models/")) {
    return undefined;
  }

  const hasLiveFeatures = Array.isArray(row.supported_features);
  const features = new Set(filterStringEntries(row.supported_features));
  const pricing = asNonArrayRecord(row.pricing);
  const inputPrice = readPerTokenPrice(pricing.prompt);
  const outputPrice = readPerTokenPrice(pricing.completion);
  const cacheReadPrice = readPerTokenPrice(pricing.input_cache_read);
  const contextWindow =
    asPositiveSafeInteger(Number(row.context_length)) ??
    fallback?.contextWindow ??
    DEFAULT_CONTEXT_WINDOW;
  const hasDocumentedSparseFeatures =
    ["deepseek-ai/DeepSeek-V4.1-Flash", "deepseek-ai/DeepSeek-V4-Pro-0813"].includes(id) &&
    ["tools", "reasoning", "json_mode", "structured_outputs"].every((feature) =>
      features.has(feature),
    );
  const fallbackCompat = fallback?.compat ?? buildBasetenModelCompat(id);
  const supportsReasoningEffort =
    features.has("reasoning_effort") ||
    (hasDocumentedSparseFeatures && fallbackCompat.supportsReasoningEffort === true);
  let compat = fallbackCompat;
  if (hasLiveFeatures) {
    compat = { ...fallbackCompat, supportsReasoningEffort };
    if (!supportsReasoningEffort) {
      delete compat.supportedReasoningEfforts;
      delete compat.reasoningEffortMap;
    }
  }

  return {
    id,
    name: normalizeOptionalString(row.name) ?? fallback?.name ?? id,
    reasoning: hasLiveFeatures
      ? features.has("reasoning") || supportsReasoningEffort
      : (fallback?.reasoning ?? false),
    input: hasLiveFeatures
      ? features.has("vision") || (hasDocumentedSparseFeatures && fallback?.input.includes("image"))
        ? ["text", "image"]
        : ["text"]
      : (fallback?.input ?? ["text"]),
    cost: {
      input: inputPrice ?? fallback?.cost.input ?? 0,
      output: outputPrice ?? fallback?.cost.output ?? 0,
      cacheRead: cacheReadPrice ?? fallback?.cost.cacheRead ?? 0,
      cacheWrite: fallback?.cost.cacheWrite ?? 0,
    },
    contextWindow,
    maxTokens:
      asPositiveSafeInteger(Number(row.max_completion_tokens)) ??
      fallback?.maxTokens ??
      resolveDefaultModelMaxTokens(contextWindow),
    compat,
  };
}

export function projectBasetenLiveModels(rows: readonly unknown[]): ModelDefinitionConfig[] {
  const fallbacks = new Map(buildStaticBasetenModels().map((model) => [model.id, model]));
  const seen = new Set<string>();
  const models: ModelDefinitionConfig[] = [];
  for (const value of rows) {
    const row = asOptionalRecord(value);
    if (!row) {
      continue;
    }
    const model = projectLiveModel(row, fallbacks.get(String(row.id)));
    if (!model || seen.has(model.id)) {
      continue;
    }
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

export function resolveBasetenDynamicModel(modelId: string) {
  const id = modelId.trim();
  if (
    !id ||
    id.startsWith("decision-models/") ||
    BASETEN_MODEL_CATALOG.some((model) => model.id === id)
  ) {
    return undefined;
  }
  return {
    id,
    name: id,
    provider: "baseten",
    api: "openai-completions" as const,
    baseUrl: BASETEN_BASE_URL,
    reasoning: false,
    input: ["text"] as Array<"text" | "image">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: resolveDefaultModelMaxTokens(DEFAULT_CONTEXT_WINDOW),
    compat: buildBasetenModelCompat(id),
  };
}
