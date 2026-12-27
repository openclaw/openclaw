import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resetFileLockStateForTest } from "../../plugin-sdk/file-lock.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import {
  connectUserModelAccount,
  readUserModelAuthProfile,
} from "../../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { createOAuthRefreshCredential } from "./credential-fixtures.test-support.js";
import { resolveAuthProfileOrder } from "./order.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import { personalSignInChanges } from "./personal-store.js";
import { markAuthProfileSuccess, removeAuthProfilesAcrossOwnerStores } from "./profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  getRuntimeAuthProfileStoreMetadataRevision,
  replaceRuntimeAuthProfileStoreSnapshots,
  setRuntimeAuthProfileStoreSnapshot,
} from "./runtime-snapshots.js";
import { writePersistedAuthProfileStateRaw, writePersistedAuthProfileStoreRaw } from "./sqlite.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "./store-runtime.js";
import {
  findPersistedAuthProfileCredential,
  withAuthProfileStoreAgentDir,
  withEnvOnlyAuthProfileStore,
} from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { getStoredRateLimitReset, isProfileInCooldown } from "./usage-state.js";
import {
  markAuthProfileBlockedUntil,
  markAuthProfileFailure,
  prepareAuthProfileModelProbe,
} from "./usage.js";

const PRIMARY_ID = "openai:primary";
const BACKUP_ID = "openai:backup";
const LOCAL_ID = "openai:local";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const saveOptions = { filterExternalAuthProfiles: false, syncExternalCli: false };

function createMainStore(): AuthProfileStore {
  const expires = Date.now() + 30 * 60 * 1000;
  return {
    version: 1,
    profiles: Object.fromEntries(
      ["primary", "backup"].map((name) => [
        `openai:${name}`,
        createOAuthRefreshCredential({
          access: `${name}-access`,
          refresh: `${name}-refresh`,
          expires,
        }),
      ]),
    ),
    order: { openai: [PRIMARY_ID, BACKUP_ID] },
  };
}

