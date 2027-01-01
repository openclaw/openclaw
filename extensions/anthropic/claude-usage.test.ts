import { createProviderUsageFetch, makeResponse } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClaudeUsage } from "./claude-usage.js";

const scopeMessage = "missing scope requirement user:profile";
const scopeError = `HTTP 403: ${scopeMessage}`;
const scopeResponse = () => makeResponse(403, { error: { message: scopeMessage } });
const run = (fetch: typeof globalThis.fetch) => fetchClaudeUsage("token", 5000, fetch);
const fetchUsage = (payload: unknown) =>
  run(createProviderUsageFetch(async () => makeResponse(200, payload)));

function fallbackFetch(org: Response, usage: Response) {
  return createProviderUsageFetch(async (url, init) => {
    if (url.includes("/api/oauth/usage")) {
      return scopeResponse();
    }
    expect(new Headers(init?.headers).get("Cookie")).toBe("sessionKey=sk-ant-session");
    return url.endsWith("/api/organizations") ? org : usage;
  });
}

describe("fetchClaudeUsage", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([Number, String])("normalizes %s usage windows and billing", async (numeric) => {
    const reset = "2026-01-12T00:00:00Z";
    const fable = { scope: { model: { display_name: " ", id: " Fable " } }, resets_at: reset };
    const result = await fetchUsage({
      five_hour: { utilization: numeric(-5), resets_at: "not-a-date" },
      seven_day: { utilization: numeric(140), resets_at: reset },
      seven_day_sonnet: { utilization: numeric(67) },
      seven_day_opus: { utilization: numeric(90) },
      limits: [
        null,
        [],
        "malformed",
        { percent: 50, scope: [] },
        { percent: 60, scope: { model: [] } },
        { percent: 80, is_active: false, scope: { model: { id: "Inactive" } } },
        { percent: 80, scope: { model: { display_name: " sonnet " } } },
        { percent: numeric(27), ...fable },
        { percent: 90, scope: { model: { display_name: "FABLE" } } },
        { percent: numeric(0), is_active: null, scope: { model: { id: "Zero" } } },
      ],
      extra_usage: {
        is_enabled: true,
        monthly_limit: numeric(100000),
        used_credits: numeric(4132),
        utilization: numeric(4.132),
        currency: "usd",
      },
    });
    expect(result.windows).toEqual([
      {
        label: "5h",
        usedPercent: 0,
        resetAt: undefined,
        durationMs: 18_000_000,
      },
      {
        label: "Week",
        usedPercent: 100,
        resetAt: Date.parse(reset),
        durationMs: 604_800_000,
      },
      { label: "Sonnet", usedPercent: 67 },
      { label: "Fable", usedPercent: 27, resetAt: Date.parse(reset) },
      { label: "Zero", usedPercent: 0, resetAt: undefined },
    ]);
    expect(result.billing).toEqual([
      { type: "budget", used: 41.32, limit: 1000, unit: "USD", period: "month" },
    ]);
  });

  it("preserves Opus when sibling windows and activity flags are malformed", async () => {
    const result = await fetchUsage({
      five_hour: { utilization: "not-a-number" },
      seven_day: null,
      seven_day_sonnet: {},
      seven_day_opus: { utilization: 44 },
      extra_usage: { is_enabled: "false", utilization: 12 },
    });
    expect(result.error).toBeUndefined();
    expect(result.windows).toEqual([{ label: "Opus", usedPercent: 44 }]);
  });

  it("keeps numeric and string extra usage percentages when budget data is incomplete", async () => {
    const seed = 0x190449;
    let state = seed;
    for (let sample = 0; sample < 16; sample++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const percent = (state % 10001) / 100;
      const amount = state % 100000;
      const budgets = [{ used_credits: amount }, { monthly_limit: amount }, {}];
      for (const utilization of [percent, String(percent)]) {
        const extra_usage = { is_enabled: true, ...budgets[sample % budgets.length], utilization };
        const result = await fetchUsage({ extra_usage });
        const context = `seed=${seed}, sample=${sample}, extra_usage=${JSON.stringify(extra_usage)}`;
        expect(result.windows, context).toEqual([{ label: "Extra usage", usedPercent: percent }]);
        expect(result.billing, context).toBeUndefined();
      }
    }
  });

  it("keeps a zero budget instead of an extra usage window", async () => {
    const result = await fetchUsage({
      extra_usage: {
        is_enabled: true,
        utilization: 12,
        used_credits: 0,
        monthly_limit: 0,
        currency: 123,
      },
    });
    expect(result.windows).toEqual([]);
    expect(result.billing).toEqual([
      { type: "budget", used: 0, limit: 0, unit: "USD", period: "month" },
    ]);
  });

  it("bounds non-JSON error bodies while preserving the HTTP status", async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull: (controller) =>
          pulls++ < 64 ? controller.enqueue(new Uint8Array(1024 * 1024)) : controller.close(),
        cancel,
      }),
      { status: 502 },
    );
    const result = await run(createProviderUsageFetch(async () => response));
    expect(result.error).toBe("HTTP 502");
    expect(result.windows).toEqual([]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(pulls).toBeLessThan(64);
  });

  it("reports malformed successful JSON", async () => {
    const result = await fetchUsage("{not json");
    expect(result.error).toBe("Malformed usage response");
    expect(result.windows).toEqual([]);
  });

  it.each([
    ["CLAUDE_AI_SESSION_KEY", "sk-ant-session"],
    ["CLAUDE_WEB_COOKIE", "Cookie: foo=bar; sessionKey=sk-ant-session"],
  ])("falls back to web usage with %s", async (name, value) => {
    vi.stubEnv(name, value);
    const fetch = fallbackFetch(
      makeResponse(200, [{ uuid: "org-a" }]),
      makeResponse(200, {
        five_hour: { utilization: 12 },
        limits: [{ percent: 30, scope: { model: { id: "Extra usage" } } }],
        extra_usage: { is_enabled: true, utilization: 25, used_credits: 25, monthly_limit: 100 },
      }),
    );
    const result = await run(fetch);
    expect(result.error).toBeUndefined();
    expect(result.windows).toEqual([
      {
        label: "5h",
        usedPercent: 12,
        resetAt: undefined,
        durationMs: 18_000_000,
      },
      { label: "Extra usage", usedPercent: 30, resetAt: undefined },
      { label: "Extra usage", usedPercent: 25 },
    ]);
    expect(result.billing).toBeUndefined();
    expect(result.usageSource).toBe("provider");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not attempt web fallback without a valid session key", async () => {
    vi.stubEnv("CLAUDE_AI_SESSION_KEY", "invalid");
    vi.stubEnv("CLAUDE_WEB_SESSION_KEY", "invalid");
    vi.stubEnv("CLAUDE_WEB_COOKIE", "foo=bar");
    const fetch = createProviderUsageFetch(async () => scopeResponse());
    expect((await run(fetch)).error).toBe(scopeError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["org request failed", 500, "boom", 200, {}],
    ["malformed org id", 200, [{ uuid: 123 }], 200, {}],
    ["usage request failed", 200, [{ uuid: "org-a" }], 503, "down"],
    ["empty usage", 200, [{ uuid: "org-a" }], 200, null],
  ] as const)(
    "preserves the OAuth error when fallback has %s",
    async (_name, orgStatus, org, usageStatus, usage) => {
      vi.stubEnv("CLAUDE_AI_SESSION_KEY", "sk-ant-session");
      const result = await run(
        fallbackFetch(makeResponse(orgStatus, org), makeResponse(usageStatus, usage)),
      );
      expect(result.error).toBe(scopeError);
      expect(result.windows).toEqual([]);
    },
  );
});
