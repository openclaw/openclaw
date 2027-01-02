import { MAX_DATE_TIMESTAMP_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createAuthProfileUsageStore as makeStore } from "./credential-fixtures.test-support.js";
import { coerceProfileUsageStats } from "./profile-usage-stats.js";
import type { ProfileUsageStats as Stats } from "./types.js";
import { computeNextProfileUsageStats } from "./usage-failure-state.js";
import {
  clearExpiredCooldowns,
  clearTransientCooldowns,
  hasPermanentSignInFailure,
  resetAuthProfileFailureState,
  getSoonestCooldownExpiry,
  getStoredRateLimitReset,
  isProfileInCooldown,
  resolveProfilesUnavailableReason,
  resolveProfileUnusableUntil,
  resolveProfileUnusableUntilForDisplay,
  readAuthProfileUsageStats,
  readInlineProviderApiKeyUsage,
} from "./usage-state.js";

it("preserves a sibling model cooldown until that model succeeds", () => {
  const existing: Stats = {
    cooldownReason: "rate_limit",
    cooldownModel: "primary",
    cooldownUntil: 31_000,
    rateLimitReset: { at: 31_000, model: "primary" },
    lastRateLimitAt: 1_000,
  };
  const siblingSuccess = resetAuthProfileFailureState(existing, { lastUsed: 2_000 }, "fallback");
  expect(siblingSuccess).toMatchObject({ ...existing, lastUsed: 2_000 });
  expect(
    resetAuthProfileFailureState(siblingSuccess, { lastUsed: 32_000 }, "primary"),
  ).toMatchObject({
    cooldownUntil: undefined,
    rateLimitReset: undefined,
    lastRateLimitAt: undefined,
    lastUsed: 32_000,
  });
});

const now = 1_700_000_000_000;
const until = now + 60_000;
const later = now + 120_000;
const anthropic = "anthropic:default";
const copilot = "github-copilot:github";
const google = "google:default";
const sonnet = "claude-sonnet-4.6";
const gemini = "gemini-3-flash-preview";
const geminiLite = "gemini-3.1-flash-lite";
const openrouter = "openrouter:default";
const cooldown = (
  reason?: Stats["cooldownReason"],
  model?: string,
  extra: Partial<Stats> = {},
): Stats => ({
  cooldownUntil: until,
  cooldownReason: reason,
  cooldownModel: model,
  ...extra,
});
const billingDisable: Stats = { disabledUntil: until, disabledReason: "billing" };
const longerDisable = { ...billingDisable, disabledUntil: later };
const modelBlock: Stats = {
  blockedUntil: until,
  blockedReason: "subscription_limit",
  blockedScope: "model",
  blockedModel: gemini,
};
const longerBlock = { ...modelBlock, blockedUntil: later };
const withFailures = (failureCounts: Stats["failureCounts"], reason?: Stats["cooldownReason"]) =>
  cooldown(reason, undefined, { failureCounts });
type Model = string | null | undefined;
const checks = (blocked: Model[], allowed: Model[] = []): Array<[Model, boolean]> => [
  ...blocked.map((model): [Model, boolean] => [model, true]),
  ...allowed.map((model): [Model, boolean] => [model, false]),
];

beforeEach(() =>
  setCurrentPluginMetadataSnapshot(
    createPluginMetadataSnapshotFixture({
      plugins: [{ id: "openrouter", providers: ["openrouter"], managesOwnAvailability: true }],
    }),
    { config: {} },
  ),
);
afterEach(() => setCurrentPluginMetadataSnapshot(undefined));
it("enforces an older cooldown without attributing its deadline to a provider", () => {
  const deadline = Date.now() + 300_000;
  const store = makeStore({
    [anthropic]: { cooldownReason: "rate_limit", cooldownModel: sonnet, cooldownUntil: deadline },
  });
  expect(getSoonestCooldownExpiry(store, [anthropic], { forModel: sonnet })).toBe(deadline);
  expect(getStoredRateLimitReset(store, [anthropic], sonnet).rateLimitResetAt).toBeUndefined();
});

