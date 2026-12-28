export const MODEL_DATA_APIS = [
  "openai-completions",
  "openai-responses",
  "openai-chatgpt-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-interactions",
  "google-vertex",
  "github-copilot",
  "bedrock-converse-stream",
  "ollama",
  "pi-messages",
  "azure-openai-responses",
] as const;

export const MODEL_DATA_THINKING_FORMATS = [
  "openai",
  "openrouter",
  "deepseek",
  "together",
  "qwen",
  "qwen-chat-template",
  "zai",
] as const;

export type ModelDataThinkingFormat = (typeof MODEL_DATA_THINKING_FORMATS)[number];

export const MODEL_DATA_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ModelDataThinkingLevel = (typeof MODEL_DATA_THINKING_LEVELS)[number];
export type ModelDataThinkingLevelMap = Partial<Record<ModelDataThinkingLevel, string | null>>;

export type ModelDataImageInputConfig = {
  maxBytes?: number;
  maxPixels?: number;
  maxSidePx?: number;
  preferredSidePx?: number;
  tokenMode?: "tile" | "detail" | "provider";
};

export type ModelDataMediaInputConfig = {
  audio?: { ogg?: "original" | "with-transcript" };
  image?: ModelDataImageInputConfig;
};

export type ModelDataCostRates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ModelDataRawPricingTier = ModelDataCostRates & {
  range: [number, number] | [number];
};

export type ModelRoutingSortConfig = {
  by?: string;
  partition?: string | null;
};

export type ModelRoutingMaxPrice = {
  prompt?: number | string;
  completion?: number | string;
  image?: number | string;
  audio?: number | string;
  request?: number | string;
};

export type ModelRoutingPercentiles = {
  p50?: number;
  p75?: number;
  p90?: number;
  p99?: number;
};
