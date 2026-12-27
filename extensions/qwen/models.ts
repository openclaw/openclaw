import {
  buildManifestModelProviderConfig,
  supportsNativeStreamingUsageCompat,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { QWEN_38_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-3-8-flash.generated.js";
import { QWEN_38_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-3-8-max.generated.js";
import { QWEN_4_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/qwen-4-max.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_FLASH_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-3-8-flash.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-3-8-max.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_4_MAX_DEFAULT_THINKING_LEVELS } from "./model-profiles/token-plan-qwen-4-max.generated.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const QWEN_BASE_URL = manifest.modelCatalog.providers.qwen.baseUrl;
export const QWEN_GLOBAL_BASE_URL = QWEN_BASE_URL;
export const QWEN_CN_BASE_URL = "https://coding.dashscope.aliyuncs.com/v1";
export const QWEN_STANDARD_CN_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
export const QWEN_STANDARD_GLOBAL_BASE_URL =
  "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
export const QWEN_TOKEN_PLAN_PROVIDER_ID = "qwen-token-plan";
export const QWEN_TOKEN_PLAN_LEGACY_PROVIDER_ID = "bailian-token-plan";
export const QWEN_TOKEN_PLAN_GLOBAL_BASE_URL =
  "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
export const QWEN_TOKEN_PLAN_CN_BASE_URL =
  "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";

export const QWEN_DEFAULT_MODEL_ID = "qwen3.5-plus";
export const QWEN_36_FLASH_MODEL_ID = "qwen3.6-flash";
export const QWEN_36_PLUS_MODEL_ID = "qwen3.6-plus";
export const QWEN_37_MAX_MODEL_ID = "qwen3.7-max";
export const QWEN_37_PLUS_MODEL_ID = "qwen3.7-plus";
const QWEN_38_MODEL_IDS = new Set(["qwen3.8-max", "qwen3.8-flash"]);
export const QWEN_38_THINKING_LEVEL_IDS = ["off", "low", "medium", "xhigh"] as const;

export function isQwen38ModelId(modelId: string): boolean {
  return QWEN_38_MODEL_IDS.has(modelId.trim().toLowerCase());
}

export function resolveQwenDefault(provider: string, modelId: string) {
  const plan = provider === QWEN_TOKEN_PLAN_PROVIDER_ID;
  if (!plan && provider !== "qwen") {
    return undefined;
  }
  if (isQwen4MaxModelId(modelId)) {
    return (
      plan ? QWEN_TOKEN_PLAN_QWEN_4_MAX_DEFAULT_THINKING_LEVELS : QWEN_4_MAX_DEFAULT_THINKING_LEVELS
    ).get(modelId);
  }
  if (!isQwen38ModelId(modelId)) {
    return undefined;
  }
  // Selection and omitted-effort requests must agree even when a generated
  // default is outside this generation's supported levels.
  const level = plan
    ? (QWEN_TOKEN_PLAN_QWEN_38_MAX_DEFAULT_THINKING_LEVELS.get(modelId) ??
      QWEN_TOKEN_PLAN_QWEN_38_FLASH_DEFAULT_THINKING_LEVELS.get(modelId))
    : (QWEN_38_MAX_DEFAULT_THINKING_LEVELS.get(modelId) ??
      QWEN_38_FLASH_DEFAULT_THINKING_LEVELS.get(modelId));
  switch (level) {
    case "minimal":
      return "low" as const;
    case "high":
      return "medium" as const;
    case "max":
      return "xhigh" as const;
    default:
      return level;
  }
}

export function isQwen4MaxModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase() === "qwen4-max";
}
export const QWEN_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};
export const QWEN_DEFAULT_MODEL_REF = `qwen/${QWEN_DEFAULT_MODEL_ID}`;
export const QWEN_TOKEN_PLAN_DEFAULT_MODEL_ID = QWEN_37_PLUS_MODEL_ID;
export const QWEN_TOKEN_PLAN_DEFAULT_MODEL_REF = `${QWEN_TOKEN_PLAN_PROVIDER_ID}/${QWEN_TOKEN_PLAN_DEFAULT_MODEL_ID}`;

export function isQwenTokenPlanThinkingOnlyModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return normalized === "minimax-m2.5" || normalized.startsWith("kimi-k2.7-code");
}

export function isQwenTokenPlanDeepSeekV4ModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith("deepseek-v4");
}

export function isQwenTokenPlanKimiModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith("kimi-");
}

export function isQwenTokenPlanGlmModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith("glm-");
}

export function supportsQwenTokenPlanGlmMaxThinking(modelId: string): boolean {
  return modelId.trim().toLowerCase() === "glm-5.2";
}

const QWEN_TOKEN_PLAN_BASE_URLS = {
  global: QWEN_TOKEN_PLAN_GLOBAL_BASE_URL,
  cn: QWEN_TOKEN_PLAN_CN_BASE_URL,
} as const;

export type QwenTokenPlanRegion = keyof typeof QWEN_TOKEN_PLAN_BASE_URLS;

export function resolveQwenTokenPlanBaseUrl(region: QwenTokenPlanRegion): string {
  return QWEN_TOKEN_PLAN_BASE_URLS[region];
}

