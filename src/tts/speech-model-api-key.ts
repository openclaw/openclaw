import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeResolvedSecretInputString } from "../config/types.secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";

export async function resolveSpeechModelApiKey(params: {
  cfg?: OpenClawConfig;
  provider: string;
  agentDir?: string;
}): Promise<string | undefined> {
  const apiKey = normalizeResolvedSecretInputString({
    value: params.cfg?.models?.providers?.[params.provider]?.apiKey,
    path: `${appendConfigPathSegment("models.providers", params.provider)}.apiKey`,
  });
  if (!apiKey) {
    return undefined;
  }
  const { resolveProviderEntryApiKeyAuth, resolveScopedAuthProfileStoreAsync } =
    await import("../agents/model-auth-provider.js");
  const store = await resolveScopedAuthProfileStoreAsync(params);
  if (store.profiles[apiKey] && params.cfg?.models?.providers?.[params.provider]?.auth === "none") {
    throw new Error(
      `Speech cannot use a saved key from the no-auth ${params.provider} connection.`,
    );
  }
  const auth = await resolveProviderEntryApiKeyAuth({ ...params, store });
  const resolved = auth?.apiKey ?? apiKey;
  registerSecretValueForRedaction(resolved);
  return resolved;
}
