import { downloadModel } from "./artifacts.js";
import { HS_MODEL } from "./catalog.js";
import type { WorkerConfig } from "./config.js";
import { OnnxWorkerError } from "./protocol.js";
import { InferenceWorkerClient } from "./worker-client.js";

export function createLocalEmbeddings(workerUrl: URL, config: WorkerConfig) {
  let current: AbortController | undefined;
  let worker: InferenceWorkerClient | undefined;
  let idle: NodeJS.Timeout | undefined;
  let state: "off" | "preparing" | "ready" | "failed" = "off";
  let pending = 0;

  function sleep() {
    clearTimeout(idle);
    const stopping = worker?.stop();
    worker = undefined;
    return stopping;
  }

  async function encode(texts: string[], signal: AbortSignal) {
    signal.throwIfAborted();
    clearTimeout(idle);
    const client = (worker ??= new InferenceWorkerClient({ workerUrl, config }));
    pending++;
    try {
      return await client.embed(texts, signal);
    } finally {
      if (--pending === 0 && worker === client) {
        idle = setTimeout(() => void sleep(), 2_000);
        idle.unref();
      }
    }
  }

  async function prepare(signal: AbortSignal) {
    await downloadModel(config.modelDir, HS_MODEL, signal);
    const [vector] = await encode(["OpenClaw"], signal);
    signal.throwIfAborted();
    if (vector?.length !== 384 || !vector.every(Number.isFinite)) {
      throw new OnnxWorkerError("runtime");
    }
    state = "ready";
  }

  function start(onFailure: (error: unknown) => void) {
    current = new AbortController();
    const { signal } = current;
    state = "preparing";
    void prepare(signal).catch((error: unknown) => {
      if (!signal.aborted) {
        state = "failed";
        void sleep();
        onFailure(error);
      }
    });
  }

  return {
    start,
    async embed(texts: string[], signal?: AbortSignal) {
      if (state !== "ready" || !current) {
        throw new OnnxWorkerError("model-missing");
      }
      return encode(texts, signal ? AbortSignal.any([current.signal, signal]) : current.signal);
    },
    status: () => state,
    stop: async () => {
      current?.abort();
      current = undefined;
      state = "off";
      await sleep();
    },
  };
}
