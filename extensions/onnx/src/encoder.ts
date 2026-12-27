import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";
import { readModelArtifact } from "./artifacts.js";
import { HS_MODEL } from "./catalog.js";
import type { WorkerConfig } from "./config.js";

export async function createEncoder(config: WorkerConfig) {
  const read = (name: string) =>
    readModelArtifact(
      config.modelDir,
      HS_MODEL,
      HS_MODEL.source.files.find((f) => f.name === name)!,
    );
  const json: unknown = JSON.parse((await read("tokenizer.json")).toString("utf8"));
  if (!json || typeof json !== "object") {
    throw new Error("Invalid tokenizer");
  }
  const tokenizer = new Tokenizer(json, {});
  const engine = await InferenceSession.create(await read("model.onnx"), {
    executionProviders: ["cpu"],
    intraOpNumThreads: config.threads,
    interOpNumThreads: 1,
    enableCpuMemArena: false,
    enableMemPattern: false,
    extra: { session: { disable_prepacking: "1" } },
  });

  async function embed(text: string) {
    const { ids } = tokenizer.encode(text);
    if (ids.length > 512) {
      ids.splice(511, ids.length - 512);
    }
    const feeds: Record<string, Tensor> = {};
    const outputs: Tensor[] = [];
    try {
      for (const [i, name] of engine.inputNames.entries()) {
        const data =
          name === "input_ids"
            ? Int32Array.from(ids)
            : new Int32Array(ids.length).fill(name === "attention_mask" ? 1 : 0);
        const shape = [1, ids.length];
        const input = engine.inputMetadata[i];
        feeds[name] =
          input?.isTensor && input.type === "int32"
            ? new Tensor("int32", data, shape)
            : new Tensor("int64", BigInt64Array.from(data, BigInt), shape);
      }
      const result = await engine.run(feeds);
      outputs.push(...Object.values(result));
      const output = result[engine.outputNames[0]!]!;
      const width = output.dims.at(-1);
      if (width !== 384 || !(output.data instanceof Float32Array)) {
        throw new Error("Unexpected embedding dimensions");
      }
      const vector = new Float32Array(width);
      for (let i = 0; i < output.data.length; i++) {
        const j = i % width;
        vector[j] = vector[j]! + output.data[i]!;
      }
      const norm = Math.hypot(...vector);
      if (!Number.isFinite(norm) || !norm) {
        throw new Error("Empty embedding");
      }
      return vector.map((value) => value / norm);
    } finally {
      for (const tensor of [...outputs, ...Object.values(feeds)]) {
        tensor.dispose();
      }
    }
  }
  return async (texts: string[]) => {
    const vectors: number[][] = [];
    for (const text of texts) {
      vectors.push(Array.from(await embed(text)));
    }
    return vectors;
  };
}
