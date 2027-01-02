import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import { captureEnv } from "../../test-utils/env.js";
import { ExpectedCliError } from "../expected-cli-error.js";
import { expectNoCalls, expectPartialCall } from "./lifecycle-assertions.test-support.js";
import {
  createHealthyRestartSnapshot,
  createDeferredSafeRestartResult,
  createGatewayLockIdentity,
  createGatewayProcessExpectations,
  expectRestartError,
  type RestartHealthSnapshot,
  requireMockCallArg,
  runRestartPostCheck,
  type RestartParams,
} from "./lifecycle.test-helpers.js";

const service = {
  readCommand: vi.fn(),
  readRuntime: vi.fn(),
  restart: vi.fn(),
  stop: vi.fn(),
};

const runServiceStart = vi.fn(),
  runServiceRestart = vi.fn(),
  runServiceStop = vi.fn(),
  runServiceUninstall = vi.fn();
const waitForGatewayHealthyListener = vi.fn(),
  waitForGatewayHealthyRestart = vi.fn();
const terminateStaleGatewayPids = vi.fn();
const renderGatewayPortHealthDiagnostics = vi.fn(() => ["diag: unhealthy port"]);
const renderRestartDiagnostics = vi.fn(() => ["diag: unhealthy runtime"]);
const resolveGatewayPort = vi.hoisted(() => vi.fn((_cfg?: unknown, _env?: unknown) => 18789));
const findVerifiedGatewayListenerPidsOnPortSync = vi.fn<
  typeof import("../../infra/gateway-processes.js").findVerifiedGatewayListenerPidsOnPortSync
>(() => []);
const signalVerifiedGatewayPidSync =
  vi.fn<typeof import("../../infra/gateway-processes.js").signalVerifiedGatewayPidSync>();
const stopVerifiedGatewayPid =
  vi.fn<typeof import("../../infra/gateway-processes.js").stopVerifiedGatewayPid>();
const processHoldsLoopbackPort =
  vi.fn<typeof import("./restart-port-ownership.js").processHoldsLoopbackPort>();
const gatewayProcessChecks = createGatewayProcessExpectations(
  findVerifiedGatewayListenerPidsOnPortSync,
  signalVerifiedGatewayPidSync,
);
const writeGatewayRestartIntentSync = vi.fn();
const clearGatewayRestartIntentSync = vi.fn();
const resolveGatewayServiceProbeHosts = vi.fn(
  async (_params: { env?: Record<string, string | undefined>; command?: unknown }) =>
    ["127.0.0.1"] as readonly string[],
);
const probePortUsage = vi.fn(
  async (_port: number, _hosts?: readonly string[]) => "free" as "free" | "busy" | "unknown",
);
const formatGatewayPidList = vi.fn<(pids: number[]) => string>((pids) => pids.join(", "));
const probeGateway =
  vi.fn<
    (opts: {
      url: string;
      auth?: { token?: string; password?: string };
      timeoutMs: number;
    }) => Promise<{ ok: boolean; configSnapshot: unknown }>
  >();
const callGatewayCli = vi.fn();
const loadConfig = vi.hoisted(() => vi.fn(() => ({})));
const createConfigIO = vi.hoisted(() =>
  vi.fn((_opts?: { env?: Record<string, string | undefined>; observe?: boolean }) => ({
    readBestEffortConfig: async () => loadConfig(),
  })),
);
const readActiveGatewayLockPort = vi.hoisted(() => vi.fn<() => Promise<number | undefined>>());
const readGatewayOwnerLease = vi.hoisted(() =>
  vi.fn<typeof import("../../infra/gateway-owner-lease.js").readGatewayOwnerLease>(),
);
type LockIdentity = { pid: number; ownerId?: string; createdAt: string; port: number };
const readActiveGatewayLockIdentity = vi.hoisted(() =>
  vi.fn<() => Promise<LockIdentity | undefined>>(),
);
const recoverInstalledLaunchAgent = vi.hoisted(() => vi.fn());
const repairLoadedGatewayServiceForStart = vi.hoisted(() => vi.fn());
type SystemdScope = { scope: "user" | "system"; unitName: string; unitPath: string };
const findInstalledSystemdGatewayScope = vi.hoisted(() =>
  vi.fn<() => Promise<SystemdScope | null>>(async () => null),
);
const restartSystemdService = vi.hoisted(() =>
  vi.fn<() => Promise<{ outcome: "completed" }>>(async () => ({ outcome: "completed" })),
);
const stopSystemdService = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => {}));
const isTerminalInteractive = vi.fn(() => true);
const appendGatewayLifecycleAuditLog = vi.hoisted(() => vi.fn());

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: () => loadConfig(),
  loadConfig: () => loadConfig(),
  readBestEffortConfig: async () => loadConfig(),
  resolveGatewayPort: (cfg?: unknown, env?: unknown) => resolveGatewayPort(cfg, env),
}));

vi.mock("../../config/io.js", () => ({ createConfigIO }));

// mock-isolation: The fixture owns process identities and signals without native process discovery.
vi.mock("../../infra/gateway-processes.js", () => ({
  findVerifiedGatewayListenerPidsOnPortSync,
  findVerifiedGatewayListenerPidsOnPort: async (
    ...args: Parameters<typeof findVerifiedGatewayListenerPidsOnPortSync>
  ) => findVerifiedGatewayListenerPidsOnPortSync(...args),
  signalVerifiedGatewayPidSync,
  stopVerifiedGatewayPid,
  formatGatewayPidList: (pids: number[]) => formatGatewayPidList(pids),
}));

