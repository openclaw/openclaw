import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastBrowserFetchCall as lastFetchCall } from "./client-actions.test-support.js";

const clientFetchMocks = vi.hoisted(() => ({
  fetchBrowserJson: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
}));

vi.mock("./client-fetch.js", () => clientFetchMocks);

import { browserArmDialog, browserArmFileChooser } from "./client-actions.js";

describe("browser hook client actions", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("adds transport slack to an atomic file chooser upload", async () => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.download": 1_000 }));
    await browserArmFileChooser(undefined, {
      paths: ["/tmp/openclaw/uploads/report.pdf"],
      ref: "e12",
      targetId: "tab-1",
      timeoutMs: 30_000,
      profile: "openclaw",
    });

    const call = lastFetchCall(clientFetchMocks.fetchBrowserJson.mock.calls);
    expect(call.url).toBe("/hooks/file-chooser?profile=openclaw");
    expect(call.options.timeoutMs).toBe(35_000);
    expect(JSON.parse(call.options.body ?? "{}")).toEqual({
      paths: ["/tmp/openclaw/uploads/report.pdf"],
      ref: "e12",
      targetId: "tab-1",
      timeoutMs: 30_000,
    });
  });

  it.each([{}, { inputRef: "e12" }, { element: "input[type=file]" }, { ref: "e12" }])(
    "keeps the advertised chooser allowance independent of downloads: %j",
    async (selector) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.download": 1_000 }));
      await browserArmFileChooser(undefined, {
        paths: ["/tmp/openclaw/uploads/report.pdf"],
        ...selector,
      });

      const call = lastFetchCall(clientFetchMocks.fetchBrowserJson.mock.calls);
      expect(call.url).toBe("/hooks/file-chooser");
      expect(call.options.timeoutMs).toBe(125_000);
      expect(JSON.parse(call.options.body ?? "{}")).toEqual({
        paths: ["/tmp/openclaw/uploads/report.pdf"],
        ...selector,
      });
    },
  );

  it.each([
    [undefined, 125_000],
    [45_000, 50_000],
  ] as const)(
    "keeps local dialog timeout %s independent of downloads",
    async (timeoutMs, requestMs) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.download": 1_000 }));
      await browserArmDialog(undefined, { accept: true, timeoutMs });

      const call = lastFetchCall(clientFetchMocks.fetchBrowserJson.mock.calls);
      expect(call.url).toBe("/hooks/dialog");
      expect(call.options.timeoutMs).toBe(requestMs);
      expect(JSON.parse(call.options.body ?? "{}")).toStrictEqual({
        accept: true,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    },
  );
});
