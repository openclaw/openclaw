import { constants } from "node:os";
import { downloadModel } from "./artifacts.js";
import { getEmbeddingModel } from "./catalog.js";
import { OnnxWorkerError } from "./protocol.js";
import type { InferenceWorkerClient } from "./worker-client.js";

export function startLocalEmbeddings(
  client: InferenceWorkerClient,
  modelDir: string,
  onFailure: (message: string) => void,
) {
  const current = new AbortController();
  const { signal } = current;
  let state: "off" | "preparing" | "ready" | "damaged" | "runtime" | "permission" | "failed" =
    "preparing";

  async function prepare() {
    await downloadModel(modelDir, getEmbeddingModel(), signal);
    signal.throwIfAborted();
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

  const preparation = prepare().catch((error: unknown) => {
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
  return {
    status: () => state,
    async stop() {
      current.abort();
      await preparation;
      state = "off";
    },
  };
}
