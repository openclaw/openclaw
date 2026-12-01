import { MAX_DATE_TIMESTAMP_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createAuthProfileUsageStore as makeStore } from "./credential-fixtures.test-support.js";
import { coerceProfileUsageStats } from "./profile-usage-stats.js";
import { resolveAuthStoreReadOnlyValidUntil } from "./read-only-availability.js";
import type { ProfileUsageStats as Stats } from "./types.js";
import { computeNextProfileUsageStats } from "./usage-failure-state.js";
import {
  clearExpiredCooldowns,
  resetAuthProfileFailureState,
  getSoonestCooldownExpiry,
  getStoredRateLimitResetAt,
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

it("preserves legacy rate limits without sufficient evidence to lift the scalar", () => {
  const account = {
    cooldownReason: "rate_limit",
    cooldownUntil: later,
    rateLimitReset: { at: later },
  };
  expect(coerceProfileUsageStats(account)).toEqual(account);
  expect(coerceProfileUsageStats({ ...account, cooldownModel: "  primary  " })).toEqual({
    ...account,
    cooldownModel: "primary",
  });
  expect(
    coerceProfileUsageStats({
      ...account,
      cooldownModel: "primary",
      rateLimitReset: { at: until, model: "primary" },
    }),
  ).toEqual({
    ...account,
    cooldownModel: "primary",
    rateLimitReset: { at: until, model: "primary" },
  });
});

it("preserves model-less reason diagnostics without returning a scoped reason for a sibling", () => {
  const store = makeStore({ [anthropic]: { modelCooldowns: { primary: later } } });
  const params = { store, profileIds: [anthropic], now };
  expect(resolveProfilesUnavailableReason(params)).toBe("rate_limit");
  expect(resolveProfilesUnavailableReason({ ...params, forModel: "primary" })).toBe("rate_limit");
  expect(resolveProfilesUnavailableReason({ ...params, forModel: null })).toBeNull();
  expect(resolveProfilesUnavailableReason({ ...params, forModel: "sibling" })).toBeNull();
});

it.each([
  ["timeout", 60_000, "rate_limit", true],
  ["timeout", 660_000, "timeout", false],
  ["auth", 60_000, "auth", false],
] as const)(
  "reports the controlling reason with a legacy %s hold of %ims",
  (legacyReason, legacyDuration, reason, showsReset) => {
    const resetAt = now + 600_000;
    const store = makeStore({
      [anthropic]: {
        cooldownReason: legacyReason,
        cooldownUntil: now + legacyDuration,
        ...(legacyReason === "timeout" ? { cooldownModel: "a" } : {}),
        modelCooldowns: { a: resetAt },
      },
    });
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(now);
    const profileIds = [anthropic];
    const forModel = "a";
    const unavailable = resolveProfilesUnavailableReason({ store, profileIds, forModel, now });
    expect({
      reason: unavailable,
      resetAt:
        unavailable === "rate_limit"
          ? getStoredRateLimitResetAt(store, profileIds, forModel)
          : undefined,
    }).toEqual({ reason, resetAt: showsReset ? resetAt : undefined });
  },
);

it("preserves omitted-model SDK checks without making the credential unavailable account-wide", () => {
  const stats = { modelCooldowns: { primary: later } };
  const store = makeStore({ [anthropic]: stats, "inline-api-key:anthropic": stats });
  expect(isProfileInCooldown(store, anthropic, now)).toBe(true);
  expect(isProfileInCooldown(store, anthropic, now, null)).toBe(false);
  expect(isProfileInCooldown(store, anthropic, now, "sibling")).toBe(false);
  expect(isProfileInCooldown(store, anthropic, later)).toBe(false);
  expect(getSoonestCooldownExpiry(store, [anthropic], { now })).toBe(later);
  expect(resolveProfileUnusableUntilForDisplay(store, anthropic)).toBeNull();
  expect(readInlineProviderApiKeyUsage(store, "anthropic").unusableUntil).toBeNull();
});

it("starts a fresh auth hold after an expired saved timeout on a sibling", () => {
  const existing: Stats = {
    cooldownReason: "timeout",
    cooldownModel: "a",
    cooldownUntil: now - 1,
    lastFailureAt: now - 60_000,
    errorCount: 2,
    failureCounts: { timeout: 2 },
  };
  const updated = computeNextProfileUsageStats({ existing, now, reason: "auth", modelId: "b" });
  expect(updated).toMatchObject({
    cooldownReason: "auth",
    cooldownModel: undefined,
    cooldownUntil: now + 30_000,
    errorCount: 1,
  });
  expect(updated.failureCounts).toEqual({ auth: 1 });
});

it("keeps only the 128 latest valid persisted deadlines", () => {
  const entries = Object.fromEntries(
    Array.from({ length: 129 }, (_, n) => [`model-${n}`, until + n]),
  );
  const stats = coerceProfileUsageStats({
    modelCooldowns: {
      ...entries,
      " model-128 ": later,
      " ": later,
      invalid: Infinity,
      zero: 0,
    },
  });
  expect(stats?.modelCooldowns).toEqual({
    ...Object.fromEntries(Object.entries(entries).slice(1)),
    "model-128": later,
  });
});

it("prunes expired model windows and clears only a successful model's remaining deadline", () => {
  const store = makeStore({
    [anthropic]: { modelCooldowns: { a: until, b: later, c: later + 1_000 } },
  });
  expect(resolveAuthStoreReadOnlyValidUntil(store, now)).toBe(until);
  expect(clearExpiredCooldowns(store, until)).toBe(true);
  expect(resolveAuthStoreReadOnlyValidUntil(store, until)).toBe(later);
  const stats = store.usageStats![anthropic];
  expect(stats.modelCooldowns).toEqual({ b: later, c: later + 1_000 });
  const success = resetAuthProfileFailureState(stats, { lastProbeAt: until }, "b");
  expect(success.modelCooldowns).toEqual({ c: later + 1_000 });
  expect(resetAuthProfileFailureState(success).modelCooldowns).toBeUndefined();
});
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

it.each([
  ["timed model cooldown", { modelCooldowns: { a: later } }, false],
  ["model subscription block", modelBlock, false],
  ["legacy account subscription block", { ...modelBlock, blockedScope: undefined }, true],
  ["legacy subscription block without a model", { ...modelBlock, blockedModel: undefined }, true],
  ["account disable", billingDisable, true],
] as const)("resets expired auth counters unless a %s governs them", (_window, hold, keep) => {
  const saved: Stats = {
    cooldownReason: "auth",
    cooldownUntil: now - 1,
    lastFailureAt: now - 60_000,
    errorCount: 1,
    failureCounts: { auth: 1 },
    ...hold,
  };
  const store = makeStore({ [anthropic]: { ...saved } });
  expect(clearExpiredCooldowns(store, now)).toBe(true);
  const pruned = store.usageStats![anthropic];
  expect(pruned).toMatchObject({
    ...hold,
    cooldownUntil: undefined,
    errorCount: keep ? 1 : 0,
    failureCounts: keep ? { auth: 1 } : undefined,
  });
  for (const existing of [saved, pruned]) {
    const backoff = keep ? 60_000 : 30_000;
    expect(
      computeNextProfileUsageStats({ existing, now, reason: "auth", modelId: "b" }),
    ).toMatchObject({
      ...hold,
      cooldownUntil: now + backoff,
      errorCount: keep ? 2 : 1,
      failureCounts: { auth: keep ? 2 : 1 },
    });
  }
});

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
  expect(getStoredRateLimitResetAt(store, [anthropic], sonnet)).toBeUndefined();
});

