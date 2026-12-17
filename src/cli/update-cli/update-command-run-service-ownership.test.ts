import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createTestConfigSnapshot } from "../../commands/test-runtime-config-helpers.js";
import * as daemonExec from "../../daemon/exec-file.js";
import * as scheduledTaskProbe from "../../daemon/schtasks-state-probe.js";
import { ServiceInspectionError } from "../../daemon/service-inspection-error.js";
import * as gatewayService from "../../daemon/service.js";
import {
  buildSystemdManagerPropertyOutput,
  buildSystemdUnitPropertyOutput,
  createMockGatewayService,
  mockSystemAccountHome,
} from "../../daemon/service.test-helpers.js";
import * as systemdExec from "../../daemon/systemd-exec.js";
import * as systemdScope from "../../daemon/systemd-scope.js";
import {
  readSystemdServiceExecStart,
  resolveSystemdUnitPath,
} from "../../daemon/systemd-service-files.js";
import { systemdManagerVersionProbe } from "../../daemon/systemd-user-bus.test-support.js";
import { writePackageRoot } from "../../infra/package-update-steps.test-support.js";
import * as updateCheck from "../../infra/update-check.js";
import { UPDATE_RUN_ID_ENV } from "../../infra/update-control-plane-sentinel.js";
import * as updateInstallStatus from "../../infra/update-install-status.js";
import { createRetainedUpdateRecovery } from "../../infra/update-retained-recovery.test-support.js";
import * as updateRunLedger from "../../infra/update-run-ledger.js";
import { createUpdateRun, getUpdateRun } from "../../infra/update-run-ledger.js";
import { loadUpdateRecovery } from "../../infra/update-run-recovery.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import * as shared from "./shared.js";
import { snapshotUpdateFixtureTree } from "./update-command-filesystem-snapshot.test-support.js";
import { prepareUpdateRestart } from "./update-command-restart-context.js";
import {
  admitUpdateCommandRun,
  prepareUpdateCommand,
  resolveUpdateCommandAdmissionEnv,
  resolveUpdateCommandAdmissionRoot,
} from "./update-command-run.js";
import { getNodeRuntimeFixture } from "./update-command-runtime-recovery.test-support.js";
import { maybeStopManagedServiceBeforeMutableUpdate } from "./update-command-service-maintenance.js";
import { collectServiceInspectionFailureFacts } from "./update-command-service-plan.js";
import * as servicePlan from "./update-command-service-plan.js";
import { updateCommand } from "./update-command.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

function createCommandResult(
  overrides: Partial<Awaited<ReturnType<typeof systemdExec.execBusctlUser>>> = {},
) {
  return { code: 0, termination: "exit" as const, stdout: "", stderr: "", ...overrides };
}