describe("inherited auth-profile usage persistence", () => {
  const env = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_DIR"]);
  let rootDir: string;
  let mainAgentDir: string;
  let childAgentDir: string;

  beforeEach(() => {
    resetFileLockStateForTest();
    rootDir = tempDirs.make("inherited-auth-owner-");
    mainAgentDir = path.join(rootDir, "agents", "main", "agent");
    childAgentDir = path.join(rootDir, "agents", "child", "agent");
    fs.mkdirSync(mainAgentDir, { recursive: true });
    fs.mkdirSync(childAgentDir, { recursive: true });
    setTestEnvValue("OPENCLAW_STATE_DIR", rootDir);
    setTestEnvValue("OPENCLAW_AGENT_DIR", mainAgentDir);
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeAuthProfileStoreSnapshots();
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    resetFileLockStateForTest();
    env.restore();
  });

  function writeMainStore(store = createMainStore()): void {
    saveAuthProfileStore(store, mainAgentDir, saveOptions);
  }

  function createChildStore(cooldownUntil: number) {
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { [LOCAL_ID]: { type: "api_key", provider: "openai", key: "local-key" } },
        usageStats: { [LOCAL_ID]: { cooldownUntil } },
      },
      childAgentDir,
      saveOptions,
    );
    return ensureAuthProfileStore(childAgentDir);
  }

  function connectPersonalAccount(ownerProfileId: string): string {
    return connectUserModelAccount({
      ownerProfileId,
      credential: { type: "token", provider: "anthropic", token: "synthetic-personal-token" },
      assertCurrent() {},
    }).authProfileId;
  }

  const fail = (
    store: AuthProfileStore,
    profileId: string,
    reason: "rate_limit" | "timeout",
    agentDir = childAgentDir,
  ) => markAuthProfileFailure({ store, profileId, reason, agentDir });
  const succeed = (
    store: AuthProfileStore,
    profileId: string,
    provider = "openai",
    agentDir = childAgentDir,
  ) => markAuthProfileSuccess({ store, profileId, provider, agentDir });

  it.each(["shared", "inherited", "personal"] as const)(
    "keeps a newer %s success over an older exhausted WHAM reply",
    async (owner) => {
      writeMainStore();
      const credential = createMainStore().profiles[PRIMARY_ID]!;
      const profileId =
        owner === "personal"
          ? connectUserModelAccount({
              ownerProfileId: ensureProfileForEmail("quota@example.test").id,
              credential,
              assertCurrent() {},
            }).authProfileId
          : PRIMARY_ID;
      const agentDir = owner === "shared" ? mainAgentDir : childAgentDir;
      const store = ensureAuthProfileStore(agentDir, { profileId });
      const readStats = () =>
        owner === "personal"
          ? readUserModelAuthProfile(profileId)?.usageStats
          : loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[profileId];
      const exhausted = () =>
        Response.json({
          rate_limit: {
            limit_reached: true,
            primary_window: { used_percent: 100, reset_after_seconds: 3600 },
          },
        });
      const arrived = createDeferredCore();
      const reply = createDeferredCore<Response>();
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
        arrived.resolve();
        return reply.promise;
      });
      const observedAt = Date.now() - 60_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(observedAt);
      const olderFailure = fail(store, profileId, "rate_limit", agentDir);
      void olderFailure.catch(() => {});
      try {
        await awaitGateBeforeSettlement(arrived.promise, olderFailure, "WHAM probe did not start");
        clock.mockRestore();
        await succeed(store, profileId, "openai", agentDir);
        const success = readStats();
        expect(success?.lastProbeAt).toBeGreaterThan(observedAt);
        reply.resolve(exhausted());
        await olderFailure;
        expect(readStats()).toEqual(success);
        expect(store.usageStats?.[profileId]).toEqual(success);

        fetch.mockResolvedValueOnce(exhausted());
        await fail(store, profileId, "rate_limit", agentDir);
        expect(readStats()).toMatchObject({
          blockedReason: "subscription_limit",
          blockedSource: "wham",
        });
      } finally {
        clock.mockRestore();
        reply.resolve(exhausted());
        await olderFailure;
      }
    },
  );

  it("settles only the checked model's cooldown in the inherited credential owner", async () => {
    const until = Date.now() + 3_600_000;
    const history = {
      errorCount: 2,
      failureCounts: { timeout: 2 },
      lastRateLimitAt: until - 3_600_000,
      blockedUntil: until,
      blockedModel: "other",
      blockedScope: "model" as const,
      blockedReason: "subscription_limit" as const,
    };
    const cooldown = {
      cooldownModel: "checked",
      cooldownReason: "rate_limit" as const,
      cooldownUntil: until,
      rateLimitReset: { model: "checked", at: until },
    };
    const usageStats = { [PRIMARY_ID]: { ...cooldown, ...history }, [BACKUP_ID]: cooldown };
    const token = {
      type: "token",
      provider: "openai",
      tokenRef: { source: "env", provider: "default", id: "FIXTURE_TOKEN" },
    } as const;
    const store = createMainStore();
    store.profiles[PRIMARY_ID] = token;
    writeMainStore({ ...store, usageStats });
    const runtime = ensureAuthProfileStore(childAgentDir);
    runtime.profiles[PRIMARY_ID] = { ...token, token: "synthetic-resolved-value" };
    const probe = prepareAuthProfileModelProbe({
      store: runtime,
      agentDir: childAgentDir,
      profileId: PRIMARY_ID,
      modelId: "checked",
    });
    assert("settle" in probe, "expected the selected model cooldown to be recoverable");
    expect(probe.authStore.usageStats?.[PRIMARY_ID]).toEqual(history);
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.usageStats).toEqual(usageStats);
    const replaced = { ...token, tokenRef: { ...token.tokenRef, id: "REPLACEMENT_TOKEN" } };
    writeMainStore({
      ...store,
      profiles: { ...store.profiles, [PRIMARY_ID]: replaced },
      usageStats,
    });
    await expect(probe.settle()).rejects.toThrow("changed during the check");
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.usageStats).toEqual(usageStats);
    writeMainStore({ ...store, usageStats });
    await probe.settle();
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.profiles[PRIMARY_ID]).toEqual(token);
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.usageStats).toEqual({
      [PRIMARY_ID]: history,
      [BACKUP_ID]: cooldown,
    });
    expect(loadPersistedAuthProfileStore(childAgentDir)?.usageStats?.[PRIMARY_ID]).toBeUndefined();
  });

  it("settles after the checked account renews its token, but not after an account swap", async () => {
    const oauth = {
      type: "oauth" as const,
      provider: "openai",
      accountId: "checked-account",
      access: "synthetic-access",
      refresh: "synthetic-refresh",
      expires: Date.now() + 60_000,
    };
    const usageStats = {
      [PRIMARY_ID]: {
        cooldownModel: "checked",
        cooldownReason: "rate_limit" as const,
        cooldownUntil: Date.now() + 3_600_000,
      },
    };
    const write = (profile: typeof oauth) =>
      writeMainStore({ version: 1, profiles: { [PRIMARY_ID]: profile }, usageStats });
    write(oauth);
    const probe = prepareAuthProfileModelProbe({
      store: ensureAuthProfileStore(childAgentDir),
      agentDir: childAgentDir,
      profileId: PRIMARY_ID,
      modelId: "checked",
    });
    assert("settle" in probe, "expected the selected model cooldown to be recoverable");
    write({ ...oauth, accountId: "other-account", access: "synthetic-other" });
    await expect(probe.settle()).rejects.toThrow("changed during the check");
    write({ ...oauth, access: "synthetic-renewed", refresh: "synthetic-renewed-refresh" });
    await probe.settle();
    const saved = loadPersistedAuthProfileStore(mainAgentDir)!;
    expect(isProfileInCooldown(saved, PRIMARY_ID, undefined, "checked")).toBe(false);
  });

  it("settles the checked model after sibling traffic without losing newer usage", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const setup = async () => {
      writeMainStore({
        version: 1,
        profiles: { [PRIMARY_ID]: { type: "api_key", provider: "openai", key: "synthetic-key" } },
      });
      const store = ensureAuthProfileStore(mainAgentDir);
      const target = { store, profileId: PRIMARY_ID, agentDir: mainAgentDir };
      const limit = (modelId: string, retryAfterMs: number) =>
        markAuthProfileFailure({ ...target, modelId, reason: "rate_limit", retryAfterMs });
      await limit("checked", 60_000);
      const probe = prepareAuthProfileModelProbe({
        ...target,
        store: ensureAuthProfileStore(mainAgentDir),
        modelId: "checked",
      });
      assert("settle" in probe, "expected the selected model cooldown to be recoverable");
      return { probe, target, limit };
    };
    const saved = () => loadPersistedAuthProfileStore(mainAgentDir)!;
    const cooling = (modelId: string) =>
      isProfileInCooldown(saved(), PRIMARY_ID, undefined, modelId);

    const active = await setup();
    clock.mockReturnValue(start + 1_000);
    await markAuthProfileSuccess({ ...active.target, provider: "openai", modelId: "sibling" });
    await active.limit("limited", 120_000);
    expect([cooling("checked"), cooling("limited")]).toEqual([true, true]);
    await active.probe.settle();
    expect([cooling("checked"), cooling("limited")]).toEqual([false, true]);
    expect(saved().usageStats?.[PRIMARY_ID]?.lastUsed).toBe(start + 1_000);

    clock.mockReturnValue(start);
    const relimited = await setup();
    await relimited.limit("checked", 180_000);
    await expect(relimited.probe.settle()).rejects.toThrow("changed during the check");
    expect(cooling("checked")).toBe(true);

    const blocked = await setup();
    await markAuthProfileBlockedUntil({
      ...blocked.target,
      blockedUntil: start + 180_000,
      source: "wham",
    });
    await expect(blocked.probe.settle()).rejects.toThrow("changed during the check");
    expect(cooling("checked")).toBe(true);

    const expired = await setup();
    clock.mockReturnValue(start + 61_000);
    await expired.probe.settle();
    expect(cooling("checked")).toBe(false);
  });

  it("retains shared provider floors after an owner reload without cooling sibling models", async () => {
    const profileId = "anthropic:limited";
    const modelId = "checked";
    writeMainStore({
      version: 1,
      profiles: { [profileId]: { type: "token", provider: "anthropic", token: "fixture-token" } },
    });
    const store = ensureAuthProfileStore(childAgentDir);
    const target = { store, profileId, modelId, agentDir: childAgentDir };
    let until = 0;
    for (const [message, retryAfterMs, shared] of [
      ["429 Too many requests", 60_000, false],
      ["429 Workspace request limit exceeded", 0, false],
      ["429 Workspace request limit exceeded", 30_000, true],
      ["429 Provider-wide rate limit exceeded", 120_000, true],
      ["429 Too many requests", 180_000, true],
    ] as const) {
      await markAuthProfileFailure({ ...target, reason: "rate_limit", message, retryAfterMs });
      const reloaded = loadPersistedAuthProfileStore(mainAgentDir)!;
      const stats = reloaded.usageStats![profileId]!;
      until = Math.max(until, stats.lastRateLimitAt! + retryAfterMs);
      expect(stats.cooldownUntil).toBe(until);
      expect(getStoredRateLimitReset(reloaded, [profileId], modelId).rateLimitResetAt).toBe(until);
      expect(isProfileInCooldown(reloaded, profileId, undefined, modelId)).toBe(true);
      expect(isProfileInCooldown(reloaded, profileId, undefined, "sibling")).toBe(false);
      const probe = prepareAuthProfileModelProbe({ ...target, store: reloaded });
      expect(isProfileInCooldown(probe.authStore, profileId, undefined, modelId)).toBe(shared);
      expect("settle" in probe).toBe(!shared);
    }
  });

  it.each(["rate_limit", "timeout", "model_not_found"] as const)(
    "respects a sibling shared reset after %s and an owner reload",
    async (reason) => {
      const profileId = "anthropic:limited";
      writeMainStore({
        version: 1,
        profiles: { [profileId]: { type: "token", provider: "anthropic", token: "fixture-token" } },
      });
      const target = {
        store: ensureAuthProfileStore(childAgentDir),
        profileId,
        agentDir: childAgentDir,
      };
      const record = (modelId: string, message: string, retryAfterMs: number) =>
        markAuthProfileFailure({ ...target, modelId, reason: "rate_limit", message, retryAfterMs });
      const check = () => {
        const store = loadPersistedAuthProfileStore(mainAgentDir)!;
        expect(isProfileInCooldown(store, profileId, undefined, "healthy")).toBe(false);
        expect(isProfileInCooldown(store, profileId, undefined, "checked")).toBe(true);
        return prepareAuthProfileModelProbe({ ...target, store, modelId: "checked" });
      };
      await record("limited", "429 Workspace request limit exceeded", 60_000);
      const sharedUntil =
        loadPersistedAuthProfileStore(mainAgentDir)!.usageStats![profileId]!.cooldownUntil!;
      if (reason !== "rate_limit") {
        await markAuthProfileFailure({ ...target, modelId: "limited", reason });
        expect(loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[profileId]).toMatchObject({
          cooldownReason: reason,
          rateLimitReset: { at: sharedUntil },
        });
      }
      await record("checked", "429 Too many requests", 10_000);
      expect(isProfileInCooldown(check().authStore, profileId, undefined, "checked")).toBe(true);
      await record("checked", "429 Too many requests", 180_000);
      await record("limited", "429 Too many requests", 120_000);
      const blocked = check();
      expect("settle" in blocked).toBe(false);
      vi.spyOn(Date, "now").mockReturnValue(sharedUntil);
      const allowed = check();
      expect(isProfileInCooldown(allowed.authStore, profileId, undefined, "limited")).toBe(true);
      expect("settle" in allowed).toBe(true);
      expect(isProfileInCooldown(allowed.authStore, profileId, undefined, "checked")).toBe(false);
    },
  );

  it("keeps selected personal health in its owner without publishing credentials or selection", async () => {
    writeMainStore();
    const owner = ensureProfileForEmail("alice@example.test");
    const aliceId = connectPersonalAccount(owner.id);
    const bobId = connectPersonalAccount(ensureProfileForEmail("bob@example.test").id);
    const turnStore = ensureAuthProfileStore(childAgentDir, { profileId: aliceId });
    expect(turnStore.profiles[aliceId]?.provider).toBe("anthropic");
    expect(turnStore.profiles[bobId]).toBeUndefined();

    const concurrent = ensureAuthProfileStore(childAgentDir, { profileId: aliceId });
    const changes = vi.fn();
    const stop = personalSignInChanges.subscribe(changes);
    try {
      const reject = () =>
        markAuthProfileFailure({
          store: turnStore,
          profileId: aliceId,
          reason: "auth_permanent",
          agentDir: childAgentDir,
        });
      await reject();
      expect(readUserModelAuthProfile(aliceId)?.usageStats?.signInRejected).toBe(true);
      expect(changes).toHaveBeenCalledOnce();
      await succeed(concurrent, aliceId, "anthropic");
      expect(changes).toHaveBeenCalledTimes(2);
      await reject();
      expect(changes).toHaveBeenCalledTimes(3);
      await succeed(turnStore, aliceId, "anthropic");
      changes.mockClear();
      await fail(turnStore, aliceId, "timeout");
      expect(readUserModelAuthProfile(aliceId)?.usageStats?.cooldownUntil).toBeTypeOf("number");
      await succeed(turnStore, aliceId, "anthropic");
      expect(changes).not.toHaveBeenCalled();
    } finally {
      stop();
    }
    expect(readUserModelAuthProfile(aliceId)?.usageStats).toMatchObject({
      errorCount: 0,
      lastUsed: expect.any(Number),
    });
    expect(readUserModelAuthProfile(aliceId)?.usageStats?.cooldownUntil).toBeUndefined();
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[aliceId]).toBeUndefined();

    turnStore.order = { ...turnStore.order, anthropic: [aliceId] };
    turnStore.lastGood = { anthropic: aliceId };
    saveAuthProfileStore(turnStore, childAgentDir, {
      filterExternalAuthProfiles: false,
      preserveOrderProfileIds: [aliceId],
      preserveStateProfileIds: [aliceId],
    });
    const persistedChild = loadPersistedAuthProfileStore(childAgentDir);
    expect(persistedChild?.profiles[aliceId]).toBeUndefined();
    expect(persistedChild?.usageStats?.[aliceId]).toBeUndefined();
    expect(persistedChild?.order?.anthropic).toBeUndefined();
    expect(persistedChild?.lastGood?.anthropic).toBeUndefined();

    setRuntimeAuthProfileStoreSnapshot(turnStore, childAgentDir);
    expect(ensureAuthProfileStore(childAgentDir).profiles[aliceId]).toBeUndefined();
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: childAgentDir, store: turnStore }]);
    expect(ensureAuthProfileStore(childAgentDir).profiles[aliceId]).toBeUndefined();
  });

  it("preserves shared custom IDs across storage, publication, and bookkeeping", async () => {
    const profileId = "personal:work";
    writeMainStore();
    const owner = ensureProfileForEmail("missing-account@example.test");
    const missingId = `personal:${owner.id}:${randomUUID()}`;
    const shared: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: { type: "api_key", provider: "anthropic", key: "synthetic-shared-key" },
      },
      order: { anthropic: [profileId] },
      lastGood: { anthropic: profileId },
      usageStats: { [profileId]: { lastUsed: 1 } },
    };
    const contaminated: AuthProfileStore = {
      ...shared,
      profiles: {
        ...shared.profiles,
        [missingId]: { type: "api_key", provider: "xai", key: "synthetic-stale-private-copy" },
      },
      order: { ...shared.order, xai: [missingId] },
      lastGood: { ...shared.lastGood, xai: missingId },
      usageStats: { ...shared.usageStats, [missingId]: { lastUsed: 2 } },
    };
    writePersistedAuthProfileStoreRaw({ version: 1, profiles: contaminated.profiles });
    writePersistedAuthProfileStateRaw({
      version: 1,
      order: contaminated.order,
      lastGood: contaminated.lastGood,
      usageStats: contaminated.usageStats,
    });
    closeOpenClawStateDatabaseForTest();

    const expectSharedOnly = (store: AuthProfileStore | null | undefined) => {
      expect(store?.profiles).toEqual(shared.profiles);
      expect(store?.order).toEqual(shared.order);
      expect(store?.lastGood).toEqual(shared.lastGood);
      expect(store?.usageStats).toEqual(shared.usageStats);
    };
    const loaded = ensureAuthProfileStore(mainAgentDir);
    expectSharedOnly(loaded);
    expect(findPersistedAuthProfileCredential({ profileId })).toEqual(shared.profiles[profileId]);
    expect(findPersistedAuthProfileCredential({ profileId: missingId })).toBeUndefined();

    saveAuthProfileStore(contaminated, mainAgentDir, {
      filterExternalAuthProfiles: false,
      syncExternalCli: false,
      preserveOrderProfileIds: [profileId, missingId],
      preserveStateProfileIds: [profileId, missingId],
    });
    closeOpenClawStateDatabaseForTest();
    expectSharedOnly(loadPersistedAuthProfileStore(mainAgentDir));
    setRuntimeAuthProfileStoreSnapshot(contaminated, mainAgentDir);
    expectSharedOnly(ensureAuthProfileStore(mainAgentDir));
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: mainAgentDir, store: contaminated }]);
    expectSharedOnly(ensureAuthProfileStore(mainAgentDir));

    await succeed(loaded, profileId, "anthropic", mainAgentDir);
    expect(
      loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[profileId]?.lastUsed,
    ).toBeGreaterThan(1);
    await removeAuthProfilesAcrossOwnerStores({
      profileIds: [profileId],
      agentDir: mainAgentDir,
    });
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.profiles[profileId]).toBeUndefined();
  });

  it("does not carry personal credentials into isolated auth scopes", async () => {
    const personalId = connectPersonalAccount(ensureProfileForEmail("alice@example.test").id);
    expect(
      withEnvOnlyAuthProfileStore(
        () => ensureAuthProfileStore(childAgentDir, { profileId: personalId }).profiles[personalId],
      ),
    ).toBeUndefined();
    await withAuthProfileStoreAgentDir(childAgentDir, rootDir, () => {
      expect(
        ensureAuthProfileStore(childAgentDir, { profileId: personalId }).profiles[personalId],
      ).toBeUndefined();
      expect(
        findPersistedAuthProfileCredential({ agentDir: childAgentDir, profileId: personalId }),
      ).toBeUndefined();
    });
  });

  it("rejects personal account removal through the shared CLI boundary without deleting shared profiles", async () => {
    writeMainStore();
    const personalId = connectPersonalAccount(ensureProfileForEmail("alice@example.test").id);

    await expect(
      removeAuthProfilesAcrossOwnerStores({
        agentDir: mainAgentDir,
        profileIds: [PRIMARY_ID, personalId],
      }),
    ).rejects.toThrow(
      "Personal model accounts are managed in Settings → Profile → Connected accounts",
    );
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.profiles[PRIMARY_ID]).toBeDefined();
    expect(readUserModelAuthProfile(personalId)?.credential).toBeDefined();
  });

  it.each(["first", "second"])(
    "keeps sibling waits when a quota block replaces the %s model hold",
    async (modelId) => {
      const now = Date.now();
      const sibling = modelId === "first" ? "second" : "first";
      const siblingUntil = now + (sibling === "first" ? 120_000 : 60_000);
      const store = createMainStore();
      store.usageStats = {
        [PRIMARY_ID]: {
          cooldownModel: "first",
          cooldownReason: "rate_limit",
          cooldownUntil: now + 120_000,
          rateLimitReset: { at: now + 120_000, model: "first" },
          otherModelCooldowns: [{ model: "second", at: now + 60_000, reason: "timeout" }],
        },
      };
      writeMainStore(store);
      const target = {
        store: ensureAuthProfileStore(childAgentDir),
        profileId: PRIMARY_ID,
        agentDir: childAgentDir,
      };
      await markAuthProfileBlockedUntil({
        ...target,
        blockedUntil: now + 30_000,
        source: "codex_rate_limits",
        modelId,
      });
      const read = () => loadPersistedAuthProfileStore(mainAgentDir)!;
      const saved = read();
      expect(isProfileInCooldown(saved, PRIMARY_ID, now, modelId)).toBe(true);
      expect(isProfileInCooldown(saved, PRIMARY_ID, now + 30_000, modelId)).toBe(false);
      expect(isProfileInCooldown(saved, PRIMARY_ID, siblingUntil - 1, sibling)).toBe(true);
      expect(isProfileInCooldown(saved, PRIMARY_ID, siblingUntil, sibling)).toBe(false);
      expect(isProfileInCooldown(saved, PRIMARY_ID, now, "healthy")).toBe(false);
      await markAuthProfileSuccess({ ...target, provider: "openai", modelId: "healthy" });
      const recovered = read();
      expect(isProfileInCooldown(recovered, PRIMARY_ID, now, modelId)).toBe(true);
      expect(isProfileInCooldown(recovered, PRIMARY_ID, now, sibling)).toBe(true);
    },
  );

  it("keeps a saved rejection when a quota block replaces the cooldown", async () => {
    const store = createMainStore();
    store.usageStats = {
      [PRIMARY_ID]: { cooldownReason: "auth_permanent", cooldownUntil: Date.now() + 60_000 },
    };
    writeMainStore(store);
    const read = () => loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID];
    const target = ensureAuthProfileStore(childAgentDir);
    const blockedUntil = Date.now() + 120_000;
    await markAuthProfileBlockedUntil({
      store: target,
      profileId: PRIMARY_ID,
      blockedUntil,
      source: "codex_rate_limits",
      agentDir: childAgentDir,
      modelId: "limited",
    });
    expect(read()?.cooldownReason).toBeUndefined();
    expect(read()).toMatchObject({ blockedUntil, signInRejected: true });
    const revision = () => getRuntimeAuthProfileStoreMetadataRevision(mainAgentDir);
    const rejected = revision();
    const useOtherModel = () =>
      markAuthProfileSuccess({
        store: target,
        profileId: PRIMARY_ID,
        provider: "openai",
        agentDir: childAgentDir,
        modelId: "available",
      });
    await useOtherModel();
    expect(read()?.signInRejected).toBeUndefined();
    expect(read()?.blockedUntil).toBe(blockedUntil);
    const recovered = revision();
    expect(recovered).toBeGreaterThan(rejected);
    await useOtherModel();
    expect(revision()).toBe(recovered);
  });

  it("keeps an inherited primary blocked for the next child run", async () => {
    writeMainStore();
    const localCooldownUntil = Date.now() + 30 * 60 * 1000;
    const childStore = createChildStore(localCooldownUntil);
    const blockedUntil = Date.now() + 60 * 60 * 1000;

    await markAuthProfileBlockedUntil({
      store: childStore,
      profileId: PRIMARY_ID,
      blockedUntil,
      source: "codex_rate_limits",
      agentDir: childAgentDir,
      modelId: "gpt-5.6-sol",
    });

    expect(childStore.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localCooldownUntil);
    const persistedChild = loadPersistedAuthProfileStore(childAgentDir);
    expect(persistedChild?.profiles[PRIMARY_ID]).toBeUndefined();
    expect(persistedChild?.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localCooldownUntil);

    clearRuntimeAuthProfileStoreSnapshots();
    const nextRunStore = ensureAuthProfileStore(childAgentDir);
    expect({
      ownerBlockedUntil:
        loadPersistedAuthProfileStore(mainAgentDir)?.usageStats?.[PRIMARY_ID]?.blockedUntil,
      nextRunOrder: resolveAuthProfileOrder({ store: nextRunStore, provider: "openai" }),
    }).toEqual({
      ownerBlockedUntil: blockedUntil,
      nextRunOrder: [BACKUP_ID, LOCAL_ID, PRIMARY_ID],
    });
  });

  it("honors an earlier authenticated quota reset without releasing other profiles", async () => {
    const now = Date.now();
    const resetAt = Math.ceil(now / 1000) + 60;
    const mainStore = createMainStore();
    mainStore.usageStats = {
      [PRIMARY_ID]: {
        blockedUntil: now + 6 * 60 * 60_000,
        blockedReason: "subscription_limit",
        blockedSource: "wham",
      },
    };
    writeMainStore(mainStore);
    const localUntil = now + 12 * 60 * 60_000;
    const store = createChildStore(localUntil);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 100, reset_at: resetAt },
        },
      }),
    );

    await fail(store, PRIMARY_ID, "rate_limit");

    clearRuntimeAuthProfileStoreSnapshots();
    const next = ensureAuthProfileStore(childAgentDir);
    expect(next.usageStats?.[PRIMARY_ID]?.blockedUntil).toBe(resetAt * 1000);
    expect(isProfileInCooldown(next, PRIMARY_ID, resetAt * 1000 - 1)).toBe(true);
    expect(isProfileInCooldown(next, PRIMARY_ID, resetAt * 1000)).toBe(false);
    expect(isProfileInCooldown(next, LOCAL_ID, resetAt * 1000)).toBe(true);
    expect(next.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localUntil);
    expect(resolveAuthProfileOrder({ store: next, provider: "openai" })[0]).toBe(BACKUP_ID);
    vi.spyOn(Date, "now").mockReturnValue(resetAt * 1000);
    expect(resolveAuthProfileOrder({ store: next, provider: "openai" })[0]).toBe(PRIMARY_ID);
    expect(loadPersistedAuthProfileStore(mainAgentDir)?.profiles).toEqual(mainStore.profiles);
  });

  it("clears inherited health without changing selection ownership", async () => {
    const lastUsed = Date.now() - 60_000;
    const mainStore = createMainStore();
    mainStore.lastGood = { openai: BACKUP_ID };
    mainStore.usageStats = {
      [PRIMARY_ID]: {
        lastUsed,
        errorCount: 12,
        failureCounts: { timeout: 12 },
        lastRateLimitAt: lastUsed,
        cooldownUntil: Date.now() + 60_000,
        cooldownReason: "rate_limit",
        cooldownClassification: "wham_token_expired",
      },
    };
    writeMainStore(mainStore);
    const localCooldownUntil = Date.now() + 30_000;
    const childStore = createChildStore(localCooldownUntil);

    await succeed(childStore, PRIMARY_ID);

    const persistedMain = loadPersistedAuthProfileStore(mainAgentDir);
    expect(persistedMain?.lastGood?.openai).toBe(BACKUP_ID);
    expect(persistedMain?.usageStats?.[PRIMARY_ID]).toMatchObject({
      lastUsed,
      lastInheritedUse: expect.any(Number),
      errorCount: 0,
    });
    for (const field of [
      "failureCounts",
      "lastRateLimitAt",
      "cooldownUntil",
      "cooldownClassification",
    ]) {
      expect(persistedMain?.usageStats?.[PRIMARY_ID]).not.toHaveProperty(field);
    }
    expect(childStore.usageStats?.[LOCAL_ID]?.cooldownUntil).toBe(localCooldownUntil);
    expect(childStore.usageStats?.[PRIMARY_ID]).toMatchObject({
      errorCount: 0,
      failureCounts: undefined,
      cooldownUntil: undefined,
    });
    const persistedChild = loadPersistedAuthProfileStore(childAgentDir);
    expect(persistedChild?.profiles[PRIMARY_ID]).toBeUndefined();
    expect(persistedChild?.usageStats?.[PRIMARY_ID]).toBeUndefined();
    expect(persistedChild?.lastGood?.openai).toBeUndefined();
  });
});
