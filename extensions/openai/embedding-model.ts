import {
  resolveRemoteEmbeddingBaseUrl,
  type MemoryEmbeddingProviderAdapter,
} from "openclaw/plugin-sdk/embedding-provider-adapter";
import { OPENAI_DEFAULT_EMBEDDING_MODEL } from "./default-models.js";

export const DEFAULT_OPENAI_EMBEDDING_BASE_URL = "https://api.openai.com/v1";

export function isNativeOpenAiEmbeddingHost(baseUrl: string): boolean {
  return URL.parse(baseUrl)?.hostname.toLowerCase().replace(/\.+$/, "") === "api.openai.com";
}

export function normalizeOpenAiEmbeddingModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) {
    return OPENAI_DEFAULT_EMBEDDING_MODEL;
  }
  return trimmed.startsWith("openai/") ? trimmed.slice("openai/".length) : trimmed;
}

export function resolveOpenAiEmbeddingWireModel(params: {
  model: string;
  baseUrl: string;
}): string {
  const normalized = normalizeOpenAiEmbeddingModel(params.model);
  if (!isNativeOpenAiEmbeddingHost(params.baseUrl) && params.model.startsWith("openai/")) {
    return `openai/${normalized}`;
  }
  return normalized;
}

export function resolveOpenAiEmbeddingIndexModel(
  options: Parameters<NonNullable<MemoryEmbeddingProviderAdapter["resolveIndexIdentity"]>>[0],
): string {
  const { baseUrl } = resolveRemoteEmbeddingBaseUrl({
    provider: options.provider ?? "openai",
    options,
    defaultBaseUrl: DEFAULT_OPENAI_EMBEDDING_BASE_URL,
  });
  return resolveOpenAiEmbeddingWireModel({
    model: options.model,
    baseUrl,
  });
}
