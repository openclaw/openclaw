import path from "node:path";
import { afterAll, assert, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { loadPluginManifestRegistryCore } from "../plugins/manifest-registry.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../state/openclaw-agent-db.js";
import { markAuthProfileSuccess } from "./auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/runtime-snapshots.js";
import {
  readPersistedAuthProfileStateRaw,
  readPersistedAuthProfileStoreRaw,
  writePersistedAuthProfileStateRaw,
} from "./auth-profiles/sqlite.js";
import {
  ensureAuthProfileStore as loadStore,
  saveAuthProfileStore as saveStore,
} from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore, ProfileUsageStats } from "./auth-profiles/types.js";
import { getStoredRateLimitReset } from "./auth-profiles/usage-state.js";
import {
  isProfileInCooldown,
  markAuthProfileFailure as markFailure,
  markAuthProfileBlockedUntil as blockUntil,
  markInlineProviderApiKeyFailure as markInlineFailure,
  resolveInlineProviderApiKeyUsageId as inlineUsageId,
} from "./auth-profiles/usage.js";

vi.mock("./cli-credentials.js", () => ({
  readCodexCliCredentialsCached: () => null,
  readMiniMaxCliCredentialsCached: () => null,
}));
// mock-isolation: Usage-state fixtures own the seeded profiles; ambient provider discovery must not add credentials.
vi.mock("../plugins/provider-external-auth-core.js", async () =>
  (await import("../plugins/provider-external-auth.test-support.js")).createExternalAuthMock(),
);

const tempDirs = createTempDirTracker();
afterAll(async () => {
  clearRuntimeAuthProfileStoreSnapshots();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  tempDirs.cleanup();
});

const profileId = "anthropic:default";
const apiKey = (provider: string, key: string) => ({ type: "api_key" as const, provider, key });
const saveOptions = { filterExternalAuthProfiles: false, syncExternalCli: false };
function fixture(usageStats?: AuthProfileStore["usageStats"]) {
  const agentDir = tempDirs.make("openclaw-auth-");
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [profileId]: apiKey("anthropic", "sk-default"),
      "local:default": apiKey("local", "synthetic-key"),
    },
    usageStats,
  };
  saveStore(store, agentDir, saveOptions);
  return { store: loadStore(agentDir), agentDir };
}

it("does not overwrite fresher credentials with a stale runtime snapshot", async () => {
  const auth = fixture();
  saveStore(
    { ...auth.store, profiles: { [profileId]: apiKey("anthropic", "sk-fresh") } },
    auth.agentDir,
    saveOptions,
  );
  expect(auth.store.profiles[profileId]).toMatchObject({ key: "sk-default" });
  await markFailure({ ...auth, profileId, reason: "rate_limit", retryAfterMs: 60_000 });
  clearRuntimeAuthProfileStoreSnapshots();
  const reloaded = loadStore(auth.agentDir);
  expect(reloaded.profiles[profileId]).toMatchObject({ type: "api_key", key: "sk-fresh" });
  expect(reloaded.usageStats?.[profileId]?.cooldownUntil).toEqual(expect.any(Number));
});

it("records inline-key billing backoff without creating an auth profile", async () => {
  const auth = fixture();
  const startedAt = Date.now();
  await markInlineFailure({ ...auth, provider: "anthropic", reason: "billing" });
  const usageId = inlineUsageId("anthropic");
  const stats = auth.store.usageStats?.[usageId];
  expect(auth.store.profiles[usageId]).toBeUndefined();
  expect(stats?.disabledReason).toBe("billing");
  expect(loadStore(auth.agentDir).usageStats?.[usageId]?.disabledReason).toBe("billing");
  assert(stats?.lastFailureAt !== undefined);
  expect(stats.lastFailureAt).toBeGreaterThanOrEqual(startedAt);
  expect(stats.lastFailureAt).toBeLessThanOrEqual(Date.now());
  expect(stats.disabledUntil).toBe(stats.lastFailureAt + 10 * 60_000);
});

