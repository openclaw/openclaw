import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { createProviderAuthAvailability } from "./provider-auth-availability-core.js";

const { resolveApiKeyForProfile } = vi.hoisted(() => ({ resolveApiKeyForProfile: vi.fn() }));
vi.mock("../agents/auth-profiles/oauth.js", () => ({ resolveApiKeyForProfile }));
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

  it("reuses an empty API-key lookup only within its read scope", async () => {
    const load = vi.fn(async () => authProfiles({}));
    const scoped = createProviderAuthAvailability({
      ...authStore,
      loadAuthProfileStoreForRuntimeAsync: load,
      loadAuthProfileStoreWithoutExternalProfilesAsync: load,
    });
    const lookup = { ...local, profileTypes: ["api_key" as const] };
    await scoped.withProviderAuthProfileReadScope(async () => {
      expect(await scoped.isProviderAuthProfileConfiguredAsync(lookup)).toBe(false);
      expect(await scoped.resolveProviderAuthProfileApiKey(lookup)).toBeUndefined();
      expect(load).toHaveBeenCalledTimes(2);
      await scoped.withProviderAuthProfileReadScope(() =>
        scoped.resolveProviderAuthProfileApiKey(lookup),
      );
      expect(load).toHaveBeenCalledTimes(4);
      await scoped.resolveProviderAuthProfileApiKey({ ...lookup, agentDir: "/synthetic/other" });
      expect(load).toHaveBeenCalledTimes(6);
    });
    await scoped.resolveProviderAuthProfileApiKey(lookup);
    expect(load).toHaveBeenCalledTimes(8);
  });

  it("does not reuse a failed availability read as a missing key", async () => {
    const load = vi.fn(async () => store).mockRejectedValueOnce(new Error("read unavailable"));
    const scoped = createProviderAuthAvailability({
      ...authStore,
      loadAuthProfileStoreForRuntimeAsync: load,
    });
    const lookup = { ...local, profileTypes: ["api_key" as const] };
    await scoped.withProviderAuthProfileReadScope(async () => {
      expect(await scoped.isProviderAuthProfileConfiguredAsync(lookup)).toBe(false);
      expect(await scoped.resolveProviderAuthProfileApiKey(lookup)).toBe("openai:key");
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("skips unsupported profiles before refreshing and selects supported media auth", async () => {
    await expect(auth.resolveProviderAuthProfileApiKey(media)).resolves.toBe("openai:codex");
    expect(resolveApiKeyForProfile.mock.calls.map(([params]) => params.profileId)).toEqual([
      "openai:codex",
    ]);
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
