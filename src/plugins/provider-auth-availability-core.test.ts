import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { createProviderAuthAvailability } from "./provider-auth-availability-core.js";

const { resolveApiKeyForProfile } = vi.hoisted(() => ({ resolveApiKeyForProfile: vi.fn() }));
vi.mock("../agents/auth-profiles/oauth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/oauth.js")>()),
  resolveApiKeyForProfile,
}));
const keyCredential = (key: string) => ({ type: "api_key" as const, provider: "openai", key });
const authProfiles = (profiles: AuthProfileStore["profiles"]) => ({ version: 1, profiles });

describe("capability-aware provider auth", () => {
  const oauth = {
    type: "oauth" as const,
    provider: "openai",
    access: "synthetic-access",
    refresh: "synthetic-refresh",
    expires: Date.now() + 60_000,
  };
  const store = authProfiles({
    "openai:siwc": { ...oauth, authFlow: "chatgpt-token-sharing" },
    "openai:codex": oauth,
    "openai:key": keyCredential("synthetic-key"),
    "openai:bound": keyCredential("synthetic-bound-key"),
    "other:key": { ...keyCredential("synthetic-other-key"), provider: "other" },
    "openai:token": { type: "token" as const, provider: "openai", token: "synthetic-token" },
  });
  const cfg = { auth: { order: { openai: ["openai:siwc", "openai:codex", "openai:key"] } } };
  const authStore = {
    ensureAuthProfileStore: vi.fn(() => store),
    ensureAuthProfileStoreAsync: vi.fn(async () => store),
    loadAuthProfileStoreWithoutExternalProfilesAsync: vi.fn(async () => store),
    loadAuthProfileStoreForRuntimeAsync: vi.fn(async () => store),
    findPersistedAuthProfileCredential: vi.fn(({ profileId }) => store.profiles[profileId]),
    findPersistedAuthProfileCredentialAsync: vi.fn(
      async ({ profileId }) => store.profiles[profileId],
    ),
    loadAuthProfileStoreForSecretsRuntime: vi.fn(() => store),
    loadAuthProfileStoreWithoutExternalProfiles: vi.fn(() => store),
  };
  const auth = createProviderAuthAvailability(authStore);
  const { isProviderApiKeyConfiguredAsync: isConfigured } = auth;
  const media = { provider: "openai", capability: "image-generation", cfg };
  const local = { provider: "openai", agentDir: "/synthetic/agent" };
  const configured = (apiKey: string) => ({
    ...local,
    cfg: {
      models: { providers: { openai: { baseUrl: "https://example.test/v1", apiKey, models: [] } } },
    },
  });

  beforeEach(() => {
    authStore.ensureAuthProfileStore.mockClear();
    authStore.ensureAuthProfileStoreAsync.mockClear();
    resolveApiKeyForProfile.mockReset();
    resolveApiKeyForProfile.mockImplementation(async ({ profileId }) => ({
      apiKey: profileId,
      profileId,
      credential: store.profiles[profileId],
    }));
  });

  afterEach(() => vi.unstubAllEnvs());

  it("skips unsupported profiles before refreshing and selects supported media auth", async () => {
    await expect(auth.resolveProviderAuthProfileApiKey(media)).resolves.toBe("openai:codex");
    expect(resolveApiKeyForProfile.mock.calls.map(([params]) => params.profileId)).toEqual([
      "openai:codex",
    ]);
  });

  it.each([
    ["oauth", "openai:bound", "openai:codex"],
    ["oauth", "synthetic-config-key", "openai:codex"],
    ["token", "openai:bound", "openai:token"],
    ["token", "synthetic-config-key", "openai:token"],
    [undefined, "openai:bound", "openai:codex"],
    [undefined, "synthetic-config-key", "openai:codex"],
  ] as const)(
    "preserves %s profile lookup with model key %s",
    async (profileType, apiKey, expectedProfile) => {
      const selected = configured(apiKey);
      await expect(
        auth.resolveProviderAuthProfileApiKey({
          ...selected,
          cfg: {
            auth: { order: { openai: ["openai:codex", "openai:token", "openai:key"] } },
            models: {
              providers: {
                openai: { ...selected.cfg.models.providers.openai, auth: "api-key" },
              },
            },
          },
          profileTypes: profileType ? [profileType] : undefined,
          capability: profileType ? "realtime-voice" : undefined,
        }),
      ).resolves.toBe(expectedProfile);
      expect(resolveApiKeyForProfile.mock.calls.map(([params]) => params.profileId)).toEqual([
        expectedProfile,
      ]);
    },
  );

  it("resolves a compatible binding before auth order without resolving OAuth profiles", async () => {
    const selected = configured("openai:bound");
    await expect(
      auth.resolveProviderAuthProfileApiKey({
        ...selected,
        cfg: { ...selected.cfg, auth: cfg.auth },
        profileTypes: ["api_key"],
      }),
    ).resolves.toBe("openai:bound");
    expect(resolveApiKeyForProfile.mock.calls.map(([params]) => params.profileId)).toEqual([
      "openai:bound",
    ]);
  });

  it.each([undefined, "api-key"] as const)(
    "preserves configured key precedence with auth mode %s without resolving OAuth",
    async (authMode) => {
      const selected = configured("synthetic-config-key");
      await expect(
        auth.resolveProviderAuthProfileApiKey({
          ...selected,
          cfg: {
            ...selected.cfg,
            auth: cfg.auth,
            models: {
              providers: {
                openai: {
                  ...selected.cfg.models.providers.openai,
                  ...(authMode ? { auth: authMode } : {}),
                },
              },
            },
          },
          profileTypes: ["api_key"],
        }),
      ).resolves.toBe(authMode ? "synthetic-config-key" : "openai:key");
      expect(resolveApiKeyForProfile.mock.calls.map(([params]) => params.profileId)).toEqual(
        authMode ? [] : ["openai:key"],
      );
    },
  );

  it.each(["openai:codex", "other:key"])(
    "rejects incompatible binding %s without using ordinary auth order",
    async (profileId) => {
      await expect(
        auth.resolveProviderAuthProfileApiKey({
          ...configured(profileId),
          profileTypes: ["api_key"],
        }),
      ).rejects.toThrow("Per-entry apiKey");
      expect(resolveApiKeyForProfile).not.toHaveBeenCalled();
    },
  );

  it("does not resolve a token binding during an API-key-only lookup", async () => {
    await expect(
      auth.resolveProviderAuthProfileApiKey({
        ...configured("openai:token"),
        profileTypes: ["api_key"],
      }),
    ).resolves.toBeUndefined();
    expect(resolveApiKeyForProfile).not.toHaveBeenCalled();
  });

  it("rechecks the resolved credential before using an eligible profile's bearer", async () => {
    resolveApiKeyForProfile.mockResolvedValueOnce({
      apiKey: "synthetic-siwc-access",
      profileId: "openai:siwc",
      credential: store.profiles["openai:siwc"],
    });
    await expect(auth.resolveProviderAuthProfileApiKey(media)).resolves.toBe("openai:key");
  });

  it.each([
    [["synthetic-key"], true],
    [["runtime-overlay", "openai:key"], false],
  ] as const)("checks the persisted selected key against %j", async (accepted, expected) => {
    await expect(
      isConfigured({
        ...configured("openai:key"),
        store: authProfiles({ "openai:key": keyCredential("runtime-overlay") }),
        acceptsApiKey: (key) => accepted.some((value) => value === key),
      }),
    ).resolves.toBe(expected);
  });

  it("answers config-only availability without opening an auth store", async () => {
    expect(await isConfigured(configured("config-only-key"))).toBe(true);
    expect(authStore.ensureAuthProfileStore).not.toHaveBeenCalled();
    expect(authStore.ensureAuthProfileStoreAsync).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps persisted profile fallback and ordering (async: %s)",
    async (useAsync) => {
      const empty = authProfiles({});
      const params = {
        ...local,
        cfg: { auth: { order: { openai: ["openai:key", "openai:codex"] } } },
      };
      const fallbackAuth = createProviderAuthAvailability({
        ...authStore,
        loadAuthProfileStoreForSecretsRuntime: () => empty,
        loadAuthProfileStoreForRuntimeAsync: async () => empty,
      });
      const result = useAsync
        ? await fallbackAuth.listUsableProviderAuthProfileIdsAsync(params)
        : fallbackAuth.listUsableProviderAuthProfileIds(params);
      expect(result).toEqual({
        agentDir: local.agentDir,
        profileIds: ["openai:key", "openai:codex"],
      });
    },
  );

  it("rejects a selected local profile even when the environment key is acceptable", async () => {
    vi.stubEnv("OPENAI_API_KEY", "acceptable-env-key");
    await expect(
      isConfigured({
        ...local,
        cfg: { auth: { order: { openai: ["openai:key"] } } },
        acceptsApiKey: (key) => key === "acceptable-env-key",
      }),
    ).resolves.toBe(false);
  });
  it("does not report image readiness for credentials excluded by the selected auth order", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const params = {
      ...local,
      capability: "image-generation",
      cfg: { auth: { order: { openai: ["openai:siwc"] } } },
    };
    await expect(auth.resolveProviderAuthProfileApiKey(params)).resolves.toBeUndefined();
    expect(resolveApiKeyForProfile).not.toHaveBeenCalled();
    await expect(isConfigured(params)).resolves.toBe(false);
  });
});
