import { describe, expect, it } from "vitest";
import type { JsonObject } from "./protocol.js";
import { formatCalendarResetTime } from "./rate-limit-time.js";
import {
  buildCodexAppServerUsageSnapshot,
  describeCodexUsageLimitError,
  formatCodexUsageLimitErrorMessage,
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

  it("keeps zero resets out of quota notices", () => {
    const rateLimits = {
      ordinaryUsageAllowed: false,
      rateLimits: bucket({ primary: window(100, null) }),
    };
    expect(
      usageError({
        rateLimits: { ...rateLimits, rateLimitResetCredits: { availableCount: 0 } },
        nowMs,
      }),
    ).toBe(usageError({ rateLimits, nowMs }));
  });

  it.each<JsonObject>([
    { spendControlReached: true, primary: window(100, null) },
    { spendControlReached: true, primary: window(0, null) },
    { spendControlReached: true },
    { rateLimitReachedType: "workspace_owner_credits_depleted" },
    { rateLimitReachedType: "workspace_member_credits_depleted" },
    { rateLimitReachedType: "workspace_owner_usage_limit_reached" },
    { rateLimitReachedType: "workspace_member_usage_limit_reached" },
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
});

describe("buildCodexAppServerUsageSnapshot", () => {
  it("projects only the available count, including on windowless reads", () => {
    const rateLimitResetCredits = {
      availableCount: 2,
      credits: [{ id: "voucher", expiresAt: 4_000_000_000, title: "Private" }],
    };
    expect(buildCodexAppServerUsageSnapshot({ rateLimitResetCredits }).resetCredits).toStrictEqual({
      availableCount: 2,
    });
    expect(
      buildCodexAppServerUsageSnapshot({ rateLimitResetCredits: { availableCount: 0 } })
        .resetCredits,
    ).toStrictEqual({ availableCount: 0 });
    for (const availableCount of [-1, 1.5, "1", null]) {
      expect(
        buildCodexAppServerUsageSnapshot({ rateLimitResetCredits: { availableCount } }),
      ).not.toHaveProperty("resetCredits");
    }
  });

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

  it("skips a windowless spend-control placeholder when another bucket has measured windows", () => {
    const result = buildCodexAppServerUsageSnapshot(
      byLimitId(bucket({ spendControlReached: true }), {
        other: bucket({ limitId: "other", primary: window(35, 1_900_000_000) }),
      }),
    );
    expect(result.windows).toEqual([{ label: "5h", usedPercent: 35, resetAt: 1_900_000_000_000 }]);
  });

  it("keeps saved-account billing and extra quota groups tied to a windowless codex bucket", () => {
    const payload = byLimitId(
      bucket({ planType: "pro", credits: { hasCredits: true, balance: "12.5" } }),
      {
        model: bucket({
          limitId: "model",
          limitName: "Model quota",
          primary: window(35, 1_900_000_000),
        }),
        base_model_inference: bucket({
          limitId: "base_model_inference",
          limitName: "gpt-reserve",
          secondary: window(0, 1_900_000_000, 10_080),
        }),
      },
    );
    const result = buildCodexAppServerUsageSnapshot(payload, { accountDetails: true });
    expect(result).toMatchObject({
      plan: "pro",
      billing: [{ type: "balance", amount: 12.5, unit: "credits" }],
      windows: [
        {
          label: "Week",
          groupLabel: "Luna Reserve (separate route)",
          usedPercent: 0,
          resetAt: 1_900_000_000_000,
        },
        {
          label: "5h",
          groupLabel: "Model quota",
          usedPercent: 35,
          resetAt: 1_900_000_000_000,
        },
      ],
    });
    expect(buildCodexAppServerUsageSnapshot(payload)).toMatchObject({
      plan: "pro (13 credits)",
      windows: [{ label: "5h", usedPercent: 35, resetAt: 1_900_000_000_000 }],
    });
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
    const payload: JsonObject = {
      ...byLimitId(namedBucket({ primary: window(42, nowSeconds + 3600) })),
      rateLimitResetCredits: {
        availableCount: 3,
        credits: [
          { id: "expired", expiresAt: nowSeconds },
          { id: "spent", status: "redeemed", expiresAt: nowSeconds + 100 },
          { id: "other", resetType: "unknown", expiresAt: nowSeconds + 200 },
          { id: "", expiresAt: nowSeconds + 300 },
          { id: "invalid", expiresAt: "invalid" },
          { id: "later", expiresAt: nowSeconds + 8600 },
          {
            id: "next",
            status: "available",
            resetType: "codexRateLimits",
            expiresAt: nowSeconds + 7200,
          },
          { id: "permanent", expiresAt: null },
        ],
      },
    };
    expect(summarizeCodexRateLimits(payload, nowMs)).toBe(
      `Codex: primary 58% left ⏱1h; Banked resets: 3 available (earliest known expires ${formatCalendarResetTime(nowMs + 7_200_000, nowMs)})`,
    );
  });
});