it("names the first account reset only when every admitted account has its own", () => {
  const work = "anthropic:work";
  const startedAt = Date.now();
  const soon = startedAt + 600_000;
  const last = startedAt + 3_600_000;
  const limited = (at: number, extra: Partial<Stats> = {}): Stats => ({
    ...cooldown("rate_limit", sonnet, { cooldownUntil: at }),
    rateLimitReset: { at, model: sonnet },
    ...extra,
  });
  const resets = (stats: Stats, ids = [work, anthropic]) =>
    getStoredRateLimitReset(makeStore({ [anthropic]: limited(last), [work]: stats }), ids, sonnet)
      .rateLimitAccounts;
  expect(resets(limited(soon))).toEqual({
    earliest: { account: 2, at: soon },
    latest: { account: 1, at: last },
  });
  for (const [stats, ids] of [
    [limited(soon), [anthropic]],
    [limited(soon), [work, anthropic, ""]],
    [
      limited(soon, { cooldownModel: gemini, rateLimitReset: { at: soon, model: gemini } }),
      undefined,
    ],
    [limited(soon, { rateLimitReset: undefined }), undefined],
    [limited(soon, { disabledReason: "billing", disabledUntil: last }), undefined],
  ] as const) {
    expect(resets(stats, ids && [...ids])).toBeUndefined();
  }
});

it("resolves valid account-wide timestamps and ignores model-scoped windows", () => {
  const cases: Array<[Stats, Model, number | null]> = [
    [{}, undefined, null],
    [{ cooldownUntil: 0, disabledUntil: Number.NaN }, undefined, null],
    [{ blockedUntil: MAX_DATE_TIMESTAMP_MS + 1 }, undefined, null],
    [{ ...modelBlock, ...cooldown("rate_limit", gemini) }, null, null],
    [
      { blockedUntil: 300, cooldownUntil: 400, cooldownReason: "rate_limit", disabledUntil: 500 },
      null,
      500,
    ],
  ];
  for (const [stats, model, expected] of cases) {
    expect(resolveProfileUnusableUntil(stats, model)).toBe(expected);
  }
});

it.each([
  ["rate_limit", true],
  ["overloaded", true],
  ["auth", false],
  [undefined, false],
] as const)("enforces managed %s and inline credential health", (reason, bypassed) => {
  const profileId = openrouter;
  const raw = { ...cooldown(reason), cooldownUntil: later };
  const store = makeStore({ [profileId]: raw, "inline-api-key:openrouter": raw });
  expect(isProfileInCooldown(store, profileId, now)).toBe(!bypassed);
  expect(getSoonestCooldownExpiry(store, [profileId], { now })).toBe(bypassed ? null : later);
  expect(resolveProfileUnusableUntilForDisplay(store, profileId)).toBe(bypassed ? null : later);
  expect(resolveProfilesUnavailableReason({ store, profileIds: [profileId], now })).toBe(
    bypassed ? null : (reason ?? "unknown"),
  );
  expect(readAuthProfileUsageStats(store, profileId)?.cooldownUntil).toBe(
    bypassed ? undefined : later,
  );
  expect(readInlineProviderApiKeyUsage(store, "openrouter").unusableUntil).toBe(later);
  expect(store.usageStats?.[profileId]).toEqual(raw);
  if (!bypassed) {
    return;
  }
  for (const permanent of [
    billingDisable,
    { disabledUntil: until, disabledReason: "auth_permanent" },
    { blockedUntil: until, blockedReason: "subscription_limit", blockedSource: "wham" },
  ] satisfies Partial<Stats>[]) {
    store.usageStats![profileId] = { ...raw, ...permanent };
    expect(isProfileInCooldown(store, profileId, now)).toBe(true);
    expect(getSoonestCooldownExpiry(store, [profileId], { now })).toBe(until);
    expect(resolveProfileUnusableUntilForDisplay(store, profileId)).toBe(until);
    expect(resolveProfilesUnavailableReason({ store, profileIds: [profileId], now })).toBe(
      "disabledReason" in permanent ? permanent.disabledReason : "rate_limit",
    );
  }
});

