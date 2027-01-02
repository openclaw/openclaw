import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as terminalTheme from "../../packages/terminal-core/src/theme.js";
import { registerSecurityCli } from "./security-cli.js";

const mocks = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  const runtime = createCliRuntimeMock(vi);
  return {
    loadConfig: vi.fn(),
    runSecurityAuditCore: vi.fn(),
    fixSecurityFootguns: vi.fn(),
    resolveCommandSecretRefsViaGateway: vi.fn(),
    getSecurityAuditCommandSecretTargetIds: vi.fn(
      () => new Set(["gateway.auth.token", "gateway.auth.password"]),
    ),
    ...runtime,
  };
});

const {
  loadConfig,
  runSecurityAuditCore,
  fixSecurityFootguns,
  resolveCommandSecretRefsViaGateway,
  getSecurityAuditCommandSecretTargetIds,
  runtimeLogs,
} = mocks;

// mock-isolation: Security command dispatch uses synthetic audit config, never host config.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: () => mocks.loadConfig(),
  loadConfig: () => mocks.loadConfig(),
  captureRuntimeConfigAsyncReader: () => async () => mocks.loadConfig(),
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime: mocks.defaultRuntime,
}));

// mock-isolation: Command fixtures supply audit results without inspecting the host or live services.
vi.mock("../security/audit.js", () => ({ runSecurityAuditCore: mocks.runSecurityAuditCore }));

// mock-isolation: Command fixtures supply fix receipts without changing host permissions or files.
vi.mock("../security/fix.js", () => ({ fixSecurityFootguns: mocks.fixSecurityFootguns }));

// mock-isolation: Audit fixtures resolve secrets locally without connecting to a live Gateway.
vi.mock("./command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: mocks.resolveCommandSecretRefsViaGateway,
}));

vi.mock("./command-secret-targets.js", () => ({
  getSecurityAuditCommandSecretTargetIds: () => mocks.getSecurityAuditCommandSecretTargetIds(),
}));

function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerSecurityCli(program);
  return program.parseAsync(["security", "audit", ...args], { from: "user" });
}

const resolverOptions = (): Record<string, unknown> | undefined =>
  resolveCommandSecretRefsViaGateway.mock.lastCall?.[0];
const auditOptions = (): Record<string, unknown> | undefined =>
  runSecurityAuditCore.mock.lastCall?.[0];
const auditReport = (critical = 0, warn = 0, info = 0) => ({
  ts: 0,
  summary: { critical, warn, info },
  findings: [],
});