it("resets stale billing backoff and preserves its deadline on retry", async () => {
  const now = Date.now();
  const auth = fixture({
    [profileId]: {
      errorCount: 9,
      failureCounts: { billing: 3 },
      lastFailureAt: now - 48 * 60 * 60_000,
    },
  });
  const fail = () => markFailure({ ...auth, profileId, reason: "billing" });
  await fail();
  const first = auth.store.usageStats?.[profileId];
  expect(first).toMatchObject({ errorCount: 1, failureCounts: { billing: 1 } });
  assert(first?.lastFailureAt !== undefined);
  expect(first.lastFailureAt).toBeGreaterThanOrEqual(now);
  expect(first.lastFailureAt).toBeLessThanOrEqual(Date.now());
  const deadline = first.disabledUntil;
  expect(deadline).toBe(first.lastFailureAt + 600_000);
  await fail();
  expect(auth.store.usageStats?.[profileId]?.disabledUntil).toBe(deadline);
  expect(loadStore(auth.agentDir).usageStats?.[profileId]?.disabledUntil).toBe(deadline);
});

describe("provider-driven rate-limit cooldowns", () => {
  const model = "claude-test";
  const hour = 60 * 60_000;
  const reload = (agentDir: string) => {
    clearRuntimeAuthProfileStoreSnapshots();
    return loadStore(agentDir);
  };

  it("keeps a longer local timeout out of the provider reset after a 429", async () => {
    const timeoutUntil = Date.now() + 5 * 60_000;
    const auth = fixture({
      [profileId]: { cooldownReason: "timeout", cooldownUntil: timeoutUntil, cooldownModel: model },
    });
    const recordRetry = (retryAfterMs: number) =>
      markFailure({ ...auth, profileId, reason: "rate_limit", modelId: model, retryAfterMs });
    await recordRetry(90_000);
    await recordRetry(90_000);
    const saved = reload(auth.agentDir);
    expect(saved.usageStats?.[profileId]).toMatchObject({
      cooldownUntil: timeoutUntil,
      cooldownReason: "rate_limit",
      lastRateLimitAt: expect.any(Number),
    });
    expect(getStoredRateLimitReset(saved, [profileId], model).rateLimitResetAt).toBeUndefined();

    await recordRetry(10 * 60_000);
    expect(
      getStoredRateLimitReset(reload(auth.agentDir), [profileId], model).rateLimitResetAt,
    ).toBeGreaterThan(timeoutUntil);
  });

  it("preserves a scoped timeout beyond its shorter provider reset across an upgrade", async () => {
    const { agentDir } = fixture();
    const start = Date.now();
    const until = start + 30_000;
    writePersistedAuthProfileStateRaw(
      {
        version: 1,
        usageStats: {
          [profileId]: {
            cooldownReason: "rate_limit",
            cooldownUntil: until,
            cooldownModel: model,
            rateLimitReset: { at: start + 5_000, model },
            lastRateLimitAt: start,
            lastFailureAt: start,
            errorCount: 1,
            failureCounts: { timeout: 1 },
          },
        },
      },
      agentDir,
    );
    const fail = (modelId: string, retryAfterMs: number) =>
      markFailure({
        store: reload(agentDir),
        agentDir,
        profileId,
        reason: "rate_limit",
        modelId,
        retryAfterMs,
      });
    await fail("second", 300_000);
    const verify = () => {
      const saved = reload(agentDir);
      expect(isProfileInCooldown(saved, profileId, start + 6_000, model)).toBe(true);
      expect(isProfileInCooldown(saved, profileId, until, model)).toBe(false);
      expect(isProfileInCooldown(saved, profileId, start + 6_000, "healthy")).toBe(false);
      expect(getStoredRateLimitReset(saved, [profileId], model).rateLimitResetAt).toBeUndefined();
    };
    verify();
    expect(
      getStoredRateLimitReset(reload(agentDir), [profileId], "second").rateLimitResetAt,
    ).toBeGreaterThanOrEqual(start + 300_000);
    await fail(model, 7_000);
    verify();
    await markAuthProfileSuccess({
      store: reload(agentDir),
      agentDir,
      profileId,
      provider: "anthropic",
      modelId: "second",
    });
    verify();
    await fail(model, 60_000);
    expect(
      getStoredRateLimitReset(reload(agentDir), [profileId], model).rateLimitResetAt,
    ).toBeGreaterThan(until);
  });

  it("cools a rate-limited model down for exactly the provider's retry window", async () => {
    const auth = fixture();
    const before = Date.now();
    const retryAfterMs = 36 * hour;
    await markFailure({ ...auth, profileId, reason: "rate_limit", modelId: model, retryAfterMs });
    const after = Date.now();
    const stats = reload(auth.agentDir).usageStats?.[profileId];
    expect(stats).toMatchObject({ cooldownReason: "rate_limit", cooldownModel: model });
    expect(stats?.cooldownUntil).toBeGreaterThanOrEqual(before + retryAfterMs);
    expect(stats?.cooldownUntil).toBeLessThanOrEqual(after + retryAfterMs);
    expect(stats?.failureCounts).toBeUndefined();
    expect(stats?.errorCount).toBeUndefined();
  });

  it("leaves the profile usable when concurrent rate limits carry no provider timing", async () => {
    const auth = fixture();
    await Promise.all(
      Array.from({ length: 12 }, () =>
        markFailure({ ...auth, profileId, reason: "rate_limit", modelId: model }),
      ),
    );
    const store = reload(auth.agentDir);
    expect(isProfileInCooldown(store, profileId, Date.now(), model)).toBe(false);
    expect(store.usageStats?.[profileId]?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.[profileId]?.failureCounts).toBeUndefined();
    expect(store.usageStats?.[profileId]?.lastRateLimitAt).toEqual(expect.any(Number));
  });

  it("follows the latest provider deadline without escalating repeated failures", async () => {
    const auth = fixture();
    const fail = (retryAfterMs: number, modelId = model) =>
      markFailure({ ...auth, profileId, reason: "rate_limit", modelId, retryAfterMs });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await fail(60_000);
    }
    const repeated = reload(auth.agentDir).usageStats?.[profileId];
    expect(repeated?.cooldownUntil).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(repeated?.failureCounts).toBeUndefined();

    const before = Date.now();
    await fail(2 * hour);
    const extended = reload(auth.agentDir).usageStats?.[profileId]?.cooldownUntil;
    expect(extended).toBeGreaterThanOrEqual(before + 2 * hour);
    await fail(1_000);
    expect(reload(auth.agentDir).usageStats?.[profileId]?.cooldownUntil).toBe(extended);
  });

  it("keeps overlapping retry deadlines independent across model successes", async () => {
    const auth = fixture();
    const fail = (retryAfterMs: number, modelId?: string) =>
      markFailure({ ...auth, profileId, reason: "rate_limit", modelId, retryAfterMs });
    await fail(2 * hour, model);
    const extended = reload(auth.agentDir).usageStats?.[profileId]?.cooldownUntil;
    assert(extended !== undefined);
    const siblingStart = Date.now();
    await fail(60_000, "sibling");
    await fail(1_000, "sibling");
    const shared = reload(auth.agentDir);
    expect(isProfileInCooldown(shared, profileId, Date.now(), "healthy")).toBe(false);
    expect(getStoredRateLimitReset(shared, [profileId], model).rateLimitResetAt).toBe(extended);
    const sibling = getStoredRateLimitReset(shared, [profileId], "sibling").rateLimitResetAt;
    assert(sibling !== undefined);
    expect(sibling).toBeGreaterThanOrEqual(siblingStart + 60_000);
    expect(sibling).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(isProfileInCooldown(shared, profileId, sibling, "sibling")).toBe(false);
    expect(isProfileInCooldown(shared, profileId, sibling, model)).toBe(true);
    const succeed = (modelId: string) =>
      markAuthProfileSuccess({ ...auth, profileId, provider: "anthropic", modelId });
    await succeed("healthy");
    const after = reload(auth.agentDir);
    expect(getStoredRateLimitReset(after, [profileId], model).rateLimitResetAt).toBe(extended);
    expect(getStoredRateLimitReset(after, [profileId], "sibling").rateLimitResetAt).toBe(sibling);
    await succeed(model);
    const remaining = reload(auth.agentDir);
    expect(isProfileInCooldown(remaining, profileId, Date.now(), model)).toBe(false);
    expect(getStoredRateLimitReset(remaining, [profileId], "sibling").rateLimitResetAt).toBe(
      sibling,
    );
    await fail(hour);
    expect(isProfileInCooldown(reload(auth.agentDir), profileId, Date.now(), "healthy")).toBe(true);
  });

  it("keeps a saved provider deadline through a sibling 429 and a transport timeout", async () => {
    const { agentDir } = fixture();
    const at = Date.now() + 2 * hour;
    writePersistedAuthProfileStateRaw(
      {
        version: 1,
        usageStats: {
          [profileId]: {
            cooldownReason: "rate_limit",
            cooldownModel: model,
            cooldownUntil: at,
            rateLimitReset: { at, model },
            lastRateLimitAt: at - 2 * hour,
          },
        },
      },
      agentDir,
    );
    const reset = (modelId: string) =>
      getStoredRateLimitReset(reload(agentDir), [profileId], modelId).rateLimitResetAt;
    const limited = (modelId: string, now = Date.now()) =>
      isProfileInCooldown(reload(agentDir), profileId, now, modelId);
    expect(reset(model)).toBe(at);
    expect(limited("healthy")).toBe(false);
    await markFailure({
      store: reload(agentDir),
      agentDir,
      profileId,
      reason: "rate_limit",
      modelId: "second",
      retryAfterMs: 60_000,
    });
    const second = reset("second");
    assert(second !== undefined);
    await markFailure({
      store: reload(agentDir),
      agentDir,
      profileId,
      reason: "timeout",
      modelId: "slow",
    });
    expect(limited("healthy")).toBe(false);
    expect(limited("slow")).toBe(true);
    expect(limited("slow", Date.now() + 30_000)).toBe(false);
    expect(reset("slow")).toBeUndefined();
    expect(reset(model)).toBe(at);
    expect(reset("second")).toBe(second);
    await markAuthProfileSuccess({
      store: reload(agentDir),
      agentDir,
      provider: "anthropic",
      profileId,
      modelId: "slow",
    });
    expect(limited("slow")).toBe(false);
    expect(reset(model)).toBe(at);
    expect(reset("second")).toBe(second);
  });

  it("releases a profile locked by the retired local rate-limit backoff on upgrade", async () => {
    const auth = fixture();
    const now = Date.now();
    const legacy = {
      cooldownUntil: now + 23 * hour,
      cooldownReason: "rate_limit",
      cooldownModel: model,
      errorCount: 14,
      failureCounts: { rate_limit: 14 },
      lastFailureAt: now - 60_000,
    };
    writePersistedAuthProfileStateRaw(
      { version: 1, usageStats: { [profileId]: legacy, "local:default": legacy } },
      auth.agentDir,
    );
    const upgraded = reload(auth.agentDir);
    expect(isProfileInCooldown(upgraded, profileId, now, model)).toBe(false);
    expect(upgraded.usageStats?.[profileId]).toEqual({
      lastFailureAt: now - 60_000,
      lastRateLimitAt: now - 60_000,
    });

    await markFailure({
      ...auth,
      store: upgraded,
      profileId,
      reason: "rate_limit",
      modelId: model,
      retryAfterMs: 5_000,
    });
    const persisted = reload(auth.agentDir).usageStats;
    expect(persisted?.[profileId]?.cooldownUntil).toBeLessThanOrEqual(Date.now() + 5_000);
    expect(persisted?.["local:default"]?.cooldownUntil).toBeUndefined();
  });
});

