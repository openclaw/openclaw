import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastBrowserFetchCall as lastFetchCall } from "./client-actions.test-support.js";

const clientFetchMocks = vi.hoisted(() => ({
  fetchBrowserJson: vi.fn(async (..._args: unknown[]) => ({
    ok: true,
    targetId: "tab-1",
    download: {
      path: "/tmp/openclaw/downloads/report.pdf",
      suggestedFilename: "report.pdf",
      url: "https://example.test/report.pdf",
    },
  })),
}));

vi.mock("./client-fetch.js", () => clientFetchMocks);

import { browserDownload, browserWaitForDownload } from "./client-actions.js";

describe("browser download client actions", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("preserves the 120 second default download wait", async () => {
    await browserDownload(undefined, { ref: "e12", path: "report.pdf" });

    const call = lastFetchCall(clientFetchMocks.fetchBrowserJson.mock.calls);
    expect(call.url).toBe("/download");
    expect(call.options.timeoutMs).toBe(125_000);
    expect(JSON.parse(call.options.body ?? "{}")).toEqual({
      ref: "e12",
      path: "report.pdf",
    });
  });

  it.each([
    ["download", browserDownload],
    ["wait", browserWaitForDownload],
  ] as const)(
    "preserves the requested %s budget for workers with independent settings",
    async (_kind, download) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.wait.max": 10_000 }));
      const dispatch = vi.fn(async () => ({ ok: true }));
      const options = { ref: "e1", path: "report.pdf", timeoutMs: 180_000 };
      await download(dispatch, options);
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          timeoutMs: 185_000,
          body: expect.objectContaining({ timeoutMs: 180_000 }),
        }),
      );
      await download("https://bridge.example.test", options);
      expect(lastFetchCall(clientFetchMocks.fetchBrowserJson.mock.calls).options.timeoutMs).toBe(
        185_000,
      );
    },
  );

  it.each([
    [undefined, 30_000, undefined, 35_000],
    [1_000, undefined, 700, 1_700],
    [1_000, 30_000, undefined, 35_000],
    [180_000, undefined, undefined, 185_000],
  ] as const)(
    "keeps download preference %s and explicit wait %s distinct with grace %s",
    async (configured, timeoutMs, grace, expected) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({
          "plugin.browser.download": configured,
          "plugin.browser.transport-grace": grace,
        }),
      );
      await browserWaitForDownload(undefined, {
        path: "export.csv",
        targetId: "tab-1",
        timeoutMs,
        profile: "openclaw",
      });
      const call = lastFetchCall(clientFetchMocks.fetchBrowserJson.mock.calls);
      expect(call.url).toBe("/wait/download?profile=openclaw");
      expect(call.options.timeoutMs).toBe(expected);
      expect(JSON.parse(call.options.body ?? "{}")).toStrictEqual({
        targetId: "tab-1",
        path: "export.csv",
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    },
  );
});
