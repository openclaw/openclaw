import { resolveAgentConfig, resolveAgentDir } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { VaultAccess } from "./access.js";
import type { SemanticQuery } from "./message-vectors.js";
import { digest } from "./scan-primitives.js";
import type { StoreRuntime } from "./store-runtime.js";

type MessageQuery = {
  query: string;
  limit: number;
  projectKeys: readonly string[];
  maxChars: number;
};

export async function searchMessages(
  config: OpenClawConfig,
  runtime: StoreRuntime,
  access: VaultAccess,
  input: MessageQuery,
) {
  const read = (semantic?: SemanticQuery, signal = access.signal) =>
    runtime.enqueue(
      access.assertCurrent,
      () => runtime.client.call("messageCandidates", { ...access, signal }, { ...input, semantic }),
      { signal },
    );
  const providerId = (
    resolveAgentConfig(config, access.agentId)?.memory?.search?.provider ??
    config.memory?.search?.provider
  )?.trim();
  if (providerId && !["none", "auto"].includes(providerId.toLowerCase())) {
    const timeout = AbortSignal.timeout(1_500);
    const signal = access.signal ? AbortSignal.any([access.signal, timeout]) : timeout;
    try {
      const hits = await racePromiseWithAbortSignal(rank(signal), signal, (s) => s.reason);
      if (hits) {
        return hits;
      }
    } catch {
      access.signal?.throwIfAborted();
      access.assertCurrent();
    }
  }
  return (await read()).hits;

  async function rank(signal: AbortSignal) {
    const { resolveMemorySearchConfig } =
      await import("openclaw/plugin-sdk/memory-core-host-engine-foundation");
    const settings = resolveMemorySearchConfig(config, access.agentId);
    if (!settings?.store.vector.enabled || !settings.sources.includes("memory")) {
      return undefined;
    }
    const { getMemoryEmbeddingProvider, sanitizeAndNormalizeEmbedding } =
      await import("openclaw/plugin-sdk/memory-core-host-engine-embeddings");
    const adapter = getMemoryEmbeddingProvider(settings.provider, config);
    if (!adapter) {
      return undefined;
    }
    const { provider, runtime: embedding } = await adapter.create({
      config,
      agentDir: resolveAgentDir(config, access.agentId),
      provider: settings.provider,
      model: settings.model,
      remote: settings.remote,
      local: settings.local,
      dimensions: settings.outputDimensionality,
      inputType: settings.inputType,
      documentInputType: settings.documentInputType,
      queryInputType: settings.queryInputType,
    });
    if (!provider) {
      return undefined;
    }
    try {
      const identity = digest(
        JSON.stringify([
          access.agentId,
          provider.id,
          provider.model,
          provider.weightsSha256,
          embedding?.cacheKeyData,
          settings.outputDimensionality,
          settings.remote?.baseUrl,
          settings.local?.modelPath,
          settings.inputType,
          settings.documentInputType,
          settings.queryInputType,
        ]),
      );
      signal.throwIfAborted();
      access.assertCurrent();
      const vector = sanitizeAndNormalizeEmbedding(
        await provider.embed(input.query, { signal, inputType: "query" }),
      );
      if (!vector.length || provider.weightsChanged?.aborted) {
        return undefined;
      }
      const semantic = {
        identity,
        vector,
        floor: settings.query.minScore,
        batch: Math.min(32, provider.maxInputsPerRequest ?? 32),
        cache: settings.cache.enabled,
      };
      const { hits, pending } = await read(semantic, signal);
      if (!pending.length) {
        return hits;
      }
      signal.throwIfAborted();
      access.assertCurrent();
      const batch = await provider.embedBatch(
        pending.map((r) => r.excerpt),
        { signal, inputType: "document" },
      );
      signal.throwIfAborted();
      access.assertCurrent();
      if (
        batch.length !== pending.length ||
        provider.weightsChanged?.aborted ||
        batch.some((row) => row.length !== vector.length)
      ) {
        return undefined;
      }
      const updates = pending.map((r, i) => ({
        hash: r.hash,
        vector: sanitizeAndNormalizeEmbedding(batch[i]!),
      }));
      return (await read({ ...semantic, updates }, signal)).hits;
    } finally {
      await provider.close?.();
    }
  }
}
