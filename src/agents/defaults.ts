import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";

export const DEFAULT_PROVIDER = "openai";
export const DEFAULT_CONTEXT_TOKENS = 200_000;
export const CONTEXT_WINDOW_HARD_MIN_TOKENS = 4_000;
export const DEFAULT_MODEL_MAX_TOKENS = 32_768;
const DEFAULT_MODEL_MAX_TOKENS_FLOOR = 8_192;

export function resolveRuntimeContextWindow(model: {
  contextWindow?: number;
  contextTokens?: number;
}): number {
  return model.contextWindow ?? Math.max(model.contextTokens ?? 0, DEFAULT_CONTEXT_TOKENS);
}

export function resolveDefaultModelMaxTokens(contextWindow?: number): number {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return DEFAULT_MODEL_MAX_TOKENS;
  }
  const window = Math.max(1, Math.floor(contextWindow));
  return Math.min(
    DEFAULT_MODEL_MAX_TOKENS,
    Math.max(Math.min(DEFAULT_MODEL_MAX_TOKENS_FLOOR, window), Math.floor(window / 2)),
  );
}

export function createNativeModelOwnedRuntimeModel(params: {
  provider: string;
  modelId: string;
}): ProviderRuntimeModel {
  return {
    provider: params.provider,
    id: params.modelId,
    name: params.modelId,
    baseUrl: "",
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_CONTEXT_TOKENS,
    contextWindowSource: "synthetic",
    maxTokens: DEFAULT_CONTEXT_TOKENS,
  };
}
