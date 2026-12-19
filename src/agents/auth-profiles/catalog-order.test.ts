import { describe, expect, it, vi } from "vitest";
import type { ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { modelDefinition } from "../model-auth.fixtures.test-support.js";
import {
  createProviderApiKeyResolver,
  createProviderApiKeyResolverFromPreparedCredentials,
  createProviderAuthResolver,
} from "../models-config.providers.secrets.js";
import {
  createApiKeyCredential,
  createUnresolvedOAuthCredential,
  createAuthProfileStoreFixture,
  createOAuthRefreshCredential,
} from "./credential-fixtures.test-support.js";
import type { AuthProfileStore } from "./types.js";

vi.mock("../provider-auth-aliases.js", () => ({
  resolveProviderAuthAliasMap: () => ({ "proof-alias": "openai" }),
  resolveProviderIdForAuth: (provider: string) => {
    const normalized = provider.trim().toLowerCase();
    return normalized === "proof-alias" ? "openai" : normalized;
  },
}));
vi.mock("../model-auth-env-vars.js", () => ({
  listKnownProviderEnvApiKeyNames: () => [],
  resolveProviderEnvAuthLookupMaps: () => ({
    aliasMap: { "proof-alias": "openai" },
    envCandidateMap: { openai: ["OPENAI_API_KEY"] },
    authEvidenceMap: {},
  }),
}));
vi.mock("../../plugins/provider-runtime.js", () => ({
  resolveProviderSyntheticAuthWithPlugin: () => undefined,
}));

const resolvers = [createProviderAuthResolver, createProviderApiKeyResolver];
const first = "openai:profile-a";
const second = "openai:profile-b";
const authOrder = (provider: string, ids: string[]): OpenClawConfig => ({
  auth: { order: { [provider]: ids } },
});
const catalogConfig = (
  auth: "oauth" | "token",
  apiKey: ModelProviderConfig["apiKey"],
): OpenClawConfig => ({
  models: {
    providers: { openai: { auth, apiKey, baseUrl: "https://api.openai.com/v1", models: [] } },
  },
});

describe("provider catalog auth order", () => {
  it.each([
    { name: "configured", order: [second, first], expected: second },
    { name: "stored", order: [second, first], stored: [first, second], expected: first },
    {
      name: "model cooldown",
      order: [first, second],
      cooldown: true,
      model: "gpt-5.5",
      expected: first,
    },
    { name: "provider cooldown", order: [first, second], cooldown: true, expected: second },
    { name: "alias", provider: "proof-alias", order: [second, first], expected: second },
  ])("uses $name ordering", ({ order, stored, cooldown, model, provider = "openai", expected }) => {
    const store: AuthProfileStore = createAuthProfileStoreFixture({
      [first]: createApiKeyCredential("openai", "key-a"),
      [second]: createApiKeyCredential("openai", "key-b"),
    });
    if (stored) {
      store.order = { openai: stored };
    }
    if (cooldown) {
      store.usageStats = {
        [first]: {
          cooldownUntil: Date.now() + 60_000,
          cooldownReason: "rate_limit",
          ...(model ? { cooldownModel: model } : {}),
        },
      };
    }
    for (const resolve of resolvers) {
      expect(resolve({}, store, authOrder(provider, order))(provider)).toMatchObject({
        apiKey: expected === first ? "key-a" : "key-b",
        profileId: expected,
        mode: "api_key",
      });
    }
  });

  it("keeps the static credential kind separate from the preferred OAuth profile", () => {
    const store = createAuthProfileStoreFixture({
      "minimax-portal:token": {
        type: "token" as const,
        provider: "minimax-portal",
        token: "catalog-token",
      },
      "minimax-portal:oauth": createOAuthRefreshCredential({ provider: "minimax-portal" }),
    });
    expect(createProviderApiKeyResolver({}, store)("minimax-portal")).toMatchObject({
      apiKey: "catalog-token",
      discoveryApiKey: "catalog-token",
      mode: "token",
      profileId: "minimax-portal:token",
    });
    expect(createProviderAuthResolver({}, store)("minimax-portal")).toMatchObject({
      mode: "oauth",
      profileId: "minimax-portal:oauth",
    });
  });

  it.each(["oauth", "token"] as const)(
    "preserves configured %s mode for direct catalog credentials",
    (mode) => {
      const store: AuthProfileStore = { version: 1, profiles: {} };
      const config = catalogConfig(mode, "literal-catalog-token");
      const envConfig = catalogConfig(mode, {
        source: "env",
        provider: "default",
        id: "CATALOG_TOKEN",
      });
      for (const resolve of resolvers) {
        expect(resolve({}, store, config)("openai")).toMatchObject({
          mode,
          discoveryApiKey: "literal-catalog-token",
        });
        expect(
          resolve({ CATALOG_TOKEN: "env-catalog-token" }, store, envConfig)("openai"),
        ).toMatchObject({ mode, discoveryApiKey: "env-catalog-token" });
        expect(
          resolve({ OPENAI_API_KEY: "direct-env-token" }, store, config)("openai"),
        ).toMatchObject({ mode, discoveryApiKey: "direct-env-token" });
      }
    },
  );

  it("keeps unresolved OAuth refs selected for locked catalog resolution", () => {
    const profileId = "openai:oauth-ref";
    const store = createAuthProfileStoreFixture({
      [profileId]: createUnresolvedOAuthCredential(),
    });
    expect(
      createProviderAuthResolver({}, store, authOrder("openai", [profileId]))("openai"),
    ).toMatchObject({ apiKey: undefined, mode: "oauth", profileId, source: "profile" });
  });

  it("supports owner-local exclusion of a failed canonical profile", () => {
    const profileA = "openai:oauth-a";
    const profileB = "openai:api-key-b";
    const resolveAuth = createProviderAuthResolver(
      {},
      createAuthProfileStoreFixture({
        [profileA]: createOAuthRefreshCredential(),
        [profileB]: {
          type: "api_key" as const,
          provider: "openai",
          keyRef: { source: "file" as const, provider: "vault", id: "/openai/profile-b" },
        },
      }),
      authOrder("openai", [profileA, profileB]),
    );
    expect(resolveAuth("openai")).toMatchObject({ mode: "oauth", profileId: profileA });
    expect(resolveAuth("openai", { excludeProfileIds: [profileA] })).toMatchObject({
      mode: "api_key",
      profileId: profileB,
    });
  });
});

const audioEndpoint = "https://transcription.example.test/v1";
function audioConfig(inherited = false): OpenClawConfig {
  return {
    auth: { profiles: { [first]: { provider: "openai", mode: "api_key" } } },
    tools: {
      media: {
        ...(inherited ? { audio: { baseUrl: audioEndpoint } } : {}),
        models: [
          {
            provider: "openai",
            profile: first,
            capabilities: ["audio"],
            ...(!inherited ? { baseUrl: audioEndpoint } : {}),
          },
        ],
      },
    },
  };
}
const audioStore = (): AuthProfileStore =>
  createAuthProfileStoreFixture({
    [first]: createApiKeyCredential("openai", "audio-key"),
    [second]: createApiKeyCredential("openai", "chat-key"),
  });

describe("catalog credentials for audio endpoints", () => {
  it.each([false, true])(
    "skips a saved audio declaration before preferring declared profiles (inherited=%s)",
    (inherited) => {
      const cfg = audioConfig(inherited);
      for (const resolve of resolvers) {
        expect(resolve({}, audioStore(), cfg)("openai")).toMatchObject({
          profileId: second,
          discoveryApiKey: "chat-key",
        });
        expect(
          resolve(
            {},
            createAuthProfileStoreFixture({
              [first]: createApiKeyCredential("openai", "audio-key"),
            }),
            cfg,
          )("openai").apiKey,
        ).toBeUndefined();
      }
      expect(
        createProviderApiKeyResolverFromPreparedCredentials(
          {},
          { openai: { type: "api_key", key: "audio-key" } },
          cfg,
          undefined,
          new Map([["openai", first]]),
        )("openai").apiKey,
      ).toBeUndefined();
    },
  );

  it("uses the catalog destination for an API-only completion overlay", () => {
    const cfg = audioConfig();
    cfg.models = {
      providers: { openai: { api: "openai-chatgpt-responses", baseUrl: "", models: [] } },
    };
    for (const resolve of resolvers) {
      const store = audioStore();
      expect(resolve({}, store, cfg)("openai").profileId).toBe(second);
      delete store.profiles[second];
      expect(resolve({}, store, cfg)("openai").apiKey).toBeUndefined();
      expect(resolve({ OPENAI_BASE_URL: audioEndpoint }, store, cfg)("openai").profileId).toBe(
        first,
      );
      const configured = structuredClone(cfg);
      configured.models!.providers!.openai!.baseUrl =
        "https://transcription.example.test/another/v1";
      expect(
        resolve({ OPENAI_BASE_URL: audioEndpoint }, store, configured)("openai").apiKey,
      ).toBeUndefined();
    }
  });

  it.each([{ order: [] }, { order: [first] }])(
    "does not widen an explicit order after filtering ($order)",
    ({ order }) => {
      const cfg = audioConfig();
      const store = audioStore();
      store.order = { openai: order };
      for (const resolve of resolvers) {
        expect(resolve({}, store, cfg)("openai").apiKey).toBeUndefined();
      }
    },
  );

  it("uses the catalog destination, not a model override, and preserves shared and direct auth", () => {
    const cfg = audioConfig();
    cfg.models = {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          models: [
            modelDefinition("private-chat", { baseUrl: audioEndpoint, api: "openai-completions" }),
          ],
        },
      },
    };
    for (const resolve of resolvers) {
      expect(resolve({}, audioStore(), cfg)("openai").profileId).toBe(second);
      const shared = structuredClone(cfg);
      shared.tools!.media!.models![0]!.baseUrl = "https://api.openai.com";
      expect(
        resolve(
          {},
          createAuthProfileStoreFixture({ [first]: createApiKeyCredential("openai", "audio-key") }),
          shared,
        )("openai"),
      ).toMatchObject({ profileId: first, discoveryApiKey: "audio-key" });
      shared.models!.providers!.openai!.baseUrl = audioEndpoint;
      delete shared.tools!.media!.models![0]!.baseUrl;
      expect(resolve({}, audioStore(), shared)("openai").profileId).toBe(first);
      shared.models!.providers!.openai!.baseUrl = "https://api.openai.com/v1";
      shared.tools!.media!.models![0]!.baseUrl = audioEndpoint;
      shared.models!.providers!.openai!.apiKey = first;
      expect(resolve({}, audioStore(), shared)("openai").profileId).toBe(first);
      shared.models!.providers!.openai!.apiKey = "direct-key";
      expect(resolve({}, audioStore(), shared)("openai").discoveryApiKey).toBe(
        resolve === createProviderApiKeyResolver ? "direct-key" : "chat-key",
      );
      expect(
        resolve({ OPENAI_API_KEY: "env-key" }, { version: 1, profiles: {} }, cfg)("openai")
          .discoveryApiKey,
      ).toBe("env-key");
    }
  });

  it("honors only an agent's pin on the catalog route", () => {
    const cfg = audioConfig();
    cfg.agents = {
      entries: {
        main: { model: `openai/gpt-5.5@${first}` },
        other: {},
      },
    };
    for (const resolve of resolvers) {
      expect(
        resolve({}, audioStore(), cfg, undefined, undefined, {}, "main")("openai").profileId,
      ).toBe(first);
      expect(
        resolve({}, audioStore(), cfg, undefined, undefined, {}, "other")("openai").profileId,
      ).toBe(second);
    }
    cfg.models = {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          models: [
            modelDefinition("gpt-5.5", { baseUrl: audioEndpoint, api: "openai-completions" }),
          ],
        },
      },
    };
    for (const resolve of resolvers) {
      expect(
        resolve({}, audioStore(), cfg, undefined, undefined, {}, "main")("openai").profileId,
      ).toBe(second);
    }
  });
});
