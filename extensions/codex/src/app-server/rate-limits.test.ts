import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "./protocol.js";
import { formatCalendarResetTime } from "./rate-limit-time.js";
import {
  buildCodexAppServerUsageSnapshot,
  describeCodexUsageLimitError,
  formatCodexUsageLimitErrorMessage,
  resolveCodexRateLimitsReadParams,
  resolveCodexUsageLimitResetAtMs,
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

  it.each<{
    name: string;
    options: Parameters<typeof usageError>[0];
    expected: RegExp;
    rejected: RegExp;
  }>([
    {
      name: "preserves provider retry hints",
      options: {
        message: "You've hit your usage limit; try again at May 11th, 2026 9:00 AM.",
        rateLimits: { rateLimits: bucket({ primary: window(100, null) }) },
        nowMs: Date.UTC(2026, 4, 10, 23),
      },
      expected: /Codex says to try again at May 11th, 2026 9:00 AM/,
      rejected: /could not determine a reset time/,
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
          rateLimitResetCredits: { availableCount: 1 },
        },
        rateLimitsAuthoritative: true,
      },
      expected:
        /current account usage does not report an exhausted limit.*Quota exceeded\. Check your plan and billing details\./,
      rejected: /subscription usage limit|could not determine a reset time|banked reset|redeem/i,
    },
    {
      name: "does not infer availability from empty authoritative usage",
      options: {
        rateLimits: { rateLimits: bucket({ rateLimitReachedType: null }) },
        rateLimitsAuthoritative: true,
      },
      expected: /could not determine a reset time/,
      rejected: /current account usage does not report an exhausted limit|Retry the request/,
    },
  ])("$name", ({ options, expected, rejected }) => {
    const message = usageError(options);
    expect(message).toMatch(expected);
    expect(message).not.toMatch(rejected);
  });

  it.each<{ availableCount: number; credits: JsonObject[]; notice?: string }>([
    { availableCount: 0, credits: [], notice: undefined },
    { availableCount: 1, credits: [], notice: "1 banked reset is available." },
    {
      availableCount: 1,
      credits: [{ id: "expiring", expiresAt: nowSeconds + 3600 }],
      notice: `1 banked reset is available (expires ${formatCalendarResetTime(nowMs + 3_600_000, nowMs)}).`,
    },
    {
      availableCount: 2,
      credits: [
        { id: "past", expiresAt: nowSeconds - 1 },
        { id: "redeemed", status: "redeemed", expiresAt: nowSeconds + 60 },
        { id: "later", expiresAt: nowSeconds + 7200 },
        { id: "earlier", expiresAt: nowSeconds + 3600 },
      ],
      notice: `2 banked resets are available (earliest expires ${formatCalendarResetTime(nowMs + 3_600_000, nowMs)}).`,
    },
    {
      availableCount: 3,
      credits: [
        { id: "expired", expiresAt: nowSeconds },
        { id: "other", resetType: "unknown", expiresAt: nowSeconds + 60 },
        { id: "expiring", resetType: "codexRateLimits", expiresAt: nowSeconds + 3600 },
        { id: "no-expiry", expiresAt: null },
      ],
      notice: `3 banked resets are available (earliest known expires ${formatCalendarResetTime(nowMs + 3_600_000, nowMs)}).`,
    },
  ])(
    "offers $availableCount banked resets on an account block",
    ({ availableCount, credits, notice }) => {
      const rateLimits = {
        ordinaryUsageAllowed: false,
        rateLimits: bucket({ primary: window(100, null) }),
      };
      const baseline = usageError({ rateLimits, nowMs });
      const message = usageError({
        rateLimits: { ...rateLimits, rateLimitResetCredits: { availableCount, credits } },
        nowMs,
      });
      if (notice) {
        expect(message).toContain(notice);
        expect(message).toContain(
          "redeem a banked reset in Codex (/usage) or ChatGPT usage settings",
        );
      } else {
        expect(message).toBe(baseline);
      }
    },
  );

  it.each<JsonObject>([
    { spendControlReached: true, primary: window(100, null) },
    { spendControlReached: true, primary: window(0, null) },
    { spendControlReached: true },
    { rateLimitReachedType: "workspace_owner_credits_depleted" },
    { rateLimitReachedType: "workspace_member_credits_depleted" },
  ])("does not offer banked resets for workspace or spend-control blocks %j", (block) => {
    const rateLimits = {
      ordinaryUsageAllowed: false,
      rateLimits: bucket(block),
      rateLimitResetCredits: { availableCount: 1 },
    };
    const message = usageError({ rateLimits, nowMs });
    expect(message).toContain("Codex reported a usage or quota limit.");
    expect(message).not.toMatch(/banked reset|redeem/i);
    expect(
      describeCodexUsageLimitError({
        codexErrorInfo: "usageLimitExceeded",
        rateLimits: {
          ordinaryUsageAllowed: false,
          rateLimits: bucket({ ...block, primary: window(100, nowSeconds + 3600) }),
        },
        nowMs,
      }),
    ).toMatchObject({
      message: expect.stringContaining("Next reset in"),
      needsRateLimitRefresh: false,
    });
  });

  it("honors account spend control when the only exhausted window is model-specific", () => {
    const message = usageError({
      rateLimits: {
        ordinaryUsageAllowed: false,
        ...byLimitId(
          bucket({ spendControlReached: true, primary: window(35, nowSeconds + 1800) }),
          {
            model: bucket({ limitId: "model", primary: window(100, nowSeconds + 3600) }),
          },
        ),
        rateLimitResetCredits: { availableCount: 1 },
      },
      nowMs,
    });
    expect(message).toContain("Next reset in");
    expect(message).not.toMatch(/banked reset|redeem/i);
  });

  it("keeps the prior reset time when refreshed exhausted limits omit resetsAt", () => {
    const message = usageError({
      rateLimits: {
        ordinaryUsageAllowed: false,
        rateLimits: bucket({ primary: window(100, null) }),
        rateLimitResetCredits: { availableCount: 1 },
      },
      rateLimitsAuthoritative: true,
      priorBlockingRateLimits: {
        ordinaryUsageAllowed: false,
        rateLimits: bucket({ primary: window(100, nowSeconds + 3600) }),
      },
      nowMs,
    });
    expect(message).toContain("Next reset in 1 hour");
    expect(message).toContain("1 banked reset is available.");
    expect(message).not.toContain("could not determine a reset time");
  });

  it("does not let an unrelated model bucket clear a remembered account spend-control flag", () => {
    const message = usageError({
      rateLimits: {
        ordinaryUsageAllowed: false,
        ...byLimitId(bucket({ spendControlReached: null }), {
          model: bucket({
            limitId: "model",
            spendControlReached: false,
            primary: window(100, nowSeconds + 3600),
          }),
        }),
        rateLimitResetCredits: { availableCount: 2 },
      },
      rateLimitsAuthoritative: true,
      priorSpendControlLimitIds: ["codex"],
      nowMs,
    });
    expect(message).toContain("Next reset in 1 hour");
    expect(message).not.toMatch(/banked reset|redeem/i);
  });
});

