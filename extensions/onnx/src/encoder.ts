import { Tokenizer } from "@huggingface/tokenizers";
import { InferenceSession, Tensor } from "onnxruntime-node";
import { readModelArtifact } from "./artifacts.js";
import { HS_MODEL } from "./catalog.js";
import type { WorkerConfig } from "./config.js";

function loadTokens(raw: Buffer) {
  const start = raw.indexOf('    "merges": [');
  if (start < 0) {
    throw new Error("Unrecognized vocabulary");
  }
  const tokenizer = new Tokenizer(JSON.parse(raw.toString("utf8", 0, start) + '"merges":[]}}'), {});
  const tokens = tokenizer.model.tokens_to_ids;
  const width = 1 << 20;
  const pairs = new Float64Array(width);
  const ranks = new Uint32Array(width);
  const mask = width - 1;
  function slot(a: number, b: number) {
    const key = a * 262144 + b + 1;
    let pos = (Math.imul(a, 2654435761) ^ Math.imul(b, 2246822519)) & mask;
    while (pairs[pos] && pairs[pos] !== key) {
      pos = (pos + 1) & mask;
    }
    return pos;
  }
  let i = raw.indexOf(91, start) + 1;
  let rank = 0;
  const close = Buffer.from("\n      ]");
  for (;;) {
    const next = raw.indexOf(91, i);
    if (next < 0) {
      break;
    }
    const end = raw.indexOf(close, next);
    if (end < 0) {
      throw new Error("Unrecognized pair");
    }
    const [l, r]: [string, string] = JSON.parse(raw.toString("utf8", next, end + close.length));
    const a = tokens.get(l),
      b = tokens.get(r);
    if (a === undefined || b === undefined) {
      throw new Error("Missing vocabulary");
    }
    const pos = slot(a, b);
    pairs[pos] = a * 262144 + b + 1;
    ranks[pos] = rank++;
    i = end + close.length;
  }
  if (rank !== 580604) {
    throw new Error("Incomplete ranks");
  }
  Object.assign(tokenizer.model, {
    bpe_ranks: {
      get(pair: string) {
        const [l, r]: [string, string] = JSON.parse(pair);
        const a = tokens.get(l),
          b = tokens.get(r);
        if (a === undefined || b === undefined) {
          return undefined;
        }
        const pos = slot(a, b);
        return pairs[pos] ? ranks[pos] : undefined;
      },
    },
  });
  return tokenizer;
}

export async function createEncoder(config: WorkerConfig) {
  const read = (name: string) =>
    readModelArtifact(
      config.modelDir,
      HS_MODEL,
      HS_MODEL.source.files.find((f) => f.name === name)!,
    );
  const tokenizer = loadTokens(await read("tokenizer.json"));
  global.gc?.();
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
      if (!norm) {
        throw new Error("Empty embedding");
      }
      return vector.map((value) => value / norm);
    } finally {
      for (const tensor of [...outputs, ...Object.values(feeds)]) {
        tensor.dispose();
      }
    }
  }
  let count = 0;
  return async (texts: string[]) => {
    const vectors: number[][] = [];
    for (const text of texts) {
      vectors.push(Array.from(await embed(text)));
      if (++count % 96 === 0) {
        global.gc?.();
      }
    }
    return vectors;
  };
}
