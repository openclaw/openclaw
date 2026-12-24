import { fork, type ChildProcess } from "node:child_process";
import { hash } from "node:crypto";
import path from "node:path";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import {
  getRuntimeConfigSnapshot,
  registerRuntimeConfigSnapshotPreparer,
} from "../config/runtime-snapshot.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerEnv } from "../infra/runtime-worker-url.js";
import { onSessionIdentityMutation } from "../sessions/session-lifecycle-events.js";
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
type Batch = { model: string; vectors: Float32Array[] };
type EmbeddingRequest = Omit<Search, "signal"> | { text: string };

export type EmbeddingFailure = "busy" | "model" | "storage" | "documents" | "unavailable";
type Admission = {
  signal?: AbortSignal;
  assertCurrent?: () => void;
  onUnavailable?: (reason: EmbeddingFailure) => void;
};
type SearchInput = Omit<Search, "documents" | "signal"> &
  Admission & {
    documents: Search["documents"] | ((signal: AbortSignal) => Promise<Search["documents"]>);
  };
type Prepare = (signal: AbortSignal) => EmbeddingRequest | Promise<EmbeddingRequest>;

export function localEmbeddingsEnabled(config: OpenClawConfig | null = getRuntimeConfigSnapshot()) {
  return config?.agents?.defaults?.experimental?.localEmbeddings === true;
}

function createHost() {
  let worker: ChildProcess | undefined;
  let idle: NodeJS.Timeout | undefined;
  const vectors = new LruCache<Float32Array>(10_000);
  let unsubscribe: (() => void) | undefined;
  const queue = createPermitPool(1);
  let lifetime = new AbortController();
  let cooldown: { until: number; reason: EmbeddingFailure } | undefined;
  function retire() {
    clearTimeout(idle);
    worker?.kill();
    worker = undefined;
  }
  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    vectors.clear();
    lifetime.abort();
    lifetime = new AbortController();
    retire();
    cooldown = undefined;
  }
  function failed(epoch: AbortSignal, reason: EmbeddingFailure = "unavailable") {
    if (!epoch.aborted) {
      stop();
      cooldown = { until: performance.now() + 30_000, reason };
    }
    return null;
  }
  registerRuntimeConfigSnapshotPreparer((config) => {
    if (!localEmbeddingsEnabled(config)) {
      stop();
    }
  });
  async function encode(texts: string[], epoch: AbortSignal, signal: AbortSignal) {
    if (!worker?.connected) {
      const cache = path.join(resolveStateDir(), "cache", "local-embeddings");
      const { prepareModel } = await import("./blink.js");
      const dir = await prepareModel(cache, epoch).catch((error: unknown) => {
        const storage = ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS"].some((code) =>
          hasErrnoCode(error, code),
        );
        return failed(epoch, storage ? "storage" : "model");
      });
      if (!dir || signal.aborted || !localEmbeddingsEnabled()) {
        return null;
      }
      const entry = resolveRuntimeProcessEntrypointUrl("localEmbeddings");
      worker = fork(entry, [dir], {
        execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1),
        stdio: "ignore",
        serialization: "advanced",
        env: resolveRuntimeWorkerEnv(entry, { SYSTEMROOT: process.env.SYSTEMROOT }),
      });
      const started = worker;
      worker.once("exit", (code) => {
        if (worker === started && code !== 0) {
          failed(epoch);
        }
      });
    }
    clearTimeout(idle);
    const child = worker;
    return new Promise<Batch | null>((resolve, reject) => {
      function cleanup() {
        child.off("exit", fail).off("error", fail).off("message", receive);
      }
      function fail() {
        cleanup();
        reject(new Error("Local embeddings unavailable"));
      }
      function receive(reply: Batch) {
        cleanup();
        if (worker === child) {
          idle = setTimeout(retire, 2000);
        }
        resolve(localEmbeddingsEnabled() && !signal.aborted ? reply : null);
      }
      child.once("error", fail).once("exit", fail).once("message", receive);
      child.send(texts);
    });
  }
  async function send(
    request: EmbeddingRequest,
    epoch: AbortSignal,
    signal: AbortSignal,
  ): Promise<Vector | Ranking | null> {
    if (signal.aborted) {
      return null;
    }
    if ("text" in request) {
      const batch = await encode([request.text], epoch, signal);
      return batch && { model: batch.model, vector: Array.from(batch.vectors[0]!) };
    }
    const { documents, query, limit, minScore = -1 } = request;
    if (!documents.length) {
      return { hits: [] };
    }
    const texts = [query];
    const entries = documents.map(({ title, text }) => {
      const input = title ? title + "\n" + text : text;
      const key = hash("sha256", input);
      const vector = vectors.get(key);
      return vector ?? { key, offset: texts.push(input) - 1 };
    });
    const batch = await encode(texts, epoch, signal);
    if (!batch || signal.aborted) {
      return null;
    }
    const q = batch.vectors[0]!;
    const hits: Ranking["hits"] = [];
    if (q.some(Boolean)) {
      for (const [index, entry] of entries.entries()) {
        let vector: Float32Array;
        if ("key" in entry) {
          vector = batch.vectors[entry.offset]!.slice();
          vectors.set(entry.key, vector);
        } else {
          vector = entry;
        }
        let score = 0;
        for (let i = 0; i < q.length; i++) {
          score += q[i]! * vector[i]!;
        }
        if (score >= minScore && (score !== 0 || vector.some(Boolean))) {
          hits.push({ index, score });
        }
      }
    }
    return { hits: hits.toSorted((a, b) => b.score - a.score).slice(0, limit) };
  }
  async function run(
    prepare: Prepare,
    { signal: caller, assertCurrent, onUnavailable }: Admission,
  ) {
    if (queue.pendingCount >= 4) {
      onUnavailable?.("busy");
      return null;
    }
    if (cooldown && performance.now() < cooldown.until) {
      onUnavailable?.(cooldown.reason);
      return null;
    }
    unsubscribe ??= onSessionIdentityMutation(({ kind }) => {
      if (kind === "delete" || kind === "reset" || kind === "replace") {
        stop();
      }
    });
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
      const request = await prepare(signal);
      return send(request, epoch, signal).catch(() => failed(epoch));
    }
    try {
      return await racePromiseWithAbortSignal(execute().finally(release), signal);
    } catch {
      onUnavailable?.(signal.aborted ? (cooldown?.reason ?? "unavailable") : "documents");
      return null;
    }
  }
  return { run, stop };
}

function requestEmbeddings(prepare: Prepare, admission: Admission = {}) {
  if (!localEmbeddingsEnabled() || admission.signal?.aborted) {
    return null;
  }
  const host = resolveGlobalSingleton(Symbol.for("openclaw.localEmbeddings"), createHost, (value) =>
    value.stop(),
  );
  return host.run(prepare, admission);
}

export const localEmbeddings = {
  async search({ query, documents, limit, minScore, ...admission }: SearchInput) {
    if (
      (typeof documents !== "function" && !documents.length) ||
      !query.trim() ||
      !Number.isInteger(limit) ||
      limit < 1
    ) {
      return localEmbeddingsEnabled() && !admission.signal?.aborted ? { hits: [] } : null;
    }
    const result = await requestEmbeddings(
      async (signal) => ({
        query,
        documents: typeof documents === "function" ? await documents(signal) : documents,
        limit,
        minScore,
      }),
      admission,
    );
    return result && "hits" in result ? result : null;
  },
  async embed(text, options?: Admission) {
    const result = await requestEmbeddings(() => ({ text }), options);
    return result && "vector" in result ? result : null;
  },
} satisfies LocalEmbeddings;
