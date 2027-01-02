import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeResolvedSecretInputString } from "../config/types.secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";

export async function resolveBoundSpeechApiKey(params: {
  cfg?: OpenClawConfig;
  provider: string;
  agentDir?: string;
  baseUrl: string;
}): Promise<string | undefined> {
  const { resolveProviderConfigSecretInput, resolveProviderEntryApiKeyProfileReference } =
    await import("../agents/model-auth-provider-config.js");
  const { providerConfig, ref } = resolveProviderConfigSecretInput(params.cfg, params.provider);
  if (!providerConfig?.apiKey || providerConfig.auth === "none" || ref) {
    return undefined;
  }
  const modelUrl = URL.parse(providerConfig.baseUrl);
  const speechUrl = URL.parse(params.baseUrl);
  if (
    !modelUrl ||
    !speechUrl ||
    modelUrl.href.replace(/\/+$/u, "") !== speechUrl.href.replace(/\/+$/u, "")
  ) {
    return undefined;
  }
  const { resolveDefaultAgentDir } = await import("../agents/agent-scope-config.js");
  const agentDir = params.agentDir?.trim() || resolveDefaultAgentDir(params.cfg ?? {});
  const { loadAuthProfileStoreForRuntimeAsync } =
    await import("../agents/auth-profiles/store-runtime.js");
  const store = await loadAuthProfileStoreForRuntimeAsync(agentDir, {
    readOnly: true,
    allowKeychainPrompt: false,
    migrationProvider: params.provider,
    config: params.cfg,
  });
  const reference = resolveProviderEntryApiKeyProfileReference({ ...params, store });
  if (reference.kind !== "profile" || reference.credential.type !== "api_key") {
    return undefined;
  }
  const { resolveApiKeyForProfile } = await import("../agents/auth-profiles/oauth.js");
  const resolved = await resolveApiKeyForProfile({
    ...params,
    agentDir,
    store,
    profileId: reference.profileId,
    allowProfileFallback: false,
  });
  return resolved?.apiKey;
}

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
  try {
    if (
      params.cfg?.models?.providers?.[params.provider]?.auth === "none" ||
      new URL(params.baseUrl).href !== new URL(params.modelBaseUrl).href
    ) {
      return apiKey;
    }
    const { resolveProviderConfigSecretInput } =
      await import("../agents/model-auth-provider-config.js");
    if (resolveProviderConfigSecretInput(params.cfg, params.provider).ref) {
      return apiKey;
    }
    const { resolveDefaultAgentDir } = await import("../agents/agent-scope-config.js");
    const agentDir =
      params.agentDir?.trim() || (params.cfg ? resolveDefaultAgentDir(params.cfg) : undefined);
    const { resolveProviderEntryApiKeyAuth, resolveScopedAuthProfileStoreAsync } =
      await import("../agents/model-auth-provider.js");
    const auth = await resolveProviderEntryApiKeyAuth({
      ...params,
      agentDir,
      store: await resolveScopedAuthProfileStoreAsync({ ...params, agentDir }),
    });
    if (auth?.apiKey) {
      registerSecretValueForRedaction(auth.apiKey);
      return auth.apiKey;
    }
  } catch {}
  return apiKey;
}