it("keeps model-scoped subscription blocks while ignoring managed transient cooldowns", () => {
  const profileId = openrouter;
  const store = makeStore({
    [profileId]: cooldown("rate_limit", "target", {
      ...modelBlock,
      blockedSource: "wham",
      blockedModel: "target",
    }),
  });
  expect(isProfileInCooldown(store, profileId, now, "target")).toBe(true);
  expect(isProfileInCooldown(store, profileId, now, "sibling")).toBe(false);
  expect(isProfileInCooldown(store, profileId, now, null)).toBe(false);
  expect(getSoonestCooldownExpiry(store, [profileId], { now, forModel: "target" })).toBe(until);
  expect(getSoonestCooldownExpiry(store, [profileId], { now, forModel: "sibling" })).toBeNull();
});

const scenario = (
  stats: Stats | undefined,
  models: Array<[Model, boolean]>,
  profileId = anthropic,
) => ({ stats, models, profileId });
const copilotChecks = checks([sonnet, undefined], ["gpt-4.1", null]);
const geminiChecks = checks([gemini, undefined], [geminiLite, "gemini-2.5-flash"]);
it.each([
  scenario(cooldown("timeout", "target"), checks(["target"], ["sibling", null]), openrouter),
  scenario(undefined, checks([], [undefined])),
  scenario({ cooldownUntil: now - 1_000 }, checks([], [undefined])),
  scenario({ cooldownUntil: now - 1_000, ...billingDisable }, checks([undefined])),
  scenario(cooldown("rate_limit", sonnet), copilotChecks, copilot),
  scenario(cooldown("timeout", gemini), geminiChecks, google),
  scenario(cooldown("model_not_found", sonnet), copilotChecks, copilot),
  scenario(cooldown("rate_limit", sonnet, longerDisable), checks(["gpt-4.1"]), copilot),
  scenario(cooldown("timeout", gemini, longerBlock), checks([gemini], [geminiLite]), google),
  scenario({ blockedUntil: later, blockedModel: gemini }, checks([geminiLite]), google),
  scenario(cooldown("rate_limit"), checks([null])),
])("checks $profileId cooldown $stats", ({ profileId, stats, models }) => {
  const store = makeStore(stats === undefined ? undefined : { [profileId]: stats });
  for (const [forModel, expected] of models) {
    expect(isProfileInCooldown(store, profileId, now, forModel), `model: ${forModel}`).toBe(
      expected,
    );
  }
});

it("excludes sibling models from model_not_found expiry (#116464)", () => {
  const store = makeStore({ [copilot]: cooldown("model_not_found", sonnet) });
  const expiry = (forModel: string) =>
    getSoonestCooldownExpiry(store, [copilot], { now, forModel });
  expect(expiry(sonnet)).toBe(until);
  expect(expiry("gpt-4.1")).toBeNull();
});

it.each([false, true])(
  "keeps provider holds after all models report missing (overlap: %s)",
  (overlap) => {
    let stats: Stats = {};
    const fail = (modelId: string, retryAfterMs?: number) => {
      stats = computeNextProfileUsageStats({
        existing: stats,
        now,
        modelId,
        reason: retryAfterMs ? "rate_limit" : "model_not_found",
        retryAfterMs,
      });
    };
    fail("a", 120_000);
    if (overlap) {
      fail("b", 60_000);
    }
    fail("a");
    if (overlap) {
      fail("b");
    }
    fail("c");
    expect(resolveProfileUnusableUntil(stats, "a")).toBe(now + 120_000);
    expect(resolveProfileUnusableUntil(stats, "b")).toBe(overlap ? now + 60_000 : null);
    expect(resolveProfileUnusableUntil(stats, "c")).toBe(now + (overlap ? 300_000 : 60_000));
    expect(resolveProfileUnusableUntil(stats, "healthy")).toBeNull();
  },
);

