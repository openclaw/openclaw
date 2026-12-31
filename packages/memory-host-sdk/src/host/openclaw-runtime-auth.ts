import type { resolveApiKeyForProviderCore as ResolveApiKeyForProvider } from "../../../../src/agents/model-auth.js";
export { requireApiKey } from "../../../../src/agents/model-auth-runtime-shared.js";

export const resolveApiKeyForProvider: typeof ResolveApiKeyForProvider = async (params) => {
  const { resolveApiKeyForProviderCore } = await import("../../../../src/agents/model-auth.js");
  const lookup = () => resolveApiKeyForProviderCore(params);
  if (params.provider !== "openai" || params.capability !== "embedding") {
    return lookup();
  }
  const { withEmbeddingAccountLookup } =
    await import("../../../../src/agents/auth-profiles/oauth.js");
  return withEmbeddingAccountLookup(params.agentDir, lookup);
};
