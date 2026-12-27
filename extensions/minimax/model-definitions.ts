import type { ProviderPrepareRuntimeAuthContextV2 } from "openclaw/plugin-sdk/plugin-entry";
import { markProviderModelOutputLimitDefault } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { MINIMAX_DEFAULT_MODEL_ID, MINIMAX_TEXT_MODEL_CATALOG } from "./provider-models.js";
import {
  DEEPSEEK_FLASH_MODEL_ID,
  MINIMAX_M31_MODEL_ID,
  MINIMAX_M31_PREVIEW_MODEL_ID,
  MINIMAX_M4_MODEL_ID,
} from "./thinking.js";

export const DEFAULT_MINIMAX_BASE_URL = "https://api.minimax.io/v1";
export const MINIMAX_API_BASE_URL = "https://api.minimax.io/anthropic";
export const MINIMAX_CN_API_BASE_URL = "https://api.minimaxi.com/anthropic";
export const MINIMAX_HOSTED_MODEL_ID = MINIMAX_DEFAULT_MODEL_ID;
export const MINIMAX_HOSTED_MODEL_REF = `minimax/${MINIMAX_HOSTED_MODEL_ID}`;
const DEFAULT_MINIMAX_CONTEXT_WINDOW = 204800;
export const MINIMAX_RECOMMENDED_MAX_TOKENS = 131_072;

export const MINIMAX_API_COST = {
  input: 0.6,
  output: 2.4,
  cacheRead: 0.12,
  cacheWrite: 0,
};
export const MINIMAX_HOSTED_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};
export const MINIMAX_LM_STUDIO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

type MinimaxCatalogId = keyof typeof MINIMAX_TEXT_MODEL_CATALOG;
type MinimaxTextModelDefinition = Omit<ModelDefinitionConfig, "input"> & {
  input: Array<"text" | "image">;
};

const MINIMAX_UNPRICED_COST: ModelDefinitionConfig["cost"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  unpriced: ["input", "output", "cacheRead", "cacheWrite"],
};

const MINIMAX_API_COSTS = new Map<string, ModelDefinitionConfig["cost"]>([
  [MINIMAX_M31_MODEL_ID, { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 }],
  [MINIMAX_M31_PREVIEW_MODEL_ID, MINIMAX_HOSTED_COST],
  // MiniMax bills peak and off-peak rates, which one flat rate cannot represent.
  [DEEPSEEK_FLASH_MODEL_ID, MINIMAX_UNPRICED_COST],
]);

export function buildMinimaxModelDefinition(params: {
  id: string;
  name?: string;
  reasoning?: boolean;
  cost: ModelDefinitionConfig["cost"];
  contextWindow: number;
  maxTokens: number;
}): MinimaxTextModelDefinition {
  const catalog = MINIMAX_TEXT_MODEL_CATALOG[params.id as MinimaxCatalogId];
  const compat = catalog && "compat" in catalog ? catalog.compat : undefined;
  return {
    id: params.id,
    name: params.name ?? catalog?.name ?? `MiniMax ${params.id}`,
    reasoning: params.reasoning ?? catalog?.reasoning ?? false,
    input: [...(catalog?.input ?? ["text"])],
    cost: params.cost,
    contextWindow: params.contextWindow,
    maxTokens: params.maxTokens,
    ...(compat ? { compat: { ...compat } } : {}),
  };
}

/** A plan key and a pay-as-you-go key can use the same endpoint and auth mode. */
export function applyMinimaxRequestPricing({
  model,
  apiKey,
  authMode,
  capability,
}: ProviderPrepareRuntimeAuthContextV2) {
  if (
    capability !== "chat" ||
    model.provider !== "minimax" ||
    model.id !== MINIMAX_M4_MODEL_ID ||
    (authMode !== "api-key" && authMode !== "api_key") ||
    !apiKey.startsWith("sk-api-") ||
    !model.baseUrl
  ) {
    return undefined;
  }
  const url = URL.parse(model.baseUrl);
  if (
    url?.origin !== "https://api.minimax.io" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/anthropic", "/anthropic/v1", "/v1"].includes(url.pathname.replace(/\/+$/, ""))
  ) {
    return undefined;
  }
  // Global pay-as-you-go USD per million. No separately documented cache-write rate.
  return {
    apiKey,
    exchanged: false as const,
    fallbackPricing: {
      provider: model.provider,
      modelId: model.id,
      baseUrl: model.baseUrl,
      rates: { input: 0.8, output: 3.1, cacheRead: 0.05 },
    },
  };
}

export function buildMinimaxApiModelDefinition(modelId: string): MinimaxTextModelDefinition {
  const catalog = MINIMAX_TEXT_MODEL_CATALOG[modelId as MinimaxCatalogId];
  const hasDeclaredLimit = catalog && "maxTokens" in catalog;
  const model = buildMinimaxModelDefinition({
    id: modelId,
    cost: /^minimax-m4(?:$|[.-])/iu.test(modelId.trim())
      ? MINIMAX_UNPRICED_COST
      : (MINIMAX_API_COSTS.get(modelId) ?? MINIMAX_API_COST),
    contextWindow: catalog?.contextWindow ?? DEFAULT_MINIMAX_CONTEXT_WINDOW,
    maxTokens: hasDeclaredLimit ? catalog.maxTokens : MINIMAX_RECOMMENDED_MAX_TOKENS,
  });
  return hasDeclaredLimit ? model : markProviderModelOutputLimitDefault(model);
}