const managedSnapshot = createPluginMetadataSnapshotFixture({
  plugins: [
    { id: "local-gateway", providers: ["local"], managesOwnAvailability: true },
    { id: "litellm", providers: ["litellm"], managesOwnAvailability: true },
  ],
});
const withManagedProvider = (run: () => Promise<void>) =>
  withPluginMetadataSnapshotScope(managedSnapshot, run, { trustConfigIdentity: true });

it.each([10_000, 120_000])(
  "keeps the local timeout when a provider takes over a %i ms limit",
  async (retryAfterMs) => {
    const auth = fixture();
    const id = "local:default";
    const target = { ...auth, profileId: id };
    await markFailure({ ...target, modelId: "limited", reason: "rate_limit", retryAfterMs });
    const started = Date.now();
    await markFailure({ ...target, modelId: "slow", reason: "timeout" });
    const reloadOwner = () => {
      clearRuntimeAuthProfileStoreSnapshots();
      return loadStore(auth.agentDir);
    };
    const before = reloadOwner();
    expect(isProfileInCooldown(before, id, started, "limited")).toBe(true);
    expect(isProfileInCooldown(before, id, started, "slow")).toBe(true);
    await withManagedProvider(async () => {
      const observed = (store: AuthProfileStore) =>
        ["limited", "slow", "third", "healthy"].map((model) =>
          isProfileInCooldown(store, id, started, model),
        );
      const initial = observed(before);
      await markFailure({ ...target, store: before, reason: "timeout", modelId: "third" });
      const after = reloadOwner();
      expect([initial, observed(after)]).toEqual([
        [false, true, false, false],
        [false, true, true, false],
      ]);
      expect(isProfileInCooldown(after, id, Date.now() + 30_000, "slow")).toBe(false);
    });
    expect(isProfileInCooldown(reloadOwner(), id, started, "limited")).toBe(false);
  },
);