describe("security CLI", () => {
  beforeEach(() => {
    runtimeLogs.length = 0;
    for (const mock of [
      loadConfig,
      runSecurityAuditCore,
      fixSecurityFootguns,
      resolveCommandSecretRefsViaGateway,
    ]) {
      mock.mockReset();
    }
    getSecurityAuditCommandSecretTargetIds.mockClear();
    fixSecurityFootguns.mockResolvedValue({ changes: [], actions: [], errors: [] });
    const config = { gateway: { mode: "local" } };
    loadConfig.mockReturnValue(config);
    resolveCommandSecretRefsViaGateway.mockResolvedValue({
      resolvedConfig: config,
      diagnostics: [],
    });
    runSecurityAuditCore.mockResolvedValue(auditReport());
  });

  it("renders control characters safely while retaining the original JSON finding", async () => {
    const title = "Plugin demo\r\n\u001b[2Jtools\u202e";
    runSecurityAuditCore.mockResolvedValue({
      ...auditReport(1),
      findings: [
        {
          checkId: "plugins.code_safety",
          severity: "critical",
          title,
          detail: "Detail\nmetadata",
          remediation: title,
        },
      ],
    });
    await run();
    const output = String(runtimeLogs.at(-1));
    expect(output).toContain("demo\\r\\ntools");
    expect(output).toContain("  Detail\n  | metadata");
    expect(output).not.toContain("\nmetadata");
    expect(output).not.toContain("\u001b[2J");
    expect(output).not.toContain("\u202e");
    await run("--json");
    expect(JSON.parse(String(runtimeLogs.at(-1))).findings[0]).toMatchObject({
      title,
      detail: "Detail\nmetadata",
    });
  });

  it("runs audit with read-only SecretRef resolution and prints JSON diagnostics", async () => {
    const sourceConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_TOKEN" },
        },
      },
    };
    const resolvedConfig = {
      ...sourceConfig,
      gateway: { auth: { ...sourceConfig.gateway.auth, token: "resolved-token" } },
    };
    const diagnostic =
      "security audit: gateway secrets.resolve unavailable (gateway closed); resolved command secrets locally.";
    loadConfig.mockReturnValue(sourceConfig);
    resolveCommandSecretRefsViaGateway.mockResolvedValue({
      resolvedConfig,
      diagnostics: [diagnostic],
    });

    await run("--json");

    expect(resolverOptions()?.config).toBe(sourceConfig);
    expect(resolverOptions()).toMatchObject({
      commandName: "security audit",
      mode: "read_only_status",
      targetIds: expect.any(Set),
    });
    expect(auditOptions()?.config).toBe(resolvedConfig);
    expect(auditOptions()?.sourceConfig).toBe(sourceConfig);
    expect(auditOptions()).toMatchObject({
      deep: false,
      includeFilesystem: true,
    });
    const payload = JSON.parse(String(runtimeLogs.at(-1)));
    expect(payload.secretDiagnostics).toEqual([diagnostic]);
  });

  it("prints the audit counts in the human summary", async () => {
    runSecurityAuditCore.mockResolvedValueOnce(auditReport(2, 3, 5));
    using _ = vi.spyOn(terminalTheme, "isRich").mockReturnValue(false);

    await run();
    expect(runtimeLogs).toEqual([
      expect.stringContaining("\nSummary: 2 critical · 3 warn · 5 info\n"),
    ]);
  });

  it("reports an unexpected fixer failure instead of emitting a successful JSON audit", async () => {
    const failure = new Error("Fixture repair failed");
    fixSecurityFootguns.mockRejectedValueOnce(failure);

    await expect(run("--fix", "--json")).rejects.toBe(failure);
    expect(runtimeLogs).toEqual([]);
  });

  it.each([
    [["--token", "explicit-token"], { token: "explicit-token" }, undefined],
    [
      ["--auth", "password", "--password", "explicit-password"],
      { password: "explicit-password" },
      { mode: "password", password: "explicit-password" },
    ],
    [
      ["--token", "explicit-token", "--password", "explicit-password"],
      { token: "explicit-token", password: "explicit-password" },
      undefined,
    ],
  ] as const)(
    "forwards deep probe auth for %j without changing resolver mode",
    async (argv, deepProbeAuth, auditGatewayAuthOverride) => {
      await run("--deep", ...argv, "--json");

      expect(resolverOptions()?.mode).toBe("read_only_status");
      expect(auditOptions()).toEqual(
        expect.objectContaining({ deep: true, deepProbeAuth, auditGatewayAuthOverride }),
      );
    },
  );

  it.each([
    ["token", /pass --token <token>/i],
    ["password", /pass --password <password>/i],
  ] as const)(
    "rejects shared-secret auth override without the matching secret",
    async (mode, message) => {
      await expect(run("--auth", mode, "--json")).rejects.toThrow(message);
      expect(runSecurityAuditCore).not.toHaveBeenCalled();
    },
  );

  it.each(["", "help"])("prints help for security %s", async (subcommand) => {
    const previousExitCode = process.exitCode;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command().exitOverride().configureOutput({
      writeOut: (text) => stdout.push(text),
      writeErr: (text) => stderr.push(text),
    });
    registerSecurityCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand
          ? ["node", "openclaw", "security", subcommand]
          : ["node", "openclaw", "security"],
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw security [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stderr).toEqual([]);
      expect(runSecurityAuditCore).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
