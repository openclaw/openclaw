import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { registerStatusHealthSessionsCommands } from "../cli/program/register.status-health-sessions.js";
import type { OpenClawConfig } from "../config/types.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import type { UsageSummary } from "../infra/provider-usage.types.js";
import { createCompatibilityNotice } from "../plugins/status.test-fixtures.js";
import { defaultRuntime } from "../runtime.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { expectText } from "../test-utils/text-assertions.js";
import { createUnreachableGatewayProbe } from "./gateway-status/test-support.js";
import { statusJsonCommand } from "./status-json.js";
import type { StatusUsageSummaryOptions } from "./status-usage.runtime.js";
import { statusCommand } from "./status.command.js";
import type { StatusScanOverviewResult } from "./status.scan-overview.js";
import type { StatusScanResult } from "./status.scan-result.js";
import type { scanStatus } from "./status.scan.js";
import { resolveGatewayProbeSnapshot } from "./status.scan.shared.js";
import { createStatusScanResultFixture } from "./status.test-support.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  online: vi.fn<typeof import("./status.scan.gateway.js").scanStatusJsonGateway>(),
  scan: vi.fn<(opts: Parameters<typeof scanStatus>[0]) => Promise<StatusScanResult>>(),
  usage: vi.fn<(options: StatusUsageSummaryOptions) => Promise<UsageSummary>>(),
  probe: vi.fn<typeof import("../gateway/probe.js").probeGateway>(),
  callGateway:
    vi.fn<
      (params: Parameters<typeof import("../gateway/call.js").callGateway>[0]) => Promise<unknown>
    >(),
  audit: vi.fn(),
  nodeConfig: vi.fn(),
  gatewayService: vi.fn(),
  nodeService: vi.fn(),
  runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
}));

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));
vi.mock("./status.scan.js", () => ({ scanStatus: mocks.scan }));
vi.mock("./status.scan.gateway.js", async (orig) => ({
  ...(await orig<typeof import("./status.scan.gateway.js")>()),
  scanStatusJsonGateway: mocks.online,
}));
vi.mock("./status.scan.fast-json.js", () => ({ scanStatusJsonFast: mocks.scan }));
// mock-isolation: Usage routing consumes fixture scans without local database or Gateway probes.
vi.mock("./status.scan-overview.js", () => ({
  prepareStatusSummaryFromOverview: async () => ({
    publish: () => ({ summary: createStatusScanResultFixture().summary, sessionStores: undefined }),
  }),
  collectStatusScanOverview: async ({ opts }: { opts: Parameters<typeof scanStatus>[0] }) => {
    const scan = await mocks.scan(opts);
    return {
      ...scan,
      skipColdStartNetworkChecks: false,
      gatewaySnapshot: {
        gatewayConnection: scan.gatewayConnection,
        remoteUrlMissing: scan.remoteUrlMissing,
        gatewayMode: scan.gatewayMode,
        gatewayProbeAuth: scan.gatewayProbeAuth,
        gatewayProbeAuthWarning: scan.gatewayProbeAuthWarning,
        gatewayProbe: scan.gatewayProbe,
        gatewayReachable: scan.gatewayReachable,
        gatewaySelf: scan.gatewaySelf,
      },
      runtimeDegradation: { degradedSecretOwners: [], degradedPlugins: [] },
      channelsStatus: null,
    } satisfies StatusScanOverviewResult;
  },
}));
vi.mock("./status-usage.runtime.js", () => ({
  resolveStatusUsageSummary: mocks.usage,
}));
vi.mock("../gateway/probe.js", () => ({ probeGateway: mocks.probe }));
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: mocks.callGateway,
}));
vi.mock("./status.gateway-probe.js", () => ({
  resolveGatewayProbeAuthResolution: async () => ({ auth: { token: "fixture-token" } }),
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: mocks.gatewayService,
}));
vi.mock("../daemon/node-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/node-service.js")>()),
  resolveNodeService: mocks.nodeService,
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => null,
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshot: async () => ({
    exists: true,
    valid: true,
    path: "/tmp/status-usage-fixture.json",
    issues: [],
    runtimeConfig: { ...currentScan.cfg, tools: { profile: "minimal" } },
    sourceConfig: { ...currentScan.sourceConfig, tools: { profile: "minimal" } },
  }),
}));
vi.mock("../daemon/diagnostics.js", () => ({ readLastGatewayErrorLine: async () => null }));
vi.mock("../infra/ports-inspect.js", () => ({ inspectPortUsage: async () => null }));
vi.mock("../infra/restart-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/restart-sentinel.js")>()),
  readRestartSentinelReadOnly: async () => null,
}));
vi.mock("../infra/exec-approvals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/exec-approvals.js")>()),
  loadExecApprovalsReadOnly: () => ({ version: 1, agents: {} }),
}));
vi.mock("../skills/discovery/status.js", () => ({ buildWorkspaceSkillReadiness: () => null }));
vi.mock("../plugins/status.js", async () => ({
  ...(await import("../plugins/status-compatibility.js")),
  buildPluginCompatibilityNotices: () => [],
  withPluginDiagnosticsReport: async <T>(
    _params: unknown,
    consume: (report: object) => T | Promise<T>,
  ) => consume({}),
}));
vi.mock("./status-all/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./status-all/gateway.js")>()),
  readFileTailLines: async () => [],
}));
vi.mock("../state/backup-run-records.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/backup-run-records.js")>()),
  readBackupRunFreshness: async () => ({}),
}));
vi.mock("../security/audit.runtime.js", () => ({ runSecurityAudit: mocks.audit }));
vi.mock("../node-host/config.js", () => ({ loadNodeHostConfig: mocks.nodeConfig }));

