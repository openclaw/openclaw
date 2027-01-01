import { X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:https";
import type { Socket } from "node:net";
import path from "node:path";
import { Command } from "commander";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../../test/helpers/tls-fixture.js";
import { resolveConfigEnvVars } from "../../config/env-substitution.js";
import { REDACTED_SENTINEL } from "../../config/redact-sentinel.js";
import type { ExtraGatewayService } from "../../daemon/inspect.js";
import type { ForeignLaunchdJob } from "../../daemon/launchd-foreign-jobs.js";
import type { ServiceConfigAudit } from "../../daemon/service-audit.js";
import type { GatewayServiceRuntime } from "../../daemon/service-runtime.js";
import { createMockGatewayService } from "../../daemon/service.test-helpers.js";
import { readSystemdServiceExecStart } from "../../daemon/systemd-service-files.js";
import { gatewayEdgeAuthValueForTarget } from "../../gateway/edge-auth.js";
import {
  buildMinimalGatewayHelloOkPayload,
  closeMinimalGatewayServer,
  parseMinimalGatewayRequestFrame,
  sendMinimalGatewayConnectChallenge,
  sendMinimalGatewayResponse,
} from "../../gateway/minimal-gateway.test-helpers.js";
import { StateDatabaseOfflineMaintenanceError } from "../../infra/gateway-state-owner-errors.js";
import * as hostMemory from "../../infra/host-memory.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import * as snapshots from "../../infra/sqlite-snapshot-source.js";
import { resetSecretRedactionRegistryForTest } from "../../logging/secret-redaction-registry.test-support.js";
import { defaultRuntime } from "../../runtime.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import { OpenClawDatabaseSchemaPreflightError } from "../../state/openclaw-database-preflight.messages.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-state-db-contract.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../state/openclaw-state-schema.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../../test-utils/env.js";
import { VERSION } from "../../version.js";
import { registerGatewayCli } from "../gateway-cli/register.js";
import { registerDaemonCli } from "./register.js";
import type { GatewayRestartSnapshot } from "./restart-health.js";
import { registerStatusConfigReadTests } from "./status.gather.config.test-support.js";
import { registerStatusDashboardTargetTests } from "./status.gather.dashboard.test-support.js";
import { registerStatusInstallRecordReadTests } from "./status.gather.install-records.test-support.js";
import { gatherDaemonStatus } from "./status.gather.js";
import { registerStatusLaunchdScanTests } from "./status.gather.launchd.test-support.js";
import {
  callArg,
  callGatewayStatusProbe,
  capturePrintedDaemonStatus,
  findExtraGatewayServices,
  findForeignLaunchdJobs,
  findStaleOpenClawUpdateLaunchdJobs,
  formatPortDiagnostics,
  freePort,
  inspectGatewayTlsCertificate,
  inspectPortConnections,
  inspectPortUsage,
  inspectPortUsages,
  originalReadGatewayLastShutdown,
  probeInput,
  readGatewayLastShutdownAsync,
  readGatewayRecentCrashesAsync,
  readGatewayRestartHandoffSync,
  readLastGatewayErrorLine,
  type GatewayStatusProbeOptions,
  type PortUsageInspectionOptions,
  type PortUsageTestSummary,
} from "./status.gather.probes.test-support.js";
import {
  createStatusCommand,
  expectObservedGatewayExtras,
  registerServiceInspectionStatusTests,
} from "./status.gather.service-inspection.test-support.js";
import { registerStatusTimeoutTests } from "./status.gather.timeout.test-support.js";

const readFile = fs.readFile.bind(fs);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let readFileSpy: ReturnType<typeof vi.spyOn>;
const serviceFixture = vi.hoisted(() => ({ label: "LaunchAgent", useSystemdCommand: false }));

const preflightOpenClawDatabaseSchemas = vi.fn<
  typeof import("../../state/openclaw-database-preflight.js").preflightOpenClawDatabaseSchemas
>(async () => ({ incompatible: [], indeterminate: [] }));

const isDefaultInstallIdentity = vi.fn((_env?: NodeJS.ProcessEnv) => true);
const isGatewayExternallySupervised = vi.fn((_env?: NodeJS.ProcessEnv) => false);
const resolveGatewayProbeAuthSafeWithSecretInputsCalls = vi.fn<(opts?: unknown) => void>();
const loadInstalledPluginIndexInstallRecords = vi.fn<
  (params?: {
    env?: NodeJS.ProcessEnv;
    stateDir?: string;
    filePath?: string;
  }) => Promise<Record<string, unknown>>
>(async (_params?) => ({}));
const fetchNpmPackageTargetStatus = vi.fn(
  async (params: { packageName?: string; target: string }) => ({
    version: params.target,
    nodeEngine: null,
  }),
);
const findSystemdGatewayInstallation = vi.fn<
  typeof import("../../daemon/systemd-scope.js").findSystemdGatewayInstallation
>(async () => ({ kind: "none" }));
const inspectWindowsGatewayFirewall = vi.fn<(opts?: unknown) => Promise<unknown>>(async () => ({
  applies: false,
  severity: "info" as const,
  code: "windows_firewall_not_applicable",
  message: "Windows LAN firewall diagnostics do not apply.",
  details: [],
}));
const auditGatewayServiceConfig = vi.fn<(_opts?: unknown) => Promise<ServiceConfigAudit>>(
  async () => ({ ok: true, issues: [] }),
);
const serviceIsLoaded = vi.fn<
  (opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<boolean>
>(async (_opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }) => true);
const serviceReadRuntime = vi.fn<
  (_env?: NodeJS.ProcessEnv, _opts?: { timeoutMs?: number }) => Promise<GatewayServiceRuntime>
>(async (_env?: NodeJS.ProcessEnv, _opts?: { timeoutMs?: number }) => ({ status: "running" }));
const inspectGatewayRestart = vi.fn<(opts?: unknown) => Promise<GatewayRestartSnapshot>>(
  async (_opts?: unknown) => ({
    runtime: { status: "running", pid: 1234 },
    portUsage: { port: 19001, status: "busy", listeners: [], hints: [] },
    healthy: true,
    staleGatewayPids: [],
  }),
);
const daemonEnvironment = {
  OPENCLAW_STATE_DIR: "/tmp/openclaw-daemon",
  OPENCLAW_CONFIG_PATH: "/tmp/openclaw-daemon/openclaw.json",
};
function officialPlugin(pluginId = "whatsapp", resolvedVersion = "2026.5.4") {
  return {
    [pluginId]: { source: "npm", resolvedName: `@openclaw/${pluginId}`, resolvedVersion },
  };
}

async function useRealSchemaPreflight(env: Record<string, string>) {
  const actual = await vi.importActual<typeof import("../../state/openclaw-database-preflight.js")>(
    "../../state/openclaw-database-preflight.js",
  );
  preflightOpenClawDatabaseSchemas.mockImplementation(actual.preflightOpenClawDatabaseSchemas);
  serviceReadCommand.mockResolvedValueOnce(serviceCommand(env));
}
function serviceCommand(environment: Record<string, string> = daemonEnvironment) {
  return {
    programArguments: ["/bin/node", "cli", "gateway", "--port", "19001"],
    environment,
  };
}
const serviceReadCommand = vi.fn<
  (
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ programArguments: string[]; environment?: Record<string, string> } | null>
>(async () => serviceCommand());

const resolveGatewayBindHost = vi.fn(async (bindMode?: string, _customBindHost?: string) =>
  bindMode === "loopback" ? "127.0.0.1" : "0.0.0.0",
);
const resolveAdvertisedControlUiLinks = vi.fn(async (_opts?: unknown) => ({
  httpUrl: "https://10.211.55.3:19001/",
  wsUrl: "wss://10.211.55.3:19001",
}));
const pickPrimaryTailnetIPv4 = vi.fn(() => "100.64.0.9");
const resolveGatewayPort = vi.fn((_cfg?: unknown, _env?: unknown) => 18789);
const resolveStateDir = vi.fn(
  (env: NodeJS.ProcessEnv) => env.OPENCLAW_STATE_DIR ?? "/tmp/openclaw-cli",
);
const resolveConfigPath = vi.fn((env: NodeJS.ProcessEnv, stateDir: string) => {
  return env.OPENCLAW_CONFIG_PATH ?? `${stateDir}/openclaw.json`;
});
const createConfigIOCalls = vi.fn(
  (configPath: string, pluginValidation?: "full" | "skip", observe?: boolean) => ({
    configPath,
    pluginValidation,
    observe,
  }),
);
const readConfigFileSnapshotCalls = vi.fn((configPath: string) => configPath);
const loadConfigCalls = vi.fn((configPath: string) => configPath);
let daemonConfigWarnings: Array<{ path: string; message: string }> = [];
let cliConfigWarnings: Array<{ path: string; message: string }> = [];
let configIssues: Array<{ path: string; message: string }> = [];
let pluginIssues: typeof configIssues = [];
let daemonLoadedConfig: Record<string, unknown>;
let cliLoadedConfig: Record<string, unknown>;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: () => cliLoadedConfig,
  loadConfig: () => cliLoadedConfig,
}));

vi.mock("../../config/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/paths.js")>()),
  isDefaultInstallIdentity: (env?: NodeJS.ProcessEnv) => isDefaultInstallIdentity(env),
  resolveConfigPath: (env: NodeJS.ProcessEnv, stateDir: string) => resolveConfigPath(env, stateDir),
  resolveGatewayPort: (cfg?: unknown, env?: unknown) => resolveGatewayPort(cfg, env),
  resolveStateDir: (env: NodeJS.ProcessEnv) => resolveStateDir(env),
}));

