import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { captureRuntimeConfigAsyncReader, resetConfigRuntimeState } from "../config/config.js";
import { defaultRuntime } from "../runtime.js";
import type { SecurityAuditReport } from "../security/audit.js";
import type { fixSecurityFootguns } from "../security/fix.js";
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
    resetConfigRuntimeState();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const createFixture = async (groupPolicy: "open" | "allowlist") => {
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
    return configPath;
  };

  it.each(["open", "allowlist"] as const)(
    "reports the written config when groupPolicy starts as %s",
    async (groupPolicy) => {
      const configPath = await createFixture(groupPolicy);
      await captureRuntimeConfigAsyncReader()();
      const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const run = async (...args: string[]) => {
        const program = new Command().exitOverride();
        registerSecurityCli(program);
        await program.parseAsync(["security", "audit", ...args, "--json"], { from: "user" });
        const result: unknown = JSON.parse(String(output.mock.lastCall?.[0]));
        return result;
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

  it.runIf(process.platform !== "win32").each(["json", "text"] as const)(
    "reports a failed permission repair in %s output when every other action skips",
    async (format) => {
      const configPath = await createFixture("allowlist");
      await fs.chmod(configPath, 0o644);
      const before = await fs.readFile(configPath, "utf8");
      const chmod = fs.chmod.bind(fs);
      using _ = vi.spyOn(fs, "chmod").mockImplementation(async (target, mode) => {
        if (target === configPath) {
          throw Object.assign(new Error("EPERM: synthetic chmod refusal"), { code: "EPERM" });
        }
        await chmod(target, mode);
      });
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      const program = new Command().exitOverride();
      registerSecurityCli(program);
      await program.parseAsync(
        ["security", "audit", "--fix", ...(format === "json" ? ["--json"] : [])],
        { from: "user" },
      );

      if (format === "json") {
        const { fix } = JSON.parse(String(stdout.mock.lastCall?.[0])) as {
          fix: Awaited<ReturnType<typeof fixSecurityFootguns>>;
        };
        expect(fix.ok).toBe(false);
        expect(fix.configWritten).toBe(false);
        expect(fix.actions).toContainEqual(
          expect.objectContaining({
            path: configPath,
            ok: false,
            error: expect.stringContaining("EPERM: synthetic chmod refusal"),
          }),
        );
      } else {
        expect(log.mock.lastCall?.[0]).toContain("failed: Error: EPERM: synthetic chmod refusal");
        expect(log.mock.lastCall?.[0]).not.toContain("Fixes: no changes applied");
      }
      expect((await fs.stat(configPath)).mode & 0o777).toBe(0o644);
      expect(await fs.readFile(configPath, "utf8")).toBe(before);
    },
  );
});
