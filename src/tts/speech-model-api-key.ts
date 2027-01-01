import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeResolvedSecretInputString } from "../config/types.secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";

export async function resolveSpeechModelApiKey(params: {
  cfg?: OpenClawConfig;
  provider: string;
  agentDir?: string;
  baseUrl: string;
  modelBaseUrl: string;
}): Promise<string | undefined> {
  const apiKey = normalizeResolvedSecretInputString({
    value: params.cfg?.models?.providers?.[params.provider]?.apiKey,
    path: `${appendConfigPathSegment("models.providers", params.provider)}.apiKey`,
  });
  if (!apiKey) {
    return undefined;
  }
  const { resolveProviderConfigSecretInput } =
    await import("../agents/model-auth-provider-config.js");
  if (resolveProviderConfigSecretInput(params.cfg, params.provider).ref) {
    return apiKey;
  }
  const { resolveDefaultAgentDir } = await import("../agents/agent-scope-config.js");
  const agentDir =
    params.agentDir?.trim() || (params.cfg ? resolveDefaultAgentDir(params.cfg) : undefined);
  const { loadAuthProfileStoreForRuntimeAsync } =
    await import("../agents/auth-profiles/store-runtime.js");
  const store = await loadAuthProfileStoreForRuntimeAsync(agentDir, {
    config: params.cfg,
    externalCli: { mode: "none" },
    readOnly: true,
    deferScopedMigrationRefusals: true,
  });
  if (!store.profiles[apiKey]) {
    return apiKey;
  }
  if (params.cfg?.models?.providers?.[params.provider]?.auth === "none") {
    throw new Error(
      `Speech cannot use a saved key from the no-auth ${params.provider} connection.`,
    );
  }
  if (new URL(params.baseUrl).href !== new URL(params.modelBaseUrl).href) {
    throw new Error(
      `Speech cannot use a saved ${params.provider} key at a different destination. Set tts.providers.${params.provider}.apiKey for that speech endpoint.`,
    );
  }
  const { resolveProviderEntryApiKeyAuth } = await import("../agents/model-auth-provider.js");
  const auth = await resolveProviderEntryApiKeyAuth({ ...params, agentDir, store });
  const resolved = auth?.apiKey ?? apiKey;
  registerSecretValueForRedaction(resolved);
  return resolved;
}
