import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { shareVitestModuleGraphWithBundledPlugin } from "../plugins/test-helpers/vitest-plugin-host-graph.js";
import { runSecurityAuditCore } from "./audit.js";

function auditCollectors(config: OpenClawConfig, options?: { stateDir: string; envDir: string }) {
  return runSecurityAuditCore({
    config,
    env: {
      ...process.env,
      VITEST: undefined,
      ...(options ? { OPENCLAW_STATE_DIR: options.envDir } : {}),
    },
    stateDir: options?.stateDir,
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
}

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
    const report = await auditCollectors(config);

    const browserCheckIds = report.findings
      .map((finding) => finding.checkId)
      .filter((id) => id.startsWith("browser.") || id.startsWith("plugins.browser."));
    if (enabled) {
      expect(browserCheckIds).toContain("browser.extension_relay_legacy_auth");
    } else {
      expect(browserCheckIds).toEqual([]);
    }
  });

  it("loads only the collectors installed under the audit state directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-audit-collector-profiles-"));
    const stateA = path.join(root, "a");
    const stateB = path.join(root, "b");
    try {
      for (const [stateDir, id] of [
        [stateA, "audit-profile-a"],
        [stateB, "audit-profile-b"],
      ] as const) {
        const dir = path.join(stateDir, "extensions", id);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, "openclaw.plugin.json"),
          JSON.stringify({ id, configSchema: { type: "object", additionalProperties: false } }),
        );
        await fs.writeFile(
          path.join(dir, "index.js"),
          `module.exports = { id: "${id}", register() {}, securityAuditCollectors: [() => [{ checkId: "${id}.marker", severity: "info", title: "Fixture", detail: "Fixture" }]] };`,
        );
      }
      const config = { plugins: { allow: ["audit-profile-a", "audit-profile-b"] } };
      for (const [stateDir, envDir, expected] of [
        [stateA, stateA, "audit-profile-a.marker"],
        [stateB, stateB, "audit-profile-b.marker"],
        [stateB, stateA, "audit-profile-b.marker"],
      ] as const) {
        const report = await auditCollectors(config, { stateDir, envDir });
        expect(
          report.findings
            .map(({ checkId }) => checkId)
            .filter((id) => id.startsWith("audit-profile-")),
        ).toEqual([expected]);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
