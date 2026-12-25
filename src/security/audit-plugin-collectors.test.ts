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
      ...(options ? { OPENCLAW_STATE_DIR: options.envDir, OPENCLAW_WORKSPACE_DIR: undefined } : {}),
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

  it("loads installed and workspace collectors from the selected audit profile", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-audit-collector-profiles-"));
    const stateA = path.join(root, "a");
    const stateB = path.join(root, "b");
    try {
      const fixtures = [
        [stateA, "audit-profile-a"],
        [stateB, "audit-profile-b"],
        [path.join(stateA, "workspace", ".openclaw"), "audit-profile-workspace-a"],
        [path.join(stateB, "workspace", ".openclaw"), "audit-profile-workspace-b"],
      ] as const;
      for (const [rootDir, id] of fixtures) {
        const dir = path.join(rootDir, "extensions", id);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, "openclaw.plugin.json"),
          JSON.stringify({ id, configSchema: { type: "object", additionalProperties: false } }),
        );
        await fs.writeFile(
          path.join(dir, "index.js"),
          `module.exports = { id: "${id}", register() {}, securityAuditCollectors: [({ env }) => [{ checkId: "${id}.marker", severity: "info", title: "Fixture", detail: env.OPENCLAW_STATE_DIR }]] };`,
        );
      }
      const config = { plugins: { allow: fixtures.map(([, id]) => id) } };
      for (const [stateDir, envDir, expected] of [
        [stateA, stateA, "a"],
        [stateB, stateB, "b"],
        [stateB, stateA, "b"],
      ] as const) {
        const report = await auditCollectors(config, { stateDir, envDir });
        const markers = report.findings.filter(({ checkId }) =>
          checkId.startsWith("audit-profile-"),
        );
        expect(markers.map(({ checkId }) => checkId).toSorted()).toEqual([
          `audit-profile-${expected}.marker`,
          `audit-profile-workspace-${expected}.marker`,
        ]);
        for (const marker of markers) {
          expect(marker.detail).toBe(stateDir);
        }
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
