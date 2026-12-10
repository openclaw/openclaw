import { afterEach, expect, it, vi } from "vitest";
import { loadProviderUsageSummary } from "../src/infra/provider-usage.load.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

afterEach(() => vi.restoreAllMocks());

it("discovers Google plan allowance through the bundled manifest without an explicit provider list", async () => {
  await withOpenClawTestState({ label: "google-plan-usage-discovery" }, async (state) => {
    const fetchFn = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        quotaItems: [
          { type: "TOKENS", remainingPercentage: 73.5, resetTime: "2027-01-01T00:00:00Z" },
        ],
      }),
    );
    const summary = await loadProviderUsageSummary({
      timeoutMs: 30_000,
      config: { plugins: { allow: ["google"], entries: { google: { enabled: true } } } },
      env: state.env,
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
        windows: [{ label: "Monthly allowance", usedPercent: 26.5, resetAt: Date.UTC(2027, 0, 1) }],
      }),
    ]);
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
      "https://generativelanguage.googleapis.com/v1alpha/models/gemini-4-hydrogen:getUsagePerUserQuota",
      expect.objectContaining({ headers: { Authorization: "Bearer synthetic-plan-access" } }),
    );
  });
});
