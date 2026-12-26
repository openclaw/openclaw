import {
  createRemoteEmbeddingProvider,
  resolveRemoteEmbeddingClient,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingProviderCreateOptions,
  type RemoteEmbeddingClient,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  DEFAULT_OPENAI_EMBEDDING_BASE_URL,
  isNativeOpenAiEmbeddingHost,
  normalizeOpenAiEmbeddingModel,
  resolveOpenAiEmbeddingWireModel,
} from "./embedding-model.js";

export type OpenAiEmbeddingClient = RemoteEmbeddingClient & {
  inputType?: string;
  queryInputType?: string;
  documentInputType?: string;
  outputDimensionality?: number;
};

const OPENAI_MAX_INPUT_TOKENS: Record<string, number> = {
  "text-embedding-3-small": 8192,
  "text-embedding-3-large": 8192,
  "text-embedding-ada-002": 8191,
};

export async function createOpenAiEmbeddingProvider(
  options: MemoryEmbeddingProviderCreateOptions,
): Promise<{ provider: MemoryEmbeddingProvider; client: OpenAiEmbeddingClient }> {
  const originalModel = options.model;
  const resolvedClient = await resolveRemoteEmbeddingClient({
    provider: options.provider ?? "openai",
    capability: "embedding",
    options,
    defaultBaseUrl: DEFAULT_OPENAI_EMBEDDING_BASE_URL,
    normalizeModel: normalizeOpenAiEmbeddingModel,
  });
  const isNativeOpenAi = isNativeOpenAiEmbeddingHost(resolvedClient.baseUrl);
  resolvedClient.model = resolveOpenAiEmbeddingWireModel({
    model: originalModel,
    baseUrl: resolvedClient.baseUrl,
  });
  const client: OpenAiEmbeddingClient = {
    ...resolvedClient,
    inputType: options.inputType,
    queryInputType: options.queryInputType,
    documentInputType: options.documentInputType,
    outputDimensionality: options.dimensions,
  };
  return {
    provider: createRemoteEmbeddingProvider({
      id: "openai",
      client,
      errorPrefix: "openai embeddings failed",
      maxInputTokens: OPENAI_MAX_INPUT_TOKENS[normalizeOpenAiEmbeddingModel(client.model)],
      maxInputsPerRequest: isNativeOpenAi ? 2048 : undefined,
      buildRequestFields: (kind) => {
        const explicit = kind === "query" ? client.queryInputType : client.documentInputType;
        const value = explicit ?? client.inputType;
        const inputType = value?.trim();
        return {
          ...(client.outputDimensionality !== undefined
            ? { dimensions: client.outputDimensionality }
            : {}),
          ...(inputType ? { input_type: inputType } : {}),
        };
      },
    }),
    client,
  };
}
