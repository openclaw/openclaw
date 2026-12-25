import type { EmbeddingProvider } from "openclaw/plugin-sdk/embedding-providers";
import { downloadModel } from "./artifacts.js";
import { HS_MODEL } from "./catalog.js";
import type { WorkerConfig } from "./config.js";
import { InferenceWorkerClient } from "./worker-client.js";

export function createEmbeddingProvider(
  workerUrl: URL,
  config: WorkerConfig,
  lifetime?: AbortSignal,
): EmbeddingProvider | null {
  if (
    !["darwin/arm64", "linux/x64", "linux/arm64", "win32/x64", "win32/arm64"].includes(
      process.platform + "/" + process.arch,
    )
  ) {
    return null;
  }
  const client = new InferenceWorkerClient({ workerUrl, config });
  const stop = () => void client.stop();
  lifetime?.addEventListener("abort", stop, { once: true });
  let ready: Promise<void> | undefined;
  const embedBatch: EmbeddingProvider["embedBatch"] = async (inputs, options) => {
    const signal = AbortSignal.any([
      ...(lifetime ? [lifetime] : []),
      ...(options?.signal ? [options.signal] : []),
    ]);
    signal.throwIfAborted();
    ready ??= downloadModel(config.modelDir, HS_MODEL, signal);
    await ready;
    return client.embed(
      inputs.map((input) => (typeof input === "string" ? input : input.text)),
      signal,
    );
  };
  return {
    id: "onnx",
    model: HS_MODEL.source.repository + "@" + HS_MODEL.source.revision,
    dimensions: 384,
    embedBatch,
    embed: async (input, options) => (await embedBatch([input], options))[0]!,
    close() {
      lifetime?.removeEventListener("abort", stop);
      return client.stop();
    },
  };
}
