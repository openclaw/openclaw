import { MAX_DATE_TIMESTAMP_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { FILE_LOCK_TIMEOUT_ERROR_CODE } from "../../infra/file-lock.js";
import { setLoggerOverride } from "../../logging/logger.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createApiKeyCredential,
  createAuthProfileUsageStore as makeStore,
} from "./credential-fixtures.test-support.js";
import {
  appendOAuthRefreshCleanupErrors,
  markOAuthRefreshFailureSettled,
  OAuthManagerRefreshError,
  OAuthRefreshFailureError,
  OAuthRefreshOwnerError,
} from "./oauth-refresh-failure.js";
import { buildRefreshContentionError } from "./oauth-refresh-lock-errors.js";
import { createFailedOAuthRefreshFence, createOAuthRefreshFence } from "./oauth-refresh-marker.js";
import { OAuthRefreshObserverTimeoutError } from "./oauth-refresh-observation.js";
import * as oauth from "./oauth.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";
import type { AuthProfileStore, ProfileUsageStats } from "./types.js";
import {
  mockLockedUpdateForStore,
  mockLockedUpdatesForStore,
  resetAuthProfileUsageMocks,
  storeMocks,
  usageMocks,
} from "./usage-fixture.test-support.js";
import { getStoredRateLimitReset } from "./usage-state.js";
import {
  isProfileInCooldown,
  markAuthProfileBlockedUntil,
  markAuthProfileFailure,
  maybeReprobeWhamBlockedProfiles,
  reconcileAuthProfileQuotaBlocks,
  resolveProfilesUnavailableReason,
} from "./usage.js";
import { testing as authProfileUsageTesting } from "./usage.test-support.js";

const codexId = "openai:default";
const anthropicId = "anthropic:default";
const copilotId = "github-copilot:github";
const testNow = 1_700_000_000_000;
type FailureReason = Parameters<typeof markAuthProfileFailure>[0]["reason"];
const codexStore = (stats?: ProfileUsageStats) =>
  makeStore(stats === undefined ? undefined : { [codexId]: stats });
const blockedStats = (now: number): ProfileUsageStats => ({
  blockedUntil: now + 86_400_000,
  blockedReason: "subscription_limit",
  blockedSource: "wham",
});
function oauthProfile(store: AuthProfileStore, profileId = codexId) {
  const profile = store.profiles[profileId];
  if (profile?.type !== "oauth") {
    throw new Error("expected OAuth fixture");
  }
  return profile;
}
function resolvedCredential(credential: ReturnType<typeof oauthProfile>, profileId = codexId) {
  return {
    apiKey: credential.access,
    provider: "openai",
    profileId,
    profileType: "oauth" as const,
    credential,
    readCurrentCredential: null,
  };
}
const whamWindow = (used_percent: number, reset_after_seconds: number) => ({
  used_percent,
  reset_after_seconds,
});
const whamResponse = (
  limit_reached: boolean,
  primary_window?: ReturnType<typeof whamWindow>,
  secondary_window?: ReturnType<typeof whamWindow>,
) => ({
  account_id: "acct_test_123",
  user_id: "user-a",
  rate_limit: { limit_reached, primary_window, secondary_window },
});
function expiredQuota(now: number, stats = blockedStats(now)) {
  const store = codexStore(stats);
  const profile = oauthProfile(store);
  const expires = profile.expires;
  profile.expires = now - 1;
  return {
    store,
    profile,
    expires,
    refreshed: { ...profile, access: "refreshed-access", expires: now + 3_600_000 },
  };
}
function reprobe(
  store: AuthProfileStore,
  options: Partial<Omit<Parameters<typeof maybeReprobeWhamBlockedProfiles>[0], "store">> = {},
) {
  return maybeReprobeWhamBlockedProfiles({
    profileIds: [codexId],
    agentDir: "/tmp/quota-owner",
    ...options,
    store,
  });
}
const fetchMock = vi.hoisted(() => vi.fn());
const resolveApiKeyForProfileMock = vi.hoisted(() =>
  vi.fn<typeof import("./oauth.js").resolveApiKeyForProfileInternal>(),
);

let resolveApiKeyForProfileSpy:
  | MockInstance<typeof oauth.resolveApiKeyForProfileInternal>
  | undefined;

// mock-isolation: Exercise quota planning and the real reducer without persistence workers.
vi.mock("./usage-write.js", async () => ({
  withAuthProfileUsage: (await import("./usage-fixture.test-support.js")).usageMocks
    .withAuthProfileUsage,
}));
// mock-isolation: Keep native auth-store I/O outside the in-memory quota fixture.
vi.mock(
  "./store-runtime.js",
  async () => (await import("./usage-fixture.test-support.js")).storeMocks,
);

beforeEach(() => {
  for (const mock of [...Object.values(storeMocks), fetchMock, resolveApiKeyForProfileMock]) {
    mock.mockReset();
  }
  storeMocks.resolvePersistedAuthProfileOwnerAgentDirAsync.mockImplementation(
    async (params: { agentDir?: string }) => params.agentDir,
  );
  resetAuthProfileUsageMocks();
  resolveApiKeyForProfileSpy = vi
    .spyOn(oauth, "resolveApiKeyForProfileInternal")
    .mockImplementation(resolveApiKeyForProfileMock);
  vi.stubGlobal("fetch", fetchMock);
  storeMocks.updateAuthProfileStoreWithLock.mockResolvedValue({ version: 1, profiles: {} });
});

