import { afterEach, expect, it, vi } from "vitest";
import {
  createProviderUsageFetch,
  makeResponse,
  toRequestUrl,
} from "../test-utils/provider-usage-fetch.js";
import { fetchCodexUsage } from "./provider-usage.fetch.codex.js";

const usagePath = "/backend-api/wham/usage";
const resetCreditsPath = "/backend-api/wham/rate-limit-reset-credits";
const nowMs = Date.UTC(2026, 0, 1);

afterEach(() => vi.restoreAllMocks());

const window = (seconds: number, used: number, reset?: number) => ({
  limit_window_seconds: seconds,
  used_percent: used,
  ...(reset === undefined ? {} : { reset_at: reset }),
});
const fetchUsage = (data: unknown) =>
  fetchCodexUsage(
    "token",
    undefined,
    5000,
    createProviderUsageFetch(async () => makeResponse(200, data)),
  );

it("returns token expired for a 401 auth failure", async () => {
  const mockFetch = createProviderUsageFetch(async () =>
    makeResponse(401, { error: "unauthorized" }),
  );
  const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
  expect(result).toMatchObject({ error: "Token expired", windows: [] });
});

it("parses windows, reset times, plan, and credit balance", async () => {
  const mockFetch = createProviderUsageFetch(async (_url, init) => {
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    expect(headers).toMatchObject({
      "ChatGPT-Account-Id": "acct-1",
      originator: "openclaw",
      "User-Agent": expect.stringMatching(/^openclaw\//),
    });
    return makeResponse(200, {
      rate_limit: {
        primary_window: window(10_800, 35.5, 1_700_000_000),
        secondary_window: window(86_400, 75, 1_700_050_000),
      },
      plan_type: "Plus",
      credits: { balance: "12.5" },
    });
  });

  const result = await fetchCodexUsage("token", "acct-1", 5000, mockFetch);

  expect(result).toMatchObject({
    provider: "openai",
    plan: "Plus",
    billing: [{ type: "balance", amount: 12.5, unit: "credits" }],
  });
  expect(result.windows).toEqual([
    { label: "3h", usedPercent: 35.5, resetAt: 1_700_000_000_000 },
    { label: "Day", usedPercent: 75, resetAt: 1_700_050_000_000 },
  ]);
});

it.each([
  [604_800, 7, 10, 1_700_500_000],
  [86_400, 14, 20, 1_700_000_000 + 5 * 24 * 60 * 60],
])(
  "labels a %s-second secondary window with weekly cadence as Week",
  async (seconds, primaryUsed, secondaryUsed, reset) => {
    const result = await fetchUsage({
      rate_limit: {
        primary_window: window(10_800, primaryUsed, 1_700_000_000),
        secondary_window: window(seconds, secondaryUsed, reset),
      },
    });
    expect(result.windows).toEqual([
      { label: "3h", usedPercent: primaryUsed, resetAt: 1_700_000_000_000 },
      { label: "Week", usedPercent: secondaryUsed, resetAt: reset * 1000 },
    ]);
  },
);

it("labels short secondary windows in hours", async () => {
  const result = await fetchUsage({
    credits: { balance: "not-a-number" },
    rate_limit: { secondary_window: window(21_600, 11) },
  });
  expect(result.windows).toEqual([{ label: "6h", usedPercent: 11, resetAt: undefined }]);
  expect(result.billing).toBeUndefined();
});

it.each([undefined, 0, -1, 1.5, "1"])(
  "does not fetch reset details for count %s",
  async (count) => {
    const fetchFn = createProviderUsageFetch(() =>
      makeResponse(
        200,
        count === undefined ? {} : { rate_limit_reset_credits: { available_count: count } },
      ),
    );
    const snapshot = await fetchCodexUsage("token", undefined, 5000, fetchFn);
    expect(snapshot).not.toHaveProperty("resetCredits");
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(new URL(toRequestUrl(fetchFn.mock.calls[0]![0])).pathname).toBe(usagePath);
  },
);

it.each([0, 2, 3])(
  "summarizes available reset credits using the detail count %i",
  async (count) => {
    vi.spyOn(Date, "now").mockReturnValue(nowMs);
    const fetchFn = createProviderUsageFetch((url) =>
      new URL(url).pathname === usagePath
        ? makeResponse(200, { rate_limit_reset_credits: { available_count: 3 } })
        : makeResponse(200, {
            available_count: count,
            credits: [
              {
                id: "first",
                status: "available",
                reset_type: "codex_rate_limits",
                granted_at: "2026-01-01T00:00:00Z",
                expires_at: "2026-01-02T00:00:00Z",
                title: "Banked reset",
              },
              { id: "second", granted_at: 1_767_225_600, expires_at: null },
              { id: "redeemed", status: "redeemed", expires_at: 1_767_225_660 },
              { id: "other", reset_type: "other", expires_at: 1_767_225_660 },
              { id: "expired", expires_at: 1_767_225_600 },
              { id: "invalid", expires_at: "invalid" },
              { id: "  " },
              null,
            ],
          }),
    );
    const snapshot = await fetchCodexUsage("token", "acct-1", 10_000, fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const [url, init] = fetchFn.mock.calls[1]!;
    expect(new URL(toRequestUrl(url))).toMatchObject({
      protocol: "https:",
      hostname: "chatgpt.com",
      pathname: resetCreditsPath,
    });
    expect(init).toEqual(
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer token",
          "ChatGPT-Account-Id": "acct-1",
          originator: "openclaw",
        }),
        signal: expect.any(AbortSignal),
      }),
    );
    if (count === 0) {
      expect(snapshot).not.toHaveProperty("resetCredits");
    } else {
      expect(snapshot.resetCredits).toStrictEqual({
        availableCount: count,
        earliestExpiresAt: 1_767_312_000_000,
        expiryComplete: count === 2,
      });
    }
  },
);

