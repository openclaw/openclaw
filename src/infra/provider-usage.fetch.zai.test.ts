import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../test-utils/provider-usage-fetch.js";
import { fetchZaiUsage } from "./provider-usage.fetch.zai.js";
import { formatUsageWindowSummary } from "./provider-usage.format.js";

const fetchUsage = (body: unknown, status = 200) =>
  fetchZaiUsage(
    "key",
    5000,
    createProviderUsageFetch(async () => makeResponse(status, body)),
  );
const quota = (limits: unknown[], metadata = {}) =>
  fetchUsage({ success: true, code: 200, data: { limits, ...metadata } });
const limit = (
  type: string,
  percentage: unknown,
  unit?: number,
  number?: number,
  nextResetTime?: unknown,
) => ({ type, percentage, unit, number, nextResetTime });
const tokens = (percentage: unknown, unit?: number, number?: number, nextResetTime?: unknown) =>
  limit("TOKENS_LIMIT", percentage, unit, number, nextResetTime);
const window = (label: string, usedPercent: number, resetAt?: number) => ({
  label,
  usedPercent,
  resetAt,
});

describe("fetchZaiUsage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reports HTTP failures", async () => {
    const result = await fetchUsage("unavailable", 503);
    expect(result).toMatchObject({ error: "HTTP 503", windows: [] });
  });

  it.each([
    [null, "API error"],
    [{ success: true, code: "200oops" }, "API error"],
    [{ success: false, code: 500, msg: "quota endpoint disabled" }, "quota endpoint disabled"],
  ])("reports invalid API payloads: %j", async (payload, error) => {
    const result = await fetchUsage(payload);
    expect(result).toMatchObject({ error, windows: [] });
  });

  it("returns empty usage for missing data", async () => {
    expect(await fetchUsage({ success: true, code: 200 })).toEqual({
      provider: "zai",
      displayName: "z.ai",
      windows: [],
      plan: undefined,
    });
  });

  it("preserves the documented quota reset timestamps in usage reports", async () => {
    // https://github.com/zai-org/ZCode/blob/aac4755666d09fdcd70272fcf063c077a639015f/docs/bigmodel-coding-plan-usage-quota.md
    const result = await quota(
      [tokens(1, 3, 5, 1_778_753_640_304), limit("TIME_LIMIT", 0, 5, 1, 1_781_345_721_976)],
      { level: "lite" },
    );

    expect(result.windows).toEqual([
      window("Tokens (5h)", 1, 1_778_753_640_304),
      window("Monthly", 0, 1_781_345_721_976),
    ]);
    vi.spyOn(Date, "now").mockReturnValue(1_778_750_040_304);
    expect(formatUsageWindowSummary({ ...result, windows: result.windows.slice(0, 1) })).toBe(
      "Tokens (5h) 99% left ⏱1h",
    );
  });

  it("reports credit-metered Coding Plan pools", async () => {
    const result = await quota(
      [
        {
          ...limit("CREDIT_LIMIT", 21, 3, 5, 1_795_872_076_958),
          usage: 28_000,
          currentValue: 5_969,
        },
        { ...limit("CREDIT_LIMIT", 32, 6, 1, 1_796_106_818_984), usage: 140_000 },
      ],
      { level: "max" },
    );
    expect(result.error).toBeUndefined();
    expect(result.windows).toEqual([
      window("Credits (5h)", 21, 1_795_872_076_958),
      window("Credits (1w)", 32, 1_796_106_818_984),
    ]);
  });

  it.each([200, "200"])(
    "normalizes independently encoded quota fields with code %j",
    async (code) => {
      const seed = 0x5a17;
      let state = seed;
      const periods = [
        [1, "d"],
        [3, "h"],
        [5, "mo"],
        [6, "w"],
      ] as const;
      // One response can mix representations between rows and within one row.
      const rows = periods.flatMap(([unit, suffix]) =>
        Array.from({ length: 8 }, (_, mask) => {
          state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
          const number = 1 + (state % 24);
          const percentage = (1 + ((state >>> 16) % 999)) / 10;
          const wire = (value: number, bit: number) => (mask & bit ? String(value) : value);
          return {
            input: {
              type: "TOKENS_LIMIT",
              percentage: wire(percentage, 1),
              unit: wire(unit, 2),
              number: wire(number, 4),
            },
            expected: window(`Tokens (${number}${suffix})`, percentage),
          };
        }),
      );
      rows.push({
        input: { type: "TIME_LIMIT", percentage: "123", unit: "5", number: "1" },
        expected: window("Monthly", 100),
      });
      const result = await fetchUsage({
        success: true,
        code,
        data: { limits: rows.map(({ input }) => input) },
      });
      expect(result.error).toBeUndefined();
      expect(result.windows).toHaveLength(rows.length);
      rows.forEach(({ input, expected }, index) => {
        expect(
          result.windows[index],
          `seed ${seed}, row ${index}: ${JSON.stringify(input)}`,
        ).toEqual(expected);
      });
    },
  );

  it.each([
    undefined,
    8_640_000_000_000_001,
    "1778753640304",
    true,
    { timestamp: 1_778_753_640_304 },
  ])(
    "keeps quota visible without a reset for unsupported timestamps: %j",
    async (nextResetTime) => {
      const result = await quota([tokens(20, 6, 1, nextResetTime)]);
      expect(result.windows).toEqual([window("Tokens (1w)", 20)]);
    },
  );

  it("normalizes valid limits without letting malformed siblings discard them", async () => {
    const reset = "2026-01-08T00:00:00Z";
    const result = await quota(
      [
        null,
        "invalid",
        { type: "OTHER_LIMIT", percentage: 50 },
        tokens(32, 3, 6, reset),
        tokens(8, 5, 15, "not-a-date"),
        limit("TIME_LIMIT", 140, 1, 30),
        tokens(-5, 99),
        tokens(10, 3),
        limit("TIME_LIMIT", "40"),
        { type: "TOKENS_LIMIT", percentage: "45.6%", unit: "3hours", number: "123days" },
      ],
      { plan: " Pro " },
    );
    expect(result.plan).toBe("Pro");
    expect(result.windows).toEqual([
      window("Tokens (6h)", 32, Date.parse(reset)),
      window("Tokens (15mo)", 8),
      window("Monthly", 100),
      window("Tokens (Limit)", 0),
      window("Tokens (Limit)", 10),
      window("Monthly", 40),
      window("Tokens (Limit)", 0),
    ]);
  });
});
