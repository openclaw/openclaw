import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeAndNormalizeEmbedding } from "../../packages/memory-host-sdk/src/host/embedding-vectors.js";

export type BedrockEmbeddingFamily =
  | "titan-image"
  | "titan-v1"
  | "titan-v2"
  | "cohere-v3"
  | "cohere-v4"
  | "nova"
  | "marengo-2"
  | "marengo-3";

export interface BedrockEmbeddingSpec {
  maxTokens: number;
  dims: number;
  validDims?: number[];
  family: BedrockEmbeddingFamily;
}

const TITAN_IMAGE_DEFAULT_DIMS = 1024;

const MODELS: Record<string, BedrockEmbeddingSpec> = {
  "amazon.titan-embed-text-v2:0": {
    maxTokens: 8192,
    dims: 1024,
    validDims: [256, 512, 1024],
    family: "titan-v2",
  },
  "amazon.titan-embed-text-v1": { maxTokens: 8000, dims: 1536, family: "titan-v1" },
  "amazon.titan-embed-g1-text-02": { maxTokens: 8000, dims: 1536, family: "titan-v1" },
  "amazon.titan-embed-image-v1": {
    maxTokens: 128,
    dims: TITAN_IMAGE_DEFAULT_DIMS,
    validDims: [256, 384, TITAN_IMAGE_DEFAULT_DIMS],
    family: "titan-image",
  },
  "cohere.embed-english-v3": { maxTokens: 512, dims: 1024, family: "cohere-v3" },
  "cohere.embed-multilingual-v3": { maxTokens: 512, dims: 1024, family: "cohere-v3" },
  "cohere.embed-v4:0": {
    maxTokens: 128000,
    dims: 1536,
    validDims: [256, 512, 1024, 1536],
    family: "cohere-v4",
  },
  "amazon.nova-2-multimodal-embeddings-v1:0": {
    maxTokens: 8192,
    dims: 1024,
    validDims: [256, 384, 1024, 3072],
    family: "nova",
  },
  "twelvelabs.marengo-embed-2-7-v1:0": { maxTokens: 512, dims: 1024, family: "marengo-2" },
  "twelvelabs.marengo-embed-3-0-v1:0": { maxTokens: 512, dims: 512, family: "marengo-3" },
};

export function stripInferenceProfilePrefix(modelId: string): string {
  return modelId.replace(/^(?:us|eu|ap|apac|au|jp|global)\./, "");
}

export function resolveBedrockEmbeddingSpec(modelId: string): BedrockEmbeddingSpec | undefined {
  const bare = stripInferenceProfilePrefix(modelId);
  if (Object.hasOwn(MODELS, bare)) {
    return MODELS[bare];
  }
  const parts = bare.split(":");
  for (let i = parts.length - 1; i >= 1; i--) {
    const spec = MODELS[parts.slice(0, i).join(":")];
    if (spec && Object.hasOwn(MODELS, parts.slice(0, i).join(":"))) {
      return spec;
    }
  }
  return undefined;
}

export function buildCohereEmbeddingBody(
  family: "cohere-v3" | "cohere-v4",
  texts: string[],
  inputType: "search_query" | "search_document",
  dimensions?: number,
): Record<string, unknown> {
  return {
    texts,
    input_type: inputType,
    truncate: family === "cohere-v4" ? "RIGHT" : "END",
    ...(family === "cohere-v4"
      ? {
          embedding_types: ["float"],
          ...(dimensions === undefined ? {} : { output_dimension: dimensions }),
        }
      : {}),
  };
}

