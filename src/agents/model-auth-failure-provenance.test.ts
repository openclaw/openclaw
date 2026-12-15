import { describe, expect, it } from "vitest";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "./auth-profiles/credential-fixtures.test-support.js";
import { describeProviderAuthFailureProvenance } from "./model-auth-failure-provenance.js";

describe("describeProviderAuthFailureProvenance", () => {
  it("reports the active profile and shadowed env var when both exist", async () => {
    const store = createAuthProfileStoreFixture({
      "openrouter:default": createApiKeyCredential("openrouter", "sk-or-stale-secret"),
    });

    const provenance = await describeProviderAuthFailureProvenance({
      provider: "openrouter",
      cfg: {
        env: { vars: { OPENROUTER_API_KEY: "sk-or-fresh-secret" } },
      },
      authStore: store,
      env: {},
    });

    expect(provenance).toContain("auth source: profile openrouter:default");
    expect(provenance).toContain("env: OPENROUTER_API_KEY");
    expect(provenance).toContain("shadowed");
    expect(provenance).toContain(
      "openclaw models auth paste-api-key --provider openrouter --profile-id openrouter:default",
    );
    expect(provenance).not.toContain("sk-or-stale-secret");
    expect(provenance).not.toContain("sk-or-fresh-secret");
  });

  it("reports only the active profile when no env var is set", async () => {
    const store = createAuthProfileStoreFixture({
      "openrouter:default": createApiKeyCredential("openrouter", "sk-or-stale-secret"),
    });

    const provenance = await describeProviderAuthFailureProvenance({
      provider: "openrouter",
      cfg: {},
      authStore: store,
      env: {},
    });

    expect(provenance).toBe("auth source: profile openrouter:default");
  });

  it("reports the env var when no saved profile exists", async () => {
    const store = createAuthProfileStoreFixture({});

    const provenance = await describeProviderAuthFailureProvenance({
      provider: "openrouter",
      cfg: {},
      authStore: store,
      env: { OPENROUTER_API_KEY: "sk-or-env-secret" },
    });

    expect(provenance).toBe("auth source: env: OPENROUTER_API_KEY");
    expect(provenance).not.toContain("sk-or-env-secret");
  });

  it("prefers the observed profile over general auth order when a provider entry binds a non-first profile", async () => {
    const store = createAuthProfileStoreFixture({
      "openrouter:first": createApiKeyCredential("openrouter", "sk-or-first"),
      "openrouter:second": createApiKeyCredential("openrouter", "sk-or-second"),
    });

    const provenance = await describeProviderAuthFailureProvenance({
      provider: "openrouter",
      cfg: { env: { vars: { OPENROUTER_API_KEY: "sk-or-env-secret" } } },
      authStore: store,
      env: {},
      observedAuth: {
        provider: "openrouter",
        source: "profile:openrouter:second",
        profileId: "openrouter:second",
      },
    });

    expect(provenance).toContain("auth source: profile openrouter:second");
    expect(provenance).toContain("--profile-id openrouter:second");
    expect(provenance).not.toContain("openrouter:first");
  });

  it("reports explicit configured key provenance without mislabeling it as a saved profile", async () => {
    const store = createAuthProfileStoreFixture({
      "openrouter:first": createApiKeyCredential("openrouter", "sk-or-first"),
    });

    const provenance = await describeProviderAuthFailureProvenance({
      provider: "openrouter",
      cfg: {},
      authStore: store,
      env: {},
      observedAuth: {
        provider: "openrouter",
        source: "models.json",
      },
    });

    expect(provenance).toBe("auth source: models.json");
  });

  it("preserves observed credential provenance when a transport does not apply request.auth", async () => {
    const store = createAuthProfileStoreFixture({
      "google:default": createApiKeyCredential("google", "gm-saved-secret"),
    });

    const provenance = await describeProviderAuthFailureProvenance({
      provider: "google",
      cfg: {
        models: {
          providers: {
            google: {
              baseUrl: "https://generativelanguage.googleapis.com/v1beta",
              models: [],
              request: {
                auth: {
                  mode: "authorization-bearer",
                  token: "gm-override-secret",
                },
              },
            },
          },
        },
      },
      authStore: store,
      env: {},
      observedAuth: {
        provider: "google",
        source: "profile:google:default",
        profileId: "google:default",
      },
    });

    expect(provenance).toBe("auth source: profile google:default");
    expect(provenance).not.toContain("gm-override-secret");
  });
});
