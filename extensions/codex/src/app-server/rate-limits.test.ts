import { describe, expect, it } from "vitest";
import type { JsonObject } from "./protocol.js";
import {
  buildCodexAppServerUsageSnapshot,
  formatCodexUsageLimitErrorMessage,
  resolveCodexUsageLimitNotice,
  summarizeCodexAccountRateLimits,
  summarizeCodexAccountUsage,
  summarizeCodexRateLimits,
} from "./rate-limits.js";

const nowMs = 1_700_000_000_000;
const nowSeconds = nowMs / 1000;
const window = (
  usedPercent: number,
  resetsAt: number | null,
  windowDurationMins: number | null = 300,
) => ({ usedPercent, windowDurationMins, resetsAt });
const bucket = (overrides: JsonObject = {}) => ({
  limitId: "codex",
  primary: null,
  secondary: null,
  ...overrides,
});
const namedBucket = (overrides: JsonObject = {}) => bucket({ limitName: "Codex", ...overrides });
const byLimitId = (codex: JsonObject, extras: JsonObject = {}) => ({
  rateLimitsByLimitId: { codex, ...extras },
});
const usageError = (params: Parameters<typeof formatCodexUsageLimitErrorMessage>[0]) =>
  formatCodexUsageLimitErrorMessage({
    codexErrorInfo: "usageLimitExceeded",
    ...params,
  });

