// Covers DeepSeek provider usage fetch parsing.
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
          { currency: "USD", total_balance: "invalid" },
          { currency: " ", total_balance: -2, granted_balance: "1", topped_up_balance: "4" },
          { total_balance: "-0" },
          { currency: null, total_balance: "4.50" },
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
        { type: "balance", amount: 4.5, unit: "credits" },
        { type: "balance", amount: 3, unit: "EUR" },
        { type: "balance", amount: 2, unit: "RMB" },
      ],
      summary:
        "Balance $1.25 · Balance ¥42.50 · Granted ¥12.00 · Topped up ¥30.50 · Balance -2.00 · Granted 1.00 · Topped up 4.00 · Balance 0.00 · Balance 4.50 · Balance 3.00 EUR · Balance ¥2.00",
    });
  });

  const validBalance = {
    currency: " usd ",
    total_balance: "1.25",
    granted_balance: "0.25",
    topped_up_balance: "1",
  };
  const numericCurrencyBalance = { currency: 42, total_balance: "9" };
  it.each([
    { name: "a preceding null row", balances: [null, validBalance] },
    { name: "a trailing null row", balances: [validBalance, null] },
    { name: "a preceding numeric currency", balances: [numericCurrencyBalance, validBalance] },
    { name: "a trailing numeric currency", balances: [validBalance, numericCurrencyBalance] },
  ])("preserves a valid balance alongside $name", async ({ balances }) => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, { is_available: true, balance_infos: balances }),
    );

    const result = await fetchDeepSeekUsage("deepseek-key", 5000, mockFetch);

    expect(result).toMatchObject({
      billing: [{ type: "balance", amount: 1.25, unit: "USD" }],
      summary: "Balance $1.25 · Granted $0.25 · Topped up $1.00",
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
});
