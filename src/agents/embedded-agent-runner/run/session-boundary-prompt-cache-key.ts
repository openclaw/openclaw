import { OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH } from "@openclaw/ai/providers";
import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";

export function resolveSessionBoundaryPromptCacheKey(params: {
  api: string;
  boundaryCount: number;
  modelId?: string;
  wireModelId?: string;
  promptCacheKey?: string;
  sessionId: string;
}): string | undefined {
  const explicit = params.promptCacheKey?.trim();
  if (explicit) {
    return explicit;
  }
  if (!params.api.includes("openai")) {
    return undefined;
  }
  // Reserve the lifecycle suffix inside OpenAI's 64-code-point limit for proxy runtimes.
  const target =
    params.wireModelId && params.wireModelId !== params.modelId
      ? `:${sha256Hex(params.wireModelId).slice(0, 16)}`
      : "";
  const suffix = `${target}:${params.boundaryCount}`;
  const maxSessionIdLength = OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH - suffix.length;
  return `${truncateCodePoints(params.sessionId, maxSessionIdLength)}${suffix}`;
}