afterEach(async () => {
  await closeStateDatabaseForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function admissionHome(prefix: string) {
  const home = dirs.make(prefix);
  const callerState = path.join(home, ".openclaw-caller");
  const serviceState = path.join(home, ".openclaw-service");
  const profileEnv = (profile: string, state: string) => ({
    OPENCLAW_PROFILE: profile,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  });
  const callerOverrides = profileEnv("caller", callerState);
  const serviceOverrides = profileEnv("service", serviceState);
  for (const key of [
    "OPENCLAW_HOME",
    "OPENCLAW_SYSTEMD_UNIT",
    "OPENCLAW_LAUNCHD_LABEL",
    "OPENCLAW_WINDOWS_TASK_NAME",
    "OPENCLAW_SUPERVISOR_MODE",
    UPDATE_RUN_ID_ENV,
  ]) {
    vi.stubEnv(key, undefined);
  }
  for (const [key, value] of Object.entries({ HOME: home, ...callerOverrides })) {
    vi.stubEnv(key, value);
  }
  return { home, callerState, serviceState, callerOverrides, serviceOverrides };
}

it.each([
  "owned",
  "owned-command",
  "owned-command-channel",
  "owned-pending",
  "stale-install",
  "absent",
  "unloaded-local",
  "timeout",
  "unresolved-root",
  "native-rejection",
  "root-probe-error",
] as const)(
  "preserves verified ownership and warns on unavailable inspection (%s)",
  async (scenario) => {
    const serviceNode = getNodeRuntimeFixture().execPath;
    const { home, callerState, serviceState, callerOverrides, serviceOverrides } = admissionHome(
      "update-loaded-admission-",
    );
    const root = path.join(home, "package");
    const foreignRoot = path.join(home, "foreign");
    for (const packageRoot of [root, foreignRoot]) {
      fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
      fs.writeFileSync(path.join(packageRoot, "package.json"), '{"name":"openclaw"}');
      fs.writeFileSync(path.join(packageRoot, "dist", "entry.js"), "// fixture");
    }
    vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: home });
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", `unix:path=${path.join(home, "bus")}`);
    vi.spyOn(daemonExec, "execFileUtf8").mockImplementation(systemdManagerVersionProbe);
    const serviceEnv = { ...process.env, ...serviceOverrides };
    const runsCommand = scenario === "owned-command" || scenario === "owned-command-channel";
    if (runsCommand) {
      await writePackageRoot(root, "1.0.0");
      for (const [state, channel] of [
        [callerState, "stable"],
        [serviceState, scenario === "owned-command-channel" ? "stable" : "beta"],
      ] as const) {
        fs.mkdirSync(state, { mode: 0o700 });
        fs.writeFileSync(
          path.join(state, "openclaw.json"),
          JSON.stringify({ update: { channel }, database: { engine: "sqlite" } }),
        );
      }
      const { runId: previousRunId } = createUpdateRun({ trigger: "cli" }, { env: serviceEnv });
      updateRunLedger.finishUpdateRun(previousRunId, { status: "succeeded" }, { env: serviceEnv });
      await closeStateDatabaseForTest();
      vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
    }
    let pending: ReturnType<typeof createRetainedUpdateRecovery> | undefined;
    if (scenario === "owned-pending") {
      const runId = createUpdateRun({ trigger: "cli" }, { env: serviceEnv }).runId;
      const from = { root, nodePath: process.execPath, version: "1.0.0", buildId: null };
      pending = createRetainedUpdateRecovery(
        { runId, from, to: { ...from, version: "2.0.0" } },
        { env: serviceEnv },
      );
      await closeStateDatabaseForTest();
    }
    const sourcePath = resolveSystemdUnitPath(process.env);
    if (scenario === "unloaded-local") {
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(
        sourcePath,
        `[Service]\nExecStart=${serviceNode} ${root}/dist/entry.js gateway\n`,
      );
    }
    const snapshot = () =>
      snapshotUpdateFixtureTree(home).map((entry) =>
        pending && process.platform !== "win32" && entry[0] === path.relative(home, serviceState)
          ? entry.with(2, 0)
          : entry,
      );
    if (pending) {
      expect(fs.existsSync(path.join(serviceState, "tmp"))).toBe(false);
    }
    const before = snapshot();
    const nativeFailure = new Error("inspection-secret-canary");
    const rootFailure = new Error("installation classification failed");
    if (scenario === "root-probe-error") {
      vi.spyOn(updateCheck, "resolveUpdateInstallKind").mockRejectedValue(rootFailure);
    }
    const command =
      scenario === "unresolved-root"
        ? ["opaque-launcher"]
        : [
            serviceNode,
            path.join(scenario === "stale-install" ? foreignRoot : root, "dist", "entry.js"),
            "gateway",
          ];
    const bus = vi.spyOn(systemdExec, "execBusctlUser").mockImplementation(async (_env, args) => {
      if (scenario === "timeout") {
        return createCommandResult({
          code: 1,
          termination: "timeout",
          stderr: "inspection timed out",
        });
      }
      if (args.includes("UnitPath")) {
        return createCommandResult({
          stdout: JSON.stringify({ type: "as", data: [path.dirname(sourcePath)] }),
        });
      }
      if (scenario === "unloaded-local" && args.includes("GetUnitFileState")) {
        return createCommandResult({ stdout: JSON.stringify({ type: "s", data: ["disabled"] }) });
      }
      if (scenario === "absent" || scenario === "unloaded-local") {
        const unit = "openclaw-gateway-caller.service";
        return createCommandResult({
          code: 1,
          stderr: args.includes("GetUnitFileState")
            ? `Call failed: Unit file ${unit} does not exist.`
            : `Call failed: Unit ${unit} ${args.includes("GetUnit") ? "not loaded" : "not found"}.`,
        });
      }
      return createCommandResult({
        stdout:
          args.includes("GetUnit") || args.includes("LoadUnit")
            ? JSON.stringify({ type: "o", data: ["/org/freedesktop/systemd1/unit/gateway"] })
            : args.includes("FragmentPath")
              ? buildSystemdUnitPropertyOutput({ fragmentPath: sourcePath })
              : buildSystemdManagerPropertyOutput({
                  programArguments: command,
                  environment: Object.entries(serviceOverrides).map(
                    ([key, value]) => `${key}=${value}`,
                  ),
                }),
      });
    });
    if (scenario === "native-rejection") {
      bus.mockRejectedValue(nativeFailure);
    }
    const isLoaded = vi.fn(async () => true);
    const service = createMockGatewayService({
      isLoaded,
      readRuntime: async () => ({ status: "running", systemd: { managerUid: 2001 } }),
    });
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue({
      ...service,
      readCommand: (...args) => readSystemdServiceExecStart(...args),
    });
    const expectAdmitted = async (usesServiceState: boolean) => {
      const env = await resolveUpdateCommandAdmissionEnv({ opts: {}, root });
      const run = await admitUpdateCommandRun({ opts: {}, root, env });
      expect(run.env).toMatchObject(usesServiceState ? serviceOverrides : callerOverrides);
      expect(getUpdateRun(run.runId, { env: run.env })?.status).toBe("running");
    };
    if (runsCommand) {
      for (const [state, selectedRoot] of [
        [callerState, foreignRoot],
        [serviceState, root],
      ] as const) {
        const prefix = path.join(state, "git-install");
        fs.mkdirSync(prefix);
        fs.symlinkSync(selectedRoot, path.join(prefix, "openclaw"), "junction");
      }
      vi.stubEnv("OPENCLAW_UPDATE_PACKAGE_SPEC", undefined);
      vi.spyOn(scheduledTaskProbe, "probeScheduledTaskUpdateAccess").mockReturnValue({
        status: "missing",
      });
      vi.spyOn(updateInstallStatus, "resolveStartupInstallStatus").mockResolvedValue({
        root,
        status: { root, installKind: "package", packageManager: "npm" },
        installReceipt: null,
      });
      const registry = vi.spyOn(updateCheck, "resolveNpmChannelTag").mockResolvedValue({
        tag: "beta",
        version: null,
        error: "fixture target unavailable",
      });
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const callerBefore = snapshotUpdateFixtureTree(callerState);
      const exitCode = process.exitCode;
      try {
        await updateCommand({
          yes: true,
          json: true,
          restart: false,
          timeout: "30",
          ...(scenario === "owned-command-channel" ? { channel: "beta" } : {}),
        });
        expect(registry).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ channel: "beta" }),
        );
        expect(output).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: "failed", reason: "no-target" }),
        );
        const run = output.mock.calls[0]![0] as { runId: string };
        expect(getUpdateRun(run.runId, { env: serviceEnv })).toMatchObject({
          status: "failed",
          reason: "no-target",
        });
        expect(process.exitCode).toBe(1);
        expect(process.env).toMatchObject(callerOverrides);
        await closeStateDatabaseForTest();
        expect(snapshotUpdateFixtureTree(callerState)).toEqual(callerBefore);
        expect(
          JSON.parse(fs.readFileSync(serviceOverrides.OPENCLAW_CONFIG_PATH, "utf8")),
        ).toMatchObject({
          update: { channel: scenario === "owned-command-channel" ? "stable" : "beta" },
        });
        expect(fs.readdirSync(path.join(serviceState, "git-install", "releases"))).toEqual([]);
      } finally {
        process.exitCode = exitCode;
      }
      expect(
        fs.existsSync(resolveOpenClawStateSqlitePath({ ...process.env, ...callerOverrides })),
      ).toBe(false);
    } else if (
      scenario === "owned" ||
      scenario === "owned-pending" ||
      scenario === "stale-install" ||
      scenario === "absent"
    ) {
      const usesServiceState = scenario !== "absent";
      await expectAdmitted(usesServiceState);
      expect(fs.existsSync(path.join(usesServiceState ? callerState : serviceState, "state"))).toBe(
        false,
      );
      if (pending) {
        expect(loadUpdateRecovery(pending.runId, { env: serviceEnv })).toEqual(pending);
        expect(fs.existsSync(path.join(serviceState, "tmp"))).toBe(false);
      }
    } else if (scenario === "root-probe-error") {
      const admission = resolveUpdateCommandAdmissionEnv({ opts: {}, root }).then((env) =>
        admitUpdateCommandRun({ opts: {}, root, env }),
      );
      await expect(admission).rejects.toBe(rootFailure);
      await closeStateDatabaseForTest();
      expect(snapshot()).toEqual(before);
    } else {
      expect(await servicePlan.resolveManagedServicePackageUpdatePlan({ root })).toEqual({
        rootRedirect: null,
        serviceUnitTarget: "no service entrypoint found",
      });
      await expectAdmitted(false);
      expect(fs.existsSync(serviceState)).toBe(false);

      const inspected = await maybeStopManagedServiceBeforeMutableUpdate({
        root,
        updateInstallKind: "package",
        shouldRestart: true,
        jsonMode: true,
        phase: "inspect",
      });
      expect(inspected.serviceUpdateVerdict).toMatchObject({
        kind: "unavailable",
        message: expect.stringContaining("Gateway service inspection is unavailable"),
      });
      expect([
        inspected.blockMessage,
        inspected.serviceMutationAllowed,
        inspected.stopped,
        inspected.serviceEnv,
        inspected.serviceDefinitionEnv,
        inspected.serviceNodeRunner,
      ]).toEqual([undefined, false, false, undefined, undefined, undefined]);
      const advisory = inspected.serviceMutationSkipMessage;
      expect(advisory).toContain("automatic service restart was skipped");
      expect(advisory).toContain("openclaw --profile caller gateway stop");
      expect(advisory).toContain("openclaw --profile caller update repair");
      expect(advisory).toContain("recorded service definition was left unchanged");
      expect(advisory).toContain("openclaw gateway status --deep");
      const facts = collectServiceInspectionFailureFacts(inspected.serviceUpdateVerdict);
      expect(facts).toEqual([
        expect.objectContaining({
          check: "managed-service",
          code:
            scenario === "timeout"
              ? "systemd-inspection-deadline-exceeded"
              : "service-inspection-unavailable",
          message: expect.stringContaining(
            scenario === "timeout"
              ? "The systemd manager inspection deadline expired"
              : "Gateway service inspection is unavailable",
          ),
        }),
      ]);
      expect(JSON.stringify({ inspected, facts })).not.toContain("inspection-secret-canary");
      expect(
        snapshot().filter(
          ([name]) => name !== ".openclaw-caller" && !String(name).startsWith(".openclaw-caller/"),
        ),
      ).toEqual(before);
    }
    if (scenario === "unloaded-local") {
      const unchanged = snapshot();
      vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "openclaw-caller.service");
      vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
      await expect(prepareUpdateCommand({ dryRun: true })).rejects.toThrow(
        "Unset OPENCLAW_SYSTEMD_UNIT in your shell",
      );
      await expect(resolveUpdateCommandAdmissionEnv({ opts: {}, root })).rejects.toThrow(
        "Unset OPENCLAW_SYSTEMD_UNIT in your shell",
      );
      isLoaded.mockRejectedValue(new Error("user manager unavailable"));
      await expect(prepareUpdateCommand({ dryRun: true })).rejects.toThrow(
        "Unset OPENCLAW_SYSTEMD_UNIT in your shell",
      );
      expect(snapshot()).toEqual(unchanged);
    }
    for (const method of ["stage", "install", "uninstall", "start", "stop", "restart"] as const) {
      expect(service[method]).not.toHaveBeenCalled();
    }
    if (scenario === "root-probe-error") {
      expect(bus).not.toHaveBeenCalled();
    } else {
      expect(bus).toHaveBeenCalled();
    }
    expect(bus.mock.calls.every(([, args]) => !args.includes("LoadUnit"))).toBe(true);
  },
);

