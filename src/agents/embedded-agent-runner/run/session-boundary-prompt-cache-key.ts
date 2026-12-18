import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";

export function resolveSessionBoundaryPromptCacheKey(params: {
  api: string;
  agentId: string;
  provider: string;
  modelId: string;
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
  ]);
  return `openclaw-${sha256HexPrefixCore(scope, 32)}`;
}
