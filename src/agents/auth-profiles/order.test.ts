import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { isAmbientCredentialAllowedByProviderAuthPin } from "./ambient-auth.js";
import {
  createApiKeyCredential,
  createUnresolvedOAuthCredential,
  createOAuthRefreshCredential as oauth,
} from "./credential-fixtures.test-support.js";
import { closeAuthProfileReadPool } from "./sqlite.js";
import { saveAuthProfileStore } from "./store-runtime.js";
import type { AuthProfileStore } from "./types.js";

const pluginMetadataMocks = vi.hoisted(() => {
  vi.resetModules();
  const snapshot = {
    plugins: [
      {
        id: "fixture-provider",
        origin: "bundled",
        providerAuthAliases: { "fixture-provider-plan": "fixture-provider" },
      },
    ],
    diagnostics: [],
  };
  return {
    getCurrentPluginMetadataSnapshot: vi.fn(() => snapshot),
    loadPluginMetadataSnapshot: vi.fn(() => snapshot),
  };
});

vi.mock("../../plugins/current-plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/current-plugin-metadata-snapshot.js")>()),
  getCurrentPluginMetadataSnapshot: pluginMetadataMocks.getCurrentPluginMetadataSnapshot,
}));

vi.mock("../../plugins/plugin-metadata-snapshot.js", () => ({
  loadPluginMetadataSnapshot: pluginMetadataMocks.loadPluginMetadataSnapshot,
}));

vi.mock("./external-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./external-auth.js")>()),
  createExternalAuthRuntime: () => ({
    listRuntimeExternalAuthProfiles: () => [],
    overlayExternalAuthProfiles: <T>(store: T) => store,
  }),
}));

import { createFailedOAuthRefreshFence, createOAuthRefreshFence } from "./oauth-refresh-marker.js";
import {
  isStoredCredentialCompatibleWithAuthProvider,
  resolveAuthProfileEligibility,
  resolveAuthProfileOrder,
  resolveAuthProfileOrderWithMetadata,
} from "./order.js";
import { mergeAuthProfileStores } from "./persisted.js";
import { markAuthProfileSuccess } from "./profiles.js";

function storeWith(
  profiles: AuthProfileStore["profiles"],
  rest: Omit<Partial<AuthProfileStore>, "profiles"> = {},
): AuthProfileStore {
  return { version: 1, profiles, ...rest };
}