it("does not persist direct overload failures for self-managed providers", async () => {
  const auth = fixture();
  await withManagedProvider(() =>
    markFailure({ ...auth, profileId: "local:default", reason: "overloaded" }),
  );
  expect(readPersistedAuthProfileStoreRaw(auth.agentDir)).toMatchObject({
    profiles: { "local:default": { provider: "local" } },
  });
  expect(readPersistedAuthProfileStateRaw(auth.agentDir)).toBeNull();
});

it("keeps subscription blocks and inline-key billing on self-managed providers", async () => {
  const auth = fixture();
  const until = Date.now() + 60_000;
  await withManagedProvider(async () => {
    await blockUntil({ ...auth, profileId: "local:default", blockedUntil: until, source: "wham" });
    await markInlineFailure({ ...auth, provider: "local", reason: "billing" });
  });
  const persisted = loadStore(auth.agentDir);
  expect(persisted.usageStats?.["local:default"]).toMatchObject({
    blockedUntil: until,
    blockedReason: "subscription_limit",
  });
  expect(persisted.usageStats?.[inlineUsageId("local")]?.disabledReason).toBe("billing");
});

describe("ClawRouter capacity ownership", () => {
  const clawRouterProfile = "clawrouter:default";
  const models = [
    "anthropic/claude-opus-5-5",
    "anthropic/claude-fable-5-1",
    "openai/gpt-6.2-sol",
    "openai/gpt-6-astra",
  ];
  const withBundledClawRouter = (run: () => Promise<void>) =>
    withPluginMetadataSnapshotScope(
      createPluginMetadataSnapshotFixture(
        loadPluginManifestRegistryCore({
          installRecords: {},
          candidates: [
            {
              idHint: "clawrouter",
              rootDir: path.resolve("extensions", "clawrouter"),
              source: path.resolve("extensions", "clawrouter", "index.ts"),
              origin: "bundled" as const,
            },
          ],
        }),
      ),
      run,
      { trustConfigIdentity: true },
    );
  const clawRouterFixture = () => {
    const agentDir = tempDirs.make("openclaw-clawrouter-auth-");
    saveStore(
      { version: 1, profiles: { [clawRouterProfile]: apiKey("clawrouter", "synthetic-key") } },
      agentDir,
      saveOptions,
    );
    return agentDir;
  };
  const blockedModels = (store: AuthProfileStore) =>
    models.filter((model) => isProfileInCooldown(store, clawRouterProfile, Date.now(), model));

  it("keeps OpenAI models admitted after Opus and Fable hit ClawRouter's day-long retry floor", async () => {
    const agentDir = clawRouterFixture();
    await withBundledClawRouter(async () => {
      const store = loadStore(agentDir);
      for (const modelId of models.slice(0, 2)) {
        await markFailure({
          store,
          agentDir,
          profileId: clawRouterProfile,
          reason: "rate_limit",
          modelId,
          retryAfterMs: 98_971_000,
        });
      }
      clearRuntimeAuthProfileStoreSnapshots();
      expect(blockedModels(loadStore(agentDir))).toEqual([]);
    });
    expect(readPersistedAuthProfileStateRaw(agentDir)).toBeNull();
  });

  const storedClawRouterFixture = (stats: ProfileUsageStats) => {
    const agentDir = clawRouterFixture();
    writePersistedAuthProfileStateRaw(
      { version: 1, usageStats: { [clawRouterProfile]: stats } },
      agentDir,
    );
    clearRuntimeAuthProfileStoreSnapshots();
    return agentDir;
  };
  const failRouterKey = async (agentDir: string) => {
    const failedAt = Date.now();
    await markFailure({
      store: loadStore(agentDir),
      agentDir,
      profileId: clawRouterProfile,
      reason: "auth",
    });
    clearRuntimeAuthProfileStoreSnapshots();
    return { failedAt, stats: loadStore(agentDir).usageStats?.[clawRouterProfile] };
  };

  it("releases a profile-wide ClawRouter rate-limit window stored before the upgrade", async () => {
    const agentDir = storedClawRouterFixture({
      cooldownUntil: Date.now() + 98_971_000,
      cooldownReason: "rate_limit",
      lastRateLimitAt: Date.now(),
    });
    await withBundledClawRouter(async () => {
      expect(blockedModels(loadStore(agentDir))).toEqual([]);
    });
  });

  it.each([
    { stored: "active rate-limit", reason: "rate_limit", untilOffsetMs: 98_971_000 },
    { stored: "active overload", reason: "overloaded", untilOffsetMs: 5 * 60_000 },
    { stored: "expired rate-limit", reason: "rate_limit", untilOffsetMs: -1_000 },
  ] as const)(
    "gives a router-key failure its own first window after a stored $stored window",
    async ({ reason, untilOffsetMs }) => {
      const now = Date.now();
      const agentDir = storedClawRouterFixture({
        cooldownUntil: now + untilOffsetMs,
        cooldownReason: reason,
        errorCount: 2,
        failureCounts: { timeout: 2 },
        lastFailureAt: now - 60_000,
      });
      await withBundledClawRouter(async () => {
        const { failedAt, stats } = await failRouterKey(agentDir);
        expect(stats).toMatchObject({
          cooldownReason: "auth",
          errorCount: 1,
          failureCounts: { auth: 1 },
        });
        expect(stats?.cooldownUntil).toBeLessThanOrEqual(Date.now() + 30_000);
        expect(stats?.cooldownUntil).toBeGreaterThanOrEqual(failedAt + 30_000);
      });
    },
  );
});

