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
});
