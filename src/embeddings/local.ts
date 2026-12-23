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

export function localEmbeddingsEnabled(config: OpenClawConfig | null = getRuntimeConfigSnapshot()) {
  return config?.agents?.defaults?.experimental?.localEmbeddings === true;
}

function createHost() {
  let worker: ChildProcess | undefined;
  let queue = Promise.resolve();
  let retryAt = 0;
  let workerEpoch = 0;
  function stop() {
    workerEpoch++;
    worker?.kill();
    worker = undefined;
    retryAt = 0;
  }
  function failed(epoch: number) {
    if (epoch === workerEpoch) {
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
  function send(request: EmbeddingRequest, epoch: number, signal?: AbortSignal) {
    if (
      epoch !== workerEpoch ||
      signal?.aborted ||
      !localEmbeddingsEnabled() ||
      performance.now() < retryAt
    ) {
      return null;
    }
    if (!worker?.connected) {
      const cache = path.join(resolveStateDir(), "cache", "local-embeddings");
      const entry = resolveRuntimeProcessEntrypointUrl("localEmbeddings");
      worker = fork(entry, [cache], {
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
        resolve(
          epoch === workerEpoch && localEmbeddingsEnabled() && !signal?.aborted ? reply : null,
        );
      }
      child.once("error", fail).once("exit", fail).once("message", receive);
      child.send(request);
    });
  }
  function run(request: EmbeddingRequest, signal?: AbortSignal) {
    const epoch = workerEpoch;
    const task = queue.then(() => send(request, epoch, signal)).catch(() => failed(epoch));
    queue = task.then(() => undefined);
    return task;
  }
  return { run, stop };
}

function requestEmbeddings(input: EmbeddingRequest, signal?: AbortSignal) {
  if (!localEmbeddingsEnabled() || signal?.aborted) {
    return null;
  }
  const host = resolveGlobalSingleton(Symbol.for("openclaw.localEmbeddings"), createHost, (value) =>
    value.stop(),
  );
  return racePromiseWithAbortSignal(host.run(input, signal), signal).catch(() => null);
}

export const localEmbeddings: LocalEmbeddings = {
  async search({ query, documents, limit, minScore, signal }) {
    if (!documents.length || !query.trim() || !Number.isInteger(limit) || limit < 1) {
      return { hits: [] };
    }
    const result = await requestEmbeddings({ query, documents, limit, minScore }, signal);
    return result && "hits" in result ? result : null;
  },
  async embed(text, options) {
    const result = await requestEmbeddings({ text }, options?.signal);
    return result && "vector" in result ? result : null;
  },
};
