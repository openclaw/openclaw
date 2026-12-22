import { isDeepStrictEqual } from "node:util";
import {
  hasNonTextEmbeddingParts,
  mapBatchEmbeddingsByIndex,
  sanitizeEmbeddingCacheHeaders,
  type MemoryEmbeddingProviderAdapter,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { runGeminiEmbeddingBatches } from "./embedding-batch.js";
import {
  buildGeminiDocumentRequest,
  createGeminiEmbeddingProvider,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  isGeminiEmbedding2Model,
} from "./embedding-provider.js";

export const geminiMemoryEmbeddingProviderAdapter: MemoryEmbeddingProviderAdapter = {
  id: "gemini",
  aliases: ["google"],
  defaultModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
  transport: "remote",
  authProviderId: "google",
  autoSelectPriority: 30,
  supportsMultimodalEmbeddings: ({ model }) => isGeminiEmbedding2Model(model),
  create: async (options) => {
    const { taskType } = options;
    const { provider, client } = await createGeminiEmbeddingProvider({
      ...options,
      provider: "gemini",
      fallback: "none",
    });
    // Stable Embedding 2 encodes tasks in text. Compare the empty document requests once
    // so query-only choices keep the default index without copying the SDK's task mapping.
    const empty = { text: "" };
    const customDocumentTask =
      taskType !== undefined &&
      !isDeepStrictEqual(
        buildGeminiDocumentRequest(client, empty, taskType),
        buildGeminiDocumentRequest(client, empty),
      );
    return {
      provider,
      runtime: {
        id: "gemini",
        cacheKeyData: {
          provider: "gemini",
          baseUrl: client.baseUrl,
          model: client.model,
          ...(customDocumentTask ? { documentTaskType: taskType } : {}),
          outputDimensionality: client.outputDimensionality,
          // x-goog-api-client is generated partner attribution (openclaw/<version>).
          // Keep it on outbound requests, but exclude it from durable memory identity so
          // OpenClaw version bumps do not pause otherwise-compatible Gemini indexes.
          headers: sanitizeEmbeddingCacheHeaders(client.headers, [
            "authorization",
            "x-goog-api-key",
            "x-goog-api-client",
          ]),
        },
        batchEmbed: async (batch) => {
          if (batch.chunks.some((chunk) => hasNonTextEmbeddingParts(chunk.embeddingInput))) {
            return null;
          }
          const byCustomId = await runGeminiEmbeddingBatches({
            ...batch,
            gemini: client,
            requests: batch.chunks.map((chunk, index) => ({
              custom_id: String(index),
              request: buildGeminiDocumentRequest(
                client,
                chunk.embeddingInput ?? { text: chunk.text },
                taskType,
                batch.documentFormatApplied,
              ),
            })),
          });
          return mapBatchEmbeddingsByIndex(byCustomId, batch.chunks.length);
        },
      },
    };
  },
};