Object.assign(mocks.runtime, createTestRuntime());

const config: OpenClawConfig = {
  gateway: { mode: "local", bind: "loopback" },
  agents: {
    ownership: "explicit",
    defaults: { systemAgent: { agentId: "main" } },
    entries: { main: {}, work: {} },
  },
};

function usageSummary(displayName: string, usedPercent: number): UsageSummary {
  return {
    updatedAt: 1_000,
    providers: [{ provider: "fixture", displayName, windows: [{ label: "Window", usedPercent }] }],
  };
}

const summaries = {
  default: usageSummary("Fixture Default", 25),
  work: usageSummary("Fixture Work", 60),
} satisfies Record<string, UsageSummary>;

let currentScan: StatusScanResult;
const healthyGateway = () => ({ ok: true, channels: {}, agents: [], ts: 1, durationMs: 0 });
async function runStatusArgs(args: string[]) {
  const program = new Command();
  registerStatusHealthSessionsCommands(program);
  await program.parseAsync(["status", ...args], { from: "user" });
}

function runningService(label?: string, environment?: Record<string, string>) {
  return createMockGatewayService({
    ...(label ? { label } : {}),
    isLoaded: async () => true,
    readCommand: async () => ({
      programArguments: ["openclaw", label ?? "gateway", "run"],
      ...(environment ? { environment } : {}),
    }),
    readRuntime: async () => (label ? { status: "running", pid: 42 } : { status: "running" }),
  });
}
async function runStatusOutput(opts: Parameters<typeof statusCommand>[0] = {}) {
  mocks.runtime.log.mockClear();
  await statusCommand(opts, defaultRuntime);
  return mocks.runtime.log.mock.calls.map(([value]) => String(value)).join("\n");
}
function setScan(overrides: Partial<StatusScanResult>) {
  currentScan = { ...currentScan, ...overrides };
  mocks.scan.mockResolvedValue(currentScan);
}
const diagnostics = {
  path: "/tmp/openclaw.json",
  issues: [{ path: "gateway.port", message: "invalid" }],
};

