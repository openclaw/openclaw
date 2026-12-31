import { requestUrl, withServer } from "openclaw/plugin-sdk/test-env";
import { assert, describe, expect, it, vi } from "vitest";
import { formatGoogleOauthApiKey } from "./oauth-token-shared.js";
import { buildGoogleProvider } from "./provider-registration.js";

const provider = buildGoogleProvider();
const resetTime = "2027-01-01T00:00:00Z";
const token = formatGoogleOauthApiKey({ type: "oauth", access: "plan-access-token" });

async function resolveAuth(subscriptionType?: string, providerId = "google") {
  assert(provider.resolveUsageAuth);
  const resolveOAuthToken = vi.fn(async () =>
    subscriptionType ? { token, subscriptionType, authProfileId: "google:plan" } : null,
  );
  const result = await provider.resolveUsageAuth({
    provider: providerId,
    config: {},
    env: {},
    resolveOAuthToken,
    resolveApiKeyFromConfigAndStore: () => "gemini-api-key",
  });
  return { result, resolveOAuthToken };
}

describe("Google plan allowance", () => {
  it("uses plan sign-in only, leaving API keys and sibling providers alone", async () => {
    expect((await resolveAuth("google-ai-ultra")).result).toEqual({
      token,
      subscriptionType: "google-ai-ultra",
      authProfileId: "google:plan",
    });
    expect((await resolveAuth()).result).toEqual({ handled: true });
    expect((await resolveAuth("other-plan")).result).toEqual({ handled: true });
    const sibling = await resolveAuth("google-ai-ultra", "google-antigravity");
    expect(sibling.result).toBeUndefined();
    expect(sibling.resolveOAuthToken).not.toHaveBeenCalled();
  });

  it.each([401, 503])("reports HTTP %i only for the selected account", async (status) => {
    assert(provider.fetchUsageSnapshot);
    const ctx = {
      provider: "google",
      token,
      config: {},
      env: {},
      timeoutMs: 1000,
      fetchFn: async () => new Response("upstream details", { status }),
    };
    expect(await provider.fetchUsageSnapshot(ctx)).toEqual({
      provider: "google",
      displayName: "Google",
      windows: [],
    });
    expect(
      await provider.fetchUsageSnapshot({
        ...ctx,
        authProfileId: "google:plan",
        requiredAuthProfileId: "google:plan",
      }),
    ).toEqual({
      provider: "google",
      displayName: "Google",
      windows: [],
      error: `HTTP ${status}`,
    });
  });

  it.each([
    {
      name: "remaining allowance",
      body: {
        remainingPercentage: 73.5,
        resetTime,
        modelUsages: [
          { modelId: "gemini-4-neon", usedPercentage: 90.9 },
          { modelId: "gemini-4-hydrogen", usedPercentage: 8.9 },
          { modelId: "gemini-3.5-flash-lite", usedPercentage: 0.2 },
          { modelId: "gemini-4-carbon" },
        ],
      },
      usedPercent: 26.5,
      summary:
        "Share of usage so far: gemini-4-neon 90.9%, gemini-4-hydrogen 8.9%, gemini-3.5-flash-lite 0.2%, gemini-4-carbon 0%.",
    },
    {
      name: "omitted proto3 zero with reset time",
      body: { resetTime },
      usedPercent: 100,
    },
    {
      name: "omitted proto3 zero with model usage",
      body: { modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }] },
      usedPercent: 100,
      hasReset: false,
      summary: "Share of usage so far: gemini-4-neon 100%.",
    },
    {
      name: "one model accounting for all usage, not an exhausted model limit",
      body: {
        remainingPercentage: 75,
        resetTime,
        modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
      },
      usedPercent: 25,
      summary: "Share of usage so far: gemini-4-neon 100%.",
    },
    {
      name: "full allowance",
      body: { remainingPercentage: 100, resetTime },
      usedPercent: 0,
    },
    { name: "empty response", body: {}, usedPercent: undefined },
  ])("reads $name in one request", async ({ body, usedPercent, summary, hasReset = true }) => {
    const requests: Array<{ url: string | undefined; authorization: string | undefined }> = [];
    await withServer(
      (req, res) => {
        req.resume();
        requests.push({ url: req.url, authorization: req.headers.authorization });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      },
      async (origin) => {
        assert(provider.fetchUsageSnapshot);
        const snapshot = await provider.fetchUsageSnapshot({
          provider: "google",
          token,
          config: {},
          env: {},
          timeoutMs: 1000,
          fetchFn: (input, init) => fetch(`${origin}${new URL(requestUrl(input)).pathname}`, init),
        });
        expect(snapshot).toEqual({
          provider: "google",
          displayName: "Google",
          ...(summary ? { summary } : {}),
          windows:
            usedPercent === undefined
              ? []
              : [
                  {
                    label: "Monthly allowance",
                    usedPercent,
                    resetAt: hasReset ? Date.parse(resetTime) : undefined,
                  },
                ],
        });
      },
    );
    expect(requests).toEqual([
      {
        url: "/v1alpha:getUsagePerUserQuota",
        authorization: "Bearer plan-access-token",
      },
    ]);
  });

  it.each([403, 404, 500])("hides HTTP %s and recovers on the next refresh", async (status) => {
    let requestCount = 0;
    await withServer(
      (req, res) => {
        req.resume();
        requestCount++;
        res.statusCode = requestCount === 1 ? status : 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(
            requestCount === 1
              ? { error: "unavailable" }
              : {
                  remainingPercentage: 42,
                  resetTime,
                },
          ),
        );
      },
      async (origin) => {
        assert(provider.fetchUsageSnapshot);
        const ctx = {
          provider: "google",
          token,
          config: {},
          env: {},
          timeoutMs: 1000,
          fetchFn: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            fetch(`${origin}${new URL(requestUrl(input)).pathname}`, init),
        };
        expect(await provider.fetchUsageSnapshot(ctx)).toEqual({
          provider: "google",
          displayName: "Google",
          windows: [],
        });
        expect((await provider.fetchUsageSnapshot(ctx))?.windows).toEqual([
          {
            label: "Monthly allowance",
            usedPercent: 58,
            resetAt: Date.parse(resetTime),
          },
        ]);
      },
    );
    expect(requestCount).toBe(2);
  });
});
