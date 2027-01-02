import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import * as launchdRuntime from "../../daemon/launchd-runtime.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import type * as GatewayCall from "../../gateway/call.js";
import { withGatewayServiceInstallation } from "../../infra/gateway-service-installation-context.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import { defaultRuntime } from "../../runtime.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import type * as UpdateCli from "../../update/cli.js";
import { resolvePrefix } from "../../update/store.js";
import { requireMockCallArg, type RestartParams } from "./lifecycle.test-helpers.js";
import { createDaemonActionContext } from "./response.js";
import { formatGatewayRestartFailure } from "./restart-health-diagnostics.js";
import { DEFAULT_RESTART_HEALTH_DELAY_MS } from "./restart-health.constants.js";
import { readServiceStartupState } from "./service-start-maintenance.js";

const service = vi.hoisted(() => ({
  isLoaded: vi.fn(async () => true),
  start: vi.fn(),
  readCommand: vi.fn(),
  readRuntime: vi.fn(),
  restart: vi.fn(),
}));
const runServiceStart = vi.hoisted(() => vi.fn());
const runServiceRestart = vi.hoisted(() => vi.fn());
const repairLoadedGatewayServiceForStart = vi.hoisted(() => vi.fn());
const terminateStaleGatewayPids = vi.hoisted(() => vi.fn());
const waitForGatewayHealthyRestart = vi.hoisted(() => vi.fn());
const waitForGatewayHttpReadiness = vi.hoisted(() => vi.fn());
const renderRestartDiagnostics = vi.hoisted(() => vi.fn(() => ["runtime diagnostics"]));
const readConfigFileSnapshot = vi.hoisted(() => vi.fn(async () => ({ valid: true, config: {} })));
const readServiceConfig = vi.hoisted(() => vi.fn());
const readCliConfig = vi.hoisted(() => vi.fn(async () => ({})));
const tryAdoptInstalledPackageForGateway = vi.hoisted(() => vi.fn());
const waitForReleaseUpdateFailure = vi.hoisted(() => vi.fn());
const isImplicitLocalGatewayTarget = vi.hoisted(() => vi.fn(async () => true));

vi.mock("../../update/cli.js", async (importOriginal) => ({
  ...(await importOriginal<typeof UpdateCli>()),
  tryAdoptInstalledPackageForGateway,
  waitForReleaseUpdateFailure,
}));
vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GatewayCall>()),
  isImplicitLocalGatewayTarget,
}));

vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/io.js")>()),
  readConfigFileSnapshot,
  readBestEffortConfig: readCliConfig,
  createConfigIO: vi.fn(() => ({ readBestEffortConfig: () => readServiceConfig() })),
}));
vi.mock("../../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: () => service,
}));
vi.mock("../../infra/gateway-lock.js", () => ({
  readActiveGatewayLockPort: async () => undefined,
}));
vi.mock("../../infra/gateway-supervision.js", () => ({
  assertGatewayServiceMutationAllowed: vi.fn(),
  formatExternalSupervisorActionRequired: vi.fn(),
  isGatewayExternallySupervised: vi.fn(),
  resolveGatewayServiceMutationError: vi.fn(),
}));
vi.mock("./lifecycle-core.js", () => ({
  runServiceRestart,
  runServiceStart,
  runServiceStop: vi.fn(),
  runServiceUninstall: vi.fn(),
}));
// mock-isolation: lifecycle observations use synthetic repair facts and must not install a real service.
vi.mock("./start-repair.js", () => ({ repairLoadedGatewayServiceForStart }));
vi.mock("./restart-health.js", () => ({
  DEFAULT_RESTART_HEALTH_ATTEMPTS: 120,
  DEFAULT_RESTART_HEALTH_DELAY_MS: 500,
  formatGatewayRestartFailure,
  renderGatewayPortHealthDiagnostics: vi.fn(),
  renderRestartDiagnostics,
  terminateStaleGatewayPids,
  waitForGatewayHealthyListener: vi.fn(),
  waitForGatewayHealthyRestart,
  waitForGatewayHttpReadiness,
}));

const { runDaemonStart, runDaemonRestart } = await import("./lifecycle.js");
const { waitForGatewayUpdateRecovery } = await import("./lifecycle-context.js");

function mockRestart(preserveDefinition?: boolean) {
  runServiceRestart.mockImplementation(async (params: RestartParams) => {
    const json = Boolean(params.opts?.json);
    await params.postRestartCheck?.({
      ...createDaemonActionContext({ action: "restart", json }),
      json,
      activationAccepted: true,
      preserveDefinition,
    });
    return true;
  });
}

