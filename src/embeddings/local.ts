import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import {
  getRuntimeConfigSnapshot,
  registerRuntimeConfigSnapshotPreparer,
} from "../config/runtime-snapshot.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerEnv } from "../infra/runtime-worker-url.js";
import { BoundedSerialQueue } from "../shared/bounded-serial-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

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
export type EmbeddingRequest = Omit<Search, "signal"> | { text: string };

type SearchInput = Omit<Search, "documents"> & {
  documents: Search["documents"] | (() => Promise<Search["documents"]>);
};
type Prepare = () => EmbeddingRequest | Promise<EmbeddingRequest>;

export function localEmbeddingsEnabled(config: OpenClawConfig | null = getRuntimeConfigSnapshot()) {
  return config?.agents?.defaults?.experimental?.localEmbeddings === true;
}

function createHost() {
  let worker: ChildProcess | undefined;
  const queue = new BoundedSerialQueue({ maxPendingCount: 4, maxPendingWeight: 4 });
  let lifetime = new AbortController();
  let retryAt = 0;
  function stop() {
    lifetime.abort();
    lifetime = new AbortController();
    worker?.kill();
    worker = undefined;
    retryAt = 0;
  }
  function failed(epoch: AbortSignal) {
    if (!epoch.aborted) {
      stop();
      retryAt = performance.now() + 30_000;
    }
    return null;
  }
  registerRuntimeConfigSnapshotPreparer((config) => {
    if (!localEmbeddingsEnabled(config)) {
      stop();
    }
  });
  async function send(request: EmbeddingRequest, epoch: AbortSignal, signal: AbortSignal) {
    if (signal.aborted) {
      return null;
    }
    if ("documents" in request && !request.documents.length) {
      return { hits: [] };
    }
    if (!worker?.connected) {
      const cache = path.join(resolveStateDir(), "cache", "local-embeddings");
      const { prepareModel } = await import("./blink.js");
      const dir = await prepareModel(cache, epoch);
      if (signal.aborted || !localEmbeddingsEnabled()) {
        return null;
      }
      const entry = resolveRuntimeProcessEntrypointUrl("localEmbeddings");
      worker = fork(entry, [dir], {
        execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1),
        stdio: "ignore",
        env: resolveRuntimeWorkerEnv(entry, { SYSTEMROOT: process.env.SYSTEMROOT }),
      });
      worker.once("exit", (code) => {
        if (code !== 0) {
          failed(epoch);
        }
      });
    }
    const child = worker;
    return new Promise<Vector | Ranking | null>((resolve, reject) => {
      function cleanup() {
        child.off("exit", fail).off("error", fail).off("message", receive);
      }
      function fail() {
        cleanup();
        reject(new Error("Local embeddings unavailable"));
      }
      function receive(reply: Vector | Ranking | null) {
        cleanup();
        resolve(localEmbeddingsEnabled() && !signal.aborted ? reply : null);
      }
      child.once("error", fail).once("exit", fail).once("message", receive);
      child.send(request);
    });
  }
  async function run(input: Prepare, caller?: AbortSignal) {
    let prepare: Prepare | undefined = input;
    const epoch = lifetime.signal;
    const signal = caller ? AbortSignal.any([epoch, caller]) : epoch;
    const task = queue.enqueue(
      async () => {
        if (
          !prepare ||
          signal.aborted ||
          !localEmbeddingsEnabled() ||
          performance.now() < retryAt
        ) {
          return null;
        }
        const request = await prepare();
        return send(request, epoch, signal).catch(() => failed(epoch));
      },
      { sealOnOverflow: false },
    );
    if (!task.accepted) {
      return null;
    }
    try {
      return await racePromiseWithAbortSignal(task.completion, signal);
    } catch {
      return null;
    } finally {
      prepare = undefined;
    }
  }
  return { run, stop };
}

function requestEmbeddings(prepare: Prepare, signal?: AbortSignal) {
  if (!localEmbeddingsEnabled() || signal?.aborted) {
    return null;
  }
  const host = resolveGlobalSingleton(Symbol.for("openclaw.localEmbeddings"), createHost, (value) =>
    value.stop(),
  );
  return host.run(prepare, signal);
}

export const localEmbeddings = {
  async search({ query, documents, limit, minScore, signal }: SearchInput) {
    if (
      (typeof documents !== "function" && !documents.length) ||
      !query.trim() ||
      !Number.isInteger(limit) ||
      limit < 1
    ) {
      return { hits: [] };
    }
    const result = await requestEmbeddings(
      async () => ({
        query,
        documents: typeof documents === "function" ? await documents() : documents,
        limit,
        minScore,
      }),
      signal,
    );
    return result && "hits" in result ? result : null;
  },
  async embed(text, options) {
    const result = await requestEmbeddings(() => ({ text }), options?.signal);
    return result && "vector" in result ? result : null;
  },
} satisfies LocalEmbeddings;
