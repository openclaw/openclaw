import type {
  EmbeddingProvider,
  EmbeddingProviderRuntime,
  EmbeddingDeadlineControlOptions,
} from "openclaw/plugin-sdk/embedding-providers";
import { enforceEmbeddingMaxInputTokens } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { parseKeywordQuery } from "./keyword-query.js";
import { KEYWORD_STOPWORDS } from "./recall-keyword.js";
import { SearchInput, type SearchOutput } from "./retrieval-contract.js";
import { digest } from "./scan-primitives.js";
import type { StorageClient } from "./storage-client.js";
import type { StoreRuntime } from "./store-runtime.js";
import type { SemanticPolicy } from "./stores-config.js";
import type { Stores } from "./stores.js";

export type SemanticVector = { id: string; hash: string; revision: number; vector: Float32Array };
export type SemanticQuery = {
  vault: string;
  identity: string;
  minimum: number;
  vector: Float32Array;
};
type Job = { controller: AbortController; done: Promise<void> };
const jobs = new WeakMap<Stores, Map<StorageClient, Job>>();

function normalize(values: number[], dimensions?: number) {
  if (
    !Array.isArray(values) ||
    !values.length ||
    (dimensions !== undefined && values.length !== dimensions) ||
    !values.every(Number.isFinite)
  ) {
    throw new Error("Invalid embedding dimensions or values.");
  }
  const norm = Math.sqrt(values.reduce((n, v) => n + v * v, 0));
  if (!Number.isFinite(norm) || !norm) {
    throw new Error("Invalid embedding norm.");
  }
  return Float32Array.from(values, (value) => value / norm);
}

const DEFAULT_STARTUP_MS = 120_000;

async function withEmbeddingDeadline<T>(
  budgetMs: number,
  parent: AbortSignal | undefined,
  run: (
    signal: AbortSignal,
    options: (startupMs?: number) => EmbeddingDeadlineControlOptions,
  ) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const expire = () => controller.abort();
  let remaining = budgetMs;
  let started = performance.now();
  let timer = setTimeout(expire, remaining);
  let unsubscribe: (() => void) | undefined;
  try {
    return await racePromiseWithAbortSignal(async () => {
      const { createMemorySearchDeadlineControl, MEMORY_SEARCH_DEADLINE_CONTROL } =
        await import("openclaw/plugin-sdk/memory-core-host-engine-storage");
      signal.throwIfAborted();
      return run(signal, (startupMs) => {
        const control = createMemorySearchDeadlineControl();
        let readiness =
          startupMs && Number.isFinite(startupMs) && startupMs > 0 ? startupMs : DEFAULT_STARTUP_MS;
        unsubscribe = control.subscribe((action) => {
          clearTimeout(timer);
          const now = performance.now();
          if (action === "pause") {
            remaining -= now - started;
          } else {
            readiness -= now - started;
          }
          started = now;
          if (remaining <= 0 || readiness <= 0) {
            expire();
            return;
          }
          timer = setTimeout(expire, action === "pause" ? readiness : remaining);
        });
        return { [MEMORY_SEARCH_DEADLINE_CONTROL]: control };
      });
    }, signal);
  } finally {
    clearTimeout(timer);
    unsubscribe?.();
  }
}

async function withProvider<T>(
  stores: Stores,
  policy: SemanticPolicy,
  access: VaultAccess,
  parent: AbortSignal | undefined,
  work: (
    provider: EmbeddingProvider,
    identity: string,
    runtime?: EmbeddingProviderRuntime,
  ) => Promise<T>,
) {
  // Adapters can start a managed service before returning a provider or its timeout hints.
  const startup = new AbortController();
  const signal = parent ? AbortSignal.any([parent, startup.signal]) : startup.signal;
  const timer = setTimeout(() => startup.abort(), DEFAULT_STARTUP_MS);
  try {
    return await racePromiseWithAbortSignal(async () => {
      const { getEmbeddingProvider } = await import("openclaw/plugin-sdk/embedding-providers");
      signal.throwIfAborted();
      access.assertCurrent();
      const config = stores.api.runtime.config.current({ clone: true });
      const adapter = getEmbeddingProvider(policy.provider, config);
      if (!adapter) {
        throw new Error("Embedding provider unavailable.");
      }
      const { provider, runtime } = await adapter.create({
        config,
        provider: policy.provider,
        model: policy.model,
        ...(adapter.id === "local" ? { local: { modelPath: policy.model } } : {}),
        acquireLocalService: (target, callSignal) =>
          stores.api.runtime.llm.acquireLocalService(
            target,
            callSignal ? AbortSignal.any([signal, callSignal]) : signal,
          ),
      });
      if (!provider) {
        throw new Error("Embedding provider unavailable.");
      }
      clearTimeout(timer);
      try {
        signal.throwIfAborted();
        access.assertCurrent();
        provider.weightsChanged?.throwIfAborted();
        const identity = digest(
          JSON.stringify([
            policy.provider,
            policy.model,
            provider.id,
            provider.model,
            provider.weightsSha256,
            runtime?.cacheKeyData,
          ]),
        );
        return await work(provider, identity, runtime);
      } finally {
        await provider.close?.();
      }
    }, signal);
  } finally {
    clearTimeout(timer);
  }
}