function captureFailure() {
  const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  return { writeJson, exit };
}

describe("Gateway service readiness", () => {
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
    mockSystemAccountHome();
    tryAdoptInstalledPackageForGateway.mockReset().mockResolvedValue(undefined);
    waitForReleaseUpdateFailure.mockReset().mockResolvedValue(undefined);
    isImplicitLocalGatewayTarget.mockReset().mockResolvedValue(true);
    service.readCommand.mockReset().mockResolvedValue({
      programArguments: ["openclaw", "gateway", "--port", "18789"],
      environment: {},
    });
    readConfigFileSnapshot.mockReset();
    runServiceStart.mockReset().mockImplementation(async ({ opts, postStartCheck }) => {
      await postStartCheck(
        createDaemonActionContext({ action: "start", json: Boolean(opts?.json) }),
      );
    });
    repairLoadedGatewayServiceForStart.mockReset();
    runServiceRestart.mockReset();
    mockRestart();
    service.restart.mockReset();
    terminateStaleGatewayPids.mockReset();
    readServiceConfig.mockReset().mockResolvedValue({});
    readCliConfig.mockReset().mockResolvedValue({});
    waitForGatewayHealthyRestart.mockReset().mockResolvedValue({ healthy: true });
    waitForGatewayHttpReadiness.mockReset().mockResolvedValue({ healthz: 200, readyz: 200 });
    renderRestartDiagnostics.mockClear();
  });

  afterEach(restoreMocksAndEnvs);

  it.each([
    { action: "start", repair: false },
    { action: "restart", repair: false },
    { action: "recovery", repair: false },
    { action: "start", repair: true },
    { action: "restart", repair: true },
  ] as const)(
    "keeps $action readiness on preactivation facts (repair=$repair)",
    async ({ action, repair }) => {
      const command = {
        programArguments: ["openclaw", "gateway", "--port", "18789"],
        environment: {},
      };
      const repairedCommand = {
        programArguments: ["openclaw", "gateway", "--port", "19001"],
        environment: { OPENCLAW_GATEWAY_TOKEN: "repaired-service-token" },
      };
      const repairedConfig = { gateway: { auth: { token: "repaired-config-token" } } };
      let activated = false;
      service.readCommand.mockImplementation(async () => {
        if (activated) {
          throw new Error("Service command storage is no longer available after activation.");
        }
        return command;
      });
      repairLoadedGatewayServiceForStart.mockImplementation(async () => {
        activated = true;
        readServiceConfig.mockRejectedValue(new Error("Runtime config custody was handed off."));
        readCliConfig.mockRejectedValue(new Error("Caller config custody was handed off."));
        return {
          result: action === "start" ? "started" : "restarted",
          loaded: true,
          lifecycle: {
            command: repairedCommand,
            env: repairedCommand.environment,
            config: repairedConfig,
          },
        };
      });
      runServiceStart.mockImplementation(async ({ repairLoadedService, postStartCheck }) => {
        if (repair) {
          await repairLoadedService({ json: true, stdout: process.stdout, state: {}, issues: [] });
        }
        activated = true;
        await postStartCheck({ warnings: [], fail: vi.fn() });
      });
      runServiceRestart.mockImplementation(async (params: RestartParams) => {
        if (repair) {
          await params.repairLoadedService?.({
            json: true,
            stdout: process.stdout,
            state: {},
            issues: [],
          });
        }
        activated = true;
        await params.postRestartCheck?.({
          ...createDaemonActionContext({ action: "restart", json: true }),
          json: true,
          activationAccepted: true,
        });
        return true;
      });
      waitForGatewayHealthyRestart.mockImplementation(async (options) => {
        activated = true;
        expect(await options.service.readCommand(process.env)).toBe(
          repair ? repairedCommand : command,
        );
        if (repair) {
          expect(options.config).toBe(repairedConfig);
          expect(options.env.OPENCLAW_GATEWAY_TOKEN).toBe("repaired-service-token");
          expect(options.port).toBe(19001);
        }
        return { healthy: true };
      });

      if (action === "recovery") {
        expect((await waitForGatewayUpdateRecovery("2026.11.8")).healthy).toBe(true);
      } else {
        await (action === "start" ? runDaemonStart : runDaemonRestart)({ json: true });
      }
      expect(waitForGatewayHealthyRestart).toHaveBeenCalledOnce();
    },
  );

  it.each(["custom-command", "remote-target"] as const)(
    "keeps ordinary managed restart for %s",
    async (scenario) => {
      service.readCommand.mockResolvedValue({
        programArguments: [
          process.execPath,
          scenario === "custom-command"
            ? "/custom/openclaw.mjs"
            : path.join(resolvePrefix(), "openclaw-launcher.mjs"),
          "gateway",
          "run",
        ],
      });
      isImplicitLocalGatewayTarget.mockResolvedValue(scenario !== "remote-target");

      expect(await runDaemonRestart({ json: true })).toBe(true);

      expect(runServiceRestart).toHaveBeenCalledOnce();
      expect(tryAdoptInstalledPackageForGateway).not.toHaveBeenCalled();
    },
  );

  it.each(["start", "restart"] as const)(
    "does not activate after failed preparation or report trial rollback as successful native %s",
    async (action) => {
      service.readCommand.mockResolvedValue({
        programArguments: [
          process.execPath,
          path.join(resolvePrefix(), "openclaw-launcher.mjs"),
          "gateway",
          "run",
        ],
      });
      const run = action === "start" ? runDaemonStart : runDaemonRestart;
      tryAdoptInstalledPackageForGateway.mockResolvedValue(false);
      expect(await run({ json: true })).toBe(false);
      expect(action === "start" ? runServiceStart : runServiceRestart).not.toHaveBeenCalled();
      tryAdoptInstalledPackageForGateway.mockResolvedValue("adopted-run");
      waitForReleaseUpdateFailure.mockResolvedValue(
        "Update failed: Candidate crashed. Restored 2026.11.8; Gateway ready.",
      );
      const { writeJson } = captureFailure();
      await expect(run({ json: true })).rejects.toThrow("exit 1");
      expect(writeJson).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          error: expect.stringContaining("Restored 2026.11.8; Gateway ready."),
        }),
      );
      expect(waitForReleaseUpdateFailure).toHaveBeenCalledWith();
    },
  );

  it("checks readiness on the installed port when it differs from the configured port", async () => {
    readCliConfig.mockResolvedValue({ gateway: { port: 18789 } });
    service.readCommand.mockResolvedValue({
      programArguments: ["openclaw", "gateway", "--port", "19789"],
    });

    await runDaemonStart({ json: true });

    for (const probe of [waitForGatewayHealthyRestart, waitForGatewayHttpReadiness]) {
      expect(probe).toHaveBeenCalledWith(expect.objectContaining({ port: 19789 }));
    }
  });

  it("refuses to start when the Mac app's login item uses the same name", async () => {
    const message = "The OpenClaw app uses this file for Launch at Login";
    vi.spyOn(launchdRuntime, "assertNotMacAppLoginItem").mockRejectedValueOnce(new Error(message));

    await expect(runDaemonStart({ json: true })).rejects.toThrow(message);

    expect(waitForGatewayHealthyRestart).not.toHaveBeenCalled();
  });

  it("gives Windows start and restart the same cold-boot readiness allowance", async () => {
    mockProcessPlatform("win32");

    await runDaemonStart({ json: true });
    await runDaemonRestart({ json: true });

    expect(waitForGatewayHealthyRestart).toHaveBeenCalledTimes(2);
    const { deadlineMs } = resolveGatewayStartupTiming("win32");
    const attempts = Math.ceil(deadlineMs / DEFAULT_RESTART_HEALTH_DELAY_MS);
    for (const [options] of waitForGatewayHealthyRestart.mock.calls) {
      expect(options).toMatchObject({
        timeoutMs: deadlineMs,
        attempts,
        delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS,
      });
    }
    expect(waitForGatewayHttpReadiness).toHaveBeenCalledWith(
      expect.objectContaining({ attempts, delayMs: DEFAULT_RESTART_HEALTH_DELAY_MS }),
    );
  });

  it.each([
    { installedPort: 18789, preserveDefinition: false, updateMarker: undefined },
    { installedPort: 19789, preserveDefinition: false, updateMarker: undefined },
    { installedPort: 19789, preserveDefinition: true, updateMarker: "1" },
  ])(
    "checks the activated port $installedPort and listener ownership (preserve=$preserveDefinition, update=$updateMarker)",
    async ({ installedPort, preserveDefinition, updateMarker }) => {
      vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", updateMarker);
      readCliConfig.mockResolvedValue({ gateway: { port: 18789 } });
      service.readCommand.mockResolvedValue({
        programArguments: ["openclaw", "gateway", "--port", String(installedPort)],
      });
      mockRestart(preserveDefinition);

      await runDaemonRestart({ json: true });

      expect(waitForGatewayHealthyRestart).toHaveBeenCalledWith(
        expect.objectContaining({ port: installedPort }),
      );
      expect(
        requireMockCallArg(waitForGatewayHealthyRestart, "waitForGatewayHealthyRestart")
          .requireOwnedListener,
      ).toBe(!updateMarker);
    },
  );

  it("stops waiting for HTTP readiness when the Windows Gateway stays stopped", async () => {
    mockProcessPlatform("win32");
    const fail = vi.fn();
    const warnings: string[] = [];
    runServiceStart.mockImplementation(async ({ postStartCheck }) => {
      await postStartCheck({ warnings, fail });
    });
    waitForGatewayHealthyRestart.mockResolvedValue({
      healthy: false,
      runtime: { status: "stopped" },
      portUsage: { port: 18789, status: "free", listeners: [], hints: [] },
      staleGatewayPids: [],
      waitOutcome: "stopped-free",
    });
    const latest = { healthz: 200, readyz: 503 };
    const readiness = Promise.withResolvers<typeof latest>();
    waitForGatewayHttpReadiness.mockImplementation(({ signal, onObservation }) => {
      onObservation?.(latest);
      signal?.addEventListener(
        "abort",
        () => readiness.reject(new Error("aborted", { cause: signal.reason })),
        { once: true },
      );
      return readiness.promise;
    });

    const start = Promise.allSettled([runDaemonStart({ json: true })]);
    try {
      await vi.waitFor(() =>
        expect(fail).toHaveBeenCalledWith(
          expect.stringMatching(/service stayed stopped/),
          expect.any(Array),
        ),
      );
      expect(warnings).toContain("Gateway HTTP readiness: /healthz=200; /readyz=503.");
    } finally {
      readiness.resolve(latest);
      await start;
    }
  });

  it("gives retirement and replacement separate deadlines after expiry", async () => {
    mockProcessPlatform("darwin");
    const { deadlineMs } = resolveGatewayStartupTiming();
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    const start = { deadlineAt: 100, maintenancePid: 4242 };
    waitForGatewayHealthyRestart.mockResolvedValueOnce({
      waitOutcome: "stopped-free",
      staleConnection: "installation-replaced",
    });
    runServiceStart.mockImplementation(async ({ postStartCheck }) => {
      const check = { warnings: [], fail: vi.fn() };
      expect(
        await postStartCheck({ ...check, runningPid: 4242, target: "missing-entrypoint" }),
      ).toEqual({
        exitedPort: 18789,
      });
      clock.mockReturnValue(100 + deadlineMs);
      await postStartCheck({ ...check, target: "started" });
    });
    await withGatewayServiceInstallation({ start }, () => runDaemonStart({}));
    const nextDeadline = performance.now() + deadlineMs;
    expect(
      waitForGatewayHealthyRestart.mock.calls.map(([options]) => options.deadline.deadlineMs),
    ).toEqual([100 + deadlineMs, nextDeadline]);
    expect(waitForGatewayHttpReadiness).toHaveBeenCalledWith(
      expect.objectContaining({ deadlineAt: nextDeadline }),
    );
  });

  it("bounds the second service inspection by the remaining startup time", async () => {
    const held = new StateDatabaseAdmissionPendingError("/state.sqlite", "schema", 4242, true);
    const start = { deadlineAt: 45_000, maintenancePid: 4242 };
    const clock = vi.spyOn(performance, "now").mockReturnValue(44_000);
    service.readRuntime.mockImplementationOnce(
      async (_env, { timeoutMs }: { timeoutMs: number }) => {
        clock.mockReturnValue(performance.now() + timeoutMs);
        return { status: "running", pid: 4242 };
      },
    );
    const read = vi.fn().mockRejectedValueOnce(held);
    await expect(
      withGatewayServiceInstallation({ start }, () => readServiceStartupState(read, "start")),
    ).rejects.toBe(held);
    expect(performance.now()).toBe(start.deadlineAt);
  });

  it.each([
    new Error("validation read failed"),
    new StateDatabaseOfflineMaintenanceError("/state.sqlite", "another owner", 4243, true),
    new StateDatabaseAdmissionPendingError("/state.sqlite", "ownership could not be verified"),
  ])("preserves the latest failure after a managed lock: %s", async (failure) => {
    const held = new StateDatabaseAdmissionPendingError("/state.sqlite", "schema", 4242, true);
    service.readRuntime.mockResolvedValue({ status: "running", pid: 4242 });
    const owners = await import("../../infra/gateway-state-owner.js");
    const polled = Promise.withResolvers<void>();
    vi.spyOn(owners, "assertStateDatabaseAccessAllowed")
      .mockReturnValue(undefined)
      .mockImplementationOnce(() => {
        polled.resolve();
        throw held;
      });
    captureFailure();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const read = vi
        .fn()
        .mockRejectedValueOnce(held)
        .mockImplementationOnce(() => {
          vi.advanceTimersByTime(resolveGatewayStartupTiming().deadlineMs);
          throw failure;
        });
      const result = readServiceStartupState(read, "start").catch((error: unknown) => error);
      await polled.promise;
      await vi.advanceTimersByTimeAsync(250);
      expect(await result).toBe(failure);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["launch", 4242],
    ["supervisor", 4243],
    ["missing PID", undefined],
    ["replacement preflight", 4243],
    ["same PID preflight", 4242],
  ] as const)("shares readiness with the right Gateway after %s", async (scenario, pid) => {
    const core = await vi.importActual<typeof import("./lifecycle-core.js")>("./lifecycle-core.js");
    runServiceStart.mockImplementationOnce(core.runServiceStart);
    service.start.mockClear();
    service.readRuntime.mockResolvedValue({ status: "running", pid });
    const clock = vi.spyOn(performance, "now").mockReturnValue(500);
    const same = scenario === "same PID preflight";
    if (scenario === "launch") {
      service.readRuntime.mockResolvedValueOnce({ status: "stopped" });
    } else if (scenario.endsWith("preflight")) {
      const owners = await import("../../infra/gateway-state-owner.js");
      vi.spyOn(owners, "assertStateDatabaseAccessAllowed").mockReturnValue(undefined);
      const identity = await import("../../shared/pid-alive.js");
      vi.spyOn(identity, "isPidDefinitelyDead").mockReturnValue(!same);
      readConfigFileSnapshot
        .mockRejectedValueOnce(
          new StateDatabaseAdmissionPendingError("/state.sqlite", "schema", pid, true),
        )
        .mockImplementationOnce(async () => {
          clock.mockReturnValue(550);
          return { valid: true, config: {} };
        });
    }
    captureFailure();
    const start = { deadlineAt: same ? 600 : 400, maintenancePid: 4242 };
    await withGatewayServiceInstallation({ start }, () => runDaemonStart({ json: true }));
    expect(service.start).toHaveBeenCalledTimes(scenario === "launch" ? 1 : 0);
    expect(performance.now()).toBe(scenario.endsWith("preflight") ? 550 : 500);
    const deadlineAt = same ? 600 : 500 + resolveGatewayStartupTiming().deadlineMs;
    expect(waitForGatewayHealthyRestart.mock.calls[0]?.[0].deadline.deadlineMs).toBe(deadlineAt);
    expect(waitForGatewayHttpReadiness.mock.calls[0]?.[0].deadlineAt).toBe(deadlineAt);
  });

  it("reports still-starting when the same Gateway exhausts its deadline", async () => {
    const owners = await import("../../infra/gateway-state-owner.js");
    vi.spyOn(owners, "assertStateDatabaseAccessAllowed").mockReturnValue(undefined);
    service.readRuntime.mockResolvedValue({ status: "running", pid: 4242 });
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const health =
      await vi.importActual<typeof import("./restart-health.js")>("./restart-health.js");
    waitForGatewayHealthyRestart.mockImplementationOnce(health.waitForGatewayHealthyRestart);
    waitForGatewayHttpReadiness.mockResolvedValueOnce({ healthz: null, readyz: null });
    const fail = vi.fn();
    runServiceStart.mockImplementation(({ postStartCheck }) =>
      postStartCheck({ warnings: [], fail, runningPid: 4242, target: "already-running" }),
    );
    await withGatewayServiceInstallation({}, async () => {
      const held = new StateDatabaseOfflineMaintenanceError(
        "/state.sqlite",
        "maintenance",
        4242,
        true,
      );
      await readServiceStartupState(vi.fn().mockRejectedValueOnce(held), "start");
      clock.mockReturnValue(resolveGatewayStartupTiming().deadlineMs);
      await runDaemonStart({});
    });
    expect(fail).toHaveBeenCalledWith(
      "The Gateway is still starting.",
      ["openclaw gateway status --deep"],
      "still-starting",
    );
  });

  it.each([
    { outcome: "still-starting", code: 2, message: /still starting.*openclaw gateway status/ },
    { outcome: "stopped-free", runtime: "stopped", code: 1 },
    { outcome: "timeout", code: 1, message: "Gateway start timed out after 45s" },
    { outcome: "auth-rejected", code: 1, message: "Gateway start failed: the Gateway rejected" },
  ])("reports managed start $outcome with exit $code", async (testCase) => {
    const { outcome, runtime = "running", code, message } = testCase;
    mockProcessPlatform("linux");
    const { writeJson } = captureFailure();
    waitForGatewayHealthyRestart.mockResolvedValue({
      healthy: false,
      staleGatewayPids: [],
      runtime: { status: runtime, pid: 4242 },
      portUsage: { port: 18789, status: "busy", listeners: [], hints: [] },
      waitOutcome: outcome,
      elapsedMs: 45_000,
      ...(outcome === "still-starting" ? { startupPhase: "startup-sidecars" } : {}),
    });
    waitForGatewayHttpReadiness.mockResolvedValue({ healthz: 200, readyz: 503 });

    await expect(runDaemonStart({ json: true })).rejects.toThrow(`exit ${code}`);

    const response = writeJson.mock.calls[0]?.[0];
    expect(response).toMatchObject({ ok: false, action: "start" });
    if (message) {
      expect(response).toHaveProperty("error", expect.stringMatching(message));
    }
    if (outcome === "still-starting") {
      expect(response).toHaveProperty("result", "still-starting");
    } else {
      expect(response).not.toHaveProperty("result", "still-starting");
    }
    expect(response).toHaveProperty(
      "warnings",
      expect.arrayContaining(["Gateway HTTP readiness: /healthz=200; /readyz=503."]),
    );
  });

  it.each([
    { outcome: "stopped-free", reason: /service stayed stopped/, json: true, code: 1 },
    { outcome: "channel-errors", reason: /channel health checks failed/, json: true, code: 1 },
    { json: true, code: 2 },
    { json: false, code: 2 },
    { json: true, updateMarker: "1", code: 1 },
  ])(
    "reports restart readiness with the caller's response contract ($outcome, json=$json, update=$updateMarker)",
    async ({ outcome = "still-starting", reason, json, updateMarker, code: expectedExitCode }) => {
      const result = expectedExitCode === 2 ? "still-starting" : "restart-health-failed";
      vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", updateMarker);
      const { writeJson, exit } = captureFailure();
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      waitForGatewayHealthyRestart.mockResolvedValue({
        healthy: false,
        staleGatewayPids: [],
        runtime: { status: outcome === "stopped-free" ? "stopped" : "running", pid: 4242 },
        portUsage: {
          port: 18789,
          status: reason && outcome !== "stopped-free" ? "busy" : "free",
          listeners: reason && outcome !== "stopped-free" ? [{ pid: 4242 }] : [],
          hints: [],
        },
        waitOutcome: outcome,
        elapsedMs: reason ? 0 : 300_000,
        ...(reason ? {} : { startupPhase: "startup migration" }),
      });

      await expect(runDaemonRestart({ json })).rejects.toThrow(`exit ${expectedExitCode}`);

      expect(exit).toHaveBeenCalledExactlyOnceWith(expectedExitCode);
      if (reason) {
        expect(JSON.stringify(writeJson.mock.calls)).not.toMatch(/timed out/);
      }
      const message =
        reason ?? /still starting after 300s.*startup migration.*openclaw gateway status --deep/;
      if (json) {
        expect(writeJson).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            ok: false,
            action: "restart",
            result,
            error: expect.stringMatching(message),
            ...(reason
              ? { warnings: expect.arrayContaining([expect.stringMatching(reason)]) }
              : {}),
          }),
        );
      } else {
        expect(error).toHaveBeenCalledWith(expect.stringMatching(message));
        expect(writeJson).not.toHaveBeenCalled();
      }
      expect(
        JSON.stringify([...writeJson.mock.calls, ...log.mock.calls, ...error.mock.calls]),
      ).not.toMatch(/startup hang|crash loop|restart timed out/);
      expect(service.restart).not.toHaveBeenCalled();
      expect(terminateStaleGatewayPids).not.toHaveBeenCalled();
    },
  );
});