it("admits a saved legacy unit only on the matching profile's discovered user service", async () => {
  const { home, callerOverrides } = admissionHome("update-legacy-unit-");
  const root = path.join(home, "package");
  const programArguments = [
    getNodeRuntimeFixture().execPath,
    path.join(root, "dist", "index.js"),
    "gateway",
  ];
  await writePackageRoot(root, "1.0.0");
  mockProcessPlatform("linux");
  mockSystemAccountHome();
  const legacy = "openclaw-caller.service";
  const current = "openclaw-gateway-caller.service";
  const environment = { ...callerOverrides, OPENCLAW_SYSTEMD_UNIT: legacy };
  const command: gatewayService.GatewayServiceCommandConfig = { programArguments, environment };
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
    createMockGatewayService({
      readCommand: async () => command,
      isLoaded: async () => true,
      readRuntime: async () => ({ status: "running", systemd: { managerUid: 2001 } }),
    }),
  );
  const read = gatewayService.readGatewayServiceState;
  const admit = (unitName: string, callerUnit?: string) => {
    vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", callerUnit);
    const unitPath = resolveSystemdUnitPath({ ...process.env, OPENCLAW_SYSTEMD_UNIT: unitName });
    const user = { scope: "user" as const, unitName, unitPath };
    vi.spyOn(systemdScope, "findSystemdGatewayScope").mockResolvedValue(user);
    vi.spyOn(gatewayService, "readGatewayServiceState").mockImplementation((service, args) =>
      read(service, {
        ...args,
        systemdInstallation: { kind: "user", user },
      }),
    );
    return resolveUpdateCommandAdmissionEnv({ opts: {}, root });
  };
  await expect(admit(legacy)).resolves.toMatchObject(environment);
  await expect(admit(legacy, legacy)).resolves.toMatchObject(environment);
  const inspected = await maybeStopManagedServiceBeforeMutableUpdate({
    root,
    updateInstallKind: "package",
    shouldRestart: true,
    phase: "inspect",
    jsonMode: true,
  });
  expect(inspected).toMatchObject({
    inspected: true,
    serviceUpdateVerdict: { kind: "owned" },
    serviceEnv: { OPENCLAW_SYSTEMD_UNIT: legacy },
  });
  const restart = await prepareUpdateRestart(
    {
      root,
      shouldRestart: true,
      preManagedServiceStop: inspected,
      result: { status: "ok", mode: "npm", root, steps: [], durationMs: 0 },
      updateStepTimeoutMs: 5000,
      assertCurrent: () => {},
    },
    createTestConfigSnapshot({}),
  );
  expect(restart).toMatchObject({
    serviceMutationAllowed: true,
    gatewayServiceEnv: { OPENCLAW_SYSTEMD_UNIT: legacy },
  });
  const output = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
  command.managedOverrides = { launcher: "command" };
  await expect(updateCommand({ dryRun: true })).rejects.toMatchObject({ code: 1 });
  expect(output).toHaveBeenCalledExactlyOnceWith(
    "A systemd drop-in replaces this profile’s startup command. The service was left unchanged.\nNext: Check the ExecStart override before updating.",
  );
  delete command.managedOverrides;
  await expect(admit(current)).rejects.toThrow("OPENCLAW_SYSTEMD_UNIT");
  await expect(admit(current, current)).rejects.toThrow("OPENCLAW_SYSTEMD_UNIT");
  environment.OPENCLAW_SYSTEMD_UNIT = current;
  await expect(admit(legacy, legacy)).rejects.toThrow("OPENCLAW_SYSTEMD_UNIT in the service file");
  await expect(admit(current, legacy)).rejects.toThrow("Unset OPENCLAW_SYSTEMD_UNIT in your shell");
  output.mockClear();
  await expect(updateCommand({ dryRun: true })).rejects.toMatchObject({ code: 1 });
  expect(output).toHaveBeenCalledExactlyOnceWith(
    "The service name in your shell doesn't match the installed service.\nNext: Unset OPENCLAW_SYSTEMD_UNIT in your shell and try again.",
  );
  environment.OPENCLAW_SYSTEMD_UNIT = "openclaw-other.service";
  await expect(admit(environment.OPENCLAW_SYSTEMD_UNIT)).rejects.toThrow("OPENCLAW_SYSTEMD_UNIT");
});

