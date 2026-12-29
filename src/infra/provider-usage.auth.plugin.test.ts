import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { fingerprintAuthProfileCredential } from "../agents/execution-auth-binding.js";
import { SecretSurfaceUnavailableError } from "../secrets/runtime-degraded-state.js";
import { resolveProviderAuths } from "./provider-usage.auth.js";

const {
  resolvePlugin,
  hasSource,
  emptyStore: createEmptyStore,
  loadStore,
  loadLocalStore,
  order,
  resolveKey,
} = vi.hoisted(() => {
  const emptyStore = (): AuthProfileStore => ({ version: 1, profiles: {} });
  return {
    resolvePlugin:
      vi.fn<typeof import("../plugins/provider-runtime.js").resolveProviderUsageAuthWithPlugin>(),
    hasSource: vi.fn(() => false),
    emptyStore,
    loadStore: vi.fn(emptyStore),
    loadLocalStore: vi.fn(emptyStore),
    order: vi.fn((_params: { provider: string }): string[] => []),
    resolveKey: vi.fn(
      async (_params: {
        profileId: string;
      }): Promise<{ apiKey: string; provider: string; profileId?: string } | null> => null,
    ),
  };
});

// mock-isolation: Plugin auth precedence uses seeded stores and source flags without host credential discovery.
vi.mock("../agents/auth-profiles.js", () => ({
  dedupeProfileIds: (ids: string[]) => [...new Set(ids)],
  ensureAuthProfileStore: () => loadStore(),
  ensureAuthProfileStoreAsync: () => loadStore(),
  ensureAuthProfileStoreWithoutExternalProfilesAsync: () => loadLocalStore(),
  hasAnyAuthProfileStoreSourceAsync: () => hasSource(),
  listProfilesForProvider: () => [],
  resolveApiKeyForProfile: (params: { profileId: string }) => resolveKey(params),
  resolveAuthProfileOrder: (params: { provider: string }) => order(params),
}));
vi.mock("../plugins/provider-runtime.js", async () => ({
  ...(await vi.importActual<typeof import("../plugins/provider-runtime.js")>(
    "../plugins/provider-runtime.js",
  )),
  resolveProviderUsageAuthWithPlugin: resolvePlugin,
}));
vi.mock("../plugins/manifest-contract-eligibility.js", async () => ({
  ...(await vi.importActual<typeof import("../plugins/manifest-contract-eligibility.js")>(
    "../plugins/manifest-contract-eligibility.js",
  )),
  loadManifestMetadataSnapshot: () => ({
    plugins: [
      {
        id: "anthropic",
        origin: "bundled",
        providers: ["anthropic"],
        cliBackends: ["claude-cli"],
      },
      {
        id: "minimax",
        origin: "bundled",
        providers: ["minimax", "minimax-portal"],
      },
      {
        id: "openai",
        origin: "bundled",
        providers: ["openai"],
        providerUsageAuthEnvVars: {
          openai: ["OPENAI_ADMIN_KEY"],
        },
      },
    ],
  }),
}));

vi.mock("../secrets/provider-env-vars.js", () => ({
  listKnownProviderAuthEnvVarNamesCore: () => [
    "ANTHROPIC_API_KEY",
    "MINIMAX_CODE_PLAN_KEY",
    "OPENAI_API_KEY",
  ],
  resolveProviderAuthEnvVarCandidatesCore: () => ({
    anthropic: ["ANTHROPIC_API_KEY"],
    minimax: ["MINIMAX_CODE_PLAN_KEY"],
    openai: ["OPENAI_API_KEY"],
    zai: ["ZAI_API_KEY"],
  }),
  resolveProviderAuthLookupMaps: () => ({
    aliasMap: {},
    envCandidateMap: {
      anthropic: ["ANTHROPIC_API_KEY"],
      minimax: ["MINIMAX_CODE_PLAN_KEY"],
      openai: ["OPENAI_API_KEY"],
      zai: ["ZAI_API_KEY"],
    },
    authEvidenceMap: {},
  }),
}));

