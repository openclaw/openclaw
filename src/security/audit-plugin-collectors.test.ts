import { beforeAll, describe, expect, it } from "vitest";
import { shareVitestModuleGraphWithBundledPlugin } from "../plugins/test-helpers/vitest-plugin-host-graph.js";
import { runSecurityAuditCore } from "./audit.js";

describe("deep security audit plugin collectors", () => {
  beforeAll(() => shareVitestModuleGraphWithBundledPlugin("browser"));

  it.each([
    { label: "default-enabled", config: {}, enabled: true },
    {
      label: "explicitly disabled",
      config: { plugins: { entries: { browser: { enabled: false } } } },
      enabled: false,
    },
  ])("selects collectors with browser $label", async ({ config, enabled }) => {
    const report = await runSecurityAuditCore({
      config,
      // Exercise the CLI's enablement rather than the loader's Vitest defaults.
      env: { ...process.env, VITEST: undefined },
      deep: true,
      includeFilesystem: false,
      plugins: [],
      probeGatewayFn: async ({ url }) => ({
        ok: false,
        url,
        connectLatencyMs: null,
        error: "No Gateway in this test",
        close: null,
        auth: { role: null, scopes: [], capability: "unknown" },
        health: null,
        status: null,
        presence: null,
        configSnapshot: null,
      }),
    });

    const browserCheckIds = report.findings
      .map((finding) => finding.checkId)
      .filter((id) => id.startsWith("browser.") || id.startsWith("plugins.browser."));
    if (enabled) {
      expect(browserCheckIds).toContain("browser.extension_relay_legacy_auth");
    } else {
      expect(browserCheckIds).toEqual([]);
    }
  });
});