it("retries a model when the first independently limited credential is usable", () => {
  const start = Date.now();
  const first = start + 120_000;
  const second = start + 1_200_000;
  const ids = ["anthropic:first", "anthropic:second"] as const;
  const store = makeStore({
    [ids[0]]: { modelCooldowns: { [sonnet]: first, sibling: start + 60_000 } },
    [ids[1]]: { modelCooldowns: { [sonnet]: second, sibling: start + 60_000 } },
  });
  expect(getStoredRateLimitResetAt(store, [...ids], sonnet)).toBe(first);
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
  const raw = { ...cooldown(reason), cooldownUntil: later, modelCooldowns: { [gemini]: later } };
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
  expect(readAuthProfileUsageStats(store, profileId)?.modelCooldowns).toBeUndefined();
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
  expect(resolveProfileUnusableUntilForDisplay(store, profileId)).toBe(until);
  const reason = (forModel: string | null) =>
    resolveProfilesUnavailableReason({ store, profileIds: [profileId], now, forModel });
  expect(reason("target")).toBe("rate_limit");
  expect(reason("sibling")).toBeNull();
  expect(reason(null)).toBeNull();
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
  scenario(cooldown("timeout", gemini), geminiChecks, google), // #87462
  scenario(cooldown("model_not_found", sonnet), copilotChecks, copilot), // #116464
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
