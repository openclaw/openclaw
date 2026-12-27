import { downloadModel } from "./artifacts.js";
import { HS_MODEL } from "./catalog.js";
import type { WorkerConfig } from "./config.js";
import { OnnxWorkerError } from "./protocol.js";
import { InferenceWorkerClient } from "./worker-client.js";

export function createLocalEmbeddings(workerUrl: URL, config: WorkerConfig) {
  let current: AbortController | undefined;
  let preparation: Promise<void> | undefined;
  let state: "off" | "preparing" | "ready" | "damaged" | "failed" = "off";

  async function prepare(signal: AbortSignal) {
    await downloadModel(config.modelDir, HS_MODEL, signal);
    signal.throwIfAborted();
    const client = new InferenceWorkerClient({ workerUrl, config });
    try {
      const vector = await client.embed("OpenClaw", signal);
      if (vector.length !== 384 || !vector.every(Number.isFinite)) {
        throw new OnnxWorkerError("runtime");
      }
    } finally {
      await client.stop();
    }
    signal.throwIfAborted();
    state = "ready";
  }

  return {
    start(onFailure: (error: unknown) => void) {
      current = new AbortController();
      const { signal } = current;
      state = "preparing";
      preparation = prepare(signal).catch((error: unknown) => {
        if (!signal.aborted) {
          state =
            error instanceof OnnxWorkerError && error.code === "model-integrity"
              ? "damaged"
              : "failed";
          onFailure(error);
        }
      });
    },
    status: () => state,
    stop(this: void) {
      current?.abort();
      current = undefined;
      state = "off";
      return preparation;
    },
  };
}
