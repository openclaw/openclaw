import { beforeEach, describe, expect, it, vi } from "vitest";
import { lastBrowserFetchCall as lastNavigationRequest } from "./client-actions.test-support.js";

const clientFetchMocks = vi.hoisted(() => ({
  fetchBrowserJson: vi.fn(async (..._args: unknown[]) => ({ ok: true, targetId: "tab-1" })),
}));

vi.mock("./client-fetch.js", () => clientFetchMocks);

import { browserNavigate } from "./client-actions.js";

describe("browser navigation client actions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("forwards an explicit operation timeout and leaves transport watchdog grace", async () => {
    const options = {
      url: "https://example.com/slow",
      targetId: "tab-1",
      timeoutMs: 45_000,
      profile: "openclaw",
    };

    await browserNavigate(undefined, options);

    const request = lastNavigationRequest(clientFetchMocks.fetchBrowserJson.mock.calls);
    expect(request.url).toBe("/navigate?profile=openclaw");
    expect(request.options.timeoutMs).toBe(50_000);
    expect(JSON.parse(request.options.body ?? "{}")).toEqual({
      url: "https://example.com/slow",
      targetId: "tab-1",
      timeoutMs: 45_000,
    });
  });

  it.each([
    { requestedTimeoutMs: 10, expectedTimeoutMs: 1_000 },
    { requestedTimeoutMs: Number.MAX_SAFE_INTEGER, expectedTimeoutMs: 120_000 },
  ])(
    "normalizes navigation timeout $requestedTimeoutMs before arming its transport watchdog",
    async ({ requestedTimeoutMs, expectedTimeoutMs }) => {
      await browserNavigate(undefined, {
        url: "https://example.com/slow",
        targetId: "tab-1",
        timeoutMs: requestedTimeoutMs,
      });

      const request = lastNavigationRequest(clientFetchMocks.fetchBrowserJson.mock.calls);
      expect(request.options.timeoutMs).toBe(expectedTimeoutMs + 5_000);
      expect(JSON.parse(request.options.body ?? "{}")).toEqual({
        url: "https://example.com/slow",
        targetId: "tab-1",
        timeoutMs: expectedTimeoutMs,
      });
    },
  );

  it.each([
    [undefined, 20_000],
    [200, 200],
    [180_000, 180_000],
    [-1, 20_000],
  ] as const)(
    "keeps the configured navigation timeout %s inside its transport watchdog",
    async (configured, expected) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.navigation": configured }));
      try {
        await browserNavigate(undefined, { url: "https://example.test" });
        const request = lastNavigationRequest(clientFetchMocks.fetchBrowserJson.mock.calls);
        expect(request.options.timeoutMs).toBe(expected + 5_000);
        expect(JSON.parse(request.options.body ?? "{}")).toEqual({
          url: "https://example.test",
          timeoutMs: expected,
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});