async function refresh(
  stores: Stores,
  storage: StorageClient,
  policy: SemanticPolicy,
  query: SemanticQuery,
  signal: AbortSignal,
) {
  const { runtime, access } = stores.openMaintenance(query.vault, { visibility: "private" });
  if (storage !== runtime.client) {
    return;
  }
  await withProvider(
    stores,
    policy,
    access,
    signal,
    async (provider, identity, providerRuntime) => {
      if (identity !== query.identity) {
        return;
      }
      const limit = Math.min(16, provider.maxInputsPerRequest ?? 16);
      let updates: SemanticVector[] = [];
      let after = "";
      for (;;) {
        signal.throwIfAborted();
        provider.weightsChanged?.throwIfAborted();
        const batch = await runtime.enqueue(
          access.assertCurrent,
          () => storage.call("semanticDocuments", access, { identity, after, limit, updates }),
          { background: true, signal },
        );
        if (!batch.length) {
          return;
        }
        access.assertCurrent();
        const vectors = await withEmbeddingDeadline(30_000, signal, (deadline, options) =>
          provider.embedBatch(
            batch.map(({ text, hash }) => {
              // Each document owns one vector. Keep its first provider-sized excerpt.
              const [excerpt] = enforceEmbeddingMaxInputTokens(provider, [
                { text, hash, startLine: 1, endLine: 1 },
              ]);
              if (!excerpt) {
                throw new Error("Empty embedding input.");
              }
              return excerpt.text;
            }),
            {
              inputType: "document",
              signal: deadline,
              ...options(providerRuntime?.inlineBatchTimeoutMs),
            },
          ),
        );
        if (vectors.length !== batch.length) {
          throw new Error("Incomplete embedding batch.");
        }
        updates = batch.map(({ id, revision, hash }, i) => ({
          id,
          revision,
          hash,
          vector: normalize(vectors[i]!, query.vector.length),
        }));
        after = batch.at(-1)!.id;
      }
    },
  );
}

function schedule(
  stores: Stores,
  storage: StorageClient,
  policy: SemanticPolicy,
  query: SemanticQuery,
) {
  let active = jobs.get(stores);
  if (!active) {
    active = new Map();
    jobs.set(stores, active);
  }
  if (active.has(storage)) {
    return;
  }
  const controller = new AbortController();
  const done = refresh(stores, storage, policy, query, controller.signal)
    .catch(() => {
      if (!controller.signal.aborted) {
        console.warn(
          "Knowledge semantic indexing interrupted. Remaining records will retry on search.",
        );
      }
    })
    .finally(() => active.delete(storage));
  active.set(storage, { controller, done });
}

export async function stopSemanticSearch(stores: Stores) {
  const active = jobs.get(stores);
  jobs.delete(stores);
  if (active) {
    for (const job of active.values()) {
      job.controller.abort();
    }
    await Promise.allSettled([...active.values()].map((job) => job.done));
  }
}

export async function searchKnowledge(
  stores: Stores,
  runtime: StoreRuntime,
  access: VaultAccess,
  { includeMatchOffset, ...input }: SearchInput & { includeMatchOffset?: boolean },
  minScore?: number,
  lexicalOnly = false,
): Promise<SearchOutput> {
  if (!Check(SearchInput, input)) {
    throw new Error("Invalid keyword search input.");
  }
  const lexical = { ...input, includeMatchOffset, ...(minScore === undefined ? {} : { minScore }) };
  // Model startup and inference must never occupy the store's operation queue.
  const search = (semantic?: SemanticQuery) =>
    runtime.enqueue(
      access.assertCurrent,
      () => runtime.client.call("search", access, semantic ? { ...lexical, semantic } : lexical),
      { signal: access.signal },
    );
  const policy = stores.policy.semanticSearch?.[runtime.vaultId];
  const words = parseKeywordQuery(input.query);
  if (
    lexicalOnly ||
    !policy ||
    access.scope.visibility !== "private" ||
    !words ||
    (input.lifecycle ?? "active") !== "active" ||
    input.mode === "phrase" ||
    input.mode === "all" ||
    (input.mode === undefined && words.every((word) => KEYWORD_STOPWORDS.has(word.toLowerCase())))
  ) {
    return search();
  }
  let semantic: SemanticQuery;
  try {
    semantic = await withProvider(
      stores,
      policy,
      access,
      access.signal,
      (provider, identity, providerRuntime) =>
        withEmbeddingDeadline(3000, access.signal, async (signal, options) => {
          const vector = normalize(
            await provider.embed(input.query, {
              inputType: "query",
              signal,
              ...options(providerRuntime?.inlineQueryTimeoutMs),
            }),
            provider.dimensions,
          );
          provider.weightsChanged?.throwIfAborted();
          return { vault: runtime.vaultId, identity, minimum: policy.minScore, vector };
        }),
    );
  } catch {
    access.signal?.throwIfAborted();
    access.assertCurrent();
    const result = await search();
    return { ...result, semantic: "unavailable" };
  }
  access.signal?.throwIfAborted();
  access.assertCurrent();
  const result = await search(semantic);
  access.assertCurrent();
  if (result.semantic === "building") {
    schedule(stores, runtime.client, policy, semantic);
  }
  return result;
}
