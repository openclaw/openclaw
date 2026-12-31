import { describe, expect, it, vi } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../test-utils/provider-usage-fetch.js";
import { fetchDeepSeekUsage } from "./provider-usage.fetch.deepseek.js";

describe("fetchDeepSeekUsage", () => {
  it("aggregates mixed-currency balance snapshots", async () => {
    const mockFetch = createProviderUsageFetch(async (url, init) => {
      const headers = (init?.headers as Record<string, string> | undefined) ?? {};
      expect(url).toBe("https://api.deepseek.com/user/balance");
      expect(headers.Authorization).toBe("Bearer deepseek-key");
      expect(headers.Accept).toBe("application/json");
      return makeResponse(200, {
        is_available: true,
        balance_infos: [
          {
            currency: " usd ",
            total_balance: "1.25",
            granted_balance: "0",
            topped_up_balance: "1.25",
          },
          {
            currency: " cny ",
            total_balance: "42.50",
            granted_balance: "12.00",
            topped_up_balance: "30.50",
          },
          { currency: 42, total_balance: "invalid" },
          { currency: " ", total_balance: -2, granted_balance: "1", topped_up_balance: "4" },
          { total_balance: "-0" },
          { currency: "EUR", total_balance: 3 },
          { currency: "rmb", total_balance: 2, granted_balance: "-1", topped_up_balance: "0" },
        ],
      });
    });

    const result = await fetchDeepSeekUsage("deepseek-key", 5000, mockFetch);

    expect(result).toEqual({
      provider: "deepseek",
      displayName: "DeepSeek",
      windows: [],
      billing: [
        { type: "balance", amount: 1.25, unit: "USD" },
        { type: "balance", amount: 42.5, unit: "CNY" },
        { type: "balance", amount: -0, unit: "credits" },
        { type: "balance", amount: 3, unit: "EUR" },
        { type: "balance", amount: 2, unit: "RMB" },
      ],
      summary:
        "Balance $1.25 · Balance ¥42.50 · Granted ¥12.00 · Topped up ¥30.50 · Balance -2.00 · Granted 1.00 · Topped up 4.00 · Balance 0.00 · Balance 3.00 EUR · Balance ¥2.00",
    });
  });

  it("returns HTTP errors for failed balance requests", async () => {
    const response = makeResponse(401, { error: "invalid api key" });
    const cancel = vi.spyOn(response.body!, "cancel").mockResolvedValue(undefined);
    const mockFetch = createProviderUsageFetch(async () => response);

    const result = await fetchDeepSeekUsage("deepseek-key", 5000, mockFetch);

    expect(cancel).toHaveBeenCalledOnce();
    expect(result.error).toBe("HTTP 401");
    expect(result.windows).toHaveLength(0);
    expect(result.summary).toBeUndefined();
  });

  it.each([["null response", null]])("treats %s as absent balance data", async (_name, payload) => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(200, payload));

    const result = await fetchDeepSeekUsage("deepseek-key", 5000, mockFetch);

    expect(result.error).toBe("No balance data");
    expect(result.windows).toHaveLength(0);
  });

  it("marks unavailable accounts while keeping the balance summary", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        is_available: false,
        balance_infos: [{ currency: "CNY", total_balance: "0" }],
      }),
    );

    const result = await fetchDeepSeekUsage("deepseek-key", 5000, mockFetch);

    expect(result.summary).toBe("Balance ¥0.00");
    expect(result.plan).toBe("Unavailable");
  });

  it.each([
    [
      "non-object entries",
      [null, "bad", { currency: "USD", total_balance: "12.50" }],
      { billing: [{ type: "balance", amount: 12.5, unit: "USD" }], summary: "Balance $12.50" },
    ],
    [
      "non-string currency",
      [{ currency: 42, total_balance: "10.00" }],
      { billing: [{ type: "balance", amount: 10, unit: "credits" }], summary: "Balance 10.00" },
    ],
    ["only null entries", [null], { error: "No balance data" }],
  ])("handles %s in balance_infos", async (_label, balanceInfos, expected) => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, { is_available: true, balance_infos: balanceInfos }),
    );
    expect(await fetchDeepSeekUsage("deepseek-key", 5000, mockFetch)).toEqual({
      provider: "deepseek",
      displayName: "DeepSeek",
      windows: [],
      ...expected,
    });
  });
});
