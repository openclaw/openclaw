import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { captureRuntimeConfigAsyncReader, resetConfigRuntimeState } from "../config/config.js";
import { defaultRuntime } from "../runtime.js";
import type { SecurityAuditReport } from "../security/audit.js";
import type { fixSecurityFootguns } from "../security/fix.js";
import { testApi as configGuardTestApi } from "./program/config-guard.js";
import { registerSecurityCli } from "./security-cli.js";

vi.mock("../channels/plugins/bundled.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/bundled.js")>()),
  listBundledChannelPlugins: () => [],
}));

vi.mock("../channels/plugins/read-only.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/read-only.js")>()),
  listReadOnlyChannelPluginsForConfigAsync: async () => [],
}));

describe("security CLI post-fix report", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  afterEach(() => {
    configGuardTestApi.resetConfigGuardStateForTests();
    resetConfigRuntimeState();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["open", "allowlist"] as const)(
    "reports the written config when groupPolicy starts as %s",
    async (groupPolicy) => {
      const home = tempDirs.make("openclaw-security-cli-fix-");
      const stateDir = path.join(home, ".openclaw");
      const configPath = path.join(stateDir, "openclaw.json");
      vi.stubEnv("HOME", home);
      vi.stubEnv("OPENCLAW_HOME", home);
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      await fs.mkdir(stateDir, { mode: 0o700 });
      const config = {
        gateway: { mode: "local", auth: { mode: "token", token: "synthetic-audit-token" } },
        channels: {
          telegram: { botToken: "123456789:synthetic-audit-token", groupPolicy },
        },
      };
      await fs.writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
      resetConfigRuntimeState();
      await captureRuntimeConfigAsyncReader()();
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
      const run = async (...args: string[]) => {
        // A real invocation starts with a fresh preflight cache. Keep the separate
        // runtime config pin so this still verifies that --fix rereads its write.
        configGuardTestApi.resetConfigGuardStateForTests();
        const program = new Command().exitOverride();
        registerSecurityCli(program);
        await program.parseAsync(["security", "audit", ...args, "--json"], { from: "user" });
        return output.mock.lastCall?.[0];
      };

      const before = (await run()) as SecurityAuditReport;
      const { fix, report } = (await run("--fix")) as {
        fix: Awaited<ReturnType<typeof fixSecurityFootguns>>;
        report: SecurityAuditReport;
      };
      expect(fix.ok).toBe(true);
      expect(fix.configWritten).toBe(groupPolicy === "open");
      const written = JSON.parse(await fs.readFile(configPath, "utf8"));
      expect(written.channels.telegram.groupPolicy).toBe("allowlist");
      expect(report.findings.filter((finding) => finding.checkId.includes("open_groups"))).toEqual(
        [],
      );
      expect(report.summary.critical).toBe(0);

      resetConfigRuntimeState();
      const fresh = (await run()) as SecurityAuditReport;
      expect(report.summary).toEqual(fresh.summary);
      expect(report.findings).toEqual(fresh.findings);
      if (groupPolicy === "allowlist") {
        expect(fix.changes).toEqual([]);
        expect(report.summary).toEqual(before.summary);
        expect(report.findings).toEqual(before.findings);
      }
    },
  );
});