const unmask = "systemctl --user unmask openclaw-gateway.service";
const maskedRefusal = {
  reason: "masked" as const,
  message: `Service masked; run \`${unmask}\`, then retry.`,
};
it.each([
  { platform: "linux", outcome: "unavailable" },
  { platform: "linux", outcome: "conflict" },
  { platform: "linux", outcome: "masked" },
  { platform: "darwin", outcome: "conflict" },
  { platform: "darwin", outcome: "redirect" },
] as const)(
  "preserves service admission authority ($platform, $outcome)",
  async ({ platform, outcome }) => {
    const serviceNode = getNodeRuntimeFixture().execPath;
    vi.spyOn(updateRunLedger, "reconcileAbandonedUpdateRunsAsync").mockResolvedValue([]);
    const { home, callerState, serviceState, serviceOverrides } = admissionHome(
      "update-service-admission-",
    );
    const callerRoot = path.join(home, "caller-package");
    const serviceRoot = path.join(home, "service-package");
    await Promise.all([callerRoot, serviceRoot].map((root) => writePackageRoot(root, "1.0.0")));
    vi.stubEnv("OPENCLAW_UPDATE_POST_CORE", undefined);
    if (outcome === "redirect") {
      openOpenClawStateDatabase({
        env: { ...process.env, OPENCLAW_STATE_DIR: serviceState },
      });
      await closeStateDatabaseForTest();
    }
    mockProcessPlatform(platform);
    mockSystemAccountHome();
    vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(callerRoot);
    const native = createMockGatewayService({
      isLoaded: async () => {
        if (outcome === "unavailable") {
          throw new ServiceInspectionError("service-manager-unavailable");
        }
        return true;
      },
      readRuntime: async () =>
        outcome === "unavailable"
          ? { status: "unknown", inspectionReason: "service-manager-unavailable" }
          : {
              status: "running",
              systemd: {
                managerUid: 2001,
                ...(outcome === "masked" ? { startRefusal: maskedRefusal } : {}),
              },
            },
      readCommand: async () => ({
        programArguments: [serviceNode, path.join(serviceRoot, "dist", "index.js"), "gateway"],
        environment: {
          ...serviceOverrides,
          ...(outcome === "conflict"
            ? platform === "linux"
              ? { OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-other.service" }
              : { OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.other" }
            : {}),
        },
      }),
    });
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(native);
    if (outcome === "conflict" || outcome === "masked") {
      await expect(prepareUpdateCommand({ dryRun: true })).rejects.toBeInstanceOf(
        servicePlan.GatewayServiceUpdateOwnershipError,
      );
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const exit = await updateCommand({ dryRun: outcome !== "masked", json: true }).catch(
        (error: unknown) => error,
      );
      expect(exit).toBeInstanceOf(ExitError);
      expect(exit).toMatchObject({ code: 1 });
      expect(output).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "error",
          reason: "managed-service-preflight",
        }),
      );
      if (outcome === "masked") {
        expect(JSON.stringify(output.mock.calls)).toContain(unmask);
      }
      await expect(fs.promises.stat(callerState)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.promises.stat(serviceState)).rejects.toMatchObject({ code: "ENOENT" });
      expect(native.stop).not.toHaveBeenCalled();
      expect(native.install).not.toHaveBeenCalled();
      return;
    }
    const prepared = await prepareUpdateCommand({ dryRun: true });
    const root = resolveUpdateCommandAdmissionRoot(prepared);
    expect(prepared.discoveredRoot).toBe(callerRoot);
    expect(prepared.servicePlan?.rootRedirect).toBeNull();
    expect(prepared.servicePlan?.serviceRoot).toBe(
      outcome === "unavailable" ? undefined : serviceRoot,
    );
    const env = await resolveUpdateCommandAdmissionEnv({ root, opts: {} });
    expect(root).toBe(outcome === "unavailable" ? callerRoot : serviceRoot);
    expect(env.OPENCLAW_STATE_DIR).toBe(outcome === "unavailable" ? callerState : serviceState);
    const run = await admitUpdateCommandRun({ opts: {}, root, env });
    expect(run.env.OPENCLAW_STATE_DIR).toBe(env.OPENCLAW_STATE_DIR);
    if (outcome === "unavailable") {
      const inspected = await maybeStopManagedServiceBeforeMutableUpdate({
        root,
        updateInstallKind: "package",
        shouldRestart: true,
        phase: "inspect",
        jsonMode: true,
      });
      expect(inspected.serviceUpdateVerdict).toMatchObject({
        kind: "unavailable",
        inspectionReason: "service-manager-unavailable",
        message: expect.stringContaining("openclaw --profile caller gateway stop"),
      });
      expect(inspected.blockMessage).toBeUndefined();
      expect(inspected.serviceEnv).toBeUndefined();
      await expect(fs.promises.stat(serviceState)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(native.stop).not.toHaveBeenCalled();
    expect(native.install).not.toHaveBeenCalled();
  },
);
