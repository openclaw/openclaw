import type { OpenClawConfig } from "../config/config.js";
import { AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

export function cooldown(cooldownUntil: number, cooldownModel: string) {
  return {
    cooldownUntil,
    cooldownModel,
    cooldownReason: "rate_limit" as const,
    lastRateLimitAt: 1,
  };
}

export function apiKeyStore(
  providers: string[],
  usageStats?: AuthProfileStore["usageStats"],
): AuthProfileStore {
  return {
    version: AUTH_STORE_VERSION,
    profiles: Object.fromEntries(
      providers.map((provider) => [
        `${provider}:default`,
        createApiKeyCredential(provider, "test-key"),
      ]),
    ),
    usageStats,
  };
}

export function oauthCredential(provider: string) {
  return {
    type: "oauth" as const,
    provider,
    access: "expired-access",
    refresh: "refresh-token",
    expires: 1,
  };
}

export function makeProviderOrderFallbackCfg(
  entries: Array<[provider: string, model: string]>,
): OpenClawConfig {
  return {
    models: {
      providers: Object.fromEntries(
        entries.map(([provider, model]) => [
          provider,
          { baseUrl: `https://${provider}.example.test`, models: [{ id: model }] },
        ]),
      ),
    },
  } as unknown as OpenClawConfig;
}