describe("resolveCodexRateLimitsReadParams", () => {
  it("uses compact reads on Codex >= 0.154.0 and parameterless reads on older or detailed calls", () => {
    expect(resolveCodexRateLimitsReadParams("0.149.0")).toBeUndefined();
    expect(resolveCodexRateLimitsReadParams("0.153.0")).toBeUndefined();
    expect(resolveCodexRateLimitsReadParams(undefined)).toBeUndefined();
    expect(resolveCodexRateLimitsReadParams("0.154.0")).toEqual({
      excludeResetCreditDetails: true,
    });
    expect(resolveCodexRateLimitsReadParams("0.180.0")).toEqual({
      excludeResetCreditDetails: true,
    });
    expect(
      resolveCodexRateLimitsReadParams("0.180.0", { includeResetCreditDetails: true }),
    ).toBeUndefined();
  });
});

describe("buildCodexAppServerUsageSnapshot", () => {
  it.each([false, true])(
    "summarizes available banked resets with accountDetails=%s",
    (accountDetails) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
      const rateLimitResetCredits = {
        availableCount: 2,
        credits: [
          {
            id: "first",
            status: "available",
            resetType: "codexRateLimits",
            grantedAt: 1_700_000_000,
            expiresAt: 1_700_003_600,
            title: "Banked reset",
          },
          { id: "second", expiresAt: null, title: null },
          { id: "redeemed", status: "redeemed", expiresAt: nowSeconds + 60 },
          { id: "other", resetType: "unknown", expiresAt: nowSeconds + 60 },
          { id: "invalid", expiresAt: "invalid" },
          { id: "  " },
          null,
        ],
      };
      try {
        expect(
          buildCodexAppServerUsageSnapshot({ rateLimitResetCredits }, { accountDetails })
            .resetCredits,
        ).toStrictEqual({
          availableCount: 2,
          earliestExpiresAt: 1_700_003_600_000,
          expiryComplete: true,
        });
        expect(
          buildCodexAppServerUsageSnapshot(
            { rateLimitResetCredits: { ...rateLimitResetCredits, availableCount: 0 } },
            { accountDetails },
          ),
        ).not.toHaveProperty("resetCredits");
      } finally {
        clock.mockRestore();
      }
    },
  );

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
    expect(resolveCodexUsageLimitResetAtMs(payload, nowMs)).toBe(weeklyReset * 1000);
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
      expect(resolveCodexUsageLimitResetAtMs(payload, nowMs)).toBe(resetsAt * 1000);
      expect(summarizeCodexRateLimits(payload, nowMs)).toContain(
        "Extra quota: primary 0% left ⏱1h",
      );
      const errorMessage = usageError({
        rateLimits: payload,
        rateLimitsAuthoritative: true,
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

  it("includes available banked resets and qualified expiry in rate-limit summaries", () => {
    const payload = {
      ...byLimitId(namedBucket({ primary: window(42, nowSeconds + 3600) })),
      rateLimitResetCredits: {
        availableCount: 3,
        credits: [{ id: "credit-1", expiresAt: nowSeconds + 7200 }],
      },
    };
    expect(summarizeCodexRateLimits(payload, nowMs)).toBe(
      `Codex: primary 58% left ⏱1h; Banked resets: 3 available (earliest known expires ${formatCalendarResetTime(nowMs + 7_200_000, nowMs)})`,
    );
  });
});