// mock-isolation: The fixture owns process identities; restart-health-external.test.ts covers /proc.
vi.mock("./restart-port-ownership.js", async (original) => ({
  ...(await original<typeof import("./restart-port-ownership.js")>()),
  processHoldsLoopbackPort,
}));
vi.mock("../../infra/gateway-lock.js", async (original) => ({
  ...(await original<typeof import("../../infra/gateway-lock.js")>()),
  readActiveGatewayLockPort: () => readActiveGatewayLockPort(),
  readActiveGatewayLockIdentity: () => readActiveGatewayLockIdentity(),
}));

vi.mock("../../infra/gateway-owner-lease.js", () => ({ readGatewayOwnerLease }));

vi.mock("../../infra/restart-intent.js", () => ({
  prepareGatewayRestartIntentLegacyProcess: async () => undefined,
  writeGatewayRestartIntentSync: (params: unknown) => writeGatewayRestartIntentSync(params),
  writeGatewayServiceRestartIntentSync: (params: unknown) => writeGatewayRestartIntentSync(params),
  clearGatewayRestartIntentSync: () => clearGatewayRestartIntentSync(),
}));

vi.mock("../../gateway/probe.js", () => ({ probeGateway }));

vi.mock("../../gateway/call.js", () => ({
  callGatewayCli: (opts: unknown) => callGatewayCli(opts),
}));

vi.mock("../../daemon/service.js", () => ({
  resolveGatewayService: () => service,
}));

vi.mock("../../daemon/systemd.js", () => ({
  findInstalledSystemdGatewayScope: () => findInstalledSystemdGatewayScope(),
  refreshLegacySystemdServiceMetadata: vi.fn(async () => false),
  restartSystemdService: () => restartSystemdService(),
  stopSystemdService: () => stopSystemdService(),
}));
vi.mock("./launchd-recovery.js", () => ({
  recoverInstalledLaunchAgent: (args: { result: "started" | "restarted" }) =>
    recoverInstalledLaunchAgent(args),
}));

vi.mock("./start-repair.js", () => ({
  repairLoadedGatewayServiceForStart: (args: unknown) => repairLoadedGatewayServiceForStart(args),
}));

vi.mock(import("../terminal-interactivity.js"), async (original) => ({
  ...(await original()),
  isTerminalInteractive,
}));

vi.mock(import("../../daemon/restart-logs.js"), async (original) => ({
  ...(await original()),
  appendGatewayLifecycleAuditLog,
}));

vi.mock("../../daemon/gateway-service-probe-hosts.js", () => ({ resolveGatewayServiceProbeHosts }));

vi.mock("../../infra/ports-probe.js", () => ({ probePortUsage }));

vi.mock("./restart-health.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./restart-health.js")>()),
  DEFAULT_RESTART_HEALTH_ATTEMPTS: 120,
  DEFAULT_RESTART_HEALTH_DELAY_MS: 500,
  waitForGatewayHealthyListener,
  waitForGatewayHealthyRestart,
  renderGatewayPortHealthDiagnostics,
  terminateStaleGatewayPids,
  renderRestartDiagnostics,
}));

vi.mock("./lifecycle-core.js", () => ({
  runServiceRestart,
  runServiceStart,
  runServiceStop,
  runServiceUninstall,
}));

const { runDaemonStart, runDaemonRestart, runDaemonStop, runDaemonUninstall } =
  await import("./lifecycle.js");

function expectRestartRpc(params: Record<string, unknown>, port?: number, safeTarget = false) {
  expect(callGatewayCli).toHaveBeenCalledWith({
    method: "gateway.restart.request",
    params,
    timeoutMs: 10_000,
    ...(port === undefined ? {} : { localPortOverride: port, ignoreEnvUrlOverride: true }),
    ...(safeTarget ? { requiredCapabilities: ["gateway-restart-target-safe-v1"] } : {}),
  });
}
function expectListenerHealth(
  attempts: number,
  lock = createGatewayLockIdentity(),
  env?: NodeJS.ProcessEnv,
) {
  expect(waitForGatewayHealthyListener).toHaveBeenCalledWith({
    port: lock.port,
    attempts,
    delayMs: 500,
    previousLockIdentity: lock,
    waitIndefinitelyForPreviousOwner: false,
    requireVerifiedListener: false,
    ...(env ? { env } : {}),
  });
}
const restartTarget = { pid: 4200, ownerId: "gateway-owner-old", port: 18_789 };
function gatewayCommand(port: number, environment: Record<string, string> = {}) {
  return { programArguments: ["openclaw", "gateway", "--port", String(port)], environment };
}

