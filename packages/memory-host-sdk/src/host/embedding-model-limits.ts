import type { EmbeddingProvider } from "./embeddings.types.js";

const DEFAULT_EMBEDDING_MAX_INPUT_TOKENS = 8192;
const DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_TOKENS = 2048;

export function resolveEmbeddingMaxInputTokens(
  provider: Pick<EmbeddingProvider, "id" | "maxInputTokens">,
): number {
  const maxInputTokens = provider.maxInputTokens;
  if (typeof maxInputTokens === "number" && Number.isFinite(maxInputTokens) && maxInputTokens > 0) {
    return maxInputTokens;
  }

  if (provider.id === "local") {
    return DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_TOKENS;
  }

  return DEFAULT_EMBEDDING_MAX_INPUT_TOKENS;
}