export function buildBedrockEmbeddingBody(
  family: BedrockEmbeddingFamily,
  text: string,
  dims?: number,
): string {
  switch (family) {
    case "titan-v2": {
      const b: Record<string, unknown> = { inputText: text };
      if (dims != null) {
        b.dimensions = dims;
        b.normalize = true;
      }
      return JSON.stringify(b);
    }
    case "titan-image":
      // Titan Multimodal nests the length. Omit its default to preserve the original request.
      return JSON.stringify({
        inputText: text,
        ...(dims !== undefined && dims !== TITAN_IMAGE_DEFAULT_DIMS
          ? { embeddingConfig: { outputEmbeddingLength: dims } }
          : {}),
      });
    case "titan-v1":
      return JSON.stringify({ inputText: text });
    case "nova":
      return JSON.stringify({
        taskType: "SINGLE_EMBEDDING",
        singleEmbeddingParams: {
          embeddingPurpose: "GENERIC_INDEX",
          embeddingDimension: dims ?? 1024,
          text: { truncationMode: "END", value: text },
        },
      });
    case "marengo-2":
      return JSON.stringify({ inputType: "text", inputText: text });
    case "marengo-3":
      return JSON.stringify({ inputType: "text", text: { inputText: text } });
    default:
      return JSON.stringify({ inputText: text });
  }
}

type BedrockEmbeddingResponseJson = {
  embedding?: unknown;
  embeddings?: unknown;
  data?: unknown;
};

type EmbeddingResponseInput = Uint8Array | undefined | { parsedJson: Record<string, unknown> };

function hasParsedJson(
  raw: EmbeddingResponseInput,
): raw is { parsedJson: Record<string, unknown> } {
  return raw !== undefined && !ArrayBuffer.isView(raw) && "parsedJson" in raw;
}

function parseEmbeddingResponseJson(raw: EmbeddingResponseInput): BedrockEmbeddingResponseJson {
  if (hasParsedJson(raw)) {
    return raw.parsedJson;
  }
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Amazon Bedrock embedding response returned malformed JSON");
    }
    return asOptionalRecord(parsed) ?? {};
  } catch {
    throw new Error("Amazon Bedrock embedding response returned malformed JSON");
  }
}

function malformedBedrockEmbeddingResponse(): Error {
  return new Error("Amazon Bedrock embedding response returned malformed JSON");
}

function asNumberArray(value: unknown, normalizeJsonZero: boolean): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw malformedBedrockEmbeddingResponse();
  }
  let canonical: number[] | undefined;
  for (let index = 0; index < value.length; index++) {
    const entry = value[index];
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw malformedBedrockEmbeddingResponse();
    }
    if (normalizeJsonZero && Object.is(entry, -0)) {
      (canonical ??= value.slice())[index] = 0;
    }
  }
  return canonical ?? value;
}

export function readBedrockSingleEmbedding(
  family: BedrockEmbeddingFamily,
  raw: EmbeddingResponseInput,
): number[] {
  const data = parseEmbeddingResponseJson(raw);
  const parsed = hasParsedJson(raw);
  switch (family) {
    case "nova":
      return asNumberArray(
        Array.isArray(data.embeddings) ? data.embeddings[0]?.embedding : null,
        parsed,
      );
    case "marengo-2":
    case "marengo-3": {
      if (Array.isArray(data.data)) {
        return asNumberArray(asOptionalRecord(data.data[0])?.embedding, parsed);
      }
      const dataRecord = asOptionalRecord(data.data);
      if (dataRecord) {
        return asNumberArray(dataRecord.embedding, parsed);
      }
      return asNumberArray(data.embedding, parsed);
    }
    default:
      return asNumberArray(data.embedding, parsed);
  }
}

export function readCohereEmbeddingBatch(
  family: BedrockEmbeddingFamily,
  raw: EmbeddingResponseInput,
): number[][] {
  const data = parseEmbeddingResponseJson(raw);
  const parsed = hasParsedJson(raw);
  const embeddings =
    family === "cohere-v4" && !Array.isArray(data.embeddings)
      ? asOptionalRecord(data.embeddings)?.float
      : data.embeddings;
  if (!Array.isArray(embeddings)) {
    throw malformedBedrockEmbeddingResponse();
  }
  return Array.from(embeddings, (embedding) =>
    sanitizeAndNormalizeEmbedding(asNumberArray(embedding, parsed)),
  );
}
