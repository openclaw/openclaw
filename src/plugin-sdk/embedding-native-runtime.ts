export {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  GEMINI_MAX_INPUT_TOKENS,
  buildGeminiEmbeddingRequest,
  isGeminiEmbedding2Model,
  isValidGeminiEmbeddingValues,
  normalizeGeminiModel,
  readGeminiBatchEmbeddings,
  readGeminiEmbeddingValues,
  resolveGeminiOutputDimensionality,
  sanitizeGeminiEmbedding,
  type GeminiEmbeddingRequest,
} from "./embedding-native-google.js";
export {
  buildBedrockEmbeddingBody,
  buildCohereEmbeddingBody,
  readBedrockSingleEmbedding,
  readCohereEmbeddingBatch,
  resolveBedrockEmbeddingSpec,
  stripInferenceProfilePrefix,
  type BedrockEmbeddingFamily,
  type BedrockEmbeddingSpec,
} from "./embedding-native-bedrock.js";

export function voyageEmbeddingRequestFields(kind: "query" | "document", dimensions?: number) {
  return {
    input_type: kind,
    ...(dimensions === undefined ? {} : { output_dimension: dimensions }),
  };
}
