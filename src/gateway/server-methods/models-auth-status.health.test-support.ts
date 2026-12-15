import type { AuthHealthSummary } from "../../agents/auth-health.js";
import type { AuthProfileStore } from "../../agents/auth-profiles.js";

export function oauthCredential(
  provider: string,
  overrides: Partial<Extract<AuthProfileStore["profiles"][string], { type: "oauth" }>> = {},
) {
  return {
    type: "oauth" as const,
    provider,
    access: "access",
    refresh: "refresh",
    expires: 1_000_000,
    ...overrides,
  };
}

export type HealthProfile = AuthHealthSummary["profiles"][number];

export function healthProfile(
  provider: string,
  type: HealthProfile["type"],
  status: HealthProfile["status"],
  profileId = `${provider}:default`,
  extra: Partial<HealthProfile> = {},
): HealthProfile {
  return { profileId, provider, type, status, source: "store", label: profileId, ...extra };
}

function createApiKeyProfile(provider: string) {
  return healthProfile(provider, "api_key", "static");
}

export function createStaticApiKeyProvider(provider: string) {
  return {
    provider,
    status: "static",
    profiles: [createApiKeyProfile(provider)],
  } satisfies AuthHealthSummary["providers"][number];
}

export function createOpenAiCodexOauthHealthSummary(): AuthHealthSummary {
  const profile = healthProfile("openai", "oauth", "ok", "openai:default", {
    expiresAt: 1_000_000,
    remainingMs: 60_000,
  });
  return {
    now: 0,
    warnAfterMs: 0,
    profiles: [profile],
    providers: [
      {
        provider: "openai",
        status: "ok",
        expiresAt: 1_000_000,
        remainingMs: 60_000,
        profiles: [profile],
      },
    ],
  };
}
