import { isCloudModelRef } from "openclaw/plugin-sdk/model-ref-parse";

export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434";
export const OLLAMA_DEFAULT_API_KEY = "ollama-local";
const OLLAMA_DOCKER_HOST_BASE_URL = "http://host.docker.internal:11434";
export const OLLAMA_CLOUD_BASE_URL = "https://ollama.com";

export function isOllamaCloudOrigin(baseUrl: string | undefined): boolean {
  return baseUrl !== undefined && URL.parse(baseUrl)?.origin === OLLAMA_CLOUD_BASE_URL;
}

export function isHostedOllamaCloud(baseUrl: string | undefined | null): boolean {
  const host = baseUrl ? URL.parse(baseUrl)?.hostname.toLowerCase() : undefined;
  return host !== undefined && (host === "ollama.com" || host.endsWith(".ollama.com"));
}

export const OLLAMA_CLOUD_PROVIDER_ID = "ollama-cloud";
export const OLLAMA_GLM52_CLOUD_MODEL_ID = "glm-5.2";
export const OLLAMA_CLOUD_DEFAULT_MODELS = [
  {
    id: "minimax-m3",
    contextWindow: 524_288,
    maxTokens: 131_072,
    capabilities: ["completion", "thinking", "tools", "vision"],
  },
  {
    id: "kimi-k3",
    contextWindow: 1_048_576,
    maxTokens: 1_048_576,
    capabilities: ["completion", "thinking", "tools", "vision"],
  },
  {
    id: OLLAMA_GLM52_CLOUD_MODEL_ID,
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    capabilities: ["completion", "thinking", "tools"],
  },
] as const;

export const OLLAMA_CLOUD_RETIRED_MODELS = [
  {
    id: "minimax-m2.7",
    contextWindow: 196_608,
    maxTokens: 131_072,
    capabilities: ["completion", "thinking", "tools"],
  },
] as const;

export function normalizeOllamaCloudModelId(modelId: string): string {
  return modelId
    .trim()
    .toLowerCase()
    .replace(/(?::cloud|-cloud)$/, "");
}

export function resolveOllamaCloudDefaultModel(modelId: string) {
  const normalized = normalizeOllamaCloudModelId(modelId);
  return [...OLLAMA_CLOUD_DEFAULT_MODELS, ...OLLAMA_CLOUD_RETIRED_MODELS].find(
    (model) => model.id === normalized,
  );
}

export function resolveOllamaOutputBudget(params: {
  modelId: string;
  remote?: boolean;
}): number | undefined {
  return params.remote || isCloudModelRef(params.modelId)
    ? resolveOllamaCloudDefaultModel(params.modelId)?.maxTokens
    : undefined;
}

export const OLLAMA_DEFAULT_CONTEXT_WINDOW = 128000;
export const OLLAMA_LOCAL_CONTEXT_TOKENS = 32_768;
export const OLLAMA_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export const OLLAMA_DEFAULT_MODEL = "gemma4";
export const DEFAULT_OLLAMA_EMBEDDING_MODEL = "nomic-embed-text";

export function resolveOllamaSetupDefaultBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return ["1", "true", "yes", "on"].includes(env.OPENCLAW_DOCKER_SETUP?.trim().toLowerCase() ?? "")
    ? OLLAMA_DOCKER_HOST_BASE_URL
    : OLLAMA_DEFAULT_BASE_URL;
}
