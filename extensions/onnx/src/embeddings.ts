import { constants } from "node:os";
import { downloadModel } from "./artifacts.js";
import { HS_MODEL } from "./catalog.js";
import type { WorkerConfig } from "./config.js";
import { OnnxWorkerError } from "./protocol.js";
import { InferenceWorkerClient } from "./worker-client.js";

export function createLocalEmbeddings(workerUrl: URL, config: WorkerConfig) {
  let current: AbortController | undefined;
  let preparation: Promise<void> | undefined;
  let state: "off" | "preparing" | "ready" | "damaged" | "runtime" | "permission" | "failed" =
    "off";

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
    start(onFailure: (message: string) => void) {
      current = new AbortController();
      const { signal } = current;
      state = "preparing";
      preparation = prepare(signal).catch((error: unknown) => {
        if (!signal.aborted) {
          const reason =
            error instanceof OnnxWorkerError
              ? (error.accessCode ?? error.code)
              : error instanceof Error &&
                  "code" in error &&
                  typeof error.code === "string" &&
                  Object.hasOwn(constants.errno, error.code)
                ? error.code
                : undefined;
          if (reason === "EACCES" || reason === "EPERM" || reason === "EROFS") {
            state = "permission";
          } else if (reason === "model-integrity") {
            state = "damaged";
          } else if (reason === "dependency-unavailable") {
            state = "runtime";
          } else {
            state = "failed";
          }
          onFailure(`Local embedding preparation failed${reason ? ` (${reason})` : ""}.`);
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