describe("status commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("OPENCLAW_PROFILE", "isolated");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    mocks.online.mockReset().mockResolvedValue({});
    mocks.callGateway.mockReset().mockResolvedValue(null);
    mocks.usage.mockReset().mockResolvedValue(summaries.default);
    mocks.nodeConfig.mockReset().mockResolvedValue(null);
    mocks.audit.mockReset().mockResolvedValue({
      ts: 0,
      summary: { critical: 1, warn: 1, info: 1 },
      findings: [
        {
          checkId: "critical",
          severity: "critical",
          title: "Critical",
          detail: "Details\ncontinued",
          remediation: "Repair",
        },
        { checkId: "warn", severity: "warn", title: "Warning", detail: "Details" },
        { checkId: "info", severity: "info", title: "Info", detail: "Details" },
      ],
    });
    vi.spyOn(performance, "now").mockReturnValue(0);
    currentScan = structuredClone(
      createStatusScanResultFixture({
        cfg: config,
        sourceConfig: config,
        gatewayMode: "local",
        gatewayReachable: false,
        gatewayProbe: null,
        gatewaySelf: null,
        gatewayProbeAuth: {},
        gatewayProbeAuthWarning: undefined,
        gatewayConnection: {
          url: "ws://127.0.0.1:18789",
          urlSource: "",
          message: "Gateway target: ws://127.0.0.1:18789",
        },
        memory: null,
        pluginCompatibility: [],
      }),
    );
    mocks.scan.mockResolvedValue(currentScan);
    mocks.gatewayService.mockReturnValue(runningService());
    mocks.nodeService.mockReturnValue(runningService("node"));
  });

  afterEach(restoreMocksAndEnvs);

  it.each(["deep", "usage", "both", "writer"] as const)(
    "keeps requested %s checks when the Gateway reader is down",
    async (kind) => {
      const summary = {
        ...currentScan.summary,
        unavailable: ["sessions", "heartbeat", "channelSummary", "queuedSystemEvents"] as const,
        databaseReader: {
          configured: true,
          reachable: false,
          lagMs: null,
          routing: "blocked",
          reason: "unreachable",
        } as const,
      };
      const probe = {
        ...createUnreachableGatewayProbe("ws://127.0.0.1:18789", "fixture"),
        ok: true,
        error: null,
        status: { ...summary, unavailable: [...summary.unavailable] },
      };
      const cfg = {
        ...config,
        database: {
          engine: "postgres" as const,
          postgres: {
            connection: "postgresql://writer.example.test/db",
            readConnection: "postgresql://reader.example.test/db",
          },
        },
      };
      setScan({
        cfg,
        sourceConfig: cfg,
        gatewayProbe: probe,
        gatewayReachable: true,
        summary: probe.status,
      });
      mocks.online.mockResolvedValue({
        gatewaySnapshot: { ...currentScan, gatewayProbe: probe, gatewayReachable: true },
        scan: currentScan,
      });
      mocks.callGateway.mockImplementation(async ({ method }) =>
        method === "health" ? healthyGateway() : null,
      );
      if (kind === "writer") {
        const writer = new Error("Cannot open PostgreSQL connection: writer unavailable");
        mocks.audit.mockRejectedValueOnce(writer);
        await expect(runStatusOutput({ deep: true })).rejects.toBe(writer);
        mocks.usage.mockRejectedValueOnce(writer);
        await expect(runStatusOutput({ usage: true })).rejects.toBe(writer);
        return;
      }
      if (kind === "both") {
        mocks.audit.mockRejectedValueOnce(new Error("PostgreSQL reader blocked: unreachable"));
      }
      const output = stripAnsi(
        await runStatusOutput({ deep: kind !== "usage", usage: kind !== "deep" }),
      );
      expect(mocks.online).toHaveBeenCalledOnce();
      expect(output).toContain("PostgreSQL reader: unreachable");
      expect(output).toContain("sessions: unavailable");
      if (kind !== "deep") {
        expect(mocks.usage).toHaveBeenCalledOnce();
        expect(mocks.usage.mock.calls[0]?.[0].config.tools?.profile).toBe("minimal");
        expect(output).toContain("Fixture Default");
      }
      if (kind !== "usage") {
        expect(mocks.audit).toHaveBeenCalledOnce();
        expect(mocks.audit).toHaveBeenCalledWith(
          expect.objectContaining({
            sourceConfig: expect.objectContaining({ tools: { profile: "minimal" } }),
          }),
        );
        expect(mocks.callGateway).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "health",
            params: expect.objectContaining({ probe: true }),
          }),
        );
        expect(output).toContain(kind === "both" ? "Security audit: unavailable" : "Critical");
        expect(output).toContain("Health");
      }
    },
  );

  it.each(["text", "commander-json", "fast-json"])(
    "shares the command deadline across remote usage and deep probes (%s)",
    async (mode) => {
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      try {
        mocks.audit.mockResolvedValue({
          ts: 0,
          summary: { critical: 0, warn: 0, info: 0 },
          findings: [],
        });
        const remoteConfig: OpenClawConfig = {
          ...config,
          gateway: { mode: "remote", remote: { url: "wss://gateway.example.com" } },
        };
        mocks.scan.mockImplementation(async (opts) => ({
          ...currentScan,
          cfg: remoteConfig,
          sourceConfig: remoteConfig,
          ...(await resolveGatewayProbeSnapshot({
            cfg: remoteConfig,
            configPath: "/tmp/status-usage-fixture.json",
            env: {},
            opts,
          })),
        }));
        mocks.probe.mockImplementation(async () => {
          clock.mockReturnValue(22_000);
          return {
            ...createUnreachableGatewayProbe("wss://gateway.example.com", "fixture"),
            ok: true,
            error: null,
          };
        });
        mocks.usage.mockImplementation(async () => {
          clock.mockReturnValue(30_000);
          return summaries.default;
        });
        mocks.callGateway.mockImplementation(async ({ method }) => {
          if (method === "health") {
            clock.mockReturnValue(35_000);
            return healthyGateway();
          }
          return null;
        });
        if (mode === "fast-json") {
          await statusJsonCommand({ usage: true, deep: true }, defaultRuntime);
        } else {
          await runStatusArgs([
            "--usage",
            "--deep",
            ...(mode === "commander-json" ? ["--json"] : []),
          ]);
        }

        expect(mocks.runtime.error).not.toHaveBeenCalled();
        expect(mocks.probe).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 60_000 }));
        expect(mocks.usage).toHaveBeenCalledExactlyOnceWith({
          config: remoteConfig,
          timeoutMs: 38_000,
          gatewayProbeDeadlineMs: 60_000,
        });
        expect(
          mocks.callGateway.mock.calls.map(([input]) => [input.method, input.timeoutMs]),
        ).toEqual([
          ["health", 30_000],
          ["last-heartbeat", 25_000],
        ]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each<{
    name: string;
    args: string[];
    summary?: UsageSummary;
    agentId?: string;
    line?: string;
    timeoutMs?: number;
    elapsedMs?: number;
  }>([
    {
      name: "full report explicit agent",
      args: ["--all", "--usage", "--agent", "work"],
      summary: summaries.work,
      agentId: "work",
      line: "Window: 40% left",
    },
    { name: "full report without usage", args: ["--all"], summary: undefined },
    {
      name: "JSON full report explicit agent",
      args: ["--json", "--all", "--usage", "--agent", "work"],
      summary: summaries.work,
      agentId: "work",
    },
    {
      name: "full report with the budget remaining after readiness",
      args: ["--all", "--usage", "--timeout", "1234"],
      summary: summaries.default,
      line: "Window: 75% left",
      timeoutMs: 1234,
      elapsedMs: 234,
    },
  ])("$name", async ({ args, summary, agentId, line, timeoutMs = 60_000, elapsedMs = 0 }) => {
    if (elapsedMs) {
      const clock = vi.spyOn(performance, "now");
      mocks.scan.mockImplementation(async () => {
        clock.mockReturnValue(elapsedMs);
        return currentScan;
      });
    }
    mocks.usage.mockResolvedValue(summary ?? summaries.default);
    await runStatusArgs(args);
    expect(mocks.runtime.error).not.toHaveBeenCalled();
    expect(mocks.runtime.exit).not.toHaveBeenCalled();
    const output = mocks.runtime.log.mock.calls.map(([value]) => String(value)).join("\n");
    if (args.includes("--json")) {
      expect(JSON.parse(output).usage).toEqual(summary);
    } else {
      expectText(output, ["OpenClaw status", "Diagnosis (read-only)"]);
      if (line) {
        expect(output).toContain(line);
        for (const provider of summary?.providers ?? []) {
          expect(output).toContain(provider.displayName);
        }
      } else {
        expect(output).not.toContain("Usage:");
      }
    }
    if (summary) {
      expect(mocks.usage).toHaveBeenCalledExactlyOnceWith({
        config,
        timeoutMs: timeoutMs - elapsedMs,
        gatewayProbeDeadlineMs: timeoutMs,
        ...(agentId ? { agentId } : {}),
      });
    } else {
      expect(mocks.usage).not.toHaveBeenCalled();
    }
  });

  it.each(["JSON", "text", "container text", "failing deep health"])(
    "reports present config diagnostics in %s output",
    async (mode) => {
      if (mode === "container text") {
        vi.stubEnv("OPENCLAW_CONTAINER_HINT", "staging");
      }
      setScan({ configDiagnostics: diagnostics, gatewayReachable: mode !== "JSON" });
      if (mode === "failing deep health") {
        mocks.callGateway.mockRejectedValueOnce(new Error("gateway health unavailable"));
        await expect(runStatusOutput({ deep: true })).rejects.toThrow("gateway health unavailable");
        expect(mocks.runtime.log.mock.calls.flat().join("\n")).toContain("Config diagnostics:");
        return;
      }
      if (mode === "JSON") {
        expect(JSON.parse(await runStatusOutput({ json: true })).configDiagnostics).toEqual(
          diagnostics,
        );
      } else {
        mocks.callGateway.mockResolvedValueOnce(healthyGateway());
        const text = stripAnsi(await runStatusOutput({ deep: true }));
        for (const expected of ["Critical", "Warning", "Fix: Repair"]) {
          expect(text).toContain(expected);
        }
        const repairCommand =
          mode === "container text"
            ? "openclaw --container staging doctor --fix"
            : "openclaw --profile isolated doctor --fix";
        expect(text).toContain(
          [
            "Config diagnostics:",
            "- Config file is invalid: /tmp/openclaw.json",
            "- gateway.port: invalid",
            `- Fix: ${repairCommand}`,
            "",
          ].join("\n"),
        );
      }
      setScan({ configDiagnostics: null });
      if (mode === "JSON") {
        expect(JSON.parse(await runStatusOutput({ json: true }))).not.toHaveProperty(
          "configDiagnostics",
        );
      } else {
        expect(await runStatusOutput()).not.toContain("Config diagnostics:");
      }
    },
  );

  it("keeps an explicit default profile in status config diagnostics", async () => {
    const profile = await import("../cli/profile.js");
    using _ = vi.spyOn(profile, "getSelectedCliProfile").mockReturnValue("default");
    vi.stubEnv("OPENCLAW_PROFILE", "default");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    setScan({ configDiagnostics: diagnostics, gatewayReachable: true });
    mocks.callGateway.mockResolvedValueOnce(healthyGateway());
    const text = stripAnsi(await runStatusOutput({ deep: true }));
    expect(text).toContain("- Fix: openclaw --profile default doctor --fix");
  });

  it("excludes unmeasured prompts from both cache percentages in verbose status", async () => {
    const recent = currentScan.summary.sessions.recent.map((row) => ({
      ...row,
      inputTokens: 1100,
      cacheRead: 900,
      cacheWrite: 0,
      cacheUnmeasuredInput: 1000,
    }));
    setScan({
      summary: { ...currentScan.summary, sessions: { ...currentScan.summary.sessions, recent } },
    });
    const text = await runStatusOutput({ verbose: true });
    expectText(text, ["90% cached", "90% hit"]);
  });

  it("prints verbose session cache details and compatibility warnings", async () => {
    const recent = currentScan.summary.sessions.recent.map((row) => ({
      ...row,
      inputTokens: 500,
      outputTokens: 3000,
      cacheRead: 2000,
      cacheWrite: 500,
      totalTokens: 5000,
      contextTokens: 10000,
      percentUsed: 50,
    }));
    setScan({
      summary: { ...currentScan.summary, sessions: { ...currentScan.summary.sessions, recent } },
      channels: {
        rows: [
          { id: "whatsapp", label: "WhatsApp", enabled: true, state: "ok", detail: "linked" },
          {
            id: "signal",
            label: "Signal",
            enabled: true,
            state: "warn",
            detail: "gateway warning",
          },
        ],
        details: [],
      },
      channelIssues: [
        {
          channel: "signal",
          accountId: "default",
          kind: "runtime",
          message: "signal-cli unreachable",
        },
      ],
      pluginCompatibility: [
        createCompatibilityNotice({ pluginId: "legacy-plugin", code: "hook-only" }),
      ],
    });
    const text = await runStatusOutput({ verbose: true });
    for (const token of [
      "OpenClaw status",
      "WhatsApp",
      "signal-cli unreachable",
      "Sessions",
      "5.0k/10k (50%)",
      "67% cached",
      "67% hit",
      "read 2.0k",
      "write 500",
      "legacy-plugin is hook-only",
      "Skipped in fast status",
    ]) {
      expect(text).toContain(token);
    }
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("bounds the cache rate for legacy sessions with undersized totals", async () => {
    setScan({
      summary: {
        ...currentScan.summary,
        sessions: {
          ...currentScan.summary.sessions,
          recent: currentScan.summary.sessions.recent.map((row) => ({
            ...row,
            inputTokens: undefined,
            cacheRead: 1200,
            cacheWrite: 0,
            totalTokens: 1000,
          })),
        },
      },
    });
    const text = await runStatusOutput();
    expectText(text, ["100% cached"], ["120% cached"]);
  });

  it("shows node-only gateway info when no local gateway service is installed", async () => {
    mocks.gatewayService.mockReturnValue(createMockGatewayService());
    mocks.nodeConfig.mockResolvedValue({
      version: 1,
      nodeId: "node-1",
      gateway: { host: "gateway.example.com", port: 19000 },
    });
    const text = await runStatusOutput();
    expect(text).toContain("node → gateway.example.com:19000 · no local gateway");
    expect(text).toContain("openclaw --profile isolated node status");
    expect(text).not.toContain("Gateway: local · ws://127.0.0.1:18789");
    expect(text).not.toContain("Fix reachability first");
  });

  it("reports unresolved gateway auth in JSON without crashing", async () => {
    setScan({
      gatewayProbeAuthWarning: "gateway.auth.token unavailable",
      secretDiagnostics: ["gateway.auth.token unavailable"],
    });
    const payload = JSON.parse(await runStatusOutput({ json: true }));
    expect(payload.gateway.authWarning).toBe("gateway.auth.token unavailable");
    expect(payload.secretDiagnostics).toContain("gateway.auth.token unavailable");
    expect(mocks.runtime.error).not.toHaveBeenCalled();
  });

  it("shows runtime-only degraded secrets without changing JSON diagnostics", async () => {
    setScan({
      secretDiagnostics: [],
      summary: {
        ...currentScan.summary,
        degradedSecretOwners: [
          {
            ownerKind: "capability",
            ownerId: "tts",
            state: "unavailable",
            degradationState: "cold",
            paths: ["tts.providers.elevenlabs.apiKey"],
            reason: "secret reference was not found",
          },
        ],
      },
    });
    const text = await runStatusOutput();
    expect(text).toContain("Secret diagnostics:");
    expect(text).toContain(
      "cold capability:tts (tts.providers.elevenlabs.apiKey): secret reference was not found",
    );
    expect(text).toContain("Retry: openclaw secrets reload");
    const json = JSON.parse(await runStatusOutput({ json: true }));
    expect(json.secretDiagnostics).toEqual([]);
    expect(json.degradedSecretOwners).toEqual(currentScan.summary.degradedSecretOwners);
  });

  it("distinguishes service-wrapper secret diagnostics from the CLI context", async () => {
    const wrapperPath = "/usr/local/bin/openclaw-doppler";
    mocks.gatewayService.mockReturnValue(
      runningService(undefined, { OPENCLAW_WRAPPER: wrapperPath }),
    );
    setScan({ secretDiagnostics: ["gateway.auth.token unavailable"] });
    vi.stubEnv("OPENCLAW_WRAPPER", undefined);
    const text = await runStatusOutput();
    expect(text).toContain("Secret diagnostics:");
    expect(text).toContain("installed gateway service uses OPENCLAW_WRAPPER");
    expect(text).toContain("current CLI process rather than the installed gateway service");
    vi.stubEnv("OPENCLAW_WRAPPER", wrapperPath);
    const wrapped = await runStatusOutput();
    expectText(wrapped, ["Secret diagnostics:"], ["not running with that same wrapper"]);
  });

  it.each([
    {
      name: "unsafe legacy request",
      probe: { error: "pairing required (requestId: req-123;rm -rf /)" },
      expected: ["Gateway pairing approval required.", "Reason: device is not approved yet."],
    },
    {
      name: "request in close reason",
      probe: {
        error: "connect failed: pairing required",
        close: { code: 1008, reason: "pairing required (requestId: req-close-456)" },
      },
      expected: [
        "Gateway pairing approval required.",
        "Reason: device is not approved yet.",
        "Recovery: openclaw --profile isolated devices approve req-close-456",
      ],
    },
    {
      name: "structured request",
      probe: {
        connectErrorDetails: {
          code: "PAIRING_REQUIRED",
          reason: "scope-upgrade",
          requestId: "req-structured-789",
          remediationHint: "Review the requested scopes.",
        },
      },
      expected: [
        "Gateway scope upgrade approval required.",
        "Reason: device is asking for more scopes than currently approved.",
        "Hint: Review the requested scopes.",
        "Recovery: openclaw --profile isolated devices approve req-structured-789",
      ],
    },
    {
      name: "unsafe structured request and terminal hint",
      probe: {
        connectErrorDetails: {
          code: "PAIRING_REQUIRED",
          reason: "scope-upgrade",
          requestId: "req-structured-789;rm -rf /",
          remediationHint: "\u001b[31mReview\nfirst\u001b[0m",
        },
      },
      expected: [
        "Gateway scope upgrade approval required.",
        "Reason: device is asking for more scopes than currently approved.",
        "Hint: Review\\nfirst",
      ],
    },
  ])("prints safe pairing recovery from $name", async ({ probe, expected }) => {
    setScan({
      gatewayProbe: {
        ...createUnreachableGatewayProbe("ws://127.0.0.1:18789", "timeout"),
        ...probe,
      },
    });
    const text = await runStatusOutput();
    expect(text).not.toContain("\u001b[31mReview");
    const recovery = stripAnsi(text)
      .split("\n")
      .filter((line) =>
        /^(Gateway .*approval required\.|Reason: |Hint: |Recovery: |Fallback: |Inspect: )/.test(
          line,
        ),
      );
    expect(recovery).toEqual([
      ...expected,
      "Fallback: openclaw --profile isolated devices approve --latest",
      "Inspect: openclaw --profile isolated devices list",
    ]);
  });
});
