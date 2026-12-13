import { afterEach, expect, it, vi } from "vitest";
import { PROXY_ENV_KEYS } from "../src/infra/net/proxy-env.js";
import { loadProviderUsageSummary } from "../src/infra/provider-usage.load.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

afterEach(() => vi.restoreAllMocks());

it("discovers Google plan allowance through the bundled manifest without an explicit provider list", async () => {
  await withOpenClawTestState({ label: "google-plan-usage-discovery" }, async (state) => {
    // An explicit proxy transport bypasses the mocked global fetch.
    const env = { ...state.env };
    for (const key of PROXY_ENV_KEYS) {
      delete env[key];
    }
    const fetchFn = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        remainingPercentage: 73.5,
        resetTime: "2027-01-01T08:00:00Z",
        modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
      }),
    );
    const summary = await loadProviderUsageSummary({
      timeoutMs: 30_000,
      config: { plugins: { allow: ["google"], entries: { google: { enabled: true } } } },
      env,
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      authStore: {
        version: 1,
        profiles: {
          "google:plan": {
            type: "oauth",
            provider: "google",
            access: "synthetic-plan-access",
            refresh: "synthetic-plan-refresh",
            expires: Date.now() + 3_600_000,
            subscriptionType: "google-ai-ultra",
          },
        },
      },
    });
    expect(summary.providers).toEqual([
      expect.objectContaining({
        provider: "google",
        authProfileId: "google:plan",
        windows: [
          { label: "Monthly allowance", usedPercent: 26.5, resetAt: Date.UTC(2027, 0, 1, 8) },
        ],
        summary: "Share of usage so far: gemini-4-neon 100%.",
      }),
    ]);
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
      "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota",
      expect.objectContaining({ headers: { Authorization: "Bearer synthetic-plan-access" } }),
    );
  });
});
