import {
  mapBatchEmbeddingsByIndex,
  sanitizeEmbeddingCacheHeaders,
  type MemoryEmbeddingProviderAdapter,
} from "openclaw/plugin-sdk/embedding-provider-adapter";
import { OPENAI_DEFAULT_EMBEDDING_MODEL } from "./default-models.js";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const NATIVE_CHAT_ONLY_SUBSCRIPTION_URL = URL.parse("https://chatgpt.com/backend-api/codex")!;

function isNativeOpenAiHost(baseUrl: string): boolean {
  return URL.parse(baseUrl)?.hostname.toLowerCase().replace(/\.+$/, "") === "api.openai.com";
}

function isNativeChatOnlySubscriptionBaseUrl(
  api: string | undefined,
  baseUrl: string | undefined,
): boolean {
  if (api?.trim() !== "openai-chatgpt-responses" || !baseUrl) {
    return false;
  }
  const parsed = URL.parse(baseUrl);
  return Boolean(
    parsed &&
    parsed.protocol === NATIVE_CHAT_ONLY_SUBSCRIPTION_URL.protocol &&
    parsed.hostname.toLowerCase().replace(/\.+$/, "") ===
      NATIVE_CHAT_ONLY_SUBSCRIPTION_URL.hostname &&
    parsed.port === NATIVE_CHAT_ONLY_SUBSCRIPTION_URL.port &&
    parsed.pathname.replace(/\/+$/, "") === NATIVE_CHAT_ONLY_SUBSCRIPTION_URL.pathname,
  );
}

function resolveOpenAiEmbeddingBaseUrl(
  options: Parameters<NonNullable<MemoryEmbeddingProviderAdapter["resolveIndexIdentity"]>>[0],
): string {
  const remoteBaseUrl = options.remote?.baseUrl?.trim();
  if (remoteBaseUrl) {
    return remoteBaseUrl;
  }
  const providerId = options.provider ?? "openai";
  const providerConfig = options.config.models?.providers?.[providerId];
  const providerBaseUrl = providerConfig?.baseUrl?.trim();
  if (
    !providerBaseUrl ||
    isNativeChatOnlySubscriptionBaseUrl(providerConfig?.api, providerBaseUrl)
  ) {
    return DEFAULT_OPENAI_BASE_URL;
  }
  return providerBaseUrl;
}

function resolveOpenAiIndexModel(
  options: Parameters<NonNullable<MemoryEmbeddingProviderAdapter["resolveIndexIdentity"]>>[0],
): string {
  const trimmed = options.model.trim();
  const normalized = !trimmed
    ? OPENAI_DEFAULT_EMBEDDING_MODEL
    : trimmed.startsWith("openai/")
      ? trimmed.slice("openai/".length)
      : trimmed;
  if (
    !isNativeOpenAiHost(resolveOpenAiEmbeddingBaseUrl(options)) &&
    options.model.startsWith("openai/")
  ) {
    return `openai/${normalized}`;
  }
  return normalized;
}

function resolveEmbeddingCacheExcludedHeaders(providerId: string, baseUrl: string): string[] {
  const excludedHeaders = ["authorization", "x-api-key", "api-key"];
  if (providerId !== "openai") {
    return excludedHeaders;
  }
  if (isNativeOpenAiHost(baseUrl)) {
    excludedHeaders.push("version", "user-agent");
  }
  return excludedHeaders;
}

export const openAiMemoryEmbeddingProviderAdapter: MemoryEmbeddingProviderAdapter = {
  id: "openai",
  defaultModel: OPENAI_DEFAULT_EMBEDDING_MODEL,
  transport: "remote",
  authProviderId: "openai",
  autoSelectPriority: 20,
  resolveIndexIdentity: (options) => ({
    model: resolveOpenAiIndexModel(options),
  }),
  create: async (options) => {
    const resolvedProvider = options.provider ?? "openai";
    const { createOpenAiEmbeddingProvider } = await import("./embedding-provider.js");
    const { provider, client } = await createOpenAiEmbeddingProvider({
      ...options,
      provider: resolvedProvider,
      fallback: "none",
    });
    return {
      provider,
      runtime: {
        id: "openai",
        sourceWideBatchEmbed: true,
        cacheKeyData: {
          provider: resolvedProvider,
          baseUrl: client.baseUrl,
          model: client.model,
          outputDimensionality: client.outputDimensionality,
          documentInputType: client.documentInputType ?? client.inputType,
          headers: sanitizeEmbeddingCacheHeaders(
            client.headers,
            resolveEmbeddingCacheExcludedHeaders(resolvedProvider, client.baseUrl),
          ),
        },
        batchEmbed: async (batch) => {
          const inputType = client.documentInputType ?? client.inputType;
          const { OPENAI_BATCH_ENDPOINT, runOpenAiEmbeddingBatches } =
            await import("./embedding-batch.js");
          const byCustomId = await runOpenAiEmbeddingBatches({
            ...batch,
            openAi: client,
            requests: batch.chunks.map((chunk, index) => ({
              custom_id: String(index),
              method: "POST",
              url: OPENAI_BATCH_ENDPOINT,
              body: {
                model: client.model,
                input: chunk.text,
                ...(client.outputDimensionality !== undefined
                  ? { dimensions: client.outputDimensionality }
                  : {}),
                ...(inputType ? { input_type: inputType } : {}),
              },
            })),
          });
          return mapBatchEmbeddingsByIndex(byCustomId, batch.chunks.length);
        },
      },
    };
  },
};