describe("formatCodexUsageLimitErrorMessage", () => {
  it("does not infer a Codex usage limit from unrelated prose", () => {
    expect(formatCodexUsageLimitErrorMessage({ message: "Workspace usage limit" })).toBeUndefined();
  });

  it("keeps the refusal’s retry deadline when an exhausted window reports a different reset", () => {
    const notice = resolveCodexUsageLimitNotice({
      codexErrorInfo: "usageLimitExceeded",
      message: "You’ve hit your usage limit. Try again in 2 hours.",
      rateLimits: bucket({ primary: window(100, nowSeconds + 600) }),
      nowMs,
    });
    expect(notice?.message).toMatch(/5-hour Codex limit.*try again in 2 hours/i);
    expect(notice?.resetAtMs).toBe(nowMs + 2 * 3_600_000);
  });

  it.each([
    {
      name: "preserves provider retry hints",
      options: {
        message: "You've hit your usage limit; try again at May 11th, 2026 9:00 AM.",
        rateLimits: { rateLimits: bucket({ primary: window(100, null) }) },
        nowMs: Date.UTC(2026, 4, 10, 23),
      },
      expected: /5-hour Codex limit\. Codex says to try again at May 11th, 2026 9:00 AM/,
      rejected: /could not determine a reset time/,
    },
    {
      name: "prefers Codex's retry time over a stale unexhausted window",
      options: {
        message:
          "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 2nd, 2026 12:50 AM.",
        rateLimits: {
          rateLimits: bucket({
            primary: window(13, nowSeconds + 4 * 3600),
            secondary: window(97, nowSeconds + 38 * 3600, 10_080),
            rateLimitReachedType: "rate_limit_reached",
          }),
        },
        nowMs,
      },
      // Short enough that reply rendering keeps it instead of generic retry copy.
      expected: /Codex says to try again at Dec 2nd, 2026 12:50 AM\..*purchase more credits/,
      rejected: /Next reset/,
    },
    {
      name: "preserves fractional retry durations",
      options: { message: "You’ve hit your usage limit. Try again in 1.5 hours.", nowMs },
      expected: /try again in 1\.5 hours\./,
      rejected: /try again in 1\. /,
    },
    {
      name: "keeps diagnostic prose out of retry advice",
      options: {
        message: "You’ve hit your usage limit. Fixture detail, or try again at fixture detail.",
      },
      expected: /could not determine a reset time/,
      rejected: /fixture detail/i,
    },
    {
      name: "names the exhausted window whose reset it reports",
      options: {
        message:
          "You’ve hit your usage limit. " +
          "Your account has used its included allowance, ".repeat(5) +
          "visit https://chatgpt.com/settings/usage to purchase more credits or try again later.",
        rateLimits: {
          rateLimits: bucket({
            primary: window(13, nowSeconds + 4 * 3600),
            secondary: window(100, nowSeconds + 38 * 3600, 10_080),
          }),
        },
        nowMs,
      },
      expected:
        /weekly Codex limit\. Next reset in 2 days,[^.]+\. To purchase more credits, visit https:\/\/chatgpt\.com\/settings\/usage/,
      rejected: /Next reset in 4 hours|Codex says to try again|You've hit/,
    },
    {
      name: "names the 5-hour limit when its window is exhausted",
      options: {
        message: "You’ve hit your usage limit.",
        rateLimits: byLimitId(bucket({ primary: window(100, nowSeconds + 3600) }), {
          premium: { limitId: "premium", rateLimitReachedType: "workspace_owner_credits_depleted" },
        }),
        nowMs,
      },
      expected: /You’ve reached your 5-hour Codex limit\. Next reset in 1 hour/,
      rejected: /short-term/,
    },
    {
      name: "keeps the native billing cause despite unrelated exhausted windows",
      options: {
        message: "Quota exceeded. Check your plan and billing details. Internal diagnostic detail.",
        rateLimits: byLimitId(bucket({ primary: window(100, nowSeconds + 3 * 3600) }), {
          reserve: { limitId: "gpt-reserve", secondary: window(100, nowSeconds + 86_400, 10_080) },
        }),
        nowMs,
      },
      expected: /Quota exceeded\. Check your plan and billing details\./,
      rejected: /Next reset|Wait until|Reserve|Internal diagnostic/,
    },
    {
      name: "names an exhausted model-specific limit",
      options: {
        rateLimitsSource: "account" as const,
        message:
          "You’ve hit your usage limit for Codex-Spark. Switch to another model now, or try again later.",
        rateLimits: byLimitId(bucket({ primary: window(13, nowSeconds + 4 * 3600) }), {
          spark: {
            limitId: "spark",
            limitName: "Codex-Spark",
            secondary: window(100, nowSeconds + 38 * 3600, 10_080),
          },
        }),
        nowMs,
      },
      expected: /You’ve reached your weekly Codex Spark limit\. Next reset in 2 days,/,
      rejected: /Next reset in 4 hours|weekly Codex limit/,
    },
    {
      name: "shows the last reported reset for a named side-question limit",
      options: {
        message:
          "You’ve hit your usage limit for Codex-Spark. Switch to another model now, or try again later.",
        rateLimits: bucket({
          limitId: "spark",
          limitName: "Codex-Spark",
          primary: window(100, nowSeconds + 3600),
        }),
        nowMs,
      },
      expected: /Codex Spark limit.*last reported a reset for/,
      rejected: /Next reset|could not determine/,
    },
    {
      name: "leaves the deadline unknown when a typed limit has two unmeasured windows",
      options: {
        rateLimits: bucket({
          rateLimitReachedType: "rate_limit_reached",
          primary: { resetsAt: nowSeconds + 3600 },
          secondary: { resetsAt: nowSeconds + 86_400 },
        }),
        nowMs,
      },
      expected: /could not determine a reset time/,
      rejected: /Next reset/,
    },
    {
      name: "does not infer a named limit from an unlabelled account bucket",
      options: {
        message:
          "You’ve hit your usage limit for Codex-Spark. Switch to another model now, or try again later.",
        rateLimitsSource: "account" as const,
        rateLimits: bucket({ limitId: "spark", primary: window(100, nowSeconds + 3600) }),
        nowMs,
      },
      expected: /could not determine a reset time/,
      rejected: /Next reset/,
    },
    {
      name: "does not borrow a sibling bucket's reset",
      options: {
        rateLimits: byLimitId(bucket({ primary: window(100, null) }), {
          other: { limitId: "other", primary: window(0, nowSeconds + 3600) },
        }),
        nowMs,
      },
      expected: /could not determine a reset time/,
      rejected: /Next reset|1 hour/,
    },
    {
      name: "reports authoritative unexhausted usage",
      options: {
        message: "Quota exceeded. Check your plan and billing details.",
        rateLimits: {
          rateLimits: bucket({ primary: window(0, null, null), rateLimitReachedType: null }),
        },
        rateLimitsSource: "account" as const,
      },
      expected:
        /current account usage does not report an exhausted limit.*Quota exceeded\. Check your plan and billing details\./,
      rejected: /subscription usage limit|could not determine a reset time/,
    },
    {
      name: "does not infer availability from empty authoritative usage",
      options: {
        rateLimits: { rateLimits: bucket({ rateLimitReachedType: null }) },
        rateLimitsSource: "account" as const,
      },
      expected: /could not determine a reset time/,
      rejected: /current account usage does not report an exhausted limit|Retry the request/,
    },
  ])("$name", ({ options, expected, rejected }) => {
    const message = usageError(options);
    expect(message).toMatch(expected);
    expect(message).not.toMatch(rejected);
  });
});