export const QWEN_TOKEN_PLAN_MODEL_CATALOG: ReadonlyArray<ModelDefinitionConfig> =
  buildManifestModelProviderConfig({
    providerId: QWEN_TOKEN_PLAN_PROVIDER_ID,
    catalog: manifest.modelCatalog.providers[QWEN_TOKEN_PLAN_PROVIDER_ID],
  }).models;

export const QWEN_MODEL_CATALOG: ReadonlyArray<ModelDefinitionConfig> =
  buildManifestModelProviderConfig({
    providerId: "qwen",
    catalog: manifest.modelCatalog.providers.qwen,
  }).models;

export function isQwenCodingPlanBaseUrl(baseUrl: string | undefined): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return false;
  }
  const hostname = URL.parse(trimmed)?.hostname.toLowerCase().replace(/\.+$/, "");
  return (
    hostname === "coding.dashscope.aliyuncs.com" ||
    hostname === "coding-intl.dashscope.aliyuncs.com"
  );
}

export function isQwen36PlusSupportedBaseUrl(_baseUrl: string | undefined): boolean {
  return true;
}

const QWEN_STANDARD_ONLY_MODEL_IDS = new Set<string>([
  QWEN_36_FLASH_MODEL_ID,
  QWEN_37_MAX_MODEL_ID,
  ...QWEN_38_MODEL_IDS,
]);

export function isQwenStandardOnlyModelId(modelId: string): boolean {
  return QWEN_STANDARD_ONLY_MODEL_IDS.has(modelId);
}

export function buildQwenModelCatalogForBaseUrl(
  baseUrl: string | undefined,
): ReadonlyArray<ModelDefinitionConfig> {
  return isQwenCodingPlanBaseUrl(baseUrl)
    ? QWEN_MODEL_CATALOG.filter((model) => !isQwenStandardOnlyModelId(model.id))
    : QWEN_MODEL_CATALOG;
}

export function isNativeQwenBaseUrl(baseUrl: string | undefined): boolean {
  return supportsNativeStreamingUsageCompat({
    providerId: "qwen",
    baseUrl,
  });
}

export function buildQwenModelDefinition(params: {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: string[];
  cost?: ModelDefinitionConfig["cost"];
  contextWindow?: number;
  maxTokens?: number;
}): ModelDefinitionConfig {
  const catalog = QWEN_MODEL_CATALOG.find((model) => model.id === params.id);
  return {
    id: params.id,
    name: params.name ?? catalog?.name ?? params.id,
    reasoning: params.reasoning ?? catalog?.reasoning ?? false,
    input:
      (params.input as ("text" | "image")[]) ?? (catalog?.input ? [...catalog.input] : ["text"]),
    cost: params.cost ?? catalog?.cost ?? QWEN_DEFAULT_COST,
    contextWindow: params.contextWindow ?? catalog?.contextWindow ?? 262_144,
    maxTokens: params.maxTokens ?? catalog?.maxTokens ?? 65_536,
  };
}

export function buildQwenDefaultModelDefinition(): ModelDefinitionConfig {
  return buildQwenModelDefinition({ id: QWEN_DEFAULT_MODEL_ID });
}

/** @deprecated Use QWEN_BASE_URL. */
export const MODELSTUDIO_BASE_URL = QWEN_BASE_URL;
/** @deprecated Use QWEN_GLOBAL_BASE_URL. */
export const MODELSTUDIO_GLOBAL_BASE_URL = QWEN_GLOBAL_BASE_URL;
/** @deprecated Use QWEN_CN_BASE_URL. */
export const MODELSTUDIO_CN_BASE_URL = QWEN_CN_BASE_URL;
/** @deprecated Use QWEN_STANDARD_CN_BASE_URL. */
export const MODELSTUDIO_STANDARD_CN_BASE_URL = QWEN_STANDARD_CN_BASE_URL;
/** @deprecated Use QWEN_STANDARD_GLOBAL_BASE_URL. */
export const MODELSTUDIO_STANDARD_GLOBAL_BASE_URL = QWEN_STANDARD_GLOBAL_BASE_URL;
/** @deprecated Use QWEN_DEFAULT_MODEL_ID. */
export const MODELSTUDIO_DEFAULT_MODEL_ID = QWEN_DEFAULT_MODEL_ID;
/** @deprecated Use QWEN_DEFAULT_COST. */
export const MODELSTUDIO_DEFAULT_COST = QWEN_DEFAULT_COST;
/** @deprecated Use qwen/${QWEN_DEFAULT_MODEL_ID}. */
export const MODELSTUDIO_DEFAULT_MODEL_REF = `modelstudio/${QWEN_DEFAULT_MODEL_ID}`;
/** @deprecated Use QWEN_MODEL_CATALOG. */
export const MODELSTUDIO_MODEL_CATALOG = QWEN_MODEL_CATALOG;
export const isNativeModelStudioBaseUrl = isNativeQwenBaseUrl;
export const buildModelStudioModelDefinition = buildQwenModelDefinition;
export const buildModelStudioDefaultModelDefinition = buildQwenDefaultModelDefinition;