afterEach(() => {
  resolveApiKeyForProfileSpy?.mockRestore();
  resolveApiKeyForProfileSpy = undefined;
  authProfileUsageTesting.resetWhamReprobeStateForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function atTime(time: number, run: () => Promise<void>) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  try {
    await run();
  } finally {
    clock.mockRestore();
  }
}
async function markFailureAt(store: AuthProfileStore, reason: FailureReason, time: number) {
  mockLockedUpdateForStore(store);
  await atTime(time, () => markAuthProfileFailure({ store, profileId: anthropicId, reason }));
}

describe("failure retry windows (#23516)", () => {
  it.each([
    [2_000, 2_000],
    [172_800_000, 172_800_000],
    [undefined, undefined],
    [0, undefined],
    [Infinity, undefined],
    [Number.MAX_SAFE_INTEGER, undefined],
  ])(
    "cools a rate limit down only for usable provider timing %s",
    async (retryAfterMs, expected) => {
      const store = makeStore(undefined);
      await atTime(testNow, () =>
        markAuthProfileFailure({
          store,
          profileId: anthropicId,
          reason: "rate_limit",
          retryAfterMs,
        }),
      );
      expect(store.usageStats?.[anthropicId]).toEqual({
        lastRateLimitAt: testNow,
        ...(expected === undefined
          ? {}
          : {
              cooldownUntil: testNow + expected,
              cooldownReason: "rate_limit",
              rateLimitReset: { at: testNow + expected },
            }),
      });
    },
  );

  it("keeps rate limits out of the counters that time other failures", async () => {
    const store = makeStore(undefined);
    await markFailureAt(store, "rate_limit", testNow);
    await markFailureAt(store, "rate_limit", testNow + 1);
    await markFailureAt(store, "timeout", testNow + 2);
    expect(store.usageStats?.[anthropicId]).toMatchObject({
      cooldownReason: "timeout",
      cooldownUntil: testNow + 2 + 30_000,
      errorCount: 1,
      failureCounts: { timeout: 1 },
      lastRateLimitAt: testNow + 1,
    });
  });

  it.each([
    ["keeps active disabledUntil", 20 * 60 * 60 * 1000, 5, 20 * 60 * 60 * 1000],
    ["recomputes expired disabledUntil", -60_000, 2, 10 * 60 * 1000],
  ] as const)("%s on retry", async (_name, offset, failures, expected) => {
    const now = 1_000_000;
    const store = makeStore({
      [anthropicId]: {
        disabledUntil: now + offset,
        disabledReason: "billing",
        errorCount: 5,
        failureCounts: { billing: failures },
        lastFailureAt: now - 60_000,
      },
    });
    await markFailureAt(store, "billing", now);
    expect(store.usageStats?.[anthropicId]?.disabledUntil).toBe(now + expected);
  });

  it.each([
    ["cooldownUntil", "timeout"],
    ["disabledUntil", "billing"],
  ] as const)("keeps recomputed %s inside the valid Date range", async (field, reason) => {
    const store = makeStore({});
    await markFailureAt(store, reason, MAX_DATE_TIMESTAMP_MS);
    expect(store.usageStats?.[anthropicId]?.[field]).toBe(MAX_DATE_TIMESTAMP_MS);
  });
});

describe("markAuthProfileBlockedUntil", () => {
  const model = "gpt-5.4";
  const sibling = "gpt-5.4-mini";
  it.each([
    ["same model stays scoped", false, model, model, [true, false]],
    ["different model widens", false, sibling, undefined, [true]],
    ["profile-wide never narrows", true, model, undefined, [true]],
  ] as const)("%s", async (_name, wide, incomingModel, expectedModel, checks) => {
    const now = Date.parse("2026-05-30T18:00:00.000Z");
    const store = codexStore({
      blockedUntil: now + (wide ? 120_000 : 60_000),
      ...(!wide ? { blockedModel: model, blockedScope: "model" as const } : {}),
      ...(checks.length === 2 ? { cooldownClassification: "wham_token_expired" as const } : {}),
    });
    mockLockedUpdateForStore(store);
    await atTime(now, () =>
      markAuthProfileBlockedUntil({
        store,
        profileId: codexId,
        blockedUntil: now + (wide ? 60_000 : 120_000),
        source: "codex_rate_limits",
        modelId: incomingModel,
      }),
    );
    expect(store.usageStats?.[codexId]).toMatchObject({
      blockedModel: expectedModel,
      blockedScope: expectedModel ? "model" : undefined,
      lastRateLimitAt: now,
      ...(wide ? { blockedUntil: now + 120_000 } : {}),
      ...(checks.length === 2 ? { cooldownClassification: undefined } : {}),
    });
    const models = checks.length === 2 ? [model, sibling] : [sibling];
    expect(models.map((id) => isProfileInCooldown(store, codexId, now, id))).toEqual(checks);
  });

  it("ignores blocked-until updates outside the valid Date range", async () => {
    const store = makeStore({});
    mockLockedUpdateForStore(store);
    await markAuthProfileBlockedUntil({
      store,
      profileId: codexId,
      blockedUntil: Number.MAX_SAFE_INTEGER,
      source: "codex_rate_limits",
    });
    expect(store.usageStats).toEqual({});
    expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
  });
});

it("does not persist unverifiable failures for API-key profiles", async () => {
  const store = makeStore(undefined);
  store.profiles["azure-foundry:default"] = createApiKeyCredential("azure-foundry", "test-key");

  for (const profileId of ["azure-foundry:default", "openai:api-key"]) {
    await markAuthProfileFailure({ store, profileId, reason: "no_error_details" });
  }

  expect(store.usageStats).toBeUndefined();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(usageMocks.withAuthProfileUsage).not.toHaveBeenCalled();
  expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
});

it("drops bookkeeping without an unlocked full-store save", async () => {
  const store = makeStore(undefined);
  const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
  usageMocks.record.mockResolvedValueOnce(null);
  setLoggerOverride({ level: "silent", consoleLevel: "warn" });
  try {
    await markAuthProfileFailure({ store, profileId: anthropicId, reason: "rate_limit" });
    expect(store.usageStats).toBeUndefined();
    expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
    expect(
      consoleWarn.mock.calls.some(([line]) =>
        String(line).includes("dropped auth profile bookkeeping after locked store update failed"),
      ),
    ).toBe(true);
  } finally {
    setLoggerOverride(null);
    consoleWarn.mockRestore();
  }
});

describe("markAuthProfileFailure — WHAM-aware Codex cooldowns", () => {
  function mockWhamResponse(status: number, body?: unknown): void {
    fetchMock.mockResolvedValueOnce(
      new Response(body === undefined ? "{}" : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  }

  async function markCodexFailureAt({
    store = makeStore({}),
    reason = "rate_limit",
    modelId,
    retryAfterMs,
    mockLock = true,
  }: {
    store?: AuthProfileStore;
    reason?: "auth" | "rate_limit" | "no_error_details" | "unknown";
    modelId?: string;
    retryAfterMs?: number;
    mockLock?: boolean;
  } = {}) {
    storeMocks.loadAuthProfileStoreWithoutExternalProfilesAsync.mockResolvedValue(store);
    if (mockLock) {
      mockLockedUpdateForStore(store);
    }
    await atTime(testNow, () =>
      markAuthProfileFailure({ store, profileId: codexId, reason, modelId, retryAfterMs }),
    );
    return store;
  }

  it.each([true, false])(
    "shares expired-credential recovery and waits for quota capacity (available: %s)",
    async (available) => {
      const now = Date.now();
      const blockedUntil = now + 86_400_000;
      const { store, refreshed } = expiredQuota(now);
      const entered = createDeferredCore();
      const release = createDeferredCore();
      resolveApiKeyForProfileMock.mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        store.profiles[codexId] = refreshed;
        return resolvedCredential(refreshed, codexId);
      });
      mockLockedUpdatesForStore(store);
      mockWhamResponse(
        200,
        available ? whamResponse(false) : whamResponse(true, whamWindow(100, 3600)),
      );
      const params = {
        store,
        profileIds: [codexId],
        agentDir: "/tmp/quota-owner",
        cfg: {},
      };
      const probes = [
        maybeReprobeWhamBlockedProfiles(params),
        maybeReprobeWhamBlockedProfiles(params),
      ];
      try {
        await Promise.race([entered.promise, Promise.all(probes)]);
        expect(resolveApiKeyForProfileMock).toHaveBeenCalledOnce();
        expect(resolveApiKeyForProfileMock).toHaveBeenCalledWith(
          expect.objectContaining({
            profileId: codexId,
            agentDir: params.agentDir,
            cfg: params.cfg,
            allowProfileFallback: false,
          }),
          undefined,
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(store.usageStats?.[codexId]?.blockedUntil).toBe(blockedUntil);
      } finally {
        release.resolve();
        await Promise.all(probes);
      }
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer refreshed-access");
      expect(store.profiles[codexId]).toEqual(refreshed);
      if (available) {
        expect(store.usageStats?.[codexId]?.blockedUntil).toBeUndefined();
      } else {
        expect(store.usageStats?.[codexId]?.blockedReason).toBe("subscription_limit");
        expect(store.usageStats?.[codexId]?.blockedUntil).toBeGreaterThan(now);
      }
    },
  );

  it.each([
    ["available", undefined],
    ["limited", testNow + 3_600_000],
    ["second 401", testNow + 86_400_000],
    ["rotated", testNow + 86_400_000],
  ] as const)(
    "shares one forced refresh after WHAM rejects an unexpired token (%s)",
    async (outcome, blockedUntil) => {
      const store = codexStore(blockedStats(testNow));
      const profile = oauthProfile(store);
      const refreshed = { ...profile, access: "renewed" };
      mockLockedUpdatesForStore(store);
      mockWhamResponse(401);
      resolveApiKeyForProfileMock.mockImplementationOnce(async () => {
        store.profiles[codexId] = refreshed;
        return resolvedCredential(refreshed);
      });
      fetchMock.mockImplementationOnce(async () => {
        if (outcome === "rotated") {
          store.profiles[codexId] = { ...refreshed, access: "newer" };
        }
        return outcome === "second 401"
          ? new Response(null, { status: 401 })
          : Response.json(
              outcome === "limited"
                ? whamResponse(true, whamWindow(100, 3600))
                : whamResponse(false),
            );
      });

      await atTime(testNow, async () => {
        await Promise.all([reprobe(store), reprobe(store)]);
      });
      expect(resolveApiKeyForProfileMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          profileId: codexId,
          forceRefresh: true,
          allowProfileFallback: false,
        }),
        profile.access,
      );
      expect(fetchMock.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual([
        `Bearer ${profile.access}`,
        "Bearer renewed",
      ]);
      const stats = store.usageStats?.[codexId];
      expect(stats?.lastProbeAt).toBe(testNow);
      expect(stats?.blockedReason).toBe(outcome === "available" ? undefined : "subscription_limit");
      expect(stats?.blockedUntil).toBe(blockedUntil);
      if (outcome === "rotated") {
        expect(oauthProfile(store).access).toBe("newer");
      }
    },
  );

  it.each([true, false])(
    "keeps a shared WHAM refresh live when one caller stops (peer signal: %s)",
    async (withSignal) => {
      const store = codexStore(blockedStats(Date.now()));
      const stopped = new AbortController();
      const pending = createDeferredCore<Response>();
      const started = createDeferredCore();
      mockLockedUpdatesForStore(store);
      fetchMock.mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
      mockWhamResponse(200, whamResponse(false));
      resolveApiKeyForProfileMock.mockImplementationOnce(async ({ signal }) => {
        signal?.throwIfAborted();
        const refreshed = { ...oauthProfile(store), access: "renewed" };
        store.profiles[codexId] = refreshed;
        return resolvedCredential(refreshed);
      });
      const first = reprobe(store, { signal: stopped.signal });
      const peer = reprobe(store, {
        signal: withSignal ? new AbortController().signal : undefined,
      });
      await started.promise;
      stopped.abort();
      pending.resolve(new Response(null, { status: 401 }));
      await expect(first).rejects.toMatchObject({ name: "AbortError" });
      await peer;
      expect(resolveApiKeyForProfileMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(store.usageStats?.[codexId]?.blockedUntil).toBeUndefined();
    },
  );

  it("does not refresh twice when WHAM rejects the token renewed after local expiry", async () => {
    const { store, refreshed } = expiredQuota(testNow);
    mockLockedUpdatesForStore(store);
    resolveApiKeyForProfileMock.mockImplementationOnce(async () => {
      store.profiles[codexId] = refreshed;
      return resolvedCredential(refreshed);
    });
    mockWhamResponse(401);

    await atTime(testNow, async () => {
      await reprobe(store);
    });
    expect(resolveApiKeyForProfileMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ profileId: codexId, forceRefresh: false }),
      undefined,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1].headers.Authorization).toBe("Bearer refreshed-access");
    expect(store.usageStats?.[codexId]).toEqual({ ...blockedStats(testNow), lastProbeAt: testNow });
  });

  it.each([
    ["invalid_grant", 1],
    ["owned by another process", 1],
    ["pre-claim refresh lock timeout", 1],
    ["settled refresh contention", 1],
    ["unchanged", 1],
    ["403", 0],
    ["replaced before refresh", 0],
  ] as const)(
    "keeps the subscription block and five-minute backoff after %s",
    async (outcome, refreshCalls) => {
      const store = codexStore(blockedStats(testNow));
      mockLockedUpdatesForStore(store);
      fetchMock.mockImplementationOnce(async () => {
        if (outcome === "replaced before refresh") {
          store.profiles[codexId] = { ...oauthProfile(store), access: "replacement" };
        }
        return new Response(null, { status: outcome === "403" ? 403 : 401 });
      });
      if (outcome === "invalid_grant") {
        const failure = new OAuthRefreshFailureError({ provider: "openai", message: outcome });
        markOAuthRefreshFailureSettled(failure);
        resolveApiKeyForProfileMock.mockRejectedValueOnce(failure);
      } else if (outcome === "owned by another process") {
        resolveApiKeyForProfileMock.mockRejectedValueOnce(
          new OAuthRefreshOwnerError({ provider: "openai", profileId: codexId, message: outcome }),
        );
      } else if (
        outcome === "pre-claim refresh lock timeout" ||
        outcome === "settled refresh contention"
      ) {
        const profile = { provider: "openai", profileId: codexId };
        const cause = new OAuthManagerRefreshError({
          profileId: codexId,
          credential: oauthProfile(store),
          refreshedStore: store,
          cause: buildRefreshContentionError({
            ...profile,
            cause: Object.assign(new Error(outcome), {
              code: FILE_LOCK_TIMEOUT_ERROR_CODE,
              lockPath: "oauth-refresh.lock",
            }),
          }),
        });
        const failure = new OAuthRefreshFailureError({ ...profile, message: cause.message, cause });
        if (outcome === "settled refresh contention") {
          markOAuthRefreshFailureSettled(failure);
        }
        resolveApiKeyForProfileMock.mockRejectedValueOnce(failure);
      } else if (outcome === "unchanged") {
        resolveApiKeyForProfileMock.mockResolvedValueOnce(resolvedCredential(oauthProfile(store)));
      }
      const result = await reprobe(store, { now: testNow });
      expect(result).toEqual(
        outcome === "invalid_grant" || outcome === "settled refresh contention"
          ? { requiresAuthPreparation: true }
          : undefined,
      );
      await reprobe(store, { now: testNow + 299_999 });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(resolveApiKeyForProfileMock).toHaveBeenCalledTimes(refreshCalls);
      expect(store.usageStats?.[codexId]).toEqual({
        ...blockedStats(testNow),
        lastProbeAt: testNow,
      });
    },
  );

  it.each(["typed", "compound", "compound contention", "settled", "untyped"] as const)(
    "only treats standalone, unsettled refresh timeouts as inconclusive (%s)",
    async (kind) => {
      const store = codexStore(blockedStats(testNow));
      mockLockedUpdatesForStore(store);
      mockWhamResponse(401);
      const timeout =
        kind === "compound contention"
          ? buildRefreshContentionError({
              provider: "openai",
              profileId: codexId,
              cause: new Error("lock timeout"),
            })
          : new OAuthRefreshObserverTimeoutError("observer deadline");
      const compound = kind === "compound" || kind === "compound contention";
      const cause = new OAuthManagerRefreshError({
        credential: oauthProfile(store),
        profileId: codexId,
        refreshedStore: store,
        cause: compound
          ? appendOAuthRefreshCleanupErrors(timeout, [new Error("reload failed")])
          : kind === "untyped"
            ? new Error(timeout.message)
            : timeout,
      });
      if (kind === "settled") {
        markOAuthRefreshFailureSettled(cause);
      }
      const failure = new OAuthRefreshFailureError({
        provider: "openai",
        profileId: codexId,
        message: cause.message,
        cause,
      });
      if (kind === "settled") {
        markOAuthRefreshFailureSettled(failure);
      }
      resolveApiKeyForProfileMock.mockRejectedValueOnce(failure);
      const result = reprobe(store, { now: testNow });
      if (compound || kind === "untyped") {
        await expect(result).rejects.toBe(failure);
      } else {
        await expect(result).resolves.toEqual(
          kind === "settled" ? { requiresAuthPreparation: true } : undefined,
        );
      }
      await reprobe(store, { now: testNow + 299_999 });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(resolveApiKeyForProfileMock).toHaveBeenCalledOnce();
      expect(store.usageStats?.[codexId]).toEqual({
        ...blockedStats(testNow),
        lastProbeAt: testNow,
      });
    },
  );

  it.each(["replaced credential", "removed credential"] as const)(
    "does not probe an expired recovery after a %s",
    async (change) => {
      const now = Date.now();
      const { store, refreshed } = expiredQuota(now);
      resolveApiKeyForProfileMock.mockImplementation(async () => {
        if (change === "removed credential") {
          delete store.profiles[codexId];
        } else {
          store.profiles[codexId] = { ...refreshed, access: "replacement-access" };
        }
        return resolvedCredential(refreshed, codexId);
      });
      mockLockedUpdatesForStore(store);
      await reprobe(store);
      expect(resolveApiKeyForProfileMock).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats?.[codexId]?.blockedUntil).toBe(now + 86_400_000);
    },
  );

  it("keeps a healthy caller-selected profile omitted from auth order after another refresh fails", async () => {
    const now = Date.now();
    const { store, profile, expires } = expiredQuota(now, {
      blockedUntil: now + 86_400_000,
      blockedReason: "subscription_limit",
    });
    store.profiles["openai:healthy"] = {
      ...profile,
      access: "healthy-access",
      expires,
    };
    const failure = new OAuthRefreshFailureError({
      provider: "openai",
      profileId: codexId,
      message: "refresh rejected",
    });
    markOAuthRefreshFailureSettled(failure);
    resolveApiKeyForProfileMock.mockRejectedValueOnce(failure);
    mockLockedUpdatesForStore(store);
    const dispatch = vi.fn();
    await reprobe(store, {
      profileIds: [codexId, "openai:healthy"],
      cfg: { auth: { order: { openai: [codexId] } } },
    }).then(dispatch);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(store.profiles["openai:healthy"]?.type).toBe("oauth");
    expect(isProfileInCooldown(store, "openai:healthy")).toBe(false);
    expect(isProfileInCooldown(store, "openai:default")).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("joins peer quota work before surfacing an unclassified refresh failure", async () => {
    const now = Date.now();
    const blocked = {
      blockedUntil: now + 86_400_000,
      blockedReason: "subscription_limit" as const,
    };
    const store = makeStore({ [codexId]: blocked, "openai:peer": { ...blocked } });
    const profile = oauthProfile(store, codexId);
    profile.expires = now - 1;
    store.profiles["openai:peer"] = { ...profile };
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const failure = new OAuthRefreshFailureError({
      provider: "openai",
      message: "refresh failed",
      cause: Object.assign(new Error("disk I/O error"), { errcode: 778 }),
    });
    resolveApiKeyForProfileMock.mockImplementation(async ({ profileId }) => {
      if (profileId === "openai:default") {
        throw failure;
      }
      entered.resolve();
      await release.promise;
      const refreshed = { ...profile, access: "peer-access", expires: now + 3_600_000 };
      store.profiles[profileId] = refreshed;
      return resolvedCredential(refreshed, profileId);
    });
    mockLockedUpdatesForStore(store);
    mockWhamResponse(200, whamResponse(false));
    let settled = false;
    const probe = reprobe(store, { profileIds: [codexId, "openai:peer"] });
    const observation = probe
      .catch(() => {})
      .finally(() => {
        settled = true;
      });
    try {
      await Promise.race([entered.promise, observation]);
      expect(settled).toBe(false);
    } finally {
      release.resolve();
      await observation;
    }
    await expect(probe).rejects.toBe(failure);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(store.usageStats?.["openai:peer"]?.blockedUntil).toBeUndefined();
  });

  it.each(["settled error", "unclassified error", "no credential"] as const)(
    "keeps normal auth preparation after credential recovery (%s)",
    async (outcome) => {
      const now = Date.now();
      const profileId = "openai:default";
      const store = makeStore({
        [profileId]: { blockedUntil: now + 86_400_000, blockedReason: "subscription_limit" },
      });
      const profile = oauthProfile(store, profileId);
      profile.expires = now - 1;
      store.profiles = { [profileId]: profile };
      const failure = new OAuthRefreshFailureError({
        provider: "openai",
        profileId,
        message: "refresh failed",
      });
      if (outcome === "settled error") {
        markOAuthRefreshFailureSettled(failure);
      }
      resolveApiKeyForProfileMock.mockImplementationOnce(async () => {
        store.profiles[profileId] = createFailedOAuthRefreshFence(
          createOAuthRefreshFence({ profileId, credential: profile }),
        );
        if (outcome === "no credential") {
          return null;
        }
        throw failure;
      });
      mockLockedUpdatesForStore(store);
      const config: OpenClawConfig = {
        models: {
          providers: { openai: { apiKey: "configured-platform-key", baseUrl: "", models: [] } },
        },
      };
      const params = {
        provider: "openai",
        modelId: "gpt-5.5",
        authProfileStore: store,
        config,
        agentDir: "/tmp/quota-owner",
      };
      const reconciliation =
        outcome === "no credential"
          ? maybeReprobeWhamBlockedProfiles({
              store,
              profileIds: [profileId],
              cfg: config,
              agentDir: params.agentDir,
            })
          : reconcileAuthProfileQuotaBlocks(params);
      if (outcome === "unclassified error") {
        await expect(reconciliation).rejects.toBe(failure);
        return;
      }
      const result = await reconciliation;
      if (outcome === "no credential") {
        expect(result).toEqual({ requiresAuthPreparation: true });
      }
      const { prepareAuthFixture } = await import("../runtime-plan/prepare-auth.test-support.js");
      const prepared = prepareAuthFixture({ ...params, env: {} });
      expect(prepared.attempts).toMatchObject([
        { kind: "direct", requiresPriorProfileAttempt: false },
      ]);
      expect(prepared.plan.credentialSource).toEqual({
        kind: "direct",
        evidence: "provider-config",
        authorization: "declared",
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats?.[profileId]?.blockedUntil).toBe(now + 86_400_000);
    },
  );

  it.each([
    ["acct_test_123", "user-a", true],
    ["other-account", "user-a", false],
    ["acct_test_123", "other-user", false],
    [undefined, "user-a", false],
    ["acct_test_123", undefined, false],
    [undefined, undefined, false],
  ] as const)(
    "reconciles credits for account %s and user %s",
    async (account_id, user_id, clears) => {
      const now = Date.now();
      const store = codexStore(blockedStats(now));
      mockLockedUpdatesForStore(store);
      mockWhamResponse(200, {
        ...whamResponse(true, whamWindow(100, 3_600)),
        credits: { has_credits: true },
        account_id,
        user_id,
      });

      await reprobe(store);
      expect(store.usageStats?.[codexId]?.blockedUntil).toBe(clears ? undefined : now + 86_400_000);
    },
  );

  it.each(["model-a", "model-b"])(
    "applies a model-a restriction to the saved block for %s",
    async (model) => {
      const now = Date.now();
      const store = codexStore({
        ...blockedStats(now),
        blockedModel: model,
        blockedScope: "model",
      });
      mockLockedUpdatesForStore(store);
      mockWhamResponse(200, {
        ...whamResponse(true, whamWindow(100, 3_600)),
        credits: { has_credits: true },
        rate_limit_upsell: { blocked_model_slug: "model-a" },
      });

      await reprobe(store, { forModel: model });
      expect(isProfileInCooldown(store, codexId, now, "model-a")).toBe(model === "model-a");
      expect(isProfileInCooldown(store, codexId, now, "model-b")).toBe(false);
    },
  );

  it("re-arms a stale WHAM block from the latest blocked snapshot", async () => {
    const now = testNow;
    prepareSharedAuthStoreOwnershipForNative();
    const store = codexStore({
      blockedUntil: now + 6 * 24 * 60 * 60 * 1000,
      blockedReason: "subscription_limit",
      blockedSource: "wham",
      blockedModel: "gpt-5.5",
      blockedScope: "model",
    });
    mockWhamResponse(200, whamResponse(true, whamWindow(100, 3_600)));
    mockLockedUpdatesForStore(store);
    await atTime(now, async () => {
      await maybeReprobeWhamBlockedProfiles({
        store,
        profileIds: [codexId],
        forModel: "gpt-5.5",
        now,
      });
      await vi.waitFor(() => {
        expect(store.usageStats?.[codexId]?.blockedUntil).toBe(now + 3_600_000);
      });
    });
    expect(store.usageStats?.[codexId]?.lastProbeAt).toBe(now);
    expect(store.usageStats?.[codexId]?.blockedModel).toBe("gpt-5.5");
    expect(store.usageStats?.[codexId]?.blockedScope).toBe("model");
  });

  const available = whamResponse(false, whamWindow(45, 9_000));
  it("preserves Retry-After when WHAM reports available quota", async () => {
    mockWhamResponse(200, available);
    const store = await markCodexFailureAt({ retryAfterMs: 60_000 });
    expect(store.usageStats?.[codexId]).toMatchObject({
      cooldownReason: "rate_limit",
      cooldownUntil: testNow + 60_000,
    });
  });

  it.each([
    ["fresh available quota", available, undefined, "fresh"],
    ["active provider window", available, 6 * 3_600_000, "cooldown"],
    [
      "team rolling",
      whamResponse(true, whamWindow(100, 7_200), whamWindow(85, 201_600)),
      7_200_000,
      "blocked",
    ],
    [
      "team weekly",
      whamResponse(true, whamWindow(90, 7_200), whamWindow(100, 28_800)),
      28_800_000,
      "blocked",
    ],
  ] as const)("maps %s to the expected cooldown", async (_name, response, expectedMs, state) => {
    const now = testNow;
    const store = makeStore(
      state === "fresh"
        ? undefined
        : {
            [codexId]: {
              cooldownUntil: now + 6 * 60 * 60 * 1000,
              cooldownReason: "rate_limit",
              lastRateLimitAt: now - 1_000,
            },
          },
    );
    mockWhamResponse(200, response);

    await markCodexFailureAt({ store });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toMatchObject([
      "https://chatgpt.com/backend-api/wham/usage",
      {
        method: "GET",
        headers: {
          Authorization: "Bearer codex-access-token",
          "ChatGPT-Account-Id": "acct_test_123",
          originator: "openclaw",
          "User-Agent": expect.stringMatching(/^openclaw\//),
        },
      },
    ]);
    const stats = store.usageStats?.[codexId];
    expect(stats?.lastProbeAt).toBe(now);
    if (state === "blocked") {
      expect(stats?.blockedUntil).toBe(now + (expectedMs ?? 0));
      expect(stats?.blockedReason).toBe("subscription_limit");
      expect(stats?.cooldownUntil).toBeUndefined();
    } else {
      expect(stats?.cooldownUntil).toBe(expectedMs === undefined ? undefined : now + expectedMs);
    }
  });

  it("does not apply a stale WHAM result after the profile changes", async () => {
    const store = makeStore(undefined);
    mockWhamResponse(200, whamResponse(false, whamWindow(45, 9_000)));
    const freshStore = structuredClone(store);
    freshStore.profiles[codexId] = createApiKeyCredential("openai", "rotated-api-key");
    usageMocks.readFresh.mockReturnValueOnce(store).mockReturnValue(freshStore);

    await markCodexFailureAt({ store, reason: "no_error_details", mockLock: false });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.usageStats).toBeUndefined();
    expect(storeMocks.saveAuthProfileStore).not.toHaveBeenCalled();
  });

  it.each([
    [401, 12, "auth", "wham_token_expired"],
    [403, 24, "auth_permanent", "wham_account_dead"],
  ] as const)(
    "persists WHAM HTTP %s auth classification and fallback reason",
    async (status, hours, reason, classification) => {
      const now = testNow;
      mockWhamResponse(status);
      const store = await markCodexFailureAt({ modelId: "gpt-5.6-luna" });
      expect(store.usageStats?.[codexId]?.signInRejected).toBe(status === 403 ? true : undefined);
      expect(store.usageStats?.[codexId]).toMatchObject({
        cooldownUntil: now + hours * 3_600_000,
        cooldownReason: reason,
        cooldownClassification: classification,
        cooldownModel: undefined,
      });
      expect(resolveProfilesUnavailableReason({ store, profileIds: [codexId], now })).toBe(reason);
    },
  );

  it.each(["chatgpt-token-sharing", "chatgpt-identity"])(
    "keeps %s credentials out of Codex quota probes",
    async (authFlow) => {
      const now = testNow;
      const store = makeStore({});
      const profile = oauthProfile(store, codexId);
      profile.authFlow = authFlow;
      mockWhamResponse(401);

      await markCodexFailureAt({ store, retryAfterMs: 30_000 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats?.[codexId]?.cooldownUntil).toBe(now + 30_000);

      const block = {
        blockedUntil: now + 86_400_000,
        blockedReason: "subscription_limit" as const,
      };
      store.usageStats = { [codexId]: { ...block } };
      await maybeReprobeWhamBlockedProfiles({ store, profileIds: [codexId], now });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.usageStats[codexId]).toEqual(block);
    },
  );

  it("skips WHAM probe for locally expired OAuth access tokens", async () => {
    const now = testNow;
    const store = codexStore({ cooldownClassification: "wham_token_expired" });
    const profile = oauthProfile(store, codexId);
    profile.expires = now - 1;
    mockWhamResponse(401);

    await markCodexFailureAt({ store, retryAfterMs: 30_000 });

    expect(fetchMock).not.toHaveBeenCalled();
    const stats = store.usageStats?.[codexId];
    expect(stats?.cooldownUntil).toBe(now + 30_000);
    expect(stats?.cooldownReason).toBe("rate_limit");
    expect(stats?.cooldownClassification).toBeUndefined();
  });

  it.each(["http", "network", "reset_after_seconds", "reset_at"] as const)(
    "falls back from an unusable WHAM %s response",
    async (failure) => {
      const response = new Response("server busy", { status: 500 });
      const cancel =
        failure === "http"
          ? vi.spyOn(response.body!, "cancel").mockResolvedValue(undefined)
          : undefined;
      if (failure === "http") {
        fetchMock.mockResolvedValueOnce(response);
      } else if (failure === "network") {
        fetchMock.mockRejectedValueOnce(new Error("network unavailable"));
      } else {
        mockWhamResponse(200, {
          rate_limit: {
            limit_reached: true,
            primary_window: { used_percent: 100, [failure]: Number.MAX_SAFE_INTEGER },
          },
        });
      }
      const reason = failure === "network" ? "unknown" : "rate_limit";
      const store = await markCodexFailureAt({ reason });
      const stats = store.usageStats?.[codexId];
      expect(stats?.cooldownUntil).toBe(reason === "rate_limit" ? undefined : testNow + 30_000);
      expect(stats?.blockedUntil).toBeUndefined();
      expect(stats?.lastProbeAt).toBe(testNow);
      if (cancel) {
        expect(cancel).toHaveBeenCalledOnce();
      }
    },
  );
});

describe("markAuthProfileFailure — per-model cooldown metadata", () => {
  const now = 1_000_000;
  const sonnet = "claude-sonnet-4.6";
  const activeStats = (reason: FailureReason): ProfileUsageStats => ({
    cooldownUntil: now + 30_000,
    cooldownReason: reason,
    cooldownModel: sonnet,
    errorCount: 1,
    lastFailureAt: now - 1_000,
  });
  it.each([
    ["rate_limit", undefined, sonnet, sonnet, undefined, false],
    ["model_not_found", "model_not_found", sonnet, sonnet, now + 30_000, false],
    ["model_not_found", undefined, sonnet, sonnet, undefined, true],
    ["auth", "rate_limit", "claude-opus-4.6", undefined, undefined, false],
  ] as const)(
    "%s after %s on %s",
    async (reason, previousReason, modelId, expectedModel, until, checkSibling) => {
      const store = makeStore({ [copilotId]: previousReason ? activeStats(previousReason) : {} });
      store.profiles[copilotId] = createApiKeyCredential("github-copilot", "ghu_test");
      if (reason !== "auth") {
        vi.useFakeTimers();
        vi.setSystemTime(now);
      }
      mockLockedUpdateForStore(store);
      await markAuthProfileFailure({
        store,
        profileId: copilotId,
        reason,
        modelId,
        retryAfterMs: 30_000,
      });
      expect(store.usageStats?.[copilotId]).toMatchObject({
        cooldownReason: reason,
        cooldownModel: expectedModel,
        ...(until !== undefined ? { cooldownUntil: until } : {}),
      });
      if (checkSibling) {
        expect(
          [sonnet, "gpt-4.1"].map((id) => isProfileInCooldown(store, copilotId, now, id)),
        ).toEqual([true, false]);
      }
    },
  );

  it("keeps a legacy model hold without inventing a provider reset for it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = makeStore({ [copilotId]: activeStats("rate_limit") });
    store.profiles[copilotId] = createApiKeyCredential("github-copilot", "ghu_test");
    mockLockedUpdateForStore(store);
    await markAuthProfileFailure({
      store,
      profileId: copilotId,
      reason: "rate_limit",
      modelId: "gpt-4.1",
      retryAfterMs: 30_000,
    });
    expect(isProfileInCooldown(store, copilotId, now, sonnet)).toBe(true);
    expect(isProfileInCooldown(store, copilotId, now, "gpt-4.1")).toBe(true);
    expect(isProfileInCooldown(store, copilotId, now, "healthy")).toBe(false);
    expect(getStoredRateLimitReset(store, [copilotId], sonnet).rateLimitResetAt).toBeUndefined();
    expect(getStoredRateLimitReset(store, [copilotId], "gpt-4.1").rateLimitResetAt).toBe(
      now + 30_000,
    );
  });

  it("keeps a healthy fallback available after two different missing models", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = makeStore(undefined);
    mockLockedUpdateForStore(store);

    for (const modelId of ["missing-primary", "missing-fallback"]) {
      await markAuthProfileFailure({
        store,
        profileId: anthropicId,
        reason: "model_not_found",
        modelId,
      });
      expect(isProfileInCooldown(store, anthropicId, now, modelId)).toBe(true);
      expect(isProfileInCooldown(store, anthropicId, now, "healthy-fallback")).toBe(false);
    }
    expect(store.usageStats?.[anthropicId]).toMatchObject({
      cooldownReason: "model_not_found",
      cooldownModel: "missing-fallback",
      cooldownUntil: now + 30_000,
      errorCount: 2,
      failureCounts: { model_not_found: 2 },
    });
  });

  it.each(["auth", "rate_limit", "model_not_found"] as const)(
    "does not narrow an active profile-wide %s window after a model miss",
    async (cooldownReason) => {
      vi.useFakeTimers();
      vi.setSystemTime(now);
      const store = makeStore({
        [anthropicId]: { cooldownReason, cooldownUntil: now + 30_000 },
      });
      mockLockedUpdateForStore(store);
      await markAuthProfileFailure({
        store,
        profileId: anthropicId,
        reason: "model_not_found",
        modelId: "missing-model",
      });
      expect(store.usageStats?.[anthropicId]?.cooldownModel).toBeUndefined();
      expect(isProfileInCooldown(store, anthropicId, now, "healthy-model")).toBe(true);
    },
  );
});