vi.mock("../../config/io.runtime.js", () => ({
  createConfigIO: ({
    env,
    configPath,
    observe,
    pluginValidation,
  }: {
    env: NodeJS.ProcessEnv;
    configPath: string;
    observe?: boolean;
    pluginValidation?: "full" | "skip";
  }) => {
    const isDaemon = configPath.includes("/openclaw-daemon/");
    const runtimeConfig = isDaemon
      ? resolveConfigEnvVars(daemonLoadedConfig, env, { onMissing: () => {} })
      : cliLoadedConfig;
    const warnings = isDaemon ? daemonConfigWarnings : cliConfigWarnings;
    createConfigIOCalls(configPath, pluginValidation, observe);
    return {
      readConfigFileSnapshot: async () => {
        readConfigFileSnapshotCalls(configPath);
        const issues =
          pluginValidation === "full" ? [...configIssues, ...pluginIssues] : [...configIssues];
        if (env.GATEWAY_MODE === "invalid") {
          issues.push({ path: "gateway.mode", message: "invalid mode" });
        }
        if (pluginValidation === "full" && env.TEST_TELEGRAM_POLICY === "not-a-policy") {
          issues.push({ path: "channels.telegram.dmPolicy", message: "invalid value" });
        }
        return {
          path: configPath,
          exists: true,
          valid: issues.length === 0,
          issues,
          warnings: pluginValidation === "full" ? warnings : [],
          runtimeConfig,
          config: runtimeConfig,
        };
      },
      loadConfig: () => {
        loadConfigCalls(configPath);
        if (configIssues.length > 0) {
          throw new Error("Invalid config");
        }
        return runtimeConfig;
      },
    };
  },
}));

// mock-isolation: Status collection must not read the operator service logs.
vi.mock("../../daemon/diagnostics.js", () => ({
  readLastGatewayErrorLine: (env: NodeJS.ProcessEnv) => readLastGatewayErrorLine(env),
}));

vi.mock("../../daemon/inspect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/inspect.js")>()),
  findExtraGatewayServices: (env: unknown, opts?: unknown) => findExtraGatewayServices(env, opts),
}));

vi.mock("../../state/openclaw-database-preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/openclaw-database-preflight.js")>()),
  OpenClawDatabaseSchemaPreflightError,
  preflightOpenClawDatabaseSchemas: (
    options: Parameters<typeof preflightOpenClawDatabaseSchemas>[0],
  ) => preflightOpenClawDatabaseSchemas(options),
}));

vi.mock("../../daemon/systemd-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-scope.js")>()),
  findSystemdGatewayInstallation: (env: NodeJS.ProcessEnv) => findSystemdGatewayInstallation(env),
}));

vi.mock("../../daemon/launchd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/launchd.js")>()),
  findStaleOpenClawUpdateLaunchdJobs: (env?: NodeJS.ProcessEnv) =>
    findStaleOpenClawUpdateLaunchdJobs(env),
}));

vi.mock("../../daemon/launchd-foreign-jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/launchd-foreign-jobs.js")>()),
  findForeignLaunchdJobs: (env?: NodeJS.ProcessEnv) => findForeignLaunchdJobs(env),
}));

vi.mock("../../daemon/restart-storm.js", () => ({
  readGatewayForcedRestartSummary: () => ({ count: 3, windowMs: 600_000 }),
}));

// mock-isolation: The service audit reads host unit files; only its pure report decision stays real.
vi.mock("../../daemon/service-audit.js", async (importOriginal) => ({
  reportableDefinitionError: (
    await importOriginal<typeof import("../../daemon/service-audit.js")>()
  ).reportableDefinitionError,
  auditGatewayServiceConfig: (opts: unknown) => auditGatewayServiceConfig(opts),
}));

vi.mock("../../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: () =>
    createMockGatewayService({
      label: serviceFixture.label,
      isLoaded: serviceIsLoaded,
      readCommand: serviceFixture.useSystemdCommand
        ? readSystemdServiceExecStart
        : serviceReadCommand,
      readRuntime: serviceReadRuntime,
    }),
}));

vi.mock("../../gateway/net.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/net.js")>()),
  resolveGatewayBindHost: (bindMode: string, customBindHost?: string) =>
    resolveGatewayBindHost(bindMode, customBindHost),
  resolveGatewayRequiredListenHosts: (bindHost: string) =>
    /^\d+\.\d+\.\d+\.\d+$/.test(bindHost) && bindHost !== "0.0.0.0" && bindHost !== "127.0.0.1"
      ? [bindHost, "127.0.0.1"]
      : [bindHost],
}));

vi.mock("../../gateway/control-ui-links.js", () => ({
  resolveAdvertisedControlUiLinks: (opts?: unknown) => resolveAdvertisedControlUiLinks(opts),
}));

vi.mock("../../gateway/probe-auth.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    resolveGatewayProbeAuthSafeWithSecretInputs: async (opts: unknown) => {
      resolveGatewayProbeAuthSafeWithSecretInputsCalls(opts);
      return await (
        actual.resolveGatewayProbeAuthSafeWithSecretInputs as (opts: unknown) => Promise<unknown>
      )(opts);
    },
  };
});

vi.mock("../../infra/ports-inspect.js", () => ({
  inspectPortConnections: (port: number) => inspectPortConnections(port),
  inspectPortUsage: (port: number, options?: PortUsageInspectionOptions) =>
    inspectPortUsage(port, options),
  inspectPortUsages: (
    ports: readonly number[],
    options?: { probeHostsByPort?: ReadonlyMap<number, readonly string[]> },
  ) => inspectPortUsages(ports, options),
}));

vi.mock("../../infra/ports-format.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/ports-format.js")>()),
  formatPortDiagnostics: (usage: PortUsageTestSummary) => formatPortDiagnostics(usage),
}));

vi.mock("../../infra/restart-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/restart-handoff.js")>()),
  readGatewayRestartHandoffSync: (env?: NodeJS.ProcessEnv) => readGatewayRestartHandoffSync(env),
}));

vi.mock("../../infra/gateway-supervision.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/gateway-supervision.js")>()),
  isGatewayExternallySupervised: (env?: NodeJS.ProcessEnv) => isGatewayExternallySupervised(env),
}));

vi.mock("../../infra/tailnet.js", () => ({
  pickPrimaryTailnetIPv4: () => pickPrimaryTailnetIPv4(),
}));

vi.mock("../../infra/tls/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/tls/gateway.js")>()),
  inspectGatewayTlsCertificate: (cfg: unknown) => inspectGatewayTlsCertificate(cfg),
}));

vi.mock("../../infra/windows-gateway-firewall-diagnostics.js", () => ({
  inspectWindowsGatewayFirewall: (opts: unknown) => inspectWindowsGatewayFirewall(opts),
}));

vi.mock("../../infra/update-check-package-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/update-check-package-target.js")>()),
  fetchNpmPackageTargetStatus: (params: { packageName?: string; target: string }) =>
    fetchNpmPackageTargetStatus(params),
}));

vi.mock("./probe.js", () => ({
  probeGatewayStatus: (opts: GatewayStatusProbeOptions) => callGatewayStatusProbe(opts),
}));

vi.mock("../../plugins/installed-plugin-index-record-reader.js", () => ({
  loadInstalledPluginIndexInstallRecords: (params?: {
    env?: NodeJS.ProcessEnv;
    stateDir?: string;
    filePath?: string;
  }) => loadInstalledPluginIndexInstallRecords(params),
}));

vi.mock("./restart-health.js", () => ({
  inspectGatewayRestart: (opts: unknown) => inspectGatewayRestart(opts),
}));

function gatherStatus(overrides: Partial<Parameters<typeof gatherDaemonStatus>[0]> = {}) {
  return gatherDaemonStatus({ rpc: {}, probe: true, deep: false, ...overrides });
}

async function withStatusConfig<T>(
  rawConfig: string | undefined,
  run: (configPath: string) => Promise<T>,
  includeServiceEnv = false,
): Promise<T> {
  const tmp = tempDirs.make("openclaw-status-config-");
  const configPath = path.join(tmp, "openclaw.json");
  if (rawConfig !== undefined) {
    await fs.writeFile(configPath, rawConfig);
  }
  setTestEnvValue("OPENCLAW_STATE_DIR", tmp);
  setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);
  serviceReadCommand.mockResolvedValueOnce({
    programArguments: ["/bin/node", "cli", "gateway", "--port", "19001"],
    ...(includeServiceEnv
      ? {
          environment: {
            OPENCLAW_STATE_DIR: tmp,
            OPENCLAW_CONFIG_PATH: configPath,
          },
        }
      : {}),
  });
  return await run(configPath);
}