describe("resolveAuthProfileOrder", () => {
  beforeEach(() => {
    clearPluginMetadataLifecycleCaches();
    pluginMetadataMocks.getCurrentPluginMetadataSnapshot.mockClear();
    pluginMetadataMocks.loadPluginMetadataSnapshot.mockClear();
  });

  it("honors the same mixed order when set in config", () => {
    const key = "openai:manual";
    const plan = "openai:plan";
    const store = storeWith({ [key]: createApiKeyCredential("openai", "key"), [plan]: oauth() });
    const order = [key, plan];
    const request = {
      store,
      provider: "openai",
      forModel: "gpt-5.5",
      cfg: { auth: { order: { openai: order } } },
    };
    expect(resolveAuthProfileOrder(request)).toEqual(order);
    const shared = {
      ...store,
      order: { openai: order },
      confirmedOrder: { openai: JSON.stringify(order) },
    };
    const local = storeWith(
      { [key]: createApiKeyCredential("openai", "own") },
      { order: shared.order },
    );
    const merged = mergeAuthProfileStores(shared, local);
    expect(resolveAuthProfileOrder({ ...request, store: merged })).toEqual([plan]);
    store.generatedOrder = { openai: JSON.stringify(order) };
    expect(resolveAuthProfileOrder(request)).toEqual([plan]);
    delete store.profiles[plan];
    expect(resolveAuthProfileOrder(request)).toEqual([]);
    expect(
      resolveAuthProfileOrder({
        ...request,
        store: { ...store, order: { openai: order } },
        cfg: { auth: { profiles: { [plan]: { provider: "openai", mode: "oauth" } } } },
      }),
    ).toEqual([]);
    store.profiles["openai:new"] = oauth();
    expect(resolveAuthProfileOrder(request)).toEqual(["openai:new"]);
    store.profiles[plan] = oauth();
    order.reverse();
    expect(resolveAuthProfileOrder(request)).toEqual(order);
  });

  it("keeps a listed sign-in ahead of other stored sign-ins", () => {
    const store = storeWith({ "openai:work": oauth(), "openai:personal": oauth() });
    expect(
      resolveAuthProfileOrder({
        provider: "openai",
        forModel: "gpt-5.5",
        store,
        cfg: { auth: { profiles: { "openai:work": { provider: "openai", mode: "oauth" } } } },
      }),
    ).toEqual(["openai:work"]);
  });

  it("keeps an agent's key after use instead of rotating to an unused shared key", () => {
    const store = {
      ...storeWith({
        "openai:shared": createApiKeyCredential("openai", "shared"),
        "openai:work": createApiKeyCredential("openai", "work"),
      }),
      runtimeLocalProfileIds: ["openai:work"],
      usageStats: { "openai:work": { lastUsed: 1 } },
    };
    const request = { store, provider: "openai", forModel: "gpt-5.5" };
    expect(resolveAuthProfileOrder(request)).toEqual(["openai:work"]);
    const cfg: OpenClawConfig = {
      models: { providers: { openai: { auth: "api-key", baseUrl: "", models: [] } } },
    };
    expect(resolveAuthProfileOrder({ ...request, cfg })).toEqual(["openai:work"]);
  });

  it("keeps a newly saved agent key ahead of unlisted accounts after use", () => {
    const key = "openai:agent-key-92ab9c12-0ea3-4797-90e0-c3abc1234def";
    const store = {
      ...storeWith({
        "openai:plan": oauth(),
        "openai:old": createApiKeyCredential("openai", "old"),
        [key]: createApiKeyCredential("openai", "new"),
      }),
      runtimeLocalProfileIds: ["openai:old", key],
      usageStats: { [key]: { lastUsed: 1 } },
    };
    const request = { store, provider: "openai", forModel: "gpt-5.5" };
    expect(resolveAuthProfileOrder(request)).toEqual([key]);
  });

  it("includes pending OAuth refresh only for settlement-aware runtime resolution", () => {
    const profileId = "openai:pending";
    const pending = createOAuthRefreshFence({
      profileId,
      credential: oauth({ expires: 1, accountId: "acct-a" }),
    });
    const failed = createFailedOAuthRefreshFence(pending);
    const incompatibleConfig: OpenClawConfig = {
      auth: { profiles: { [profileId]: { provider: "openai", mode: "api_key" } } },
    };
    for (const [credential, provider, includePendingOAuthRefresh, cfg, expected] of [
      [pending, "openai", undefined, undefined, []],
      [pending, "openai", true, undefined, [profileId]],
      [failed, "openai", true, undefined, []],
      [pending, "anthropic", true, undefined, []],
      [pending, "openai", true, incompatibleConfig, []],
    ] as const) {
      expect(
        resolveAuthProfileOrder({
          cfg,
          store: { version: 1, profiles: { [profileId]: credential } },
          provider,
          includePendingOAuthRefresh,
        }),
      ).toEqual(expected);
    }
  });

  it("reports expiry only when all selected profiles are expired", () => {
    const store = storeWith({
      "openai:expired": oauth({ refreshExpiresAt: 1 }),
      "openai:ready": createApiKeyCredential("openai", "test-key"),
      "openai:missing": { type: "token", provider: "openai", token: "" },
    });
    for (const [order, expected] of [
      [["openai:expired"], "expired"],
      [["openai:expired", "openai:ready"], undefined],
      [["openai:expired", "openai:missing"], undefined],
      [[], undefined],
    ] as const) {
      store.order = { openai: [...order] };
      expect(
        resolveAuthProfileOrderWithMetadata({ store, provider: "openai" }).unavailableReason,
      ).toBe(expected);
    }
  });

  it("applies provider auth pins to ambient credentials through auth aliases", () => {
    const cfg = {
      models: {
        providers: {
          "fixture-provider": { auth: "oauth", baseUrl: "https://example.invalid", models: [] },
          "fixture-provider-plan": { baseUrl: "https://example.invalid", models: [] },
        },
      },
    } satisfies OpenClawConfig;

    expect(
      isAmbientCredentialAllowedByProviderAuthPin({
        config: cfg,
        provider: "fixture-provider-plan",
        type: "api_key",
      }),
    ).toBe(false);
  });

  it("keeps configured AWS SDK profiles eligible without stored credentials", () => {
    const cfg = {
      auth: {
        profiles: {
          "amazon-bedrock:default": { provider: "amazon-bedrock", mode: "aws-sdk" },
        },
      },
      models: {
        providers: {
          "amazon-bedrock": {
            auth: "aws-sdk",
            baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
            models: [],
          },
        },
      },
    } satisfies OpenClawConfig;
    const store = storeWith({});

    expect(
      resolveAuthProfileEligibility({
        cfg,
        store,
        provider: "amazon-bedrock",
        profileId: "amazon-bedrock:default",
      }),
    ).toEqual({ eligible: true, reasonCode: "ok" });
    expect(resolveAuthProfileOrder({ cfg, store, provider: "amazon-bedrock" })).toEqual([
      "amazon-bedrock:default",
    ]);
  });

  it("falls back to stored profiles when a stored order only has missing credentials", async () => {
    const store = storeWith(
      {
        "fixture-provider:key": createApiKeyCredential("fixture-provider", "sk-primary"),
        "fixture-provider:oauth": oauth({ provider: "fixture-provider" }),
      },
      { order: { "fixture-provider": ["fixture-provider:deleted"] } },
    );

    expect(resolveAuthProfileOrder({ store, provider: "fixture-provider" })).toStrictEqual([
      "fixture-provider:oauth",
      "fixture-provider:key",
    ]);
  });

  it("prefers live OAuth before expired OAuth", () => {
    const now = Date.now();
    expect(
      resolveAuthProfileOrder({
        store: storeWith(
          {
            "openai:valid": oauth({ expires: now + 60_000 }),
            "openai:expired": oauth({ expires: now - 60_000 }),
          },
          {
            usageStats: {
              "openai:expired": { lastUsed: 0 },
              "openai:valid": { lastUsed: 10_000 },
            },
          },
        ),
        provider: "openai",
      }),
    ).toStrictEqual(["openai:valid", "openai:expired"]);
  });

  it.each(["read-only", "execution"] as const)(
    "orders expired and active cooldowns in %s mode without read-only housekeeping",
    (readinessMode) => {
      const expiredAt = Date.now() - 60_000;
      const activeUntil = Date.now() + 600_000;
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "fixture-provider:active": createApiKeyCredential("fixture-provider", "sk-active"),
          "fixture-provider:expired": createApiKeyCredential("fixture-provider", "sk-expired"),
          "fixture-provider:ready": createApiKeyCredential("fixture-provider", "sk-ready"),
        },
        usageStats: {
          "fixture-provider:active": { lastUsed: 0, cooldownUntil: activeUntil },
          "fixture-provider:expired": {
            lastUsed: 20,
            cooldownUntil: expiredAt,
            cooldownReason: "timeout",
            errorCount: 3,
          },
          "fixture-provider:ready": { lastUsed: 10 },
        },
      };

      expect(
        resolveAuthProfileOrderWithMetadata({ store, provider: "fixture-provider", readinessMode }),
      ).toEqual({
        profileIds: [
          "fixture-provider:ready",
          "fixture-provider:expired",
          "fixture-provider:active",
        ],
        hasExplicitOrder: false,
      });
      const { lastUsed, cooldownUntil, cooldownReason, errorCount } =
        store.usageStats?.["fixture-provider:expired"] ?? {};
      expect({ lastUsed, cooldownUntil, cooldownReason, errorCount }).toEqual({
        lastUsed: 20,
        cooldownUntil: readinessMode === "read-only" ? expiredAt : undefined,
        cooldownReason: readinessMode === "read-only" ? "timeout" : undefined,
        errorCount: readinessMode === "read-only" ? 3 : 0,
      });
      expect(store.usageStats?.["fixture-provider:active"]?.cooldownUntil).toBe(activeUntil);
    },
  );

  it("does not fall back past an explicit configured auth order", async () => {
    const store = storeWith({
      "fixture-provider:primary": createApiKeyCredential("fixture-provider", "sk-primary"),
    });

    const params = {
      store,
      provider: "fixture-provider",
      cfg: { auth: { order: { "fixture-provider": ["fixture-provider:missing"] } } },
    };
    expect(resolveAuthProfileOrder(params)).toStrictEqual([]);
    expect(resolveAuthProfileOrderWithMetadata(params)).toStrictEqual({
      profileIds: [],
      hasExplicitOrder: true,
    });
  });

  it.each(["cooldown", "block"] as const)(
    "does not apply a %s scoped to another model when ordering profiles",
    (kind) => {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "fixture-provider:primary": createApiKeyCredential("fixture-provider", "sk-primary"),
          "fixture-provider:backup": createApiKeyCredential("fixture-provider", "sk-backup"),
        },
        usageStats: {
          "fixture-provider:primary":
            kind === "cooldown"
              ? {
                  cooldownUntil: Date.now() + 60_000,
                  cooldownReason: "rate_limit",
                  cooldownModel: "model-a",
                }
              : {
                  blockedUntil: Date.now() + 60_000,
                  blockedReason: "subscription_limit",
                  blockedModel: "model-a",
                  blockedScope: "model",
                },
        },
      };
      const cfg = {
        auth: {
          order: {
            "fixture-provider": ["fixture-provider:primary", "fixture-provider:backup"],
          },
        },
      } satisfies OpenClawConfig;

      expect(
        resolveAuthProfileOrder({
          cfg,
          store,
          provider: "fixture-provider",
          forModel: "model-b",
        }),
      ).toStrictEqual(["fixture-provider:primary", "fixture-provider:backup"]);
      expect(
        resolveAuthProfileOrder({
          cfg,
          store,
          provider: "fixture-provider",
          forModel: "model-a",
        }),
      ).toStrictEqual(["fixture-provider:backup", "fixture-provider:primary"]);
    },
  );

  it("keeps unresolved OAuth refs only in read-only profile ordering", () => {
    const store = storeWith({
      "openai:legacy-ref": createUnresolvedOAuthCredential(),
    });

    expect(resolveAuthProfileOrderWithMetadata({ store, provider: "openai" })).toEqual({
      profileIds: [],
      hasExplicitOrder: false,
    });
    expect(
      resolveAuthProfileOrderWithMetadata({
        store,
        provider: "openai",
        readinessMode: "read-only",
      }),
    ).toEqual({ profileIds: ["openai:legacy-ref"], hasExplicitOrder: false });
  });

  it("discovers OpenAI OAuth profiles before API-key backups", async () => {
    const store = storeWith({
      "openai:personal": oauth(),
      "openai:backup": createApiKeyCredential("openai", "sk-platform"),
      "openai:oauth": oauth(),
    });

    expect(resolveAuthProfileOrder({ store, provider: "openai" })).toEqual([
      "openai:personal",
      "openai:oauth",
      "openai:backup",
    ]);
  });

  it("does not discover OAuth profiles without inline credential material", async () => {
    const store = storeWith({ "openai:personal": oauth({ access: "", refresh: "" }) });

    expect(resolveAuthProfileOrder({ store, provider: "openai" })).toEqual([]);
  });

  it("marks profile success with one canonical last-good and usage update", async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-auth-profile-success-"));
    try {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "fixture-provider:default": oauth({ provider: "fixture-provider" }),
        },
        usageStats: {
          "fixture-provider:default": {
            errorCount: 3,
            blockedUntil: Date.now() + 120_000,
            blockedReason: "subscription_limit",
            cooldownUntil: Date.now() + 60_000,
            cooldownReason: "rate_limit",
          },
        },
      };
      saveAuthProfileStore(store, agentDir);

      const beforeSuccess = Date.now();
      await markAuthProfileSuccess({
        store,
        provider: "fixture-provider-plan",
        profileId: "fixture-provider:default",
        agentDir,
      });
      const afterSuccess = Date.now();

      expect(store.lastGood).toEqual({
        "fixture-provider": "fixture-provider:default",
      });
      const { errorCount, blockedUntil, blockedReason, cooldownUntil, cooldownReason } =
        store.usageStats?.["fixture-provider:default"] ?? {};
      expect({ errorCount, blockedUntil, blockedReason, cooldownUntil, cooldownReason }).toEqual({
        errorCount: 0,
        blockedUntil: undefined,
        blockedReason: undefined,
        cooldownUntil: undefined,
        cooldownReason: undefined,
      });
      const lastUsed = store.usageStats?.["fixture-provider:default"]?.lastUsed;
      expect(typeof lastUsed).toBe("number");
      expect(Number.isFinite(lastUsed)).toBe(true);
      expect(lastUsed).toBeGreaterThanOrEqual(beforeSuccess);
      expect(lastUsed).toBeLessThanOrEqual(afterSuccess);
    } finally {
      closeAuthProfileReadPool({ kind: "root", rootPath: agentDir });
      await closeOpenClawAgentDatabasesAsync(agentDir);
      await rm(agentDir, { force: true, recursive: true });
    }
  });

  it("keeps provider identity and configured mode distinct", () => {
    const credential = { type: "token", provider: "openai", token: "test-token" } as const;
    const authAliasLookupParams = { metadataSnapshot: { plugins: [] } };
    const store: AuthProfileStore = { version: 1, profiles: { fixture: credential } };
    const params = {
      store,
      profileId: "fixture",
      provider: "openai",
      authAliasLookupParams,
      now: 1_700_000_000_000,
    };

    expect(
      isStoredCredentialCompatibleWithAuthProvider({
        provider: "other-provider",
        credential,
        authAliasLookupParams,
      }),
    ).toBe(false);
    expect(
      resolveAuthProfileEligibility({
        ...params,
        cfg: {
          auth: {
            profiles: { fixture: { provider: "other-provider", mode: credential.type } },
          },
        },
      }),
    ).toEqual({ eligible: false, reasonCode: "provider_mismatch" });
    expect(
      resolveAuthProfileEligibility({
        ...params,
        cfg: {
          auth: { profiles: { fixture: { provider: "openai", mode: "oauth" } } },
        },
      }),
    ).toEqual({ eligible: true, reasonCode: "ok" });
  });
});
