import { hash } from "node:crypto";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import {
  getRuntimeConfigSnapshot,
  registerRuntimeConfigSnapshotPreparer,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { LruCache } from "../infra/lru-cache.js";
import type { EmbeddingProvider } from "../plugins/embedding-provider-runtime-types.js";
import type { EmbeddingProviderAdapter } from "../plugins/embedding-provider-types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createPermitPool } from "../shared/permit-pool.js";

type Search = {
  query: string;
  documents: readonly { title?: string; text: string }[];
  limit: number;
  minScore?: number;
  signal?: AbortSignal;
};
type Vector = { model: string; vector: number[] };
type Ranking = { hits: { index: number; score: number }[] };
export type LocalEmbeddings = {
  search: (input: Search) => Promise<Ranking | null>;
  embed: (text: string, options?: { signal?: AbortSignal }) => Promise<Vector | null>;
};
export type EmbeddingFailure =
  | "busy"
  | "plugin"
  | "model"
  | "platform"
  | "storage"
  | "documents"
  | "unavailable";
type Admission = {
  background?: boolean;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  onUnavailable?: (reason: EmbeddingFailure) => void;
};
export function localEmbeddingsEnabled(config: OpenClawConfig | null = getRuntimeConfigSnapshot()) {
  return config?.agents?.defaults?.experimental?.localEmbeddings === true;
}

function createHost() {
  let active: { adapter: EmbeddingProviderAdapter; provider: EmbeddingProvider } | undefined;
  let idle: NodeJS.Timeout | undefined;
  const vectors = new LruCache<Float32Array>(10_000);
  const queue = createPermitPool(1);
  let lifetime = new AbortController();
  let cooldown: { until: number; reason: EmbeddingFailure } | undefined;
  function retire() {
    clearTimeout(idle);
    void active?.provider.close?.();
    active = undefined;
  }
  function stop() {
    vectors.clear();
    lifetime.abort();
    lifetime = new AbortController();
    retire();
    cooldown = undefined;
  }
  function failed(epoch: AbortSignal, reason: EmbeddingFailure = "unavailable") {
    if (!epoch.aborted) {
      stop();
      cooldown = { until: reason === "platform" ? Infinity : performance.now() + 30_000, reason };
    }
    return null;
  }
  registerRuntimeConfigSnapshotPreparer((config) => {
    if (!localEmbeddingsEnabled(config)) {
      stop();
    }
  });
  async function encode(texts: string[], epoch: AbortSignal, signal: AbortSignal) {
    clearTimeout(idle);
    const config = getRuntimeConfigSnapshot();
    if (!config) {
      return null;
    }
    const { getRegisteredEmbeddingProvider } = await import("../plugins/embedding-providers.js");
    const entry = getRegisteredEmbeddingProvider("onnx");
    if (entry?.ownerPluginId !== "onnx" || entry.adapter.transport !== "local") {
      return failed(epoch, "plugin");
    }
    if (active?.adapter !== entry.adapter) {
      retire();
      const created = await entry.adapter.create({
        config,
        model: entry.adapter.defaultModel ?? "",
      });
      if (epoch.aborted) {
        await created.provider?.close?.();
        return null;
      }
      if (!created.provider) {
        return failed(epoch, "platform");
      }
      active = { adapter: entry.adapter, provider: created.provider };
    }
    const encoder = active.provider;
    try {
      const output = await encoder.embedBatch(texts, { signal: epoch });
      return signal.aborted
        ? null
        : { model: encoder.model, vectors: output.map((v) => Float32Array.from(v)) };
    } catch (error) {
      if (hasErrnoCode(error, "dependency-unavailable")) {
        return failed(epoch, "plugin");
      }
      const storage = ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS"].some((code) =>
        hasErrnoCode(error, code),
      );
      return failed(epoch, storage ? "storage" : "model");
    } finally {
      if (encoder === active?.provider) {
        idle = setTimeout(retire, 2000);
      }
    }
  }
  async function run(
    texts: string[],
    { signal: caller, assertCurrent, onUnavailable, background }: Admission,
  ) {
    if (!background && queue.pendingCount >= 4) {
      onUnavailable?.("busy");
      return null;
    }
    if (cooldown && performance.now() < cooldown.until) {
      onUnavailable?.(cooldown.reason);
      return null;
    }
    const epoch = lifetime.signal;
    const signal = caller ? AbortSignal.any([epoch, caller]) : epoch;
    const release = await queue.acquire({ signal });
    if (!release) {
      if (!caller?.aborted && cooldown) {
        onUnavailable?.(cooldown.reason);
      }
      return null;
    }
    async function execute() {
      if (signal.aborted || !localEmbeddingsEnabled()) {
        return null;
      }
      assertCurrent?.();
      return encode(texts, epoch, signal).catch(() => failed(epoch));
    }
    try {
      return await racePromiseWithAbortSignal(execute().finally(release), signal);
    } catch {
      onUnavailable?.(signal.aborted ? (cooldown?.reason ?? "unavailable") : "documents");
      return null;
    }
  }
  return { run, stop, vectors };
}

function host() {
  return resolveGlobalSingleton(Symbol.for("openclaw.localEmbeddings"), createHost, (value) =>
    value.stop(),
  );
}
export function encodeLocalTexts(texts: string[], admission: Admission) {
  if (!localEmbeddingsEnabled() || admission.signal?.aborted) {
    return null;
  }
  return host().run(texts, admission);
}

export function similarity(a: Float32Array, b: Float32Array) {
  let score = 0;
  for (let i = 0; i < a.length; i++) {
    score += a[i]! * b[i]!;
  }
  return score;
}
export const localEmbeddings = {
  async search({ query, documents, limit, minScore = -1, ...admission }: Search & Admission) {
    if (!localEmbeddingsEnabled() || admission.signal?.aborted) {
      return null;
    }
    if (!query.trim() || !documents.length || !Number.isInteger(limit) || limit < 1) {
      return { hits: [] };
    }
    const { vectors } = host();
    const hits: Ranking["hits"] = [];
    let needle: Float32Array | undefined;
    for (let start = 0; start < documents.length; start += 4) {
      const texts: string[] = needle ? [] : [query];
      const entries = documents.slice(start, start + 4).map(({ title, text }) => {
        const input = title ? title + "\n" + text : text;
        const key = hash("sha256", input);
        return vectors.get(key) ?? { key, offset: texts.push(input) - 1 };
      });
      const batch = texts.length ? await encodeLocalTexts(texts, admission) : null;
      if ((texts.length && !batch) || admission.signal?.aborted || !localEmbeddingsEnabled()) {
        return null;
      }
      needle ??= batch!.vectors[0]!;
      for (const [index, entry] of entries.entries()) {
        const vector = "key" in entry ? batch!.vectors[entry.offset]!.slice() : entry;
        if ("key" in entry) {
          vectors.set(entry.key, vector);
        }
        const score = similarity(needle, vector);
        if (score >= minScore) {
          hits.push({ index: start + index, score });
        }
      }
    }
    return { hits: hits.toSorted((a, b) => b.score - a.score).slice(0, limit) };
  },
  async embed(text: string, options: Admission = {}) {
    const batch = await encodeLocalTexts([text], options);
    return batch && { model: batch.model, vector: Array.from(batch.vectors[0]!) };
  },
} satisfies LocalEmbeddings;