describe("gatherDaemonStatus", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;

  beforeEach(() => {
    vi.resetAllMocks();
    const memory = vi
      .spyOn(hostMemory, "readProcessMemoryLimitBytes")
      .mockReturnValue(8 * 1024 ** 3);
    onTestFinished(() => memory.mockRestore());
    readGatewayLastShutdownAsync.mockResolvedValue(undefined);
    readGatewayRecentCrashesAsync.mockResolvedValue([]);
    formatPortDiagnostics.mockReturnValue(["port diagnostics"]);
    serviceFixture.useSystemdCommand = false;
    readFileSpy = vi.spyOn(fs, "readFile").mockImplementation(async (filePath, options) => {
      if (
        filePath === "/tmp/openclaw-cli/openclaw.json" ||
        filePath === "/tmp/openclaw-daemon/openclaw.json"
      ) {
        throw Object.assign(new Error("test config requires full IO"), { code: "EACCES" });
      }
      return await readFile(filePath, options);
    });
    envSnapshot = captureEnv([
      "GATEWAY_MODE",
      "TEST_TELEGRAM_POLICY",
      "TEST_TOUCHED_VERSION",
      "OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_GATEWAY_PORT",
      "OPENCLAW_GATEWAY_URL",
      "OPENCLAW_GATEWAY_TOKEN",
      "OPENCLAW_GATEWAY_PASSWORD",
      "DAEMON_GATEWAY_TOKEN",
      "DAEMON_GATEWAY_PASSWORD",
    ]);
    setTestEnvValue("OPENCLAW_STATE_DIR", "/tmp/openclaw-cli");
    setTestEnvValue("OPENCLAW_CONFIG_PATH", "/tmp/openclaw-cli/openclaw.json");
    deleteTestEnvValue("OPENCLAW_GATEWAY_TOKEN");
    deleteTestEnvValue("OPENCLAW_GATEWAY_PASSWORD");
    deleteTestEnvValue("OPENCLAW_GATEWAY_URL");
    deleteTestEnvValue("DAEMON_GATEWAY_TOKEN");
    deleteTestEnvValue("DAEMON_GATEWAY_PASSWORD");
    daemonConfigWarnings = [];
    cliConfigWarnings = [];
    configIssues = [];
    pluginIssues = [];
    daemonLoadedConfig = {
      gateway: {
        bind: "lan",
        tls: { enabled: true },
        auth: { token: "daemon-token" },
      },
    };
    cliLoadedConfig = {
      gateway: {
        bind: "loopback",
      },
    };
  });

  afterEach(() => {
    readFileSpy.mockRestore();
    envSnapshot.restore();
  });

  it("excludes only the observed systemd unit and scope", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    serviceFixture.label = "systemd";
    const userService: ExtraGatewayService = {
      platform: "linux",
      label: "openclaw.service",
      scope: "user",
      detail: "unit: /home/test/.config/systemd/user/openclaw.service",
    };
    const systemService: ExtraGatewayService = {
      platform: "linux",
      label: "openclaw.service",
      scope: "system",
      detail: "unit: /etc/systemd/system/openclaw.service",
    };
    const otherService: ExtraGatewayService = {
      ...systemService,
      label: "openclaw-rescue.service",
      detail: "unit: /etc/systemd/system/openclaw-rescue.service",
    };
    findExtraGatewayServices.mockResolvedValueOnce({
      services: [userService, systemService, otherService],
      errors: [
        {
          source: "/etc/systemd/system/openclaw-unreadable.service",
          message: "Service path could not be inspected.",
        },
      ],
    });
    serviceReadRuntime.mockResolvedValueOnce({
      status: "running",
      systemd: { unit: "openclaw.service", scope: "system" },
    });

    try {
      const status = await gatherStatus({ probe: false, deep: true });

      expectObservedGatewayExtras(status, [userService, otherService]);
    } finally {
      serviceFixture.label = "LaunchAgent";
      Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  it.each([
    { auth: "none", remoteUrl: "wss://remote.example:19443", requireRpc: true },
    { auth: "configured", remoteUrl: "wss://127.0.0.1:19001/other", requireRpc: false },
  ])(
    "uses service $auth credentials with remote=$remoteUrl and requireRpc=$requireRpc",
    async ({ auth, remoteUrl, requireRpc }) => {
      const edgeAuth = { "X-Test-Edge-Auth": "synthetic-status-edge-auth" };
      daemonLoadedConfig = {
        gateway: {
          mode: "remote",
          bind: "loopback",
          tls: { enabled: true },
          auth:
            auth === "none"
              ? { mode: "none" }
              : {
                  mode: "token",
                  token: "service-config-token",
                  password: "local-password",
                },
          remote: {
            url: remoteUrl,
            edgeAuth,
            token: { source: "exec", provider: "vault", id: "gateway/remote-token" },
            password: "remote-password",
            tlsFingerprint: "sha256:99:88:77:66",
          },
        },
      };
      daemonLoadedConfig.secrets = {
        providers: { vault: { source: "exec", command: "/bin/false" } },
      };
      const originalConfig = structuredClone(daemonLoadedConfig);
      serviceReadCommand.mockResolvedValueOnce(
        serviceCommand({
          ...daemonEnvironment,
          OPENCLAW_GATEWAY_TOKEN: "service-env-token",
        }),
      );
      setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", "ambient-token");
      setTestEnvValue("OPENCLAW_GATEWAY_URL", "wss://ambient.example:19444");

      const status = await gatherStatus({ requireRpc, allowExecSecretRefs: false });
      const input = probeInput();

      expect(input.url).toBe("wss://127.0.0.1:19001");
      expect(input.urlOverride).toBeUndefined();
      expect(input.token).toBe(auth === "none" ? undefined : "service-config-token");
      expect(input.password).toBe(auth === "configured" ? "local-password" : undefined);
      expect(input.tlsFingerprint).toBe("sha256:11:22:33:44");
      expect(input.requireRpc).toBe(requireRpc);
      assert(input.config);
      expect(
        gatewayEdgeAuthValueForTarget({ config: input.config, targetUrl: input.url }),
      ).toBeUndefined();
      expect(input.config.gateway?.mode).toBe("local");
      expect(await input.checkLocalStartup?.()).toBe(false);
      expect(input.config.gateway?.remote).toEqual({
        url: remoteUrl,
        edgeAuth,
        tlsFingerprint: "sha256:99:88:77:66",
      });
      expect(input.config.gateway?.auth).toEqual({ mode: auth === "none" ? "none" : "token" });
      expect(input.config.gateway?.tls).toBeUndefined();
      expect(status.rpc?.url).toBe(input.url);
      expect(daemonLoadedConfig).toEqual(originalConfig);
    },
  );

  it.each([[], ["--bind", "lan"], ["--auth=password"]].map((args) => ({ args })))(
    "checks service launch overrides $args",
    async ({ args }) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
      serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
      daemonLoadedConfig = cliLoadedConfig = { gateway: { mode: "local", bind: "loopback" } };
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["/bin/node", "cli", "gateway", "--port", "18789", ...args],
        environment: daemonEnvironment,
      });
      await gatherStatus({ probe: true, deep: true });
      expect(await probeInput().checkLocalStartup?.()).toBe(args.length === 0);
    },
  );
  it.each([
    ["shell only", undefined, false, false],
    ["service environment", undefined, true, true],
    ["saved password", "from-config", false, true],
    [
      "config environment",
      { source: "env", provider: "default", id: "SERVICE_TEST_PASSWORD" },
      false,
      true,
    ],
    [
      "shell-only reference",
      { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" },
      false,
      false,
    ],
  ] as const)(
    "checks the installed password independently of the shell: %s",
    async (_source, password, installed, expected) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
      serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
      if (!installed) {
        setTestEnvValue("OPENCLAW_GATEWAY_PASSWORD", "shell-only");
      }
      daemonLoadedConfig = {
        env: { vars: { SERVICE_TEST_PASSWORD: "from-config" } },
        gateway: { mode: "local", bind: "loopback", auth: { mode: "password", password } },
      };
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["gateway", "--port", "18789"],
        environment: {
          ...daemonEnvironment,
          ...(installed ? { OPENCLAW_GATEWAY_PASSWORD: "from-service" } : {}),
        },
      });
      await gatherStatus({ deep: true });
      expect(await probeInput().checkLocalStartup?.()).toBe(expected);
    },
  );
  it.each([false, true])("checks TLS on the selected launch config (deep=%s)", async (deep) => {
    const dir = tempDirs.make("gateway-start-tls-");
    setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
    setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
    daemonLoadedConfig = {
      gateway: {
        mode: "local",
        bind: "loopback",
        tls: {
          enabled: true,
          autoGenerate: false,
          certPath: path.join(dir, "absent.pem"),
          keyPath: path.join(dir, "absent.key"),
        },
      },
    };
    serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
    serviceReadCommand.mockResolvedValueOnce({
      programArguments: ["gateway", "--port", "18789"],
      environment: daemonEnvironment,
    });
    await gatherStatus({ deep });
    expect(await probeInput().checkLocalStartup?.()).toEqual({
      recovery: expect.stringContaining("gateway.tls.certPath"),
    });
  });

  it.runIf(process.platform === "linux").each([false, true])(
    "checks trusted service mode despite a stale inspection value (deep=%s)",
    async (deep) => {
      const state = path.join(tempDirs.make("gateway-managed-mode-"), "openclaw-daemon");
      await fs.mkdir(state);
      const configPath = path.join(state, "openclaw.json");
      daemonLoadedConfig = { gateway: { mode: "${GATEWAY_MODE}", bind: "loopback" } };
      await fs.writeFile(configPath, JSON.stringify(daemonLoadedConfig));
      await fs.writeFile(path.join(state, ".env"), "GATEWAY_MODE=local\n");
      setTestEnvValue("OPENCLAW_STATE_DIR", state);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);
      setTestEnvValue("GATEWAY_MODE", "local");
      serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["gateway", "--port", "18789"],
        environment: {
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_STATE_DIR: state,
          OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service",
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "GATEWAY_MODE",
          GATEWAY_MODE: "invalid",
        },
      });
      const status = await gatherStatus({ deep });
      expect(status.config?.daemon?.valid).toBe(false);
      expect(await probeInput().checkLocalStartup?.()).toBe(true);
    },
  );

  it.each([undefined, "local", "remote"])(
    "resolves the installed mode independently of the shell (unit value: %s)",
    async (mode) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
      serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
      setTestEnvValue("GATEWAY_MODE", "local");
      daemonLoadedConfig = { gateway: { mode: "${GATEWAY_MODE}", bind: "loopback" } };
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["gateway", "--port", "18789"],
        environment: { ...daemonEnvironment, ...(mode ? { GATEWAY_MODE: mode } : {}) },
      });
      await gatherStatus();
      expect(await probeInput().checkLocalStartup?.()).toBe(mode === "local");
    },
  );
  it.each([true, false])(
    "checks channel schemas before startup (service=%s)",
    async (installed) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
      daemonLoadedConfig = cliLoadedConfig = {
        channels: { telegram: { allowFrom: "12345" } },
        gateway: { mode: "local", bind: "loopback" },
      };
      pluginIssues = [{ path: "channels.telegram.allowFrom", message: "must be array" }];
      serviceIsLoaded.mockResolvedValueOnce(installed);
      serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
      serviceReadCommand.mockResolvedValueOnce(
        installed
          ? { programArguments: ["gateway", "--port", "18789"], environment: daemonEnvironment }
          : null,
      );
      await gatherStatus();
      expect(await probeInput().checkLocalStartup?.()).toEqual({
        recovery: expect.stringContaining("channels.telegram.allowFrom"),
      });
    },
  );

  it("checks the caller channel settings before recommending an installed service", async () => {
    setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
    setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
    setTestEnvValue("TEST_TELEGRAM_POLICY", "not-a-policy");
    daemonLoadedConfig = {
      gateway: { mode: "local", bind: "loopback" },
      channels: { telegram: { dmPolicy: "${TEST_TELEGRAM_POLICY}" } },
    };
    serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
    serviceReadCommand.mockResolvedValueOnce({
      programArguments: ["gateway", "--port", "18789"],
      environment: { ...daemonEnvironment, TEST_TELEGRAM_POLICY: "pairing" },
    });
    await gatherStatus();
    expect(await probeInput().checkLocalStartup?.()).toEqual({
      recovery: expect.stringContaining("channels.telegram.dmPolicy"),
    });
  });

  it.each([
    { deep: false, callerVersion: "2099.1.1", serviceVersion: "2025.1.1" },
    { deep: true, callerVersion: "2099.1.1", serviceVersion: "2025.1.1" },
    { deep: false, callerVersion: "2025.1.1", serviceVersion: "2099.1.1" },
  ])(
    "checks caller $callerVersion and service $serviceVersion independently (deep=$deep)",
    async ({ deep, callerVersion, serviceVersion }) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
      setTestEnvValue("TEST_TOUCHED_VERSION", callerVersion);
      deleteTestEnvValue("OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS");
      daemonLoadedConfig = {
        gateway: { mode: "local", bind: "loopback" },
        meta: { lastTouchedVersion: "${TEST_TOUCHED_VERSION}" },
      };
      serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["gateway", "--port", "18789"],
        environment: { ...daemonEnvironment, TEST_TOUCHED_VERSION: serviceVersion },
      });
      await gatherStatus({ probe: true, deep });
      expect(await probeInput().checkLocalStartup?.()).toEqual({
        recovery: expect.stringContaining("2099.1.1"),
      });
    },
  );

  it("withholds startup for a different service state directory sharing the config", async () => {
    setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
    daemonLoadedConfig = cliLoadedConfig = { gateway: { mode: "local", bind: "loopback" } };
    serviceReadCommand.mockResolvedValueOnce({
      programArguments: ["gateway", "--port", "18789"],
      environment: daemonEnvironment,
    });
    await gatherStatus({ probe: true, deep: true });
    expect(await probeInput().checkLocalStartup?.()).toBe(false);
  });
  it.each([undefined, "serve"] as const)(
    "uses the Fly service bind default for Tailscale %s",
    async (mode) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", daemonEnvironment.OPENCLAW_STATE_DIR);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", daemonEnvironment.OPENCLAW_CONFIG_PATH);
      serviceReadRuntime.mockResolvedValueOnce({ status: "stopped" });
      daemonLoadedConfig = cliLoadedConfig = {
        gateway: {
          mode: "local",
          auth: { mode: "token", token: "fixture-token" },
          tailscale: { mode },
        },
      };
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["/bin/node", "cli", "gateway", "--port", "18789"],
        environment: { ...daemonEnvironment, FLY_MACHINE_ID: "test", FLY_APP_NAME: "test" },
      });
      await gatherStatus({ probe: true, deep: true });
      expect(await probeInput().checkLocalStartup?.()).toBe(mode === "serve");
    },
  );
  it("withholds foreground advice when the caller needs a wider bind", async () => {
    daemonLoadedConfig = { gateway: { mode: "local", bind: "loopback" } };
    cliLoadedConfig = { gateway: { mode: "local", bind: "lan" } };
    await gatherStatus({ probe: true, deep: true });
    expect(await probeInput().checkLocalStartup?.()).toBe(false);
  });
  it("does not offer a local start when only the service resolves local mode", async () => {
    daemonLoadedConfig = { gateway: { mode: "local" } };
    cliLoadedConfig = { gateway: { mode: "remote" } };
    await gatherStatus({ probe: true, deep: true });
    expect(await probeInput().checkLocalStartup?.()).toBe(false);
  });
  it.each([
    {
      name: "a remote profile with no remote.url",
      config: { gateway: { mode: "remote" as const } },
    },
    { name: "an unset gateway mode", config: { gateway: {} } },
  ])("keeps startup eligibility false for $name", async ({ config }) => {
    daemonLoadedConfig = config;
    await gatherStatus({ probe: true });
    expect(await probeInput().checkLocalStartup?.()).toBe(false);
  });

  it.each(
    [
      { auth: {}, remoteUrl: "wss://explicit.example:19445" },
      { auth: { password: "explicit-password" }, remoteUrl: "wss://explicit.example:19445" },
    ].map(({ auth, remoteUrl }, index) => ({ auth, remoteUrl, requireRpc: index % 2 === 1 })),
  )(
    "isolates explicit status credentials $auth with remote=$remoteUrl and requireRpc=$requireRpc",
    async ({ auth, remoteUrl, requireRpc }) => {
      const edgeAuth = { "X-Test-Edge-Auth": "synthetic-status-edge-auth" };
      daemonLoadedConfig = {
        gateway: {
          mode: "remote",
          tls: { enabled: true },
          auth: {
            mode: "token",
            token: { source: "exec", provider: "vault", id: "gateway/token" },
          },
          remote: {
            url: remoteUrl,
            edgeAuth,
            token: "remote-token",
            password: "remote-password",
            tlsFingerprint: "sha256:99:88:77:66",
          },
        },
      };
      daemonLoadedConfig.secrets = {
        providers: { vault: { source: "exec", command: "/bin/false" } },
      };
      const originalConfig = structuredClone(daemonLoadedConfig);
      setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", "ambient-token");
      const status = await gatherStatus({
        rpc: { url: "wss://explicit.example:19445", ...auth },
        allowExecSecretRefs: false,
        requireRpc,
      });

      const input = probeInput();
      expect(input).toMatchObject({
        url: "wss://explicit.example:19445",
        urlOverride: "wss://explicit.example:19445",
        ...auth,
      });
      expect({ token: input.token, password: input.password }).toEqual(auth);
      expect(input.tlsFingerprint).toBeUndefined();
      expect(input.requireRpc).toBe(requireRpc);
      assert(input.config);
      expect(gatewayEdgeAuthValueForTarget({ config: input.config, targetUrl: input.url })).toEqual(
        remoteUrl === input.url ? edgeAuth : undefined,
      );
      expect(input.config.gateway?.mode).toBe("local");
      expect(input.config.gateway?.remote).toEqual({
        url: remoteUrl,
        edgeAuth,
        tlsFingerprint: "sha256:99:88:77:66",
      });
      expect(input.config.gateway?.auth).toBeUndefined();
      expect(input.config.gateway?.tls).toBeUndefined();
      expect(status.rpc?.authWarning).toBeUndefined();
      expect(inspectGatewayTlsCertificate).not.toHaveBeenCalled();
      expect(resolveGatewayProbeAuthSafeWithSecretInputsCalls).not.toHaveBeenCalled();
      expect(daemonLoadedConfig).toEqual(originalConfig);
    },
  );

  it.each([
    { name: "matching", pinMatches: true },
    { name: "mismatched", pinMatches: false },
  ])("enforces a $name saved TLS pin before explicit status traffic", async ({ pinMatches }) => {
    const actualProbe = await vi.importActual<typeof import("./probe.js")>("./probe.js");
    const originalProbe = callGatewayStatusProbe.getMockImplementation();
    assert(originalProbe);
    const server = createServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
    const sockets = new Set<Socket>();
    const closedSockets: Promise<void>[] = [];
    const edgeAuthHeaders: unknown[] = [];
    const connectTokens: Array<string | undefined> = [];
    const edgeAuthValue = "synthetic-status-edge-auth";
    const explicitToken = "synthetic-explicit-status-token";
    let receivedBytes = 0;
    let upgrades = 0;
    server.on("connection", (socket) => {
      sockets.add(socket);
      closedSockets.push(
        new Promise<void>((resolve) => {
          socket.once("close", () => {
            sockets.delete(socket);
            resolve();
          });
        }),
      );
    });
    server.on("secureConnection", (socket) => {
      socket.on("data", (chunk: Buffer) => {
        receivedBytes += chunk.byteLength;
      });
    });
    server.on("upgrade", (request, socket, head) => {
      upgrades += 1;
      edgeAuthHeaders.push(request.headers["x-test-edge-auth"]);
      if (request.headers["x-test-edge-auth"] !== edgeAuthValue) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    });
    wss.on("connection", (ws) => {
      sendMinimalGatewayConnectChallenge(ws);
      ws.on("message", (raw) => {
        const frame = parseMinimalGatewayRequestFrame(raw);
        if (frame.type !== "req" || frame.method !== "connect" || !frame.id) {
          return;
        }
        connectTokens.push(frame.params?.auth?.token);
        sendMinimalGatewayResponse(
          ws,
          frame.id,
          buildMinimalGatewayHelloOkPayload({
            auth: { role: "operator", scopes: ["operator.read"] },
          }),
        );
      });
    });
    callGatewayStatusProbe.mockImplementation(actualProbe.probeGatewayStatus);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      assert(address && typeof address !== "string");
      const url = `wss://127.0.0.1:${address.port}/gateway`;
      const savedPin = pinMatches
        ? new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256
        : "00".repeat(32);
      await withStatusConfig(
        JSON.stringify({
          gateway: {
            mode: "remote",
            tls: { enabled: true },
            auth: { mode: "token", token: "unrelated-service-token" },
            remote: {
              url,
              token: "unrelated-remote-token",
              password: "unrelated-remote-password",
              tlsFingerprint: savedPin,
              edgeAuth: { "X-Test-Edge-Auth": edgeAuthValue },
            },
          },
        }),
        async () => {
          const status = await gatherStatus({
            rpc: { url, token: explicitToken, json: true, timeout: "2000" },
            requireRpc: false,
          });
          await Promise.all(closedSockets);
          const input = callGatewayStatusProbe.mock.calls[0]?.[0];
          assert(input);
          expect(input.tlsFingerprint).toBeUndefined();
          expect(input.config?.gateway?.remote).toEqual({
            url,
            edgeAuth: { "X-Test-Edge-Auth": edgeAuthValue },
            tlsFingerprint: savedPin,
          });
          expect(input.config?.gateway?.tls).toBeUndefined();
          expect(inspectGatewayTlsCertificate).not.toHaveBeenCalled();
          expect(status.rpc?.ok, status.rpc?.error).toBe(pinMatches);
          if (pinMatches) {
            expect(receivedBytes).toBeGreaterThan(0);
            expect(upgrades).toBe(1);
            expect(edgeAuthHeaders).toEqual([edgeAuthValue]);
            expect(connectTokens).toEqual([explicitToken]);
          } else {
            expect(status.rpc?.error).toMatch(/fingerprint mismatch/i);
            expect(receivedBytes).toBe(0);
            expect(upgrades).toBe(0);
            expect(edgeAuthHeaders).toEqual([]);
            expect(connectTokens).toEqual([]);
          }
        },
        true,
      );
    } finally {
      callGatewayStatusProbe.mockImplementation(originalProbe);
      for (const socket of sockets) {
        socket.destroy();
      }
      await closeMinimalGatewayServer(wss);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      resetSecretRedactionRegistryForTest();
    }
  });

  it.each([
    {
      name: "gateway --port 19003 status --port 19002",
      argv: ["gateway", "--port", "19003", "status", "--port", "19002"],
    },
  ])("targets the selected local port for $name", async ({ argv }) => {
    const program = new Command().enablePositionalOptions().exitOverride();
    program.configureOutput({ writeErr: () => {} });
    registerGatewayCli(program);
    registerDaemonCli(program);
    const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    onTestFinished(() => writeJson.mockRestore());
    await program.parseAsync([...argv, "--json"], { from: "user" });

    expect(callGatewayStatusProbe).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "ws://127.0.0.1:19002",
        localPortOverride: 19002,
        config: {
          gateway: {
            bind: "loopback",
            mode: "local",
            remote: undefined,
            auth: undefined,
            tls: undefined,
          },
        },
        configPath: "/tmp/openclaw-cli/openclaw.json",
      }),
    );
    expect(writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        gateway: expect.objectContaining({
          port: 19002,
          portSource: "cli",
          probeUrl: "ws://127.0.0.1:19002",
        }),
        rpc: expect.objectContaining({ url: "ws://127.0.0.1:19002" }),
        service: expect.objectContaining({ targetRole: "diagnostic-only" }),
      }),
    );
  });

  it("keeps an explicit local port in remote config when probing", async () => {
    cliLoadedConfig = {
      gateway: {
        mode: "remote",
        bind: "tailnet",
        tls: { enabled: true },
        auth: { token: "local-token" },
        remote: { url: "wss://gateway.example", token: "remote-token" },
      },
    };
    const status = await gatherStatus({
      rpc: { localPortOverride: 19002 },
      probe: true,
      deep: true,
    });

    expect(status.gateway).toMatchObject({
      port: 19002,
      portSource: "cli",
      probeUrl: "wss://127.0.0.1:19002",
    });
    expect(inspectPortConnections).toHaveBeenCalledWith(19002);
    expect(status.service.targetRole).toBe("diagnostic-only");
    expect(findSystemdGatewayInstallation).not.toHaveBeenCalled();
    expect(inspectGatewayRestart).not.toHaveBeenCalled();
    expect(callGatewayStatusProbe).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "wss://127.0.0.1:19002",
        token: "local-token",
        tlsFingerprint: "sha256:11:22:33:44",
      }),
    );
    expect(await probeInput().checkLocalStartup?.()).toBe(false);
  });

  it.each([
    { rpc: { port: "65536" }, message: "--port must be an integer between 1 and 65535." },
    {
      rpc: { port: "19002", url: "ws://localhost:19002" },
      message: "Use either --url or --port, not both.",
    },
  ])("rejects invalid status target $rpc before service reads", async ({ rpc, message }) => {
    await expect(gatherStatus({ rpc })).rejects.toThrow(message);
    expect(serviceReadCommand).not.toHaveBeenCalled();
    expect(callGatewayStatusProbe).not.toHaveBeenCalled();
  });

  it("includes Windows firewall diagnostics during deep LAN gateway status", async () => {
    inspectWindowsGatewayFirewall.mockResolvedValueOnce({
      applies: true,
      severity: "warning",
      code: "windows_firewall_local_rules_ignored",
      message: "Windows Firewall may ignore local Gateway allow rules for this network profile.",
      details: ["Windows reports LocalFirewallRules as N/A (GPO-store only)."],
    });

    const status = await gatherStatus({ probe: false, deep: true });

    expect(inspectWindowsGatewayFirewall).toHaveBeenCalledWith(
      expect.objectContaining({ bind: "lan", port: 19001 }),
    );
    expect(status.gateway?.windowsFirewall).toMatchObject({
      severity: "warning",
      code: "windows_firewall_local_rules_ignored",
    });
    const output = capturePrintedDaemonStatus(status, { json: false, deep: true }).errors;
    expect(output).toContain("Windows firewall: Windows Firewall may ignore");
    expect(output).toContain("GPO-store only");
  });

  it("falls back to probe version when server metadata is unavailable", async () => {
    callGatewayStatusProbe.mockResolvedValueOnce({
      ok: true,
      url: "ws://127.0.0.1:19001",
      error: null,
      version: "2026.5.7",
    });

    const status = await gatherStatus();

    expect(status.gateway?.version).toBe("2026.5.7");
    expect(status.rpc?.version).toBe("2026.5.7");
    expect(status.rpc?.server).toBeUndefined();
    const output = capturePrintedDaemonStatus(status, { json: false });
    expect(output.logs).toContain("Gateway version: 2026.5.7");
    expect(output.errors).toContain(`this OpenClaw command is version ${VERSION}`);
  });

  it.each([
    { definitionUnmanaged: true as const, reported: undefined },
    { definitionUnmanaged: undefined, reported: "Could not inspect a service drop-in." },
  ])(
    "reports the definition error $reported in text and JSON",
    async ({ definitionUnmanaged, reported }) => {
      auditGatewayServiceConfig.mockResolvedValueOnce({
        ok: true,
        issues: [],
        definitionDriftError: "Could not inspect a service drop-in.",
        ...(definitionUnmanaged ? { definitionUnmanaged } : {}),
      });

      const status = await gatherStatus();

      const text = capturePrintedDaemonStatus(status, { json: false });
      expect(status.service.configAudit?.definitionDriftError).toBe(reported);
      expect(text.errors.includes("Service definition inspection incomplete")).toBe(
        reported !== undefined,
      );
    },
  );

  registerStatusDashboardTargetTests({
    gatherStatus,
    setDaemonConfig: (config) => {
      daemonLoadedConfig = config;
    },
    resolveGatewayPort,
    resolveGatewayBindHost,
    serviceReadCommand,
    daemonEnvironment,
  });

  it("uses raw explicit URLs for probes but redacts them from status diagnostics", async () => {
    const rawUrl =
      "wss://user:password@override.example:18790/ws?token=secret&key=api-key&X-Amz-Signature=signed";
    callGatewayStatusProbe.mockResolvedValueOnce({
      ok: false,
      url: rawUrl,
      error: "connect ECONNREFUSED override.example:18790",
    });

    const status = await gatherStatus({ rpc: { url: rawUrl } });

    expect(inspectGatewayTlsCertificate).not.toHaveBeenCalled();
    const input = probeInput();
    expect(input.url).toBe(rawUrl);
    expect(input.tlsFingerprint).toBeUndefined();
    const diagnosticUrls = JSON.stringify({
      gateway: status.gateway?.probeUrl,
      rpc: status.rpc?.url,
    });
    expect(diagnosticUrls).toContain("override.example:18790/ws");
    expect(diagnosticUrls).not.toContain("user");
    expect(diagnosticUrls).not.toContain("password");
    expect(diagnosticUrls).not.toContain("secret");
    expect(diagnosticUrls).not.toContain("api-key");
    expect(diagnosticUrls).not.toContain("signed");
    expect(loadInstalledPluginIndexInstallRecords).not.toHaveBeenCalled();
    expect(status.pluginVersionDrift).toBeUndefined();
    expect(status.service.targetRole).toBe("diagnostic-only");
    expect(inspectGatewayRestart).not.toHaveBeenCalled();
  });

  it.each([["external supervisor", true, true]])(
    "uses the active %s context instead of an unrelated native service",
    async (_, isDefault, external) => {
      setTestEnvValue("OPENCLAW_GATEWAY_PORT", "18900");
      isDefaultInstallIdentity.mockReturnValue(isDefault);
      isGatewayExternallySupervised.mockReturnValue(external);
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["/bin/node", "cli", "gateway", "--port", "18789"],
        environment: {
          OPENCLAW_GATEWAY_PORT: "18789",
          OPENCLAW_CONFIG_PATH: "/tmp/legacy-openclaw/openclaw.json",
          OPENCLAW_STATE_DIR: "/tmp/legacy-openclaw",
        },
      });
      resolveGatewayPort.mockImplementation((_cfg?: unknown, env?: unknown) =>
        Number((env as NodeJS.ProcessEnv | undefined)?.OPENCLAW_GATEWAY_PORT ?? 18789),
      );
      callGatewayStatusProbe.mockResolvedValueOnce({
        ok: false,
        url: "ws://127.0.0.1:18900",
        error: "connect ECONNREFUSED 127.0.0.1:18900",
      });
      loadInstalledPluginIndexInstallRecords.mockResolvedValueOnce(officialPlugin());

      const status = await gatherStatus({
        requireRpc: true,
        deep: true,
        pluginVersionTarget: "restart",
      });

      expect(status.gateway?.probeUrl).toBe("ws://127.0.0.1:18900");
      expect(probeInput().url).toBe("ws://127.0.0.1:18900");
      const input = probeInput();
      expect(input.config).toEqual({
        ...cliLoadedConfig,
        gateway: {
          bind: "loopback",
          mode: "local",
          auth: undefined,
          remote: undefined,
          tls: undefined,
        },
      });
      expect(input.configPath).toBe("/tmp/openclaw-cli/openclaw.json");
      const authInput = callArg(resolveGatewayProbeAuthSafeWithSecretInputsCalls) as {
        cfg?: unknown;
        env?: NodeJS.ProcessEnv;
      };
      expect(authInput.cfg).toBe(cliLoadedConfig);
      expect(authInput.env?.OPENCLAW_GATEWAY_PORT).toBe("18900");
      expect(status.service.targetRole).toBe("diagnostic-only");
      expect(status.pluginVersionRestartReadiness).toBeUndefined();
      expect(inspectGatewayRestart).not.toHaveBeenCalled();
    },
  );

  registerStatusTimeoutTests({
    gatherStatus,
    serviceIsLoaded,
    serviceReadRuntime,
    serviceReadCommand,
    auditGatewayServiceConfig,
    makeTempDir: () => tempDirs.make("status-native-timeout-"),
  });

  registerServiceInspectionStatusTests({
    setDaemonConfig: (config) => {
      daemonLoadedConfig = config;
    },
    resolveGatewayBindHost,
    serviceFixture,
    setCliConfig: (config) => {
      cliLoadedConfig = config;
    },
    isGatewayExternallySupervised,
    findSystemdGatewayInstallation,
    loadInstalledPluginIndexInstallRecords,
    serviceIsLoaded,
    serviceReadCommand,
    serviceReadRuntime,
    inspectGatewayRestart,
    gatherStatus,
  });

  it("surfaces recent service restart handoffs only during deep status", async () => {
    readGatewayRestartHandoffSync.mockReturnValueOnce({
      kind: "gateway-supervisor-restart-handoff",
      version: 1,
      intentId: "intent-1",
      pid: 12_345,
      createdAt: 10_000,
      expiresAt: 70_000,
      reason: "plugin source changed",
      source: "plugin-change",
      restartKind: "full-process",
      supervisorMode: "launchd",
    });

    const status = await gatherStatus({ probe: false, deep: true });

    const handoffInput = callArg(readGatewayRestartHandoffSync) as NodeJS.ProcessEnv;
    expect(handoffInput.OPENCLAW_STATE_DIR).toBe("/tmp/openclaw-daemon");
    expect(handoffInput.OPENCLAW_CONFIG_PATH).toBe("/tmp/openclaw-daemon/openclaw.json");
    expect(status.service.restartHandoff?.reason).toBe("plugin source changed");
    expect(status.service.restartHandoff?.restartKind).toBe("full-process");
    expect(status.service.restartHandoff?.supervisorMode).toBe("launchd");
    const output = capturePrintedDaemonStatus(status, { json: false }).logs;
    expect(output).toContain("Recent restart handoff: full-process via launchd");
    expect(output).toContain("reason=plugin source changed");
  });

  it.each([1234, 9876])("checks startup maintenance against the service PID %i", async (pid) => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("status-maintenance-") };
    const file = resolveOpenClawStateSqlitePath(env);
    serviceReadCommand.mockResolvedValueOnce(serviceCommand(env));
    serviceReadRuntime.mockResolvedValue({ status: "running", pid });
    const preflight = await import("../../state/openclaw-database-preflight.js");
    const held = new StateDatabaseOfflineMaintenanceError(file, "maintenance pending", 1234, true);
    const failure = vi
      .spyOn(preflight, "getOpenClawDatabaseReadinessFailure")
      .mockReturnValue(held);
    onTestFinished(() => failure.mockRestore());
    preflightOpenClawDatabaseSchemas.mockResolvedValueOnce({
      incompatible: [],
      indeterminate: [{ kind: "state", path: file, reason: held.message }],
    });
    if (pid === 1234) {
      await expect(gatherStatus({ deep: true, requireRpc: true })).resolves.toBeDefined();
      expect(preflightOpenClawDatabaseSchemas).toHaveBeenCalledTimes(2);
    } else {
      const { program, writeJson } = createStatusCommand();
      await expect(
        program.parseAsync(["gateway", "status", "--deep", "--require-rpc", "--json"], {
          from: "user",
        }),
      ).rejects.toThrow("status-exit");
      expect(writeJson.mock.calls[0]?.[0]).toMatchObject({
        ok: false,
        error: {
          code: "STATE_DATABASE_OFFLINE_MAINTENANCE",
          message: expect.stringContaining(held.message),
        },
      });
      expect(preflightOpenClawDatabaseSchemas).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses a newer schema committed only in the live WAL without copying shared state", async () => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("status-live-wal-") };
    const file = resolveOpenClawStateSqlitePath(env);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const { DatabaseSync } = requireNodeSqlite();
    const writer = new DatabaseSync(file);
    const snapshot = vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation");
    try {
      const foundVersion = OPENCLAW_STATE_SCHEMA_VERSION + 2;
      writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE schema_meta (meta_key TEXT PRIMARY KEY, app_version TEXT);
        INSERT INTO schema_meta VALUES ('primary', '9999.1.1');
        PRAGMA user_version = ${foundVersion};
      `);
      const main = await fs.stat(file);
      expect((await fs.stat(`${file}-wal`)).size).toBeGreaterThan(0);
      await useRealSchemaPreflight(env);
      await expect(gatherStatus({ deep: true, probe: false })).rejects.toMatchObject({
        incompatibleDatabases: [expect.objectContaining({ kind: "state", foundVersion })],
      });
      expect(snapshot).not.toHaveBeenCalled();
      expect(await fs.stat(file)).toMatchObject({ size: main.size, mtimeMs: main.mtimeMs });
    } finally {
      snapshot.mockRestore();
      writer.close();
    }
  });

  it("prints the newer database refusal before loading deep status config", async () => {
    const stateDir = tempDirs.make("openclaw-status-newer-schema-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const databasePath = resolveOpenClawStateSqlitePath(env);
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    try {
      database.exec(`
          PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION + 2};
          CREATE TABLE schema_meta (meta_key TEXT PRIMARY KEY, app_version TEXT);
          INSERT INTO schema_meta VALUES ('primary', '9999.1.1');
        `);
    } finally {
      database.close();
    }
    const before = await fs.readFile(databasePath);
    await useRealSchemaPreflight(env);
    const snapshot = vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation");
    onTestFinished(() => snapshot.mockRestore());
    const { program, exit } = createStatusCommand();
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    onTestFinished(() => {
      log.mockRestore();
      error.mockRestore();
    });
    await expect(
      program
        .parseAsync(["gateway", "status", "--deep", "--no-probe"], { from: "user" })
        .then(() => undefined),
    ).rejects.toThrow("status-exit");
    const output = error.mock.calls.flat().join("\n");
    expect(snapshot).not.toHaveBeenCalled();
    expect(output).toContain("Gateway refused startup");
    expect(output).toContain(`schema ${OPENCLAW_STATE_SCHEMA_VERSION + 2}`);
    expect(output).toContain(`this build supports ${OPENCLAW_STATE_SCHEMA_VERSION}`);
    expect(output).toContain("was written by OpenClaw 9999.1.1");
    expect(output).toContain(`Refused by OpenClaw ${VERSION}`);
    expect(output).toContain("pre-upgrade backup");
    expect(exit).toHaveBeenCalledWith(1);
    expect(createConfigIOCalls).not.toHaveBeenCalled();
    expect(readGatewayLastShutdownAsync).not.toHaveBeenCalled();
    expect(await fs.readFile(databasePath)).toEqual(before);
  });

  it("reports corrupt state recovery instead of a config read failure", async () => {
    const stateDir = tempDirs.make("openclaw-status-unreadable-state-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const databasePath = resolveOpenClawStateSqlitePath(env);
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    await fs.writeFile(databasePath, "not a sqlite database ".repeat(256));
    const before = await fs.readFile(databasePath);
    await useRealSchemaPreflight(env);
    const { program, writeJson, exit } = createStatusCommand();
    await expect(
      program
        .parseAsync(["gateway", "status", "--deep", "--no-probe", "--json"], { from: "user" })
        .then(() => undefined),
    ).rejects.toThrow("status-exit");
    const output = JSON.stringify(writeJson.mock.calls);
    expect(output).toContain(`shared state database is unreadable at ${databasePath}`);
    expect(output).toContain("restore this file from a verified backup");
    expect(output).not.toContain("STATE_DATABASE_OFFLINE_MAINTENANCE");
    expect(output).not.toContain("CONFIG_READ_FAILED");
    expect(exit).toHaveBeenCalledWith(1);
    expect(createConfigIOCalls).not.toHaveBeenCalled();
    expect(await fs.readFile(databasePath)).toEqual(before);
  });

  it("keeps readable shutdown history when a registered agent database has a newer schema", async () => {
    const stateDir = tempDirs.make("openclaw-status-readable-schema-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const databasePath = resolveOpenClawStateSqlitePath(env);
    const agentPath = path.join(stateDir, "agent.sqlite");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    try {
      database.exec(`BEGIN; ${OPENCLAW_STATE_SCHEMA_SQL}
        PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};
        INSERT INTO gateway_boot_lifecycle VALUES
          ('prior-boot', 1, 1000, 2000, 'clean_stop', NULL, 'stop (SIGTERM)');
      `);
      database
        .prepare("INSERT INTO agent_databases VALUES ('optional', ?, ?, 1, NULL)")
        .run(agentPath, OPENCLAW_AGENT_SCHEMA_VERSION + 1);
      database.exec("COMMIT");
    } finally {
      database.close();
    }
    const agent = new DatabaseSync(agentPath);
    try {
      agent.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION + 1}`);
    } finally {
      agent.close();
    }
    await useRealSchemaPreflight(env);
    readGatewayLastShutdownAsync.mockImplementation(originalReadGatewayLastShutdown);

    const status = await gatherStatus({ deep: true, probe: false });

    expect(status.gateway?.lastShutdown).toEqual({
      reason: "stop (SIGTERM)",
      completedAtMs: 2000,
    });
    expect(capturePrintedDaemonStatus(status, { json: false }).logs).toContain(
      "Last shutdown: stop (SIGTERM) at 1970-01-01T00:00:02.000Z",
    );
  });

  it("reports dueling systemd diagnosis for its native target", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    findSystemdGatewayInstallation.mockResolvedValue({
      kind: "dueling",
      user: {
        scope: "user",
        unitName: "openclaw-gateway.service",
        unitPath: "/home/test/.config/systemd/user/openclaw-gateway.service",
      },
      system: {
        scope: "system",
        unitName: "openclaw-gateway.service",
        unitPath: "/etc/systemd/system/openclaw-gateway.service",
      },
    });
    try {
      const status = await gatherStatus({ probe: false, deep: true });
      const printed = capturePrintedDaemonStatus(status, { json: false, deep: true });
      const output = `${printed.logs}\n${printed.errors}`;
      expect(output.match(/they will SIGTERM each other/g)).toHaveLength(1);
      expect(output).toContain(status.gateway?.duelingScopesWarning);
      expect(output).toContain("Run `openclaw doctor` interactively");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  registerStatusLaunchdScanTests({
    gatherStatus: (deep) => gatherStatus({ probe: false, deep }),
    setServiceCommand: () =>
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: ["/bin/node", "cli", "gateway", "--port", "19001"],
        environment: {
          ...daemonEnvironment,
          OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.manual-update.gateway",
        },
      }),
    setStaleScan: (scanFails, jobs) =>
      findStaleOpenClawUpdateLaunchdJobs.mockImplementationOnce(() =>
        scanFails
          ? Promise.reject(new Error("launchctl list failed (exit 1): Operation not permitted"))
          : Promise.resolve(structuredClone(jobs)),
      ),
    staleScanEnv: () => findStaleOpenClawUpdateLaunchdJobs.mock.calls[0]?.[0],
  });

  it("surfaces foreign launchd jobs and restart correlation without --deep", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
    try {
      const job: ForeignLaunchdJob = {
        label: "ai.openclaw.test.w15.restart",
        program: "/tmp/openclaw-test/restart.sh",
        keepAlive: true,
        gatewayActions: ["restart"],
        safeToRemove: true,
      };
      findForeignLaunchdJobs.mockResolvedValue([job]);

      const status = await gatherStatus({ probe: false });

      const output = capturePrintedDaemonStatus(status, { json: false }).errors;
      expect(output).toContain("Foreign launchd jobs detected");
      expect(output).toContain(job.label);
      expect(output).toContain(job.program);
      expect(output).toContain("keepalive=true");
      expect(output).toContain("Gateway lifecycle=restart");
      expect(output).toContain("3 external forced Gateway restart(s)");
      expect(output).toContain("openclaw doctor --fix");
      expect(status.service.foreignLaunchdJobs).toEqual([job]);
      expect(status.service.forcedRestartSummary).toEqual({ count: 3, windowMs: 600_000 });
      expect(findForeignLaunchdJobs.mock.calls[0]?.[0]?.OPENCLAW_STATE_DIR).toBe(
        "/tmp/openclaw-daemon",
      );
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("surfaces established gateway connections during deep status", async () => {
    const client = {
      pid: 4242,
      ppid: 1,
      command: "node",
      commandLine: "node /tmp/newer-openclaw/dist/index.js logs --token fixture-value --follow",
      address: "TCP 127.0.0.1:50123->127.0.0.1:19001 (ESTABLISHED)",
      direction: "client" as const,
    };
    inspectPortConnections.mockResolvedValueOnce({
      port: 19001,
      connections: [structuredClone(client)],
    });

    const status = await gatherStatus({ probe: false, deep: true });

    expect(inspectPortConnections).toHaveBeenCalledWith(19001);
    expect(status.connections?.established).toEqual([client]);
    const output = capturePrintedDaemonStatus(status, { json: false }).logs;
    expect(output).toContain("Established clients: 1");
    expect(output).toContain("pid=4242");
    expect(output).toContain("newer-openclaw/dist/index.js logs --token ***");
    expect(output).not.toContain("fixture-value");
    expect(output).toContain("client");
    expect(output).toContain("protocol mismatch after rollback");
  });

  registerStatusConfigReadTests({
    gatherStatus,
    withStatusConfig,
    createConfigIOCalls,
    readConfigFileSnapshotCalls,
    loadConfigCalls,
    probeInput,
    setInvalidConfig: (config) => {
      cliLoadedConfig = config;
      configIssues = [{ path: "agents.defaults", message: 'Unrecognized key: "retiredSetting"' }];
    },
  });

  it("reads installed service config without borrowing the caller's state selectors", async () => {
    await withStatusConfig("{}", async (callerConfigPath) => {
      const status = await gatherStatus({ probe: false, deep: true });
      expect(status.config?.cli.path).toBe(callerConfigPath);
      expect(status.config?.daemon?.path).toBe("/tmp/openclaw-cli/openclaw.json");
      expect(status.config?.mismatch).toBe(true);
    });
  });

  it("uses full plugin-aware config validation for deep status", async () => {
    await withStatusConfig(
      JSON.stringify({
        gateway: {
          bind: "loopback",
        },
      }),
      async (configPath) => {
        cliLoadedConfig = {
          gateway: {
            bind: "loopback",
          },
        };
        cliConfigWarnings = [
          {
            path: "plugins.entries.test-bad-plugin",
            message:
              "plugin test-bad-plugin: channel plugin manifest declares test-bad-plugin without channelConfigs metadata",
          },
        ];

        const status = await gatherStatus({ probe: false, deep: true });

        expect(createConfigIOCalls).toHaveBeenCalledWith(configPath, "full", false);
        expect(readConfigFileSnapshotCalls).toHaveBeenCalledWith(configPath);
        expect(status.config?.cli.warnings).toEqual(cliConfigWarnings);
        const output = capturePrintedDaemonStatus(status, { json: false }).errors;
        expect(output).toContain("Config warnings:");
        expect(output).toContain("without channelConfigs metadata");
        expect(status.config?.daemon?.warnings).toEqual(cliConfigWarnings);
      },
      true,
    );
  });

  it("keeps the redacted optional proxy password warning after a successful probe", async () => {
    daemonLoadedConfig = { gateway: { auth: { mode: "trusted-proxy" } } };
    setTestEnvValue("OPENCLAW_GATEWAY_PASSWORD", REDACTED_SENTINEL);

    const status = await gatherStatus({ deep: true });

    expect(status.rpc?.ok).toBe(true);
    expect(status.rpc?.authWarning).toContain("local password fallback");
    expect(probeInput().password).toBeUndefined();
    expect(capturePrintedDaemonStatus(status, { json: false, deep: true }).errors).toContain(
      "redaction sentinel",
    );
  });

  it("skips exec SecretRef probe auth when exec refs are disabled", async () => {
    daemonLoadedConfig = {
      gateway: {
        bind: "lan",
        tls: { enabled: true },
        auth: {
          mode: "token",
          token: {
            source: "exec",
            provider: "vault",
            id: "gateway/credential",
          },
        },
      },
      secrets: {
        providers: {
          vault: { source: "exec", command: "/bin/false" },
        },
      },
    };

    const status = await gatherStatus({ allowExecSecretRefs: false });

    expect(resolveGatewayProbeAuthSafeWithSecretInputsCalls).not.toHaveBeenCalled();
    const input = probeInput();
    expect(input.token).toBeUndefined();
    expect(input.password).toBeUndefined();
    expect(input.allowRpcConfigCredentials).toBe(false);
    expect(status.rpc?.authWarning).toContain(
      "gateway credentials use an exec SecretRef and exec SecretRefs are disabled",
    );
  });

  it.each([undefined, "750", "10000"])(
    "keeps the stale listener inspection within the requested timeout (%s)",
    async (timeout) => {
      serviceReadRuntime.mockResolvedValueOnce({ status: "running", pid: 8000 });
      callGatewayStatusProbe.mockResolvedValueOnce({
        ok: false,
        url: "ws://127.0.0.1:19001",
        error: "timeout",
      });
      inspectGatewayRestart.mockResolvedValueOnce({
        runtime: { status: "running", pid: 8000 },
        portUsage: {
          port: 19001,
          status: "busy",
          listeners: [{ pid: 9000, ppid: 8999, commandLine: "openclaw-gateway" }],
          hints: [],
        },
        healthy: false,
        staleGatewayPids: [9000],
      });

      const status = await gatherStatus({ rpc: { timeout } });

      const inspection = callArg(inspectGatewayRestart);
      expect(inspection).toMatchObject({ port: 19001 });
      if (timeout === undefined) {
        expect(inspection).not.toHaveProperty("deadline");
        expect(inspection).not.toHaveProperty("probeTimeoutMs");
      } else {
        expect(inspection).toMatchObject({
          deadline: expect.objectContaining({
            read: expect.any(Function),
            signal: expect.any(AbortSignal),
          }),
          probeTimeoutMs: 3000,
        });
      }
      expect(status.health).toEqual({
        healthy: false,
        staleGatewayPids: [9000],
      });
      const output = capturePrintedDaemonStatus(status, { json: false });
      expect(output.errors).toContain("Gateway runtime PID does not own the listening port");
      expect(output.errors).toContain("openclaw gateway restart");
      expect(output.logs).toContain("Readiness is not confirmed");
      expect(output.logs).not.toContain("Warm-up:");
      expect(output.logs).not.toContain("Gateway process is running and owns the gateway port");
    },
  );

  it.each(["running", "stopped"] as const)(
    "includes the last gateway error for a %s service",
    async (runtimeStatus) => {
      const running = runtimeStatus === "running";
      const lastError = running
        ? "parse/handle error: Error: ENOSPC: no space left on device, write"
        : "Gateway ownership could not be verified. Stop the recorded Gateway before retrying.";
      serviceReadRuntime.mockResolvedValueOnce({ status: runtimeStatus });
      const portUsage: PortUsageTestSummary = {
        ...freePort(19001),
        status: running ? "busy" : "free",
        listeners: running ? [{ pid: 8000, ppid: 1, commandLine: "openclaw gateway" }] : [],
      };
      inspectPortUsages.mockResolvedValueOnce(new Map([[portUsage.port, portUsage]]));
      callGatewayStatusProbe.mockResolvedValueOnce({
        ok: false,
        url: "wss://127.0.0.1:19001",
        error: "gateway closed (1000): ",
      });
      readLastGatewayErrorLine.mockResolvedValueOnce(lastError);

      const status = await gatherStatus();

      expect(readLastGatewayErrorLine).toHaveBeenCalledWith(
        expect.objectContaining(daemonEnvironment),
      );
      expect(status.port?.status).toBe(running ? "busy" : "free");
      expect(status.rpc?.ok).toBe(false);
      expect(status.lastError).toBe(lastError);
      const output = capturePrintedDaemonStatus(status, { json: false }).errors;
      expect(output).toContain("Connectivity check: failed");
      expect(output).toContain("gateway closed (1000):");
      expect(output).toContain(
        `Recent Gateway log error (may be from an earlier run): ${lastError}`,
      );
    },
  );

  registerStatusInstallRecordReadTests({
    captureLogs: (status) => capturePrintedDaemonStatus(status, { json: false }).logs,
    gatherStatus,
    setGatewayProbe: (probe) => callGatewayStatusProbe.mockResolvedValueOnce(probe as never),
    setInstallRecordReader: (reader) =>
      loadInstalledPluginIndexInstallRecords.mockImplementationOnce(reader),
    withStateConfig: (run) => withStatusConfig("{}", run, true),
  });

  it.each([
    { name: "running an older version", runtime: "running", probeVersion: "2026.5.4" },
    { name: "stopped", runtime: "stopped", probeVersion: undefined },
  ])(
    "compares Doctor plugin readiness with the installed service when the Gateway is $name",
    async ({ runtime, probeVersion }) => {
      const packageRoot = await fs.realpath(tempDirs.make("openclaw-restart-readiness-"));
      await fs.mkdir(path.join(packageRoot, "dist"));
      await fs.writeFile(
        path.join(packageRoot, "package.json"),
        JSON.stringify({ name: "openclaw", version: "2026.6.1" }),
      );
      const entrypoint = path.join(packageRoot, "dist", "index.js");
      await fs.writeFile(entrypoint, "gateway");
      serviceReadCommand.mockResolvedValueOnce({
        programArguments: [process.execPath, entrypoint, "gateway", "run"],
        environment: daemonEnvironment,
      });
      serviceReadRuntime.mockResolvedValueOnce({ status: runtime });
      callGatewayStatusProbe.mockResolvedValueOnce(
        probeVersion
          ? {
              ok: true,
              server: { version: probeVersion, connId: "c1" },
            }
          : { ok: false, error: "connect failed" },
      );
      loadInstalledPluginIndexInstallRecords.mockResolvedValueOnce(officialPlugin());

      const status = await gatherStatus({
        pluginVersionTarget: "restart",
        probeForPluginVersionOnly: true,
      });

      expect(status.pluginVersionDrift).toBeUndefined();
      const drift = status.service.installationDrift;
      expect(drift).toContain(`CLI ${VERSION} at `);
      expect(drift).toContain(`Gateway service's 2026.6.1 at ${packageRoot}`);
      expect(capturePrintedDaemonStatus(status, { json: false }).errors).toContain(
        "openclaw update",
      );
      expect(status.pluginVersionRestartReadiness).toEqual({
        status: "resolved",
        report: {
          gatewayVersion: "2026.6.1",
          drifts: [expect.objectContaining({ pluginId: "whatsapp" })],
        },
        ...(probeVersion ? { runningGatewayVersion: probeVersion } : {}),
      });
    },
  );

  it.each([
    { purpose: "Doctor report", target: "restart", pluginOnly: true, probes: 0 },
    { purpose: "ordinary status", target: "restart", pluginOnly: false, probes: 1 },
    { purpose: "existing default", target: "restart", pluginOnly: undefined, probes: 1 },
    { purpose: "running version", target: "running", pluginOnly: true, probes: 1 },
  ] as const)(
    "respects probe purpose for an absent service: $purpose",
    async ({ target, pluginOnly, probes }) => {
      serviceIsLoaded.mockResolvedValue(false);
      serviceReadCommand.mockResolvedValue(null);
      serviceReadRuntime.mockResolvedValue({ status: "stopped" });

      const status = await gatherStatus({
        pluginVersionTarget: target,
        probeForPluginVersionOnly: pluginOnly,
      });

      expect(callGatewayStatusProbe).toHaveBeenCalledTimes(probes);
      expect(status.pluginVersionRestartReadiness).toBeUndefined();
    },
  );

  it("reports unresolved restart readiness when the service package cannot be identified", async () => {
    loadInstalledPluginIndexInstallRecords.mockResolvedValueOnce(officialPlugin());
    const status = await gatherStatus({ pluginVersionTarget: "restart" });

    expect(status.pluginVersionRestartReadiness).toEqual({
      status: "unresolved",
      reason: expect.stringContaining("package version is unavailable"),
      runningGatewayVersion: "2026.5.6",
    });
  });

  it("reports unresolved restart readiness when a loaded service has no command", async () => {
    serviceReadCommand.mockResolvedValueOnce(null);
    loadInstalledPluginIndexInstallRecords.mockResolvedValueOnce(officialPlugin());

    const status = await gatherStatus({
      pluginVersionTarget: "restart",
      probeForPluginVersionOnly: true,
    });

    expect(status.pluginVersionRestartReadiness).toEqual({
      status: "unresolved",
      reason: expect.stringContaining("service command is unavailable"),
      runningGatewayVersion: "2026.5.6",
    });
  });
});
