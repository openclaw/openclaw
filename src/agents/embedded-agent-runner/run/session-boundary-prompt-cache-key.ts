import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import type { Model } from "../../../llm/types.js";

export function resolveSessionBoundaryPromptCacheKey(params: {
  api: string;
  sessionId?: string;
  lifecycleRevision?: string | null;
  promptCacheKeyScope?: Model["promptCacheKeyScope"];
  agentId: string;
  provider: string;
  modelId: string;
  wireModelId?: string;
  baseUrl?: string;
  authProfileId?: string;
  promptCacheKey?: string;
}): string | undefined {
  const explicit = params.promptCacheKey?.trim();
  if (explicit) {
    return explicit;
  }
  if (!params.api.includes("openai")) {
    return undefined;
  }
  const scope = JSON.stringify([
    params.agentId,
    params.provider,
    params.api,
    params.baseUrl ?? null,
    params.modelId,
    params.authProfileId ?? null,
    // Keep the established scope for direct routes, and split an alias only by its actual target.
    ...(params.wireModelId && params.wireModelId !== params.modelId ? [params.wireModelId] : []),
    ...(params.promptCacheKeyScope === "session" && params.sessionId
      ? [{ sessionId: params.sessionId, lifecycleRevision: params.lifecycleRevision ?? undefined }]
      : []),
  ]);
  return `openclaw-${sha256HexPrefixCore(scope, 32)}`;
}
