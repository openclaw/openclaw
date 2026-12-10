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

  it.each([
    {
      name: "remaining allowance",
      body: { quotaItems: [{ type: "TOKENS", resetTime, remainingPercentage: 73.5 }] },
      usedPercent: 26.5,
    },
    {
      name: "omitted proto3 zero",
      body: { quotaItems: [{ type: "TOKENS", resetTime }] },
      usedPercent: 100,
    },
    {
      name: "full allowance",
      body: { quotaItems: [{ type: "TOKENS", resetTime, remainingPercentage: 100 }] },
      usedPercent: 0,
    },
    { name: "missing quotaItems", body: {}, usedPercent: undefined },
  ])("reads $name in one request", async ({ body, usedPercent }) => {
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
          windows:
            usedPercent === undefined
              ? []
              : [
                  {
                    label: "Monthly allowance",
                    usedPercent,
                    resetAt: Date.parse(resetTime),
                  },
                ],
        });
      },
    );
    expect(requests).toEqual([
      {
        url: "/v1alpha/models/gemini-4-hydrogen:getUsagePerUserQuota",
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
                  quotaItems: [{ type: "TOKENS", resetTime, remainingPercentage: 42 }],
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
