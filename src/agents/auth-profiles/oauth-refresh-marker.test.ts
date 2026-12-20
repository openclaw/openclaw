import { describe, expect, it } from "vitest";
import {
  resolveAgentCredentialMapFromStore,
  resolveUsableAgentCredentialModes,
} from "../agent-auth-credentials.js";
import {
  createProviderApiKeyResolverFromPreparedCredentials,
  createProviderAuthResolver,
} from "../models-config.providers.secrets.js";
import { preparedModelCatalogAuthIdentity } from "../prepared-model-runtime-auth.js";
import { dpopCredential } from "./credential-fixtures.test-support.js";
import {
  evaluateStoredCredentialEligibility,
  hasUsableOAuthCredential,
} from "./credential-state.js";
import { createOAuthRefreshFence, createFailedOAuthRefreshFence } from "./oauth-refresh-marker.js";

describe("OAuth refresh marker isolation", () => {
  it("retains device-bound runtime auth but omits its key from account inventory", () => {
    const credential = {
      type: "oauth" as const,
      provider: "google",
      access: "claimed-access",
      refresh: "claimed-refresh",
      expires: Date.now() + 600_000,
      accountId: "account-123",
      dpop: dpopCredential,
      refreshExpiresAt: Date.now() + 3_600_000,
    };
    const authStore = { version: 1, profiles: { "google:account-123": credential } };
    const credentials = resolveAgentCredentialMapFromStore(authStore);
    expect(credentials.google).toMatchObject({
      dpop: dpopCredential,
      refreshExpiresAt: credential.refreshExpiresAt,
    });
    const inventory = preparedModelCatalogAuthIdentity({ authStore, credentials });
    expect(inventory.profiles["google:account-123"]).not.toHaveProperty("dpop");
    expect(JSON.stringify(inventory)).not.toContain(dpopCredential.jwk.d);
  });

  it.each(["pending", "failed"] as const)(
    "never exposes a %s fence as configured runtime or catalog auth",
    (state) => {
      const profileId = "openai:default";
      const pending = createOAuthRefreshFence({
        profileId,
        credential: {
          type: "oauth",
          provider: "openai",
          access: "claimed-access",
          refresh: "claimed-refresh",
          expires: 1,
          accountId: "acct-123",
          dpop: dpopCredential,
          refreshExpiresAt: 4_102_444_800_000,
        },
      });
      const fence = state === "failed" ? createFailedOAuthRefreshFence(pending) : pending;
      const store = { version: 1 as const, profiles: { [profileId]: fence } };
      expect(fence).not.toHaveProperty("dpop");
      expect(fence.refreshExpiresAt).toBe(4_102_444_800_000);

      expect(hasUsableOAuthCredential(fence)).toBe(false);
      expect(evaluateStoredCredentialEligibility({ credential: fence })).toEqual({
        eligible: false,
        reasonCode: state === "failed" ? "refresh_failed" : "expired",
      });
      expect(resolveAgentCredentialMapFromStore(store)).toEqual({});
      expect(resolveUsableAgentCredentialModes({ openai: fence })).toEqual({});

      const env = { OPENAI_API_KEY: "fallback-api-key" };
      const prepared = createProviderApiKeyResolverFromPreparedCredentials(env, {
        openai: fence,
      })("openai");
      const direct = createProviderAuthResolver(env, store)("openai", {
        oauthMarker: "oauth-marker",
      });
      expect(JSON.stringify({ prepared, direct })).not.toContain("openclaw-oauth-refresh-fence");
      expect(prepared?.mode).toBe("api_key");
      expect(direct.mode).toBe("api_key");
      expect(direct.profileId).toBeUndefined();
    },
  );
});