it("bypasses rate_limit and overloaded cooldown persistence for litellm while enforcing auth and billing", async () => {
  const agentDir = tempDirs.make("openclaw-litellm-auth-");
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "litellm:default": apiKey("litellm", "sk-litellm-test"),
    },
  };
  saveStore(store, agentDir, saveOptions);
  const auth = { store: loadStore(agentDir), agentDir };

  await withManagedProvider(async () => {
    // 429 rate_limit should be bypassed (not persisted)
    await markFailure({
      ...auth,
      profileId: "litellm:default",
      reason: "rate_limit",
      retryAfterMs: 60_000,
    });
    // 503 overloaded should be bypassed (not persisted)
    await markFailure({
      ...auth,
      profileId: "litellm:default",
      reason: "overloaded",
      retryAfterMs: 60_000,
    });
  });

  let reloaded = loadStore(agentDir);
  expect(reloaded.usageStats?.["litellm:default"]?.cooldownUntil).toBeUndefined();
  expect(readPersistedAuthProfileStateRaw(agentDir)).toBeNull();

  await withManagedProvider(async () => {
    // 401 auth should be enforced
    await markFailure({
      ...auth,
      profileId: "litellm:default",
      reason: "auth",
      retryAfterMs: 60_000,
    });
  });

  reloaded = loadStore(agentDir);
  expect(reloaded.usageStats?.["litellm:default"]?.cooldownUntil).toEqual(expect.any(Number));
  expect(reloaded.usageStats?.["litellm:default"]?.cooldownReason).toBe("auth");

  await withManagedProvider(async () => {
    // 402 billing should be enforced
    await markFailure({ ...auth, profileId: "litellm:default", reason: "billing" });
  });

  reloaded = loadStore(agentDir);
  expect(reloaded.usageStats?.["litellm:default"]?.disabledReason).toBe("billing");
  expect(reloaded.usageStats?.["litellm:default"]?.disabledUntil).toEqual(expect.any(Number));
});