const resolve = (providers: string[], env: NodeJS.ProcessEnv = {}) =>
  resolveProviderAuths({ providers, env, config: {}, agentDir: "/tmp/openclaw-agent" });
function seed(profiles: AuthProfileStore["profiles"], orders: Record<string, string[]>) {
  const store = { version: 1, profiles };
  hasSource.mockReturnValue(true);
  loadStore.mockReturnValue(store);
  loadLocalStore.mockReturnValue(store);
  order.mockImplementation(({ provider }) => orders[provider] ?? []);
  return store;
}

describe("provider usage auth boundary", () => {
  beforeEach(() => {
    hasSource.mockReset().mockReturnValue(false);
    loadStore.mockReset().mockImplementation(createEmptyStore);
    loadLocalStore.mockReset().mockImplementation(createEmptyStore);
    order.mockReset().mockReturnValue([]);
    resolveKey.mockReset().mockResolvedValue(null);
    resolvePlugin.mockReset().mockResolvedValue(undefined);
  });

  it("normalizes direct plugin candidates ahead of provider environment credentials", async () => {
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      const token = (
        await context.resolveApiKeyCandidatesFromConfigAndStore?.({
          envDirect: [undefined, "first-\r\nkey", "second-key"],
        })
      )?.[0];
      return token ? { token } : undefined;
    });
    expect(await resolve(["zai"], { ZAI_API_KEY: "fallback-key" })).toEqual([
      { provider: "zai", token: "first-key" },
    ]);
  });

  it.each(["requested", "generic fallback", "different", "missing"] as const)(
    "only binds an API key returned for the exact requested usage profile (%s)",
    async (selection) => {
      const store = seed(
        {
          active: { type: "api_key", provider: "zai", key: "active-key" },
          saved: { type: "api_key", provider: "zai", key: "saved-key" },
        },
        { zai: ["active"] },
      );
      const matched = selection === "requested" || selection === "generic fallback";
      resolveKey.mockResolvedValue(
        selection === "missing"
          ? null
          : {
              apiKey: "saved-key",
              provider: "zai",
              profileId: matched ? "saved" : "active",
            },
      );
      resolvePlugin.mockImplementationOnce(async ({ context }) => {
        if (selection === "generic fallback") {
          return undefined;
        }
        const candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.({
          envDirect: ["host-key"],
        });
        expect(candidates).toEqual(selection === "requested" ? ["saved-key"] : []);
        return candidates?.[0] ? { token: candidates[0] } : { handled: true };
      });
      const auth = await resolveProviderAuths({
        providers: ["zai"],
        requiredAuthProfileId: "saved",
        config: {},
        env: { ZAI_API_KEY: "host-key" },
        store,
      });
      expect(auth).toEqual(
        matched ? [{ provider: "zai", token: "saved-key", authProfileId: "saved" }] : [],
      );
      expect(resolveKey).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ profileId: "saved", allowProfileFallback: false }),
      );
    },
  );

  it("never resolves a binding owned by another provider", async () => {
    // A binding for openai must not send its secret to deepseek's usage endpoint.
    seed({ "openai:manual": { type: "api_key", provider: "openai", key: "openai-secret" } }, {});
    resolveKey.mockResolvedValue({ apiKey: "openai-secret", provider: "openai" });
    let candidates: string[] | undefined;
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.({});
      return candidates?.[0] ? { token: candidates[0] } : undefined;
    });

    const auths = await resolveProviderAuths({
      providers: ["deepseek"],
      env: {},
      config: {
        models: {
          providers: {
            deepseek: { baseUrl: "https://api.deepseek.com", apiKey: "openai:manual", models: [] },
          },
        },
      },
      agentDir: "/tmp/openclaw-agent",
    });

    expect(candidates ?? []).not.toContain("openai-secret");
    expect(candidates?.[0]).not.toBe("openai:manual");
    expect(auths).toEqual([]);
  });

  it("keeps an environment candidate ahead of a config profile binding", async () => {
    // Env credentials are selected ahead of config; a config binding must not replace them.
    seed(
      { "minimax:manual": { type: "api_key", provider: "minimax", key: "saved-minimax-secret" } },
      { minimax: ["minimax:manual"] },
    );
    resolveKey.mockResolvedValue({ apiKey: "saved-minimax-secret", provider: "minimax" });
    let candidates: string[] | undefined;
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.({});
      return candidates?.[0] ? { token: candidates[0] } : undefined;
    });

    const auths = await resolveProviderAuths({
      providers: ["minimax"],
      env: { MINIMAX_CODE_PLAN_KEY: "working-env-key" },
      config: {
        models: {
          providers: {
            minimax: {
              baseUrl: "https://api.minimaxi.com",
              apiKey: "minimax:manual",
              models: [],
            },
          },
        },
      },
      agentDir: "/tmp/openclaw-agent",
    });

    expect(candidates?.[0]).toBe("working-env-key");
    expect(auths).toEqual([{ provider: "minimax", token: "working-env-key" }]);
  });

  it("does not release another provider's secret to a fixed usage endpoint", async () => {
    // Inference entries may share a proxy baseUrl; the usage endpoint is fixed per provider,
    // so that exception must not authorize sending openai's secret to minimax's usage fetch.
    seed({ "openai:manual": { type: "api_key", provider: "openai", key: "openai-secret" } }, {});
    resolveKey.mockResolvedValue({ apiKey: "openai-secret", provider: "openai" });
    let candidates: string[] | undefined;
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.({});
      return candidates?.[0] ? { token: candidates[0] } : undefined;
    });

    const auths = await resolveProviderAuths({
      providers: ["minimax"],
      env: {},
      config: {
        models: {
          providers: {
            minimax: {
              baseUrl: "https://proxy.example/v1",
              apiKey: "openai:manual",
              models: [],
            },
            openai: { baseUrl: "https://proxy.example/v1", models: [] },
          },
        },
      },
      agentDir: "/tmp/openclaw-agent",
    });

    expect(candidates ?? []).not.toContain("openai-secret");
    expect(candidates?.[0]).not.toBe("openai:manual");
    expect(auths).toEqual([]);
  });

  it("does not return an ineligible legacy binding's raw token", async () => {
    // Profile order excludes the expired token; the legacy synchronous path must agree.
    seed(
      {
        "deepseek:expired": {
          type: "token",
          provider: "deepseek",
          token: "expired-token",
          expires: 1,
        },
      },
      { deepseek: [] },
    );
    let legacy: string | undefined;
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      legacy = context.resolveApiKeyFromConfigAndStore?.({});
      return undefined;
    });

    await resolveProviderAuths({
      providers: ["deepseek"],
      env: {},
      config: {
        models: {
          providers: {
            deepseek: {
              baseUrl: "https://api.deepseek.com",
              apiKey: "deepseek:expired",
              models: [],
            },
          },
        },
      },
      agentDir: "/tmp/openclaw-agent",
    });

    expect(legacy).not.toBe("expired-token");
    expect(legacy).not.toBe("deepseek:expired");
  });

  it("resolves a saved profile binding written into provider config", async () => {
    // The Models save flow writes the profile id, not the secret, into provider config.
    const profileId = "deepseek:manual";
    seed(
      { [profileId]: { type: "api_key", provider: "deepseek", key: "saved-deepseek-secret" } },
      { deepseek: [] },
    );
    resolveKey.mockResolvedValue({
      apiKey: "saved-deepseek-secret",
      provider: "deepseek",
      profileId,
    });
    let firstCandidate: string | undefined;
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      firstCandidate = (await context.resolveApiKeyCandidatesFromConfigAndStore?.({}))?.[0];
      return firstCandidate ? { token: firstCandidate } : undefined;
    });

    const auths = await resolveProviderAuths({
      providers: ["deepseek"],
      env: {},
      config: {
        models: {
          providers: {
            deepseek: { baseUrl: "https://api.deepseek.com", apiKey: profileId, models: [] },
          },
        },
      },
      agentDir: "/tmp/openclaw-agent",
    });

    expect(firstCandidate).toBe("saved-deepseek-secret");
    expect(auths).toEqual([
      { provider: "deepseek", token: "saved-deepseek-secret", authProfileId: profileId },
    ]);
  });

  it.each(["outside rotation", "cooling down", "recovering first", "unavailable"])(
    "selects usage candidates when the saved account is %s",
    async (condition) => {
      const bound = "deepseek:manual";
      const active = "deepseek:active";
      const cooling = condition === "cooling down";
      const unavailable = condition === "unavailable";
      const store: AuthProfileStore = seed(
        {
          [bound]: {
            type: "api_key",
            provider: "deepseek",
            ...(unavailable
              ? { keyRef: { source: "env", provider: "default", id: "DEEPSEEK_TEST_KEY" } }
              : { key: "bound-key" }),
          },
          [active]: { type: "api_key", provider: "deepseek", key: "active-key" },
        },
        { deepseek: cooling ? [active, bound] : [active] },
      );
      if (condition === "recovering first") {
        const now = Date.now();
        store.usageStats = {
          [bound]: { cooldownUntil: now + 30_000 },
          [active]: { cooldownUntil: now + 60_000 },
        };
      } else if (cooling) {
        store.usageStats = { [bound]: { cooldownUntil: Date.now() + 60_000 } };
      }
      resolveKey.mockImplementation(async ({ profileId }) => {
        if (profileId === bound && unavailable) {
          throw new SecretSurfaceUnavailableError({
            ownerKind: "account",
            ownerId: bound,
            state: "unavailable",
            paths: [],
            refKeys: [],
            reason: "secret resolution failed",
          });
        }
        return { apiKey: profileId === bound ? "bound-key" : "active-key", provider: "deepseek" };
      });
      let candidates: string[] | undefined;
      let legacy: string | undefined;
      resolvePlugin.mockImplementationOnce(async ({ context }) => {
        candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.({});
        legacy = context.resolveApiKeyFromConfigAndStore({});
        return candidates?.[0] ? { token: candidates[0] } : undefined;
      });
      const result = await resolveProviderAuths({
        providers: ["deepseek"],
        env: {},
        config: {
          models: {
            providers: {
              deepseek: { baseUrl: "https://api.deepseek.com", apiKey: bound, models: [] },
            },
          },
        },
        store,
      });
      const ordered = cooling ? ["active-key", "bound-key"] : ["bound-key", "active-key"];
      expect(candidates).toEqual(unavailable ? ["active-key"] : ordered);
      expect(legacy).toBe(candidates?.[0]);
      expect(result).toEqual([{ provider: "deepseek", token: legacy }]);
      expect(resolveKey.mock.calls.map(([call]) => call.profileId)).toEqual(
        cooling ? [active, bound] : [bound, active],
      );
    },
  );
  it.each([
    "cooling",
    "two bindings",
    "literal fallback",
    "selected binding",
    "env first",
    "rotation fallback",
    "literal first",
  ] as const)("keeps saved accounts in separate provider rotations (%s)", async (mode) => {
    const fallback = mode === "rotation fallback";
    const backup = "billing:default";
    const cooling = mode === "cooling";
    const directFirst = mode === "literal first";
    const literal = mode !== "two bindings" && !cooling && !directFirst;
    const selected = mode === "selected binding" || mode === "env first";
    const first = "minimax:api";
    const bound = "minimax-portal:manual";
    const active = "minimax-portal:active";
    const store: AuthProfileStore = seed(
      {
        [backup]: { type: "api_key", provider: "billing", key: "rotation-key" },
        [first]: {
          type: "api_key",
          provider: "minimax",
          ...(!cooling && !selected && !directFirst
            ? { keyRef: { source: "env", provider: "default", id: "MINIMAX_TEST_KEY" } }
            : { key: "first-key" }),
        },
        [bound]: { type: "api_key", provider: "minimax-portal", key: "bound-key" },
        [active]: { type: "api_key", provider: "minimax-portal", key: "active-key" },
      },
      { billing: [backup], minimax: [first], "minimax-portal": [active] },
    );
    if (cooling) {
      const now = Date.now();
      store.usageStats = {
        [first]: { cooldownUntil: now + 60_000 },
        [bound]: { cooldownUntil: now + 30_000 },
      };
    }
    resolveKey.mockImplementation(async ({ profileId }) => {
      const credential = store.profiles[profileId];
      return credential?.type === "api_key" && credential.key
        ? { apiKey: credential.key, provider: credential.provider }
        : null;
    });
    let candidates: string[] | undefined;
    let legacy: string | undefined;
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      const options = {
        providerIds: fallback
          ? ["billing", "minimax", "minimax-portal"]
          : ["minimax", "minimax-portal"],
        envDirect: mode === "env first" ? ["explicit-key"] : [],
      };
      candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.(options);
      legacy = context.resolveApiKeyFromConfigAndStore(options);
      return { handled: true };
    });
    await resolveProviderAuths({
      providers: ["minimax"],
      env: {},
      config: {
        models: {
          providers: {
            ...(!cooling
              ? {
                  minimax: {
                    baseUrl: "https://api.minimaxi.com",
                    apiKey: directFirst ? "direct-key" : first,
                    models: [],
                  },
                }
              : {}),
            "minimax-portal": {
              baseUrl: "https://api.minimaxi.com",
              apiKey: literal ? "portal-key" : bound,
              models: [],
            },
          },
        },
      },
      store,
    });
    const expected = {
      "literal first": ["direct-key", "bound-key", "first-key", "active-key"],
      "rotation fallback": ["portal-key", "rotation-key", "active-key"],
      "env first": ["explicit-key", "first-key", "active-key"],
      "selected binding": ["first-key", "portal-key", "active-key"],
      "literal fallback": ["portal-key", "active-key"],
      "two bindings": ["bound-key", "active-key"],
      cooling: ["first-key", "active-key", "bound-key"],
    };
    expect(candidates).toEqual(expected[mode]);
    expect(legacy).toBe(candidates?.[0]);
    expect(resolveKey.mock.calls.map(([call]) => call.profileId)).toEqual(
      directFirst
        ? [bound, first, active]
        : fallback
          ? [first, backup, active]
          : literal
            ? [first, active]
            : cooling
              ? [first, active, bound]
              : [first, bound, active],
    );
  });

  it("keeps a literal config api key as the first usage candidate", async () => {
    seed({}, { deepseek: [] });
    let firstCandidate: string | undefined;
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      firstCandidate = (await context.resolveApiKeyCandidatesFromConfigAndStore?.({}))?.[0];
      return firstCandidate ? { token: firstCandidate } : undefined;
    });

    const auths = await resolveProviderAuths({
      providers: ["deepseek"],
      env: {},
      config: {
        models: {
          providers: {
            deepseek: {
              baseUrl: "https://api.deepseek.com",
              apiKey: "sk-literal-usage-key",
              models: [],
            },
          },
        },
      },
      agentDir: "/tmp/openclaw-agent",
    });

    expect(firstCandidate).toBe("sk-literal-usage-key");
    expect(auths).toEqual([{ provider: "deepseek", token: "sk-literal-usage-key" }]);
  });

  it.each([undefined, "deepseek:active"])(
    "resolves the bound profile once and honors a requested account (%s)",
    async (requiredAuthProfileId) => {
      const bound = "deepseek:manual";
      const active = "deepseek:active";
      const store = seed(
        {
          [bound]: { type: "api_key", provider: "deepseek", key: "bound-key" },
          [active]: { type: "api_key", provider: "deepseek", key: "active-key" },
        },
        { deepseek: [active, bound] },
      );
      resolveKey.mockImplementation(async ({ profileId }) => ({
        apiKey: profileId === bound ? "bound-key" : "active-key",
        provider: "deepseek",
        profileId,
      }));
      let candidates: string[] | undefined;
      let legacy: string | undefined;
      resolvePlugin.mockImplementationOnce(async ({ context }) => {
        candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.({});
        legacy = context.resolveApiKeyFromConfigAndStore({});
        return { handled: true };
      });
      await resolveProviderAuths({
        providers: ["deepseek"],
        env: {},
        config: {
          models: {
            providers: {
              deepseek: { baseUrl: "https://api.deepseek.com", apiKey: bound, models: [] },
            },
          },
        },
        requiredAuthProfileId,
        store,
      });
      expect(candidates).toEqual(
        requiredAuthProfileId ? ["active-key"] : ["bound-key", "active-key"],
      );
      expect(legacy).toBe(candidates?.[0]);
      expect(resolveKey.mock.calls.map(([call]) => call.profileId)).toEqual(
        requiredAuthProfileId ? [active] : [bound, active],
      );
    },
  );

  it("keeps the supplied store when direct credentials admit a legacy usage hook", async () => {
    const profileId = "anthropic:scoped";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: { type: "api_key", provider: "anthropic", key: "scoped-key" },
      },
    };
    const getStore = vi.fn(async () => store);
    loadStore.mockReturnValue({
      version: 1,
      profiles: {
        [profileId]: { type: "api_key", provider: "anthropic", key: "ambient-key" },
      },
    });
    order.mockImplementation(({ provider }) => (provider === "anthropic" ? [profileId] : []));
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      const token = context.resolveApiKeyFromConfigAndStore({ providerIds: ["anthropic"] });
      return token ? { token } : undefined;
    });

    await expect(
      resolveProviderAuths({
        providers: ["zai"],
        env: { ZAI_API_KEY: "direct-key" },
        config: {},
        agentDir: "/tmp/openclaw-agent",
        getStore,
      }),
    ).resolves.toEqual([{ provider: "zai", token: "scoped-key" }]);
    expect(getStore).toHaveBeenCalledOnce();
    expect(loadStore).not.toHaveBeenCalled();
    expect(loadLocalStore).not.toHaveBeenCalled();
  });

  it("preserves plugin failures for direct callers", async () => {
    const error = new Error("plugin auth failed");
    resolvePlugin.mockRejectedValueOnce(error);
    await expect(resolve(["anthropic"], { ANTHROPIC_API_KEY: "fixture-key" })).rejects.toBe(error);
  });

  it("resolves SecretRefs before credential classification", async () => {
    const store = seed(
      {
        "anthropic:admin": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { source: "env", provider: "default", id: "ANTHROPIC_ADMIN_KEY" },
        },
      },
      { anthropic: ["anthropic:admin"] },
    );
    resolveKey.mockResolvedValue({ apiKey: "sk-ant-admin-secretref", provider: "anthropic" });
    resolvePlugin.mockImplementationOnce(async ({ context }) => {
      const candidates = await context.resolveApiKeyCandidatesFromConfigAndStore?.({
        providerIds: ["anthropic"],
      });
      expect(candidates).toEqual(["sk-ant-admin-secretref"]);
      return candidates?.[0] ? { token: candidates[0] } : undefined;
    });
    expect(await resolve(["anthropic"])).toEqual([
      { provider: "anthropic", token: "sk-ant-admin-secretref" },
    ]);
    expect(resolveKey).toHaveBeenCalledExactlyOnceWith({
      cfg: {},
      store,
      profileId: "anthropic:admin",
      agentDir: "/tmp/openclaw-agent",
    });
  });

  it("reports only the fingerprint of the OAuth credential used after renewal", async () => {
    const profileId = "anthropic:plan";
    const credential = {
      type: "oauth" as const,
      provider: "anthropic",
      access: "fresh-access",
      refresh: "fresh-refresh",
      expires: 1_900_000_000_000,
    };
    const store = seed(
      {
        [profileId]: {
          ...credential,
          access: "expired-access",
          refresh: "old-refresh",
          expires: 1,
        },
      },
      {},
    );
    const resolved = {
      apiKey: credential.access,
      provider: credential.provider,
      profileId,
      credential,
    };
    resolveKey.mockResolvedValueOnce(resolved);
    resolvePlugin.mockImplementationOnce(
      async ({ context }) => (await context.resolveOAuthToken()) ?? { handled: true },
    );
    const onResolvedOAuthFingerprint = vi.fn();
    const auth = await resolveProviderAuths({
      providers: ["anthropic"],
      config: {},
      env: {},
      store,
      requiredAuthProfileId: profileId,
      onResolvedOAuthFingerprint,
    });
    expect(auth).toEqual([
      { provider: "anthropic", token: credential.access, authProfileId: profileId },
    ]);
    expect(onResolvedOAuthFingerprint).toHaveBeenCalledExactlyOnceWith(
      fingerprintAuthProfileCredential({ profileId, credential }),
    );
  });

  it.each(["anthropic", "openai"])(
    "checks the pinned %s account outside automatic rotation",
    async (provider) => {
      const profileId = "account-b";
      const oauth = { type: "oauth", refresh: "", expires: 1_900_000_000_000 } as const;
      const store = seed(
        {
          "account-a": { ...oauth, provider: "anthropic", access: "fixture-a" },
          [profileId]: { ...oauth, provider, access: "fixture-b" },
        },
        { anthropic: ["account-a"] },
      );
      resolveKey.mockImplementation(async ({ profileId: id }) => {
        const credential = store.profiles[id];
        return credential?.type === "oauth"
          ? { apiKey: credential.access, provider: credential.provider, profileId: id }
          : null;
      });
      resolvePlugin.mockImplementation(
        async ({ context }) => (await context.resolveOAuthToken()) ?? { handled: true },
      );
      const auth = await resolveProviderAuths({
        providers: ["anthropic"],
        config: {},
        env: {},
        store,
        requiredAuthProfileId: profileId,
      });
      if (provider === "anthropic") {
        expect(auth).toEqual([{ provider, token: "fixture-b", authProfileId: profileId }]);
      } else {
        expect(auth).toEqual([]);
        expect(resolveKey).not.toHaveBeenCalled();
      }
    },
  );

  it("excludes native profiles while preserving the selected OAuth flow", async () => {
    seed(
      {
        "anthropic:claude-cli": {
          type: "oauth",
          provider: "anthropic",
          access: "native-access",
          refresh: "native-refresh",
          expires: 1_900_000_000_000,
        },
        "anthropic:managed": {
          type: "oauth",
          provider: "anthropic",
          access: "managed-access",
          refresh: "managed-refresh",
          expires: 1_900_000_000_000,
          authFlow: "external-flow",
        },
      },
      { anthropic: ["anthropic:claude-cli", "anthropic:managed"] },
    );
    resolveKey.mockImplementation(async ({ profileId }) => ({
      apiKey: profileId === "anthropic:managed" ? "managed-access" : "native-access",
      provider: "anthropic",
      profileId: "anthropic:resolved",
    }));
    resolvePlugin.mockImplementationOnce(
      async ({ context }) =>
        (await context.resolveOAuthToken({ excludeProfileIds: ["anthropic:claude-cli"] })) ??
        undefined,
    );
    expect(await resolve(["anthropic"])).toEqual([
      {
        provider: "anthropic",
        token: "managed-access",
        authFlow: "external-flow",
        authProfileId: "anthropic:resolved",
      },
    ]);
    expect(resolveKey).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ profileId: "anthropic:managed" }),
    );
  });

  it("finds credentials through owned aliases without importing unrelated providers", async () => {
    seed(
      {
        "minimax-portal:default": {
          type: "oauth",
          provider: "minimax-portal",
          access: "portal-token",
          refresh: "refresh",
          expires: 1_900_000_000_000,
        },
      },
      { "minimax-portal": ["minimax-portal:default"] },
    );
    resolvePlugin.mockResolvedValueOnce({ token: "plugin-minimax-token" });
    expect(await resolve(["minimax", "zai"])).toEqual([
      { provider: "minimax", token: "plugin-minimax-token" },
    ]);
    expect(resolvePlugin.mock.calls.map(([params]) => params.provider)).toEqual(["minimax"]);
    expect(loadStore).not.toHaveBeenCalled();
  });

  it("detects usage-only environment credentials", async () => {
    resolvePlugin.mockResolvedValueOnce({ token: "encoded-openai-admin-token" });
    expect(await resolve(["openai"], { OPENAI_ADMIN_KEY: "sk-admin-test" })).toEqual([
      { provider: "openai", token: "encoded-openai-admin-token" },
    ]);
    expect(resolvePlugin.mock.calls.map(([params]) => params.provider)).toEqual(["openai"]);
  });

  it("checks local credential sources without importing external profiles", async () => {
    hasSource.mockReturnValue(true);
    expect(await resolve(["anthropic"])).toEqual([]);
    expect(loadLocalStore).toHaveBeenCalledOnce();
    expect(loadStore).not.toHaveBeenCalled();
    expect(resolvePlugin).not.toHaveBeenCalled();
  });

  describe("configured CLI backend credential source", () => {
    const claudeCliRuntime = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5-5" },
          models: { "anthropic/*": { agentRuntime: { id: "claude-cli" } } },
        },
      },
    };
    const legacyClaudeCliRef = {
      agents: { defaults: { model: { primary: "claude-cli/claude-opus-5-5" } } },
    };
    const resolveWith = (config: object) =>
      resolveProviderAuths({
        providers: ["anthropic"],
        env: {},
        config,
        agentDir: "/tmp/openclaw-agent",
      });

    it.each([
      ["agent runtime", claudeCliRuntime],
      ["legacy backend model ref", legacyClaudeCliRef],
    ])(
      "asks the owning plugin when config selects its CLI backend (%s)",
      async (_label, config) => {
        let storedOAuth: unknown = "unset";
        resolvePlugin.mockImplementationOnce(async ({ context }) => {
          storedOAuth = await context.resolveOAuthToken();
          return { token: "native-login-token", subscriptionType: "max" };
        });
        expect(await resolveWith(config)).toEqual([
          { provider: "anthropic", token: "native-login-token", subscriptionType: "max" },
        ]);
        expect(
          resolvePlugin.mock.calls.map(([params]) => [
            params.provider,
            params.context.configuredCliBackends,
          ]),
        ).toEqual([["anthropic", ["claude-cli"]]]);
        expect(storedOAuth).toBeNull();
        expect(loadStore).not.toHaveBeenCalled();
        expect(loadLocalStore).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["no config", {}],
      [
        "direct Anthropic runtime",
        { agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5" } } } },
      ],
      [
        "another provider's backend",
        { agents: { defaults: { model: { primary: "minimax/minimax-m3" } } } },
      ],
    ])("skips the plugin without a configured CLI backend (%s)", async (_label, config) => {
      expect(await resolveWith(config)).toEqual([]);
      expect(resolvePlugin).not.toHaveBeenCalled();
    });

    it("tells the plugin no CLI backend is routed when only an API key admits it", async () => {
      resolvePlugin.mockResolvedValueOnce({ handled: true });
      expect(
        await resolveProviderAuths({
          providers: ["anthropic"],
          env: { ANTHROPIC_API_KEY: "sk-ant-api03-inference" },
          config: {},
          agentDir: "/tmp/openclaw-agent",
        }),
      ).toEqual([]);
      expect(
        resolvePlugin.mock.calls.map(([params]) => params.context.configuredCliBackends),
      ).toEqual([[]]);
    });

    it("does not open other providers through an unrelated CLI backend", async () => {
      expect(
        await resolveProviderAuths({
          providers: ["minimax", "openai"],
          env: {},
          config: claudeCliRuntime,
          agentDir: "/tmp/openclaw-agent",
        }),
      ).toEqual([]);
      expect(resolvePlugin).not.toHaveBeenCalled();
    });
  });

  it("honors a plugin's refusal instead of falling back to an inference key", async () => {
    resolvePlugin.mockResolvedValueOnce({ handled: true });
    expect(
      await resolve(["anthropic", "zai"], { ANTHROPIC_API_KEY: "fixture-inference-key" }),
    ).toEqual([]);
    expect(resolvePlugin.mock.calls.map(([params]) => params.provider)).toEqual(["anthropic"]);
  });
});