describe("buildCodexAppServerUsageSnapshot", () => {
  it("includes additional quota groups and precise balances for account rows", () => {
    const payload = byLimitId(
      {
        limitId: "codex",
        planType: "pro",
        primary: window(10, 1_900_000_000),
        credits: { hasCredits: true, balance: "12.75" },
      },
      {
        extra: {
          limitId: "extra",
          limitName: "Extra quota",
          primary: window(75, 1_900_000_000),
        },
      },
    );
    const result = buildCodexAppServerUsageSnapshot(payload, { accountDetails: true });
    expect(result).toMatchObject({
      plan: "pro",
      billing: [{ type: "balance", amount: 12.75, unit: "credits" }],
      windows: [
        { label: "5h", usedPercent: 10, resetAt: 1_900_000_000_000 },
        { label: "5h", groupLabel: "Extra quota", usedPercent: 75 },
      ],
    });
    expect(buildCodexAppServerUsageSnapshot(payload).windows).toHaveLength(1);
  });

  it("uses weekly reset cadence and blocks until all exhausted windows reset", () => {
    const primaryReset = Math.ceil(nowMs / 1000) + 60 * 60;
    const weeklyReset = primaryReset + 7 * 24 * 60 * 60;
    const payload = byLimitId({
      limitId: "codex",
      planType: "plus",
      primary: window(100, primaryReset),
      secondary: window(100, weeklyReset, 24 * 60),
    });

    expect(buildCodexAppServerUsageSnapshot(payload).windows).toEqual([
      { label: "5h", usedPercent: 100, resetAt: primaryReset * 1000 },
      { label: "Week", usedPercent: 100, resetAt: weeklyReset * 1000 },
    ]);
    expect(summarizeCodexAccountUsage(payload, nowMs)?.usageLine).toBe(
      "weekly 100% \u00b7 short-term 100%",
    );
    expect(
      resolveCodexUsageLimitNotice({
        codexErrorInfo: "usageLimitExceeded",
        rateLimits: payload,
        nowMs,
      })?.resetAtMs,
    ).toBe(weeklyReset * 1000);
    expect(summarizeCodexRateLimits(payload, nowMs)).toContain("secondary 0% left");
  });

  it("formats unlimited Codex credits without currency wording", () => {
    const result = buildCodexAppServerUsageSnapshot({
      rateLimits: bucket({
        planType: "plus",
        credits: { hasCredits: true, unlimited: true, balance: null },
      }),
    });

    expect(result.plan).toBe("plus (Unlimited credits)");
  });
});

describe("summarizeCodexRateLimits", () => {
  it.each([
    [true, ["Codex is available."]],
    [false, ["Codex is paused by a usage limit.", "Your Codex usage limit is reached."]],
    [null, undefined],
  ] as const)(
    "preserves feature quota guidance separately from account permission %s",
    (ordinaryUsageAllowed, expectedAvailability) => {
      const resetsAt = nowMs / 1000 + 3600;
      const codex = bucket({ primary: window(10, resetsAt), rateLimitReachedType: null });
      const payload = {
        ordinaryUsageAllowed,
        ...byLimitId(codex, {
          extra: bucket({
            limitId: "extra",
            limitName: "Extra quota",
            primary: window(100, resetsAt),
            rateLimitReachedType: null,
          }),
        }),
      };

      expect(summarizeCodexAccountRateLimits(payload, nowMs)).toEqual(expectedAvailability);
      expect(
        resolveCodexUsageLimitNotice({
          codexErrorInfo: "usageLimitExceeded",
          rateLimits: payload,
          rateLimitsSource: "account",
          nowMs,
        })?.resetAtMs,
      ).toBe(resetsAt * 1000);
      expect(summarizeCodexRateLimits(payload, nowMs)).toContain(
        "Extra quota: primary 0% left ⏱1h",
      );
      const errorMessage = usageError({
        rateLimits: payload,
        rateLimitsSource: "account",
        nowMs,
      });
      expect(errorMessage).toContain("Next reset in 1 hour");
      expect(errorMessage).not.toContain(
        "current account usage does not report an exhausted limit",
      );
    },
  );

  it("ignores empty named buckets instead of showing them as available limits", () => {
    const payload = byLimitId(namedBucket({ primary: window(5, nowSeconds + 3600) }), {
      premium: namedBucket({ limitId: "premium", limitName: "premium" }),
    });

    expect(summarizeCodexRateLimits(payload, nowMs)).toContain("Codex: primary 95% left ⏱1h");
    expect(summarizeCodexRateLimits(payload, nowMs)).not.toContain("premium");
    expect(summarizeCodexAccountUsage(payload, nowMs)?.usageLine).toBe("short-term 5%");
  });

  it("does not render a server-reported usage-limit block as available", () => {
    const payload = {
      rateLimits: namedBucket({
        credits: null,
        rateLimitReachedType: "rate_limit_reached",
      }),
    };

    expect(summarizeCodexRateLimits(payload, nowMs)).toBe("Codex: rate limit reached");
    expect(summarizeCodexAccountUsage(payload, nowMs)).toMatchObject({
      blocked: true,
      blockingReason: "Codex usage limit is reached",
    });
  });

  it("ignores metadata-only Codex buckets", () => {
    expect(summarizeCodexRateLimits(byLimitId(namedBucket({ planType: "plus" })))).toBeUndefined();
  });
});
