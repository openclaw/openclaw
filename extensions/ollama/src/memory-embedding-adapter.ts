import { createHash } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  sanitizeEmbeddingCacheHeaders,
  type MemoryEmbeddingProviderAdapter,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import { fetchConfiguredLocalOriginWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime-internal";
import { OLLAMA_DEFAULT_BASE_URL } from "./defaults.js";
import {
  DEFAULT_OLLAMA_EMBEDDING_MODEL,
  createOllamaEmbeddingProvider,
  type OllamaEmbeddingClient,
} from "./embedding-provider.js";
import { getOllamaLatestDedupeKey, normalizeOllamaWireModelId } from "./model-id.js";

const OLLAMA_EMBEDDING_CACHE_EXCLUDED_HEADERS = ["authorization", "content-type", "x-api-key"];

async function readOllamaEmbeddingModelDigest(
  client: OllamaEmbeddingClient,
  config: OpenClawConfig,
): Promise<string | undefined> {
  const tagsUrl = `${client.baseUrl.replace(/\/$/, "")}/api/tags`;
  let failure = "request failed";
  let localServiceLease: { release: () => void } | undefined;
  try {
    if (client.localServiceTarget && client.acquireLocalService) {
      localServiceLease = await client.acquireLocalService(client.localServiceTarget);
    }
    const timeoutMs = resolveTimeoutMs("plugin.ollama.embedding-model-digest", 5000, config);
    const { response, release } = await fetchConfiguredLocalOriginWithSsrFGuard({
      url: tagsUrl,
      policy: client.ssrfPolicy,
      configuredLocalOriginBaseUrl: client.baseUrl,
      allowPodmanHostGatewayLinkLocal: client.allowPodmanHostGatewayLinkLocal,
      auditContext: "ollama-memory-model-digest",
      timeoutMs,
      init: { headers: client.headers },
    });
    try {
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 404 || response.status === 405) {
          return undefined;
        }
        failure = `HTTP ${response.status}`;
      } else {
        failure = "invalid or incomplete model list response";
        const data = await readProviderJsonObjectResponse(response, "Ollama model tags", {
          chunkTimeoutMs: timeoutMs,
        });
        const models: unknown[] = Array.isArray(data.models) ? data.models : [];
        const modelKey = getOllamaLatestDedupeKey(client.model);
        for (const model of models) {
          if (
            model &&
            typeof model === "object" &&
            "name" in model &&
            typeof model.name === "string" &&
            getOllamaLatestDedupeKey(model.name) === modelKey
          ) {
            return "digest" in model && typeof model.digest === "string"
              ? model.digest.trim() || undefined
              : undefined;
          }
        }
        return undefined;
      }
    } finally {
      await release();
    }
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      failure = "request timed out";
    }
  } finally {
    localServiceLease?.release();
  }
  const base = URL.parse(client.baseUrl);
  const endpoint =
    base && (base.protocol === "http:" || base.protocol === "https:")
      ? `${base.origin}${base.pathname === "/" ? "" : "/…"}/api/tags`
      : "/api/tags";
  throw new Error(`Ollama embedding provider unavailable: could not read ${endpoint}: ${failure}`);
}

export const ollamaMemoryEmbeddingProviderAdapter: MemoryEmbeddingProviderAdapter = {
  id: "ollama",
  defaultModel: DEFAULT_OLLAMA_EMBEDDING_MODEL,
  transport: "remote",
  authProviderId: "ollama",
  resolveIndexModel: normalizeOllamaWireModelId,
  create: async (options) => {
    const providerId = options.provider?.trim() || "ollama";
    const { provider, client } = await createOllamaEmbeddingProvider({
      ...options,
      provider: providerId,
      fallback: "none",
    });
    const identityHeaders = sanitizeEmbeddingCacheHeaders(
      client.headers,
      OLLAMA_EMBEDDING_CACHE_EXCLUDED_HEADERS,
    );
    const headersHash = identityHeaders.length
      ? createHash("sha256").update(JSON.stringify(identityHeaders)).digest("hex")
      : undefined;
    const modelDigest = await readOllamaEmbeddingModelDigest(client, options.config);
    const usesLegacyDefaultIdentity =
      providerId === "ollama" &&
      client.baseUrl === OLLAMA_DEFAULT_BASE_URL &&
      headersHash === undefined;
    const legacyCacheKeyData = {
      provider: providerId,
      ...(usesLegacyDefaultIdentity ? {} : { baseUrl: client.baseUrl }),
      model: client.model,
      outputDimensionality: client.outputDimensionality,
      ...(headersHash ? { headersHash } : {}),
    };
    return {
      provider,
      runtime: {
        id: "ollama",
        get inlineBatchTimeoutMs() {
          return resolveTimeoutMs("plugin.ollama.embedding-batch", 10 * 60_000, options.config);
        },
        inlineIndexConcurrency: 1,
        cacheKeyData: {
          ...legacyCacheKeyData,
          ...(modelDigest ? { modelDigest } : {}),
        },
        ...(modelDigest
          ? { indexIdentityAliases: [{ model: client.model, cacheKeyData: legacyCacheKeyData }] }
          : {}),
      },
    };
  },
};