it("keeps active timeouts scoped after the last rate limit expires", () => {
  const first = computeNextProfileUsageStats({
    existing: {},
    now,
    reason: "rate_limit",
    modelId: "a",
    retryAfterMs: 1_000,
  });
  const store = makeStore({
    [anthropic]: computeNextProfileUsageStats({
      existing: first,
      now,
      reason: "timeout",
      modelId: "b",
    }),
  });
  clearExpiredCooldowns(store, now + 1_000);
  const next = computeNextProfileUsageStats({
    existing: store.usageStats![anthropic]!,
    now: now + 1_001,
    reason: "timeout",
    modelId: "c",
  });
  expect(resolveProfileUnusableUntil(next, "healthy")).toBeNull();
  expect(resolveProfileUnusableUntil(next, "a")).toBeNull();
  expect(resolveProfileUnusableUntil(next, "b")).toBe(now + 30_000);
  expect(resolveProfileUnusableUntil(next, "c")).toBe(now + 61_001);
});

const reasonCase = (
  expected: ReturnType<typeof resolveProfilesUnavailableReason>,
  primary: Stats,
  backup?: Stats,
) => ({ expected, usageStats: { primary, ...(backup ? { backup } : {}) } });
it.each([
  reasonCase("auth", withFailures({ timeout: 99 }, "auth")),
  reasonCase(
    "session_expired",
    withFailures({ session_expired: 1 }),
    withFailures({ session_expired: 1 }),
  ),
  reasonCase("overloaded", withFailures({ overloaded: 2, timeout: 1 })),
  reasonCase(
    null,
    { cooldownUntil: now - 1_000, failureCounts: { auth: 5 } },
    { disabledUntil: now - 500, disabledReason: "billing" },
  ),
  reasonCase("auth", withFailures({ timeout: 2, auth: 2 })),
])("resolves $usageStats unavailability to $expected", ({ usageStats, expected }) => {
  expect(
    resolveProfilesUnavailableReason({
      store: makeStore(usageStats),
      profileIds: Object.keys(usageStats),
      now,
    }),
  ).toBe(expected);
});

it.each([
  ["missing stats", undefined],
  ["non-finite cooldowns", [Number.NaN, Infinity, 2, 3]],
  ["non-positive cooldowns", [0, -1, 1, 1]],
] as const)("leaves %s unchanged", (_name, values) => {
  const usageStats = values && {
    primary: { cooldownUntil: values[0], errorCount: values[2] },
    backup: { cooldownUntil: values[1], errorCount: values[3] },
  };
  const store = makeStore(structuredClone(usageStats));
  expect(clearExpiredCooldowns(store, now)).toBe(false);
  expect(store.usageStats).toEqual(usageStats);
});

it("allows retries without treating a permanent rejection as a successful sign-in", () => {
  const store = makeStore({
    "openai:api-key": { disabledUntil: now, disabledReason: "auth_permanent" },
    "openai:default": { cooldownUntil: now, cooldownReason: "auth_permanent" },
  });
  const retryBeforeCleanup = computeNextProfileUsageStats({
    existing: store.usageStats!["openai:default"]!,
    reason: "overloaded",
    now: now + 1,
  });
  expect(hasPermanentSignInFailure(retryBeforeCleanup)).toBe(true);
  clearExpiredCooldowns(store, now);
  for (const profileId of ["openai:api-key", "openai:default"]) {
    const stats = store.usageStats![profileId]!;
    expect(isProfileInCooldown(store, profileId, now)).toBe(false);
    expect(hasPermanentSignInFailure(stats)).toBe(true);
    const retry = computeNextProfileUsageStats({
      existing: stats,
      reason: "overloaded",
      now: now + 1,
    });
    const reloaded = coerceProfileUsageStats(retry)!;
    expect(reloaded.cooldownReason).toBe("overloaded");
    expect(hasPermanentSignInFailure(reloaded)).toBe(true);
    expect(hasPermanentSignInFailure(resetAuthProfileFailureState(reloaded))).toBe(false);
  }
});