it("omits expiry metadata when the listed reset credits do not expire", async () => {
  const fetchFn = createProviderUsageFetch((url) =>
    new URL(url).pathname === usagePath
      ? makeResponse(200, { rate_limit_reset_credits: { available_count: 2 } })
      : makeResponse(200, { credits: [{ id: "reset-1", expires_at: null }] }),
  );
  const snapshot = await fetchCodexUsage("token", undefined, 5000, fetchFn);
  expect(snapshot.resetCredits).toStrictEqual({ availableCount: 2 });
});

it.each(["HTTP 500", "network error", "malformed JSON", "timeout"])(
  "retains the usage snapshot when reset details fail with %s",
  async (failure) => {
    const cancel = vi.fn();
    const fetchFn = createProviderUsageFetch((url) => {
      if (new URL(url).pathname === usagePath) {
        return makeResponse(200, {
          plan_type: "Plus",
          rate_limit_reset_credits: { available_count: 2 },
        });
      }
      switch (failure) {
        case "HTTP 500":
          return new Response(new ReadableStream({ cancel }), { status: 500 });
        case "network error":
          throw new TypeError("fetch failed");
        case "timeout":
          throw new DOMException("Timed out", "TimeoutError");
        default:
          return makeResponse(200, "{");
      }
    });
    const snapshot = await fetchCodexUsage("token", undefined, 5000, fetchFn);
    expect(snapshot).toMatchObject({ plan: "Plus", resetCredits: { availableCount: 2 } });
    expect(snapshot.resetCredits).toStrictEqual({ availableCount: 2 });
    expect(snapshot.error).toBeUndefined();
    if (failure === "HTTP 500") {
      expect(cancel).toHaveBeenCalledOnce();
    }
  },
);

it.each(["details disabled", "deadline elapsed"])(
  "returns the count without a detail request when %s",
  async (scenario) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const fetchFn = createProviderUsageFetch(() => {
      if (scenario === "deadline elapsed") {
        now.mockReturnValue(15_000);
      }
      return makeResponse(200, { rate_limit_reset_credits: { available_count: 2 } });
    });
    try {
      const snapshot = await fetchCodexUsage("token", undefined, 5_000, fetchFn, undefined, {
        includeResetCreditDetails: scenario !== "details disabled",
      });
      expect(snapshot.resetCredits).toEqual({ availableCount: 2 });
      expect(fetchFn).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  },
);

it("bounds the detail request by the remaining budget", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const fetchFn = createProviderUsageFetch((url) => {
    if (new URL(url).pathname === usagePath) {
      now.mockReturnValue(13_500);
      return makeResponse(200, { rate_limit_reset_credits: { available_count: 1 } });
    }
    return makeResponse(200, { available_count: 1, credits: [] });
  });
  try {
    await fetchCodexUsage("token", undefined, 5_000, fetchFn);
    expect(timeout).toHaveBeenNthCalledWith(2, 1_500);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    timeout.mockRestore();
  }
});