describe("runDaemonRestart health checks", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;

  function mockUnmanagedRestart({
    runPostRestartCheck = false,
  }: {
    runPostRestartCheck?: boolean;
  } = {}) {
    runServiceRestart.mockImplementation(
      async (params: RestartParams & { onNotLoaded?: () => Promise<unknown> }) => {
        const activationAccepted = Boolean(await params.onNotLoaded?.());
        if (runPostRestartCheck) {
          await runRestartPostCheck(params, activationAccepted);
        }
        return true;
      },
    );
  }

  beforeEach(() => {
    envSnapshot = captureEnv([
      "OPENCLAW_SUPERVISOR_MODE",
      "OPENCLAW_CONTAINER_HINT",
      "OPENCLAW_PROFILE",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_SYSTEMD_UNIT",
    ]);
    delete process.env.OPENCLAW_CONTAINER_HINT;
    delete process.env.OPENCLAW_SUPERVISOR_MODE;
    vi.resetAllMocks();
    stopVerifiedGatewayPid.mockImplementation(async (pid, context) => {
      signalVerifiedGatewayPidSync(pid, "SIGTERM", context);
      return pid;
    });
    readActiveGatewayLockPort.mockResolvedValue(undefined);
    service.readRuntime.mockResolvedValue({ status: "stopped" });
    service.restart.mockResolvedValue({ outcome: "completed" });
    writeGatewayRestartIntentSync.mockReturnValue(true);
    recoverInstalledLaunchAgent.mockResolvedValue(null);
    mockSystemAccountHome();

    service.readCommand.mockResolvedValue(gatewayCommand(18789));
    readActiveGatewayLockIdentity.mockResolvedValue(createGatewayLockIdentity());

    runServiceStop.mockImplementation(
      async (params: {
        onNotLoaded?: (ctx: { stdout: NodeJS.WritableStream }) => Promise<unknown>;
      }) => params.onNotLoaded?.({ stdout: process.stdout }),
    );
    runServiceRestart.mockImplementation(async (params: RestartParams) => {
      await runRestartPostCheck(params, true);
      return true;
    });
    waitForGatewayHealthyListener.mockResolvedValue({
      healthy: true,
      portUsage: { port: 18789, status: "busy", listeners: [], hints: [] },
    });
    waitForGatewayHealthyRestart.mockResolvedValue(createHealthyRestartSnapshot());
    probeGateway.mockResolvedValue({
      ok: true,
      configSnapshot: { commands: { restart: true } },
    });
    callGatewayCli.mockResolvedValue(createDeferredSafeRestartResult());
  });

  afterEach(() => {
    envSnapshot.restore();
    vi.restoreAllMocks();
  });

  it("refuses an explicit legacy profile name before uninstalling a Gateway", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    process.env.OPENCLAW_PROFILE = "work";
    process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-work.service";
    await expect(runDaemonUninstall({ json: true })).rejects.toMatchObject({
      humanOutput: expect.stringContaining("cannot override OPENCLAW_SYSTEMD_UNIT"),
    });
    expect(runServiceUninstall).not.toHaveBeenCalled();
  });

  it("re-bootstraps an installed LaunchAgent when start finds it not loaded", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    recoverInstalledLaunchAgent.mockResolvedValue({
      result: "started",
      loaded: true,
      message: "Gateway LaunchAgent was installed but not loaded; re-bootstrapped launchd service.",
    });
    runServiceStart.mockImplementation(async (params: { onNotLoaded?: () => Promise<unknown> }) => {
      await params.onNotLoaded?.();
    });

    await runDaemonStart({ json: true });

    expect(recoverInstalledLaunchAgent).toHaveBeenCalledWith({ result: "started" });
    expect(requireMockCallArg(runServiceStart, "runServiceStart").expectedPort).toBeUndefined();
  });

  it("guards loaded service restart at the native mutation boundary", async () => {
    await runDaemonRestart({ json: true });

    const restartParams = requireMockCallArg(runServiceRestart, "runServiceRestart");
    process.env.OPENCLAW_STATE_DIR = "/tmp/openclaw-non-default-service-state";
    expect(() => (restartParams.beforeServiceMutation as () => void)()).toThrow(
      expect.objectContaining({
        humanOutput: expect.stringMatching(/^Gateway restart blocked: service management skipped/),
      }),
    );
  });

  it("uses published repaired command and config without reopening their stores", async () => {
    loadConfig.mockReturnValue({ gateway: { auth: { token: "caller-before" } } });
    createConfigIO.mockImplementation(({ env }: { env?: NodeJS.ProcessEnv } = {}) => ({
      readBestEffortConfig: async () => ({ gateway: { auth: { token: env?.OPENCLAW_STATE_DIR } } }),
    }));
    process.env.OPENCLAW_STATE_DIR = "/tmp/openclaw-caller-state";
    process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-gateway-maintenance.service";
    service.readCommand.mockResolvedValue(
      gatewayCommand(18789, { OPENCLAW_STATE_DIR: "/tmp/openclaw-stale-state" }),
    );
    repairLoadedGatewayServiceForStart.mockImplementation(async () => {
      service.readCommand.mockRejectedValue(new Error("Command custody was handed off."));
      loadConfig.mockImplementation(() => {
        throw new Error("Caller config custody was handed off.");
      });
      createConfigIO.mockImplementation(() => {
        throw new Error("Runtime config custody was handed off.");
      });
      return {
        result: "restarted",
        message: "Gateway service definition repaired and restarted.",
        loaded: true,
        lifecycle: {
          command: gatewayCommand(19001, {
            OPENCLAW_STATE_DIR: "/tmp/openclaw-repaired-state",
            OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service",
          }),
          env: {
            OPENCLAW_STATE_DIR: "/tmp/openclaw-repaired-state",
            OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-maintenance.service",
          },
          config: { gateway: { auth: { token: "/tmp/openclaw-repaired-state" } } },
        },
      };
    });
    waitForGatewayHealthyRestart.mockImplementation(async ({ service: observer }) => {
      expect((await observer.readCommand(process.env))?.environment).toMatchObject({
        OPENCLAW_STATE_DIR: "/tmp/openclaw-repaired-state",
      });
      return createHealthyRestartSnapshot();
    });
    runServiceRestart.mockImplementation(async (params: RestartParams) => {
      await params.repairLoadedService?.({
        json: true,
        stdout: process.stdout,
        state: {},
        issues: [],
      });
      expect(params.readDriftContext?.()).toMatchObject({
        config: { gateway: { auth: { token: "/tmp/openclaw-repaired-state" } } },
        command: { environment: { OPENCLAW_STATE_DIR: "/tmp/openclaw-repaired-state" } },
      });
      await runRestartPostCheck(params, false);
      return true;
    });

    await runDaemonRestart({ json: true });

    expect(requireMockCallArg(runServiceRestart, "runServiceRestart").expectedPort).toBeUndefined();
    expectPartialCall(waitForGatewayHealthyRestart, {
      port: 19_001,
      config: { gateway: { auth: { token: "/tmp/openclaw-repaired-state" } } },
      env: expect.objectContaining({
        OPENCLAW_STATE_DIR: "/tmp/openclaw-repaired-state",
        OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-maintenance.service",
      }),
    });
  });

  it.each([
    [{ skipDeferral: true }, "--skip-deferral requires --safe"],
    [{ safe: true, force: true }, "--safe cannot be combined with --force"],
    [{ safe: true, wait: "5s" }, "--safe cannot be combined with --wait"],
    [{ force: true, wait: "5s" }, "--force cannot be combined with --wait"],
    [{ safe: true, preserveDefinition: true }, "--preserve-definition requires"],
  ])("rejects restart flag conflict %o as an expected CLI error", async (opts, message) => {
    const error = await runDaemonRestart({ json: true, ...opts }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ExpectedCliError);
    expect((error as ExpectedCliError).machineOutput).toContain(message);
    expectNoCalls(callGatewayCli, runServiceRestart);
  });

  it("repairs loaded service definitions with port drift from gateway start", async () => {
    loadConfig.mockReturnValue({ gateway: { port: 19_001 } });
    resolveGatewayPort.mockReturnValue(19_001);
    repairLoadedGatewayServiceForStart.mockResolvedValue({
      result: "started",
      message: "Gateway service definition repaired and started.",
      loaded: true,
      lifecycle: {
        command: gatewayCommand(19001),
        env: process.env,
        config: { gateway: { port: 19001 } },
      },
    });
    runServiceStart.mockImplementation(
      async (params: {
        repairLoadedService?: (args: {
          json: boolean;
          stdout: NodeJS.WritableStream;
          state: unknown;
          issues: unknown[];
        }) => Promise<unknown>;
      }) => {
        await params.repairLoadedService?.({
          json: true,
          stdout: process.stdout,
          state: { command: { environment: { OPENCLAW_GATEWAY_PORT: "18789" } } },
          issues: [{ message: "service port is stale" }],
        });
      },
    );

    await runDaemonStart({ json: true });

    expect(requireMockCallArg(runServiceStart, "runServiceStart").expectedPort).toBe(19_001);
    expectPartialCall(repairLoadedGatewayServiceForStart, {
      service,
      json: true,
      state: { command: { environment: { OPENCLAW_GATEWAY_PORT: "18789" } } },
      issues: [{ message: "service port is stale" }],
    });
  });

  it.each([
    { platform: "darwin", explicit: true, outcome: "completed", preserveAutoStart: true },
    { platform: "darwin", explicit: false, outcome: "completed", preserveAutoStart: false },
    { platform: "linux", explicit: true, outcome: "completed", preserveAutoStart: false },
    { platform: "win32", explicit: false, outcome: "replaced", preserveAutoStart: false },
    { platform: "win32", explicit: false, outcome: "scheduled", preserveAutoStart: false },
  ] as const)(
    "keeps startup policy through stale listener cleanup ($platform explicit=$explicit $outcome)",
    async ({ platform, explicit, outcome, preserveAutoStart }) => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const command = gatewayCommand(18789, { OPENCLAW_STATE_DIR: "/tmp/openclaw-retry-state" });
      service.readCommand.mockResolvedValue(command);
      const env = mergeGatewayServiceEnv(process.env, command);
      const replaced = outcome === "replaced";
      const scheduled = outcome === "scheduled";
      // Invalid config forces the installed definition even on a plain restart.
      runServiceRestart.mockImplementationOnce(async (params: RestartParams) => {
        await params.postRestartCheck?.({
          activationAccepted: true,
          preserveDefinition: true,
          json: true,
          stdout: process.stdout,
          warnings: [],
          fail: (message) => {
            throw new Error(message);
          },
        });
        return true;
      });
      const unhealthy: RestartHealthSnapshot = {
        healthy: false,
        staleGatewayPids: [1993],
        runtime: { status: "stopped" },
        portUsage: { port: 18789, status: "busy", listeners: [], hints: [] },
      };
      waitForGatewayHealthyRestart.mockResolvedValueOnce(unhealthy);
      waitForGatewayHealthyRestart.mockResolvedValueOnce(createHealthyRestartSnapshot());
      terminateStaleGatewayPids.mockResolvedValue([1993]);
      service.restart.mockResolvedValue({ outcome: scheduled ? "scheduled" : "completed" });
      if (replaced) {
        readGatewayOwnerLease.mockReturnValue({
          owner: "replacement-owner",
          pid: 1994,
          host: "fixture-host",
          startedAt: 2000,
          port: 18789,
          mode: "supervised",
          supervisor: { kind: "schtasks", name: "OpenClaw Gateway" },
          state: "live",
          expired: false,
        });
      }

      await expect(runDaemonRestart({ json: true, preserveDefinition: explicit })).resolves.toBe(
        true,
      );
      expect(requireMockCallArg(runServiceRestart, "runServiceRestart").preserveAutoStart).toBe(
        preserveAutoStart,
      );
      expect(service.restart).toHaveBeenCalledTimes(replaced ? 0 : 1);
      if (!replaced) {
        expect(service.restart).toHaveBeenCalledWith(
          expect.objectContaining({ preserveAutoStart }),
        );
      }
      expectPartialCall(waitForGatewayHealthyRestart, { env });
      expect(terminateStaleGatewayPids).toHaveBeenCalledWith(
        [1993],
        expect.objectContaining({ env, assertCurrent: expect.any(Function) }),
      );
      expect(waitForGatewayHealthyRestart).toHaveBeenCalledTimes(scheduled ? 1 : 2);
    },
  );

  it.each([
    {
      outcome: "timeout",
      elapsedMs: 360_000,
      runtime: "running",
      message: "Gateway restart timed out after 360s waiting for health checks.",
    },
    {
      outcome: "stopped-free",
      elapsedMs: 12_500,
      runtime: "stopped",
      message:
        "Gateway restart failed after 13s: service stayed stopped and health checks never came up.",
    },
  ])(
    "reports $outcome using the observed duration",
    async ({ outcome, elapsedMs, runtime, message }) => {
      const { formatCliCommand } = await import("../command-format.js");
      if (outcome === "timeout") {
        vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      }
      waitForGatewayHealthyRestart.mockResolvedValue({
        healthy: false,
        staleGatewayPids: [],
        runtime: { status: runtime },
        portUsage: { port: 18789, status: "free", listeners: [], hints: [] },
        waitOutcome: outcome,
        elapsedMs,
      });
      const error = await expectRestartError(runDaemonRestart({ json: true }));
      expect(error.message).toBe(message);
      expect(error.hints).toEqual([
        formatCliCommand("openclaw gateway status --deep"),
        formatCliCommand("openclaw doctor"),
      ]);
      if (outcome === "timeout") {
        expectPartialCall(waitForGatewayHealthyRestart, {
          attempts: 10_800,
          delayMs: 500,
          port: 18789,
        });
      }
      expect(terminateStaleGatewayPids).not.toHaveBeenCalled();
      expect(renderRestartDiagnostics).toHaveBeenCalledTimes(1);
    },
  );

  it("forces non-interactive stop of verified listeners instead of the stale lock owner", async () => {
    isTerminalInteractive.mockReturnValue(false);
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4300, 4300, 4400]);

    await runDaemonStop({ json: true, force: true });

    gatewayProcessChecks.listeners(18789, process.env);
    gatewayProcessChecks.signal(4300, "SIGTERM", 18789, process.env);
    gatewayProcessChecks.signal(4400, "SIGTERM", 18789, process.env);
    gatewayProcessChecks.noSignal(4200, "SIGTERM", 18789, process.env);
    expect(appendGatewayLifecycleAuditLog).toHaveBeenCalledWith(expect.anything(), {
      interactive: false,
      action: "stop",
      source: "cli",
      mode: "sigterm",
      pid: 4300,
    });
  });

  it("blocks non-interactive stop without force before managed service access", async () => {
    isTerminalInteractive.mockReturnValue(false);
    const { defaultRuntime, ExitError } = await import("../../runtime.js");
    const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});

    const stopping = runDaemonStop({ json: true });
    await expect(stopping).rejects.toBeInstanceOf(ExitError);
    await expect(stopping).rejects.toMatchObject({ code: 1 });

    expect(writeJson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: "stop",
        ok: false,
        error: expect.stringContaining("openclaw gateway run --dev"),
      }),
    );
    expectNoCalls(runServiceStop, service.stop, findVerifiedGatewayListenerPidsOnPortSync);
  });

  it("routes macOS disable stops through the service manager when not loaded", async () => {
    runServiceStop.mockResolvedValue(undefined);
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    await runDaemonStop({ json: true, disable: true });

    expectPartialCall(runServiceStop, {
      opts: { json: true, disable: true },
      stopWhenNotLoaded: true,
    });
    expectNoCalls(service.readCommand, loadConfig, resolveGatewayPort);
  });

  it("reports and audits the release launcher it stopped instead of the listener", async () => {
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4300]);
    stopVerifiedGatewayPid.mockResolvedValueOnce(9300);

    const outcome = await runDaemonStop({ json: true });

    expect(stopVerifiedGatewayPid).toHaveBeenCalledExactlyOnceWith(4300, {
      env: process.env,
      port: 18789,
    });
    expect(outcome).toEqual({
      result: "stopped",
      message: "Gateway stop signal sent to unmanaged process on port 18789: 9300.",
    });
    expect(appendGatewayLifecycleAuditLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "stop", mode: "sigterm", pid: 9300 }),
    );
  });

  it("stops the active lock port when the configured port has drifted", async () => {
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([]);
    readActiveGatewayLockIdentity.mockResolvedValue({
      pid: 4300,
      createdAt: "2026-07-16T12:00:00.000Z",
      port: 39_471,
    });

    const outcome = await runDaemonStop({ json: true });

    expect(service.readCommand).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      result: "stopped",
      message: "Gateway stop signal sent to unmanaged process on port 39471: 4300.",
    });
    gatewayProcessChecks.listeners(39_471, process.env);
    gatewayProcessChecks.signal(4300, "SIGTERM", 39_471, process.env);
  });

  it("preserves SIGUSR1 restart delivery for a verified pre-upgrade gateway lock", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    process.env.OPENCLAW_STATE_DIR = "/tmp/openclaw-non-default-service-state";
    readActiveGatewayLockIdentity.mockResolvedValue(
      createGatewayLockIdentity({ ownerId: undefined }),
    );
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
    mockUnmanagedRestart({ runPostRestartCheck: true });

    await runDaemonRestart({ json: true, wait: "30s" });

    gatewayProcessChecks.listeners(18789);
    expect(findInstalledSystemdGatewayScope).not.toHaveBeenCalled();
    gatewayProcessChecks.signal(4200, "SIGUSR1", 18789);
    expect(callGatewayCli).not.toHaveBeenCalled();
    expect(writeGatewayRestartIntentSync).toHaveBeenCalledWith({
      targetPid: 4200,
      reason: "gateway.restart",
      intent: { waitMs: 30_000 },
    });
    expect(appendGatewayLifecycleAuditLog).toHaveBeenCalledWith(expect.anything(), {
      interactive: true,
      action: "restart",
      source: "cli",
      mode: "sigusr1",
      pid: 4200,
    });
    expect(probeGateway).toHaveBeenCalledTimes(1);
    expect(waitForGatewayHealthyListener).toHaveBeenCalledTimes(1);
    expectNoCalls(waitForGatewayHealthyRestart, terminateStaleGatewayPids, service.restart);
  });

  it("names the replacement port when an unmanaged restart times out", async () => {
    const { defaultRuntime } = await import("../../runtime.js");
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
    mockUnmanagedRestart({ runPostRestartCheck: true });
    callGatewayCli.mockResolvedValue({ pid: 4200 });
    waitForGatewayHealthyListener.mockResolvedValue({
      healthy: false,
      portUsage: { port: 19_773, status: "free", listeners: [], hints: [] },
    });
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

    const { formatCliCommand } = await import("../command-format.js");
    const error = await expectRestartError(runDaemonRestart());

    expect(error.message).toContain("Gateway restart timed out");
    expect(error.hints).toEqual([
      formatCliCommand("openclaw gateway status --deep --no-probe --port 19773"),
    ]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("waiting for gateway port 19773 to become healthy"),
    );
  });

  it("rejects denied Darwin recovery when no unmanaged listener exists", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    process.env.OPENCLAW_STATE_DIR = "/tmp/openclaw-non-default-service-state";
    mockUnmanagedRestart();

    await expect(runDaemonRestart({ json: true })).rejects.toThrow(/non-default state dir/);

    expectNoCalls(recoverInstalledLaunchAgent, signalVerifiedGatewayPidSync);
  });

  it.each([
    ["missing", undefined],
    ["another process", { pid: 4300, createdAt: "2026-07-16T12:00:00.000Z", port: 18_789 }],
    ["another port", { pid: 4200, createdAt: "2026-07-16T12:00:00.000Z", port: 19_001 }],
  ] as const)("refuses unmanaged restart when the lock identifies %s", async (_label, lock) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    readActiveGatewayLockIdentity.mockResolvedValue(lock);
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
    mockUnmanagedRestart();

    await expect(runDaemonRestart({ json: true })).rejects.toThrow(
      'gateway lock identity does not match the verified listener on port 18789; use "openclaw gateway status --deep"',
    );

    expectNoCalls(writeGatewayRestartIntentSync, signalVerifiedGatewayPidSync, callGatewayCli);
  });

  it("uses the legacy local RPC contract for a pre-upgrade Windows gateway lock", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    readActiveGatewayLockIdentity.mockResolvedValue(
      createGatewayLockIdentity({ ownerId: undefined }),
    );
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
    mockUnmanagedRestart({ runPostRestartCheck: true });

    await runDaemonRestart({ json: true, wait: "30s" });

    expectRestartRpc(
      {
        reason: "gateway.restart",
        skipDeferral: true,
      },
      18_789,
    );
    expect(signalVerifiedGatewayPidSync).not.toHaveBeenCalled();
    expect(writeGatewayRestartIntentSync).toHaveBeenCalledWith({
      targetPid: 4200,
      reason: "gateway.restart",
      intent: { waitMs: 30_000 },
    });
    expect(clearGatewayRestartIntentSync).not.toHaveBeenCalled();
    expectListenerHealth(10_860, createGatewayLockIdentity({ ownerId: undefined }), process.env);
  });

  it("restarts and verifies the active unmanaged port despite a config edit", async () => {
    loadConfig.mockReturnValue({ gateway: { port: 19_001 } });
    callGatewayCli.mockResolvedValueOnce({ ok: true, status: "emitted", pid: 4200 });
    readActiveGatewayLockPort.mockResolvedValue(18_789);
    findVerifiedGatewayListenerPidsOnPortSync.mockImplementation((port) =>
      port === 18_789 ? [4200] : [],
    );
    mockUnmanagedRestart({ runPostRestartCheck: true });

    await runDaemonRestart({ json: true });

    expect(requireMockCallArg(runServiceRestart, "runServiceRestart").expectedPort).toBe(19_001);
    gatewayProcessChecks.listeners(18_789);
    expectPartialCall(probeGateway, { url: "ws://127.0.0.1:18789" });
    expectPartialCall(callGatewayCli, {
      method: "gateway.restart.request",
      localPortOverride: 18_789,
      params: expect.objectContaining({
        target: { pid: 4200, ownerId: "gateway-owner-old", port: 18_789 },
      }),
    });
    expect(signalVerifiedGatewayPidSync).not.toHaveBeenCalled();
    expectPartialCall(waitForGatewayHealthyListener, { port: 18_789 });
  });

  it("prefers launchd repair over unmanaged restart when an installed LaunchAgent is unloaded", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    recoverInstalledLaunchAgent.mockResolvedValue({
      result: "restarted",
      loaded: true,
      message: "Gateway LaunchAgent was installed but not loaded; re-bootstrapped launchd service.",
    });
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
    mockUnmanagedRestart({ runPostRestartCheck: true });

    await runDaemonRestart({ json: true });

    expect(recoverInstalledLaunchAgent).toHaveBeenCalledWith({ result: "restarted" });
    expectNoCalls(signalVerifiedGatewayPidSync, waitForGatewayHealthyListener);
    expectPartialCall(waitForGatewayHealthyRestart, { supervisorKeepsAlive: true });
  });

  it("fails unmanaged restart when multiple gateway listeners are present", async () => {
    process.env.OPENCLAW_STATE_DIR = "/tmp/openclaw-non-default-service-state";
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200, 4300]);
    mockUnmanagedRestart();

    await expect(runDaemonRestart({ json: true })).rejects.toThrow(
      "multiple gateway processes are listening on port 18789",
    );
  });

  it("fails unmanaged restart when the running gateway has commands.restart disabled", async () => {
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
    probeGateway.mockResolvedValue({
      ok: true,
      configSnapshot: { commands: { restart: false } },
    });
    mockUnmanagedRestart();

    await expect(runDaemonRestart({ json: true })).rejects.toThrow(
      "Gateway restart is disabled in the running gateway config",
    );
  });

  function mockSystemdScope(unit: string) {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    findInstalledSystemdGatewayScope.mockResolvedValue({
      scope: "system" as const,
      unitName: unit,
      unitPath: `/etc/systemd/system/${unit}`,
    });
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
  }

  it.each([true, false])(
    "handles system-scope restart with root=%s (openclaw#87577)",
    async (root) => {
      mockSystemdScope("openclaw.service");
      if (!root) {
        restartSystemdService.mockRejectedValue(
          new Error("run `sudo systemctl restart openclaw.service`"),
        );
      }
      mockUnmanagedRestart();
      const result = expect(runDaemonRestart({ json: true }));
      if (root) {
        await result.resolves.toBe(true);
      } else {
        await result.rejects.toThrow(/sudo systemctl restart openclaw\.service/);
      }
      expect(restartSystemdService).toHaveBeenCalled();
      expectNoCalls(signalVerifiedGatewayPidSync, probeGateway);
    },
  );

  it("delegates system-scope stop to systemctl without unmanaged signaling when root (openclaw#87577)", async () => {
    mockSystemdScope("openclaw-gateway.service");
    await expect(runDaemonStop({ json: true })).resolves.toEqual(
      expect.objectContaining({ result: "stopped" }),
    );
    expect(stopSystemdService).toHaveBeenCalled();
    expect(signalVerifiedGatewayPidSync).not.toHaveBeenCalled();
  });

  it.each([
    ["free", undefined],
    ["unknown", "Could not determine whether port 18789 is still in use"],
  ] as const)(
    "handles an unowned gateway port reported as %s",
    async (portUsage, expectedError) => {
      findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([]);
      readActiveGatewayLockIdentity.mockResolvedValue(undefined);
      probePortUsage.mockResolvedValue(portUsage);

      const outcome = runDaemonStop({ json: true });
      if (expectedError) {
        await expect(outcome).rejects.toThrow(expectedError);
      } else {
        await expect(outcome).resolves.toBeNull();
      }
    },
  );

  it("resolves port and probe hosts from selected service config/env (no --port arg)", async () => {
    const serviceCommand = {
      programArguments: ["openclaw", "gateway"],
      environment: { OPENCLAW_STATE_DIR: "/tmp/service-state" },
    };
    service.readCommand.mockResolvedValue(serviceCommand);
    loadConfig.mockReturnValue({ gateway: { port: 18789 } });
    createConfigIO.mockImplementation((opts) => ({
      readBestEffortConfig: async () => ({
        gateway: { port: opts?.env?.OPENCLAW_STATE_DIR === "/tmp/service-state" ? 19000 : 18789 },
      }),
    }));
    resolveGatewayPort.mockImplementation((cfg) => {
      return (cfg as { gateway?: { port?: number } } | undefined)?.gateway?.port ?? 18789;
    });
    findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([]);
    readActiveGatewayLockIdentity.mockResolvedValue(undefined);
    probePortUsage.mockResolvedValue("busy");

    await expect(runDaemonStop({ json: true })).rejects.toThrow(/Port 19000/);
    expectPartialCall(resolveGatewayServiceProbeHosts, { command: serviceCommand });
    expect(probePortUsage).toHaveBeenCalledWith(19000, ["127.0.0.1"]);
  });
  describe("external supervision", () => {
    beforeEach(() => {
      process.env.OPENCLAW_SUPERVISOR_MODE = "external";
      findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([4200]);
      callGatewayCli.mockResolvedValue({ ok: true, status: "emitted", pid: 4200 });
    });
    async function expectExternalRestartFailure(message: string) {
      const { defaultRuntime } = await import("../../runtime.js");
      const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});

      await expectRestartError(runDaemonRestart({ json: true }));

      expectPartialCall(writeJson, {
        action: "restart",
        ok: false,
        error: expect.stringContaining(message),
      });
    }

    it("suggests a deep status check when the restarted Gateway is not confirmed", async () => {
      const { formatCliCommand } = await import("../command-format.js");
      const { defaultRuntime } = await import("../../runtime.js");
      const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      readActiveGatewayLockPort.mockResolvedValue(19_455);
      readActiveGatewayLockIdentity.mockResolvedValue({
        ...createGatewayLockIdentity(),
        port: 19_455,
      });
      waitForGatewayHealthyListener.mockResolvedValue({
        healthy: false,
        portUsage: { port: 19_456, status: "busy", listeners: [{}], hints: [] },
        probeError: "The process on port 19456 is not confirmed as the restarted Gateway",
      });

      await expectRestartError(runDaemonRestart({ json: true }));

      expectPartialCall(writeJson, {
        action: "restart",
        ok: false,
        error: expect.stringContaining("Gateway restart timed out"),
        hints: [
          "diag: unhealthy port",
          formatCliCommand("openclaw gateway status --deep --no-probe --port 19456"),
        ],
      });
    });

    it("restarts through the exact running Gateway without candidate state access", async () => {
      const lockIdentity = { ...createGatewayLockIdentity(), port: 19_455 };
      readActiveGatewayLockPort.mockResolvedValue(19_455);
      readActiveGatewayLockIdentity.mockResolvedValue(lockIdentity);

      const { defaultRuntime } = await import("../../runtime.js");
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      await expect(runDaemonRestart({ force: true })).resolves.toBe(true);
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "Gateway restart request sent to externally supervised process on port 19455: 4200.",
      );
      expect(waitForGatewayHealthyListener.mock.invocationCallOrder[0]).toBeLessThan(
        log.mock.invocationCallOrder[0]!,
      );

      expectNoCalls(
        runServiceRestart,
        service.readCommand,
        findInstalledSystemdGatewayScope,
        probeGateway,
        loadConfig,
      );
      expectRestartRpc(
        {
          reason: "gateway.restart",
          target: {
            pid: 4200,
            ownerId: "gateway-owner-old",
            port: 19_455,
          },
          restartIntent: { force: true, drainBudgetMs: 300_000 },
        },
        19_455,
      );
      expectNoCalls(
        writeGatewayRestartIntentSync,
        clearGatewayRestartIntentSync,
        signalVerifiedGatewayPidSync,
      );
      expect(appendGatewayLifecycleAuditLog).toHaveBeenCalledWith(expect.anything(), {
        interactive: true,
        action: "restart",
        source: "supervisor",
        mode: "rpc",
        pid: 4200,
      });
      expectListenerHealth(720, lockIdentity);
    });

    it("restarts the lock owner when no listener can be identified", async () => {
      findVerifiedGatewayListenerPidsOnPortSync.mockReturnValue([]);
      processHoldsLoopbackPort.mockResolvedValue(true);

      await expect(runDaemonRestart({ json: true })).resolves.toBe(true);

      expectRestartRpc({ reason: "gateway.restart", target: restartTarget }, 18_789);
      expect(waitForGatewayHealthyListener).toHaveBeenCalledWith(
        expect.objectContaining({ requireVerifiedListener: true }),
      );
      expectNoCalls(signalVerifiedGatewayPidSync);
    });

    it("keeps safe restarts on the exact local lock owner", async () => {
      callGatewayCli.mockResolvedValue({
        ok: true,
        status: "scheduled",
        preflight: { safe: false, summary: "restart deferred", blockers: [] },
        restart: { pid: 4200 },
      });

      await runDaemonRestart({ json: true, safe: true, skipDeferral: true });

      expectRestartRpc(
        {
          reason: "gateway.restart.safe",
          safe: true,
          skipDeferral: true,
          target: restartTarget,
        },
        18_789,
        true,
      );
      expectNoCalls(loadConfig, writeGatewayRestartIntentSync, signalVerifiedGatewayPidSync);
    });

    it("does not touch state when lock ownership changes before delivery", async () => {
      const gatewayLockIdentity = createGatewayLockIdentity();
      readActiveGatewayLockIdentity
        .mockResolvedValueOnce(gatewayLockIdentity)
        .mockResolvedValueOnce(gatewayLockIdentity)
        .mockResolvedValue({
          ...gatewayLockIdentity,
          pid: 4300,
          ownerId: "gateway-owner-new",
          createdAt: "2026-07-16T12:00:01.000Z",
        });

      await expectExternalRestartFailure("gateway lock owner changed");

      expectNoCalls(
        writeGatewayRestartIntentSync,
        clearGatewayRestartIntentSync,
        callGatewayCli,
        signalVerifiedGatewayPidSync,
      );
    });

    it("rejects a legacy generic restart acknowledgement", async () => {
      callGatewayCli.mockResolvedValue({
        ok: true,
        status: "deferred",
        restart: { pid: 4200 },
      });

      await expectExternalRestartFailure("invalid restart acknowledgement");

      expectNoCalls(
        writeGatewayRestartIntentSync,
        signalVerifiedGatewayPidSync,
        waitForGatewayHealthyListener,
      );
    });

    it("fails closed before delivery for a pre-targeted-restart Gateway lock", async () => {
      readActiveGatewayLockIdentity.mockResolvedValue({
        pid: 4200,
        createdAt: "2026-07-16T12:00:00.000Z",
        port: 18_789,
      });

      await expectExternalRestartFailure("predates targeted restart ownership");

      expectNoCalls(callGatewayCli, writeGatewayRestartIntentSync, signalVerifiedGatewayPidSync);
    });

    it.each([
      ["start", () => runDaemonStart({ json: true })],
      ["stop", () => runDaemonStop({ json: true })],
      ["uninstall", () => runDaemonUninstall({ json: true })],
      ["restart", () => runDaemonRestart({ json: true, preserveDefinition: true })],
    ])("blocks native %s lifecycle access", async (action, run) => {
      await expect(run()).rejects.toMatchObject({
        humanOutput: expect.stringMatching(`^Gateway ${action} blocked: .*external supervisor`),
      });

      expectNoCalls(
        runServiceStart,
        runServiceRestart,
        runServiceStop,
        runServiceUninstall,
        service.readCommand,
        readActiveGatewayLockIdentity,
        callGatewayCli,
        writeGatewayRestartIntentSync,
        signalVerifiedGatewayPidSync,
      );
    });
  });
  describe("fallback inspection", () => {
    beforeEach(() => {
      service.readCommand.mockResolvedValue(null);
      readActiveGatewayLockIdentity.mockResolvedValue(undefined);
    });
    it.each(["restart", "stop"])(
      "does not fall back after uncertain %s command cleanup",
      async (action) => {
        const cleanupError = new CommandProcessCleanupError();
        service.readCommand.mockRejectedValueOnce(cleanupError);
        await expect(
          (action === "restart" ? runDaemonRestart : runDaemonStop)({ json: true }),
        ).rejects.toBe(cleanupError);
        expectNoCalls(runServiceRestart, signalVerifiedGatewayPidSync);
      },
    );

    it("keeps unmanaged stop fallback for ordinary command inspection failures", async () => {
      service.readCommand.mockRejectedValueOnce(new Error("inspection failed"));
      findVerifiedGatewayListenerPidsOnPortSync.mockReturnValueOnce([4200]);

      await expect(runDaemonStop({ json: true })).resolves.toEqual(
        expect.objectContaining({ result: "stopped" }),
      );

      expect(findVerifiedGatewayListenerPidsOnPortSync).toHaveBeenCalledWith(18_789, {
        env: process.env,
      });
      expect(signalVerifiedGatewayPidSync).toHaveBeenCalledWith(4200, "SIGTERM", {
        env: process.env,
        port: 18_789,
      });
    });
  });
});