const clearedCooldown = {
  cooldownUntil: undefined,
  cooldownReason: undefined,
  cooldownClassification: undefined,
  cooldownModel: undefined,
};
const clearedDisable = { disabledUntil: undefined, disabledReason: undefined };
const resetCounters = { errorCount: 0, failureCounts: undefined };
const history: Stats = {
  errorCount: 4,
  failureCounts: { timeout: 2, billing: 2 },
  lastFailureAt: now - 120_000,
  lastRateLimitAt: now - 2_000,
};
const expired = now - 1_000;
const expires = (name: string, before: Stats, changed: Stats, useClock = false) => ({
  name,
  before: { ...history, ...before },
  after: { ...history, ...before, ...changed },
  useClock,
});
it.each([
  expires(
    "expiry boundary clears classification",
    { cooldownUntil: now, cooldownClassification: "wham_token_expired" },
    { ...clearedCooldown, ...resetCounters },
  ),
  expires(
    "expired cooldown preserves active disable",
    { cooldownUntil: expired, ...billingDisable },
    clearedCooldown,
  ),
  expires(
    "expired disable preserves active cooldown",
    { ...billingDisable, cooldownUntil: until, disabledUntil: expired },
    clearedDisable,
  ),
  expires(
    "all expired windows reset counters but keep rate-limit recovery",
    { ...billingDisable, cooldownUntil: expired, disabledUntil: expired },
    { ...clearedCooldown, ...clearedDisable, ...resetCounters },
  ),
  expires(
    "expired provider block keeps rate-limit recovery",
    {
      blockedUntil: expired,
      blockedReason: "subscription_limit",
      blockedSource: "codex_rate_limits",
    },
    {
      blockedUntil: undefined,
      blockedReason: undefined,
      blockedSource: undefined,
      blockedModel: undefined,
      blockedScope: undefined,
      ...resetCounters,
    },
    true,
  ),
])("clears $name", ({ before, after, useClock }) => {
  const store = makeStore({ primary: structuredClone(before) });
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expect(clearExpiredCooldowns(store, useClock ? undefined : now)).toBe(true);
  } finally {
    nowSpy.mockRestore();
  }
  expect(store.usageStats).toEqual({ primary: after });
});

