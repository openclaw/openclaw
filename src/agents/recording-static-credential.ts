import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveProviderAuthScope } from "../plugins/provider-auth-scope.js";
import { isStoredCredentialCompatibleWithAuthProvider } from "./auth-profiles/order.js";
import { listProfilesForProvider } from "./auth-profiles/profile-list.js";
import { resolvePublishedProfileCredential } from "./auth-profiles/published-credential.js";
import { resolveRuntimeAuthProfileAgentDir } from "./auth-profiles/runtime-scope.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "./auth-profiles/store-runtime.js";
import {
  resolveConfigAwareEnvApiKey,
  resolveUsableCustomProviderApiKey,
  shouldPreferExplicitConfigApiKeyAuth,
} from "./model-auth-provider-config.js";

/**
 * The static API key an attempt on this provider will send. It only reads: it never resolves,
 * refreshes, or claims a credential. Undefined for OAuth, tokens, plugin-owned auth, and any case
 * where another source could win.
 */
export async function readStaticRecordingCredential(params: {
  config: OpenClawConfig;
  agentDir: string;
  provider: string;
  profileId?: string;
}) {
  const { config, agentDir, provider, profileId } = params;
  const mode = resolveMergedModelProviderConfig(config, provider)?.auth;
  if ((mode && mode !== "api-key") || resolveProviderAuthScope({ provider, config }) === "plugin") {
    return undefined;
  }
  const authStore = await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
    allowKeychainPrompt: false,
  });
  if (profileId) {
    const profile = authStore.profiles[profileId];
    if (
      profile?.type !== "api_key" ||
      !isStoredCredentialCompatibleWithAuthProvider({
        cfg: config,
        provider,
        credential: profile,
      })
    ) {
      return undefined;
    }
    const { cred, degraded, refKey, published } = resolvePublishedProfileCredential(
      profile,
      profileId,
      resolveRuntimeAuthProfileAgentDir(agentDir),
      config.secrets?.defaults,
    );
    return cred.type === "api_key" && cred.key && !degraded && (!refKey || published)
      ? { authStore, apiKey: cred.key }
      : undefined;
  }
  const apiKey = resolveUsableCustomProviderApiKey({ cfg: config, provider })?.apiKey;
  // A key that names a stored profile sends that profile's credential instead.
  if (!apiKey || authStore.profiles[apiKey]) {
    return undefined;
  }
  // Without `auth: "api-key"`, stored profiles and environment keys can come first.
  if (!shouldPreferExplicitConfigApiKeyAuth(config, provider)) {
    const envKey = resolveConfigAwareEnvApiKey(config, provider)?.apiKey;
    if (listProfilesForProvider(authStore, provider).length || (envKey && envKey !== apiKey)) {
      return undefined;
    }
  }
  return { authStore, apiKey };
}
