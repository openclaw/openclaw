import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { MINIMAX_DEFAULT_MODEL_ID, MINIMAX_TEXT_MODEL_CATALOG } from "./provider-models.js";
import {
  DEEPSEEK_FLASH_MODEL_ID,
  MINIMAX_M31_MODEL_ID,
  MINIMAX_M31_PREVIEW_MODEL_ID,
} from "./thinking.js";

export const DEFAULT_MINIMAX_BASE_URL = "https://api.minimax.io/v1";
export const MINIMAX_API_BASE_URL = "https://api.minimax.io/anthropic";
export const MINIMAX_CN_API_BASE_URL = "https://api.minimaxi.com/anthropic";
export const MINIMAX_HOSTED_MODEL_ID = MINIMAX_DEFAULT_MODEL_ID;
export const MINIMAX_HOSTED_MODEL_REF = `minimax/${MINIMAX_HOSTED_MODEL_ID}`;
const DEFAULT_MINIMAX_CONTEXT_WINDOW = 204800;
const DEFAULT_MINIMAX_MAX_TOKENS = 131072;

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

const MINIMAX_API_COSTS = new Map<string, ModelDefinitionConfig["cost"]>([
  [MINIMAX_M31_MODEL_ID, { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 }],
  [MINIMAX_M31_PREVIEW_MODEL_ID, MINIMAX_HOSTED_COST],
  // Token Plan / M Plan only; no separate pay-as-you-go price.
  [DEEPSEEK_FLASH_MODEL_ID, MINIMAX_HOSTED_COST],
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

export function buildMinimaxApiModelDefinition(modelId: string): MinimaxTextModelDefinition {
  const catalog = MINIMAX_TEXT_MODEL_CATALOG[modelId as MinimaxCatalogId];
  return buildMinimaxModelDefinition({
    id: modelId,
    cost: MINIMAX_API_COSTS.get(modelId) ?? MINIMAX_API_COST,
    contextWindow: catalog?.contextWindow ?? DEFAULT_MINIMAX_CONTEXT_WINDOW,
    maxTokens:
      catalog && "maxTokens" in catalog && typeof catalog.maxTokens === "number"
        ? catalog.maxTokens
        : DEFAULT_MINIMAX_MAX_TOKENS,
  });
}