describe("clearTransientCooldowns", () => {
  it("clears only the rate-limit windows and keeps other model restrictions", () => {
    const laterEnd = Date.now() + 120_000;
    const sooner = Date.now() + 60_000;
    const rateLimit = (model: string, at: number) => ({
      model,
      at,
      reason: "rate_limit" as const,
      reset: { at, model },
    });
    const notFound = (model: string, at: number) => ({
      model,
      at,
      reason: "model_not_found" as const,
    });
    const window = (
      first: ReturnType<typeof rateLimit | typeof notFound>,
      second: typeof first,
    ) => ({
      cooldownModel: first.model,
      cooldownUntil: first.at,
      cooldownReason: first.reason,
      rateLimitReset: "reset" in first ? first.reset : undefined,
      otherModelCooldowns: [second],
      errorCount: 2,
    });
    const store = makeStore({
      limitedFirst: window(rateLimit("a", laterEnd), notFound("b", sooner)),
      limitedSecond: window(notFound("b", laterEnd), rateLimit("a", sooner)),
    });

    expect(clearTransientCooldowns(store, new Set(["limitedFirst", "limitedSecond"]))).toBe(true);
    for (const [id, at] of [
      ["limitedFirst", sooner],
      ["limitedSecond", laterEnd],
    ] as const) {
      expect(store.usageStats?.[id]).toMatchObject({
        cooldownModel: "b",
        cooldownReason: "model_not_found",
        cooldownUntil: at,
        errorCount: 2,
      });
      expect(store.usageStats?.[id]?.rateLimitReset).toBeUndefined();
      expect(store.usageStats?.[id]?.otherModelCooldowns).toBeUndefined();
    }
  });

  it("keeps a profile whose model-scoped limit carries an active shared floor", () => {
    const at = Date.now() + 120_000;
    const floored = { at, model: "a", sharedUntil: Date.now() + 60_000 };
    const primary = {
      cooldownModel: "a",
      cooldownUntil: at,
      cooldownReason: "rate_limit" as const,
      rateLimitReset: floored,
    };
    const secondary = {
      cooldownModel: "b",
      cooldownUntil: at,
      cooldownReason: "model_not_found" as const,
      otherModelCooldowns: [{ model: "a", at, reason: "rate_limit" as const, reset: floored }],
    };
    const store = makeStore({ primary, secondary });

    expect(clearTransientCooldowns(store, new Set(["primary", "secondary"]))).toBe(false);
    expect(store.usageStats).toEqual({ primary, secondary });
  });

  it("clears active rate_limit and overloaded cooldowns while preserving billing and auth", () => {
    const store = makeStore({
      rl: {
        cooldownUntil: Date.now() + 60_000,
        cooldownReason: "rate_limit",
        cooldownModel: "m1",
        errorCount: 2,
        failureCounts: { timeout: 1 },
      },
      ol: {
        cooldownUntil: Date.now() + 60_000,
        cooldownReason: "overloaded",
        errorCount: 3,
      },
      bill: {
        disabledUntil: Date.now() + 60_000,
        disabledReason: "billing",
      },
      authPerm: {
        disabledUntil: Date.now() + 60_000,
        disabledReason: "auth_permanent",
      },
    });

    expect(clearTransientCooldowns(store, new Set(["rl", "ol", "bill", "authPerm"]))).toBe(true);
    expect(store.usageStats?.rl?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.rl?.cooldownReason).toBeUndefined();
    expect(store.usageStats?.rl?.errorCount).toBe(0);
    expect(store.usageStats?.ol?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.ol?.cooldownReason).toBeUndefined();
    expect(store.usageStats?.ol?.errorCount).toBe(0);
    expect(store.usageStats?.bill?.disabledReason).toBe("billing");
    expect(store.usageStats?.bill?.disabledUntil).toBeDefined();
    expect(store.usageStats?.authPerm?.disabledReason).toBe("auth_permanent");
  });

  it("keeps an active known shared limit and clears an expired or model-scoped one", () => {
    const at = Date.now() + 60_000;
    const limited = (rateLimitReset: { at: number; model?: string }) => ({
      cooldownUntil: rateLimitReset.at,
      cooldownReason: "rate_limit" as const,
      rateLimitReset,
    });
    const store = makeStore({
      shared: limited({ at }),
      scoped: limited({ at, model: "m1" }),
      expired: limited({ at: Date.now() - 1 }),
    });
    expect(clearTransientCooldowns(store, new Set(["shared", "scoped", "expired"]))).toBe(true);
    expect(store.usageStats?.shared).toEqual(limited({ at }));
    expect(store.usageStats?.scoped?.cooldownUntil).toBeUndefined();
    expect(store.usageStats?.scoped?.rateLimitReset).toBeUndefined();
    expect(store.usageStats?.expired?.cooldownReason).toBeUndefined();
    expect(
      clearTransientCooldowns(makeStore({ shared: limited({ at }) }), new Set(["shared"])),
    ).toBe(false);
  });

  it("returns false when no transient cooldowns exist", () => {
    const store = makeStore({
      bill: {
        disabledUntil: Date.now() + 60_000,
        disabledReason: "billing",
      },
    });
    expect(clearTransientCooldowns(store, new Set(["bill"]))).toBe(false);
  });
});
