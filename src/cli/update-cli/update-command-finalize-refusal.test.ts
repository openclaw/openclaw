import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as doctorMaintenance from "../../commands/doctor-maintenance.js";
import { SystemdInspectionTimeout } from "../../daemon/service-inspection-error.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import {
  readDeferredPluginMigrations,
  recordDeferredPluginMigrations,
} from "../../infra/deferred-plugin-migrations.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import * as gatewayLock from "../../infra/gateway-lock.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../../infra/gateway-shutdown-budget.js";
import { GatewayStateOwnerContentionError } from "../../infra/gateway-state-owner-errors.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import * as ports from "../../infra/ports-inspect.js";
import { SqliteSnapshotCleanupError } from "../../infra/sqlite-lifecycle-errors.js";
import * as updateCheck from "../../infra/update-check.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import {
  adoptUpdateRun,
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  listUpdateRuns,
} from "../../infra/update-run-ledger.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
} from "../../process/exec-result.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import * as utils from "../../utils.js";
import * as restartHealth from "../daemon-cli/restart-health.js";
import { formatCliFailureLines } from "../failure-output.js";
import * as shared from "./shared.js";
import { cleanupUpdateCommandTest } from "./update-command-cleanup.test-support.js";
import * as recovery from "./update-command-failure-recovery.js";
import { updateFinalizeCommand } from "./update-command-finalize.js";
import * as freshDoctor from "./update-command-fresh-doctor.js";
import {
  prepareFinalizationPackage,
  validConfigSnapshot,
} from "./update-command-lifecycle.test-support.js";
import * as plugins from "./update-command-plugins.js";
import * as sourceRuntime from "./update-command-runtime.js";
import type { PreManagedServiceStop } from "./update-command-service-maintenance.js";
import * as servicePlan from "./update-command-service-plan.js";
import { updateRepairCommand } from "./update-repair-command.js";

const native = vi.hoisted(() => ({
  events: [] as string[],
  inspecting: false,
  stopped: false,
  contend: true,
  elapsedMs: 0,
  root: "",
  realOwner: false,
  leaseMissing: false,
  leaseError: undefined as Error | undefined,
  blockCode: undefined as string | undefined,
}));
vi.mock("../../config/paths.js", async (original) => ({
  ...(await original<typeof import("../../config/paths.js")>()),
  isDefaultInstallIdentity: () => true,
}));
vi.mock("../../commands/doctor-service-repair-policy.js", async (original) => ({
  ...(await original<typeof import("../../commands/doctor-service-repair-policy.js")>()),
  shouldManageGatewayService: async () => true,
  isServiceRepairExternallyManaged: () => false,
}));
vi.mock("../../infra/gateway-owner-lease.js", async (original) => ({
  ...(await original<typeof import("../../infra/gateway-owner-lease.js")>()),
  readGatewayOwnerLease: () =>
    native.inspecting && !native.stopped && !native.leaseMissing
      ? { state: "live", mode: "supervised", pid: 4242 }
      : undefined,
}));
vi.mock("../../commands/doctor-maintenance-inspection.js", async (original) => ({
  ...(await original<typeof import("../../commands/doctor-maintenance-inspection.js")>()),
  readDoctorGatewayOwnerLease: async () => {
    if (native.leaseError) {
      throw native.leaseError;
    }
    return native.inspecting && !native.stopped && !native.leaseMissing
      ? { state: "live", mode: "supervised", pid: 4242 }
      : undefined;
  },
}));
vi.mock("../../infra/gateway-state-owner.js", async (original) => {
  const actual = await original<typeof import("../../infra/gateway-state-owner.js")>();
  return {
    ...actual,
    acquireGatewayStateOwner: (params: Parameters<typeof actual.acquireGatewayStateOwner>[0]) => {
      if (!native.realOwner && native.inspecting && (!native.stopped || native.contend)) {
        native.events.push(native.stopped ? "non-serving-holder" : "running-holder");
        throw new actual.GatewayStateOwnerContentionError(params.databasePath);
      }
      return actual.acquireGatewayStateOwner(params);
    },
  };
});
vi.mock("./update-command-service-maintenance.js", async (original) => {
  const actual = await original<typeof import("./update-command-service-maintenance.js")>();
  return {
    ...actual,
    maybeStopManagedServiceBeforeMutableUpdate: async (
      params: Parameters<typeof actual.maybeStopManagedServiceBeforeMutableUpdate>[0],
    ) => {
      native.inspecting = true;
      if (native.realOwner) {
        return actual.maybeStopManagedServiceBeforeMutableUpdate(params);
      }
      if (params.phase !== "inspect") {
        if (native.blockCode) {
          return {
            stopped: false,
            inspected: true,
            blockMessage: "Synthetic managed-service refusal before stopping the Gateway.",
            blockFailureFacts: [{ check: "managed-service", code: native.blockCode }],
          };
        }
        native.stopped = true;
        native.elapsedMs += GATEWAY_SERVICE_STOP_TIMEOUT_MS;
        native.events.push("stop-verified");
      }
      const before: PreManagedServiceStop = {
        stopped: native.stopped,
        inspected: true,
        runtimeInspected: true,
        running: !native.stopped,
        offline: native.stopped,
        serviceEnv: { ...process.env },
        serviceUpdateVerdict: {
          kind: "owned",
          root: native.root,
          fingerprint: "fixture-service",
          refreshDefinition: false,
        },
      };
      if (native.stopped) {
        params.onStopped?.(before);
      }
      return before;
    },
    revalidateManagedGatewayServiceAfterUpdate: async () => ({ kind: "owned", root: native.root }),
  };
});
vi.mock("../../daemon/service.js", async (original) => ({
  ...(await original<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: () => ({
    readCommand: async () => null,
    readRuntime: async () => ({ status: "stopped", missingUnit: true }),
    isLoaded: async () => false,
    restart: async () => {
      native.events.push("restart");
      native.stopped = false;
    },
  }),
  readGatewayServiceState: async () => {
    if (native.realOwner) {
      throw new SystemdInspectionTimeout("systemctl --user show");
    }
    return {
      env: { ...process.env },
      command: null,
      loadState: { status: "loaded" },
      runtime: { status: "stopped" },
    };
  },
}));
vi.mock("../../daemon/service-operation-lock.js", () => ({
  withGatewayServiceOperationLock: async (
    _env: unknown,
    run: (assertCurrent: () => void) => Promise<unknown>,
  ) => run(() => {}),
}));
vi.mock("../daemon-cli/restart-health.js", async (original) => ({
  ...(await original<typeof import("../daemon-cli/restart-health.js")>()),
  waitForGatewayHealthyRestart: async () => {
    native.events.push("restart-verified");
    return { outcome: native.stopped ? "failed" : "ready", healthy: !native.stopped };
  },
  renderRestartDiagnostics: () => [],
}));
vi.mock("./update-command-service-plan.js", async (original) => ({
  ...(await original<typeof import("./update-command-service-plan.js")>()),
  resolveUpdatedGatewayRestartPort: async () => 19483,
}));
vi.mock("./update-command-triage.js", () => ({
  withUpdateFailureTriage: async (_opts: unknown, _target: unknown, run: () => Promise<void>) =>
    run(),
}));
vi.mock("../../infra/update-candidate-state.sizes.js", () => ({
  readUpdateStateDatabaseSizes: async () => [],
}));
vi.mock("./update-command-config-snapshot.js", () => ({
  createUpdateConfigSnapshot: async () => {},
}));
vi.mock("../../config/config.js", async (original) => ({
  ...(await original<typeof import("../../config/config.js")>()),
  readConfigFileSnapshot: async () => validConfigSnapshot,
}));

const dirs = useStateDatabaseTempDirs();
const pending = {
  pluginId: "synthetic-retained-state",
  reason: "Retained migration inputs are still pending.",
  command: "openclaw doctor --fix",
  requiresStateMigration: true as const,
};

const repairOptions = { json: true, yes: true, deferCompletionCache: true };

beforeEach(async () => {
  const base = dirs.make("finalize-refusal-");
  vi.stubEnv("HOME", base);
  vi.stubEnv("USERPROFILE", base);
  vi.stubEnv("OPENCLAW_HOME", undefined);
  mockSystemAccountHome();
  native.root = path.join(base, "package");
  native.realOwner = false;
  native.leaseMissing = false;
  native.leaseError = undefined;
  native.blockCode = undefined;
  await fs.mkdir(native.root);
  await prepareFinalizationPackage(native.root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(base, ".openclaw"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(base, ".openclaw", "openclaw.json"));
  vi.spyOn(recovery, "verifyUpdateFailureRecovery").mockImplementation(
    async ({ result }) => result,
  );
  for (const key of [
    "OPENCLAW_UPDATE_RUN_ID",
    "OPENCLAW_UPDATE_RUN_HANDOFF",
    "OPENCLAW_UPDATE_POST_CORE",
    "OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION",
  ]) {
    vi.stubEnv(key, undefined);
  }
  native.events = [];
  native.inspecting = false;
  native.stopped = false;
  native.contend = true;
  native.elapsedMs = 0;
  vi.spyOn(performance, "now").mockImplementation(() => native.elapsedMs);
  await recordDeferredPluginMigrations({ pending: [pending] });
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(native.root);
  vi.spyOn(freshDoctor, "runUpdateFinalizationDoctorInFreshProcess").mockResolvedValue(undefined);
  vi.spyOn(plugins, "updatePluginsAfterCoreUpdate");
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
});

afterEach(cleanupUpdateCommandTest);

it("keeps repair pending with a real state owner and unavailable systemd inspection", async () => {
  native.realOwner = true;
  const createdAt = "2026-10-19T12:00:00.000Z";
  const owner = acquireGatewayStateOwner({
    databasePath: path.join(process.env.OPENCLAW_STATE_DIR!, "state", "openclaw.sqlite"),
    payload: {
      pid: process.pid,
      processNamespace: readGatewayLockProcessNamespace(),
      role: "gateway",
      createdAt,
      configPath: process.env.OPENCLAW_CONFIG_PATH!,
      port: 19483,
      startTime: getFileLockProcessStartTime(process.pid) ?? undefined,
    },
  });
  try {
    await expect(updateRepairCommand(repairOptions)).rejects.toEqual(new ExitError(2));
    const output = [
      ...vi.mocked(defaultRuntime.error).mock.calls,
      ...vi.mocked(defaultRuntime.log).mock.calls,
    ]
      .flat()
      .join("\n");
    expect(output).toContain(`pid ${process.pid}`);
    expect(output).toContain(createdAt);
    expect(output).toContain("Stalled check: systemctl --user show.");
    expect(output).toContain("openclaw gateway stop");
    expect(output).toContain("openclaw update repair");
    expect(output).not.toContain("manually");
    expect(readDeferredPluginMigrations()).toEqual([pending]);
    expect(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).not.toHaveBeenCalled();
    owner.assertCurrent();
  } finally {
    owner.release();
  }
});

it.each([true, false])(
  "restores a stopped service and reports pending repair (json=%s)",
  async (json) => {
    vi.stubEnv("OPENCLAW_PROFILE", "repair-test");
    const nextAction =
      "Stop the Gateway through its service owner (`openclaw --profile repair-test gateway stop --force` for the managed service), stop other OpenClaw processes using this state, then rerun `openclaw --profile repair-test update repair`.";
    const old = createUpdateRun({ trigger: "cli" });
    const history = finishUpdateRun(old.runId, { status: "failed", reason: "abandoned" });
    await expect(updateRepairCommand({ ...repairOptions, json })).rejects.toEqual(new ExitError(2));
    expect(native.events).toEqual([
      "running-holder",
      "stop-verified",
      "non-serving-holder",
      "non-serving-holder",
      "restart",
      "restart-verified",
    ]);
    expect(native.elapsedMs).toBe(GATEWAY_SERVICE_STOP_TIMEOUT_MS);
    if (json) {
      expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "warning",
          nextAction,
          postUpdate: {
            doctor: {
              status: "warning",
              warnings: [
                expect.stringContaining("update repair"),
                expect.stringContaining("GatewayStateOwnerContentionError"),
              ],
            },
          },
        }),
      );
    } else {
      expect(defaultRuntime.log).toHaveBeenCalledWith(
        expect.stringContaining("Doctor maintenance remains pending."),
      );
      expect(defaultRuntime.log).toHaveBeenCalledWith(expect.stringContaining(nextAction));
    }
    const run = listUpdateRuns()[0]!;
    expect(run).toMatchObject({
      status: "skipped",
      reason: "doctor-maintenance-pending",
      origin: { nextAction },
    });
    expect(run.steps).toContainEqual(
      expect.objectContaining({ step: "warning:finalize:doctor:0", status: "completed" }),
    );
    expect(run.steps.some((step) => step.status === "failed")).toBe(false);
    expect(getUpdateRun(old.runId)).toEqual(history);
    expect(readDeferredPluginMigrations()).toEqual([pending]);
    expect(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).not.toHaveBeenCalled();
    expect(plugins.updatePluginsAfterCoreUpdate).not.toHaveBeenCalled();
  },
);

it("reports retained update custody beside deferred Doctor maintenance", async () => {
  const retained = {
    nextAction: "Cancelled update custody still blocks the next update.",
    retainedUpdateCustody: {
      key: native.root,
      owner: "original-owner",
      leaseVersion: 4,
      lastActivityAt: "2026-10-17T01:52:32.724Z",
      reason: "Synthetic retained custody",
    },
  };

  await expect(updateFinalizeCommand(repairOptions, [], undefined, retained)).rejects.toEqual(
    new ExitError(2),
  );

  expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      status: "warning",
      nextAction: expect.stringMatching(
        /gateway stop --force.*update repair.*Cancelled update custody still blocks/u,
      ),
      retainedUpdateCustody: retained.retainedUpdateCustody,
    }),
  );
});

function printedOutput() {
  return [
    ...vi.mocked(defaultRuntime.error).mock.calls,
    ...vi.mocked(defaultRuntime.log).mock.calls,
    ...vi.mocked(defaultRuntime.writeJson).mock.calls.map((call) => JSON.stringify(call)),
  ]
    .flat()
    .join("\n");
}

function refuseUnconfirmedHolder() {
  vi.spyOn(gatewayLock, "acquireGatewayLock").mockRejectedValue(
    new gatewayLock.GatewayLockError(
      "lock",
      new GatewayStateOwnerContentionError(
        "/synthetic/openclaw.sqlite",
        undefined,
        "recovery steps",
        { pid: 42, role: "gateway" },
        "unconfirmed",
      ),
    ),
  );
}

it.each([
  ["read failure", Object.assign(new Error("permission denied"), { code: "EACCES" })],
  ["snapshot cleanup failure", new Error("snapshot cleanup did not finish")],
  [
    "read and snapshot cleanup failure",
    new AggregateError(
      [new Error("permission denied"), new SqliteSnapshotCleanupError("snapshot is busy")],
      "Shared-state read and cleanup failed",
    ),
  ],
])("reports the unconfirmed holder and the owner lease %s", async (_name, leaseError) => {
  refuseUnconfirmedHolder();
  native.leaseError = leaseError;

  await expect(updateRepairCommand(repairOptions)).rejects.toEqual(new ExitError(2));

  expect(native.stopped).toBe(false);
  expect(printedOutput()).toContain("recovery steps");
  expect(printedOutput()).toContain(leaseError.message);
  expect(printedOutput()).not.toMatch(/gateway stop|stop the gateway/iu);
});

it("keeps an unsettled process cleanup unsafe beside an unconfirmed holder", async () => {
  refuseUnconfirmedHolder();
  const cleanup = new CommandProcessCleanupError();
  native.leaseError = cleanup;

  const error = await updateRepairCommand(repairOptions).catch((cause: unknown) => cause);

  expect(error).not.toEqual(new ExitError(2));
  expect(hasCommandProcessCleanupError(error)).toBe(true);
  expect(native.stopped).toBe(false);
});

it("keeps the unconfirmed refusal when Doctor cannot reread the Gateway lock", async () => {
  native.leaseMissing = true;
  refuseUnconfirmedHolder();
  const reread = vi
    .spyOn(gatewayLock, "readActiveGatewayLockIdentity")
    .mockRejectedValue(new gatewayLock.GatewayLockError("identity could not be verified"));

  const error = await updateRepairCommand(repairOptions).catch((cause: unknown) => cause);
  const lines = formatCliFailureLines({ title: "The CLI command failed.", error });
  const output = [...lines, printedOutput()].join("\n");

  expect(error).toMatchObject({
    refusal: { kind: "data-at-risk", reason: "gateway-state-unverified" },
  });
  expect(reread).toHaveBeenCalled();
  expect(native.stopped).toBe(false);
  expect(output).toContain("recovery steps");
  expect(output).toContain("identity could not be verified");
  expect(output).not.toMatch(/gateway stop|stop the gateway/iu);
});

it("prints no stop advice for an unconfirmed holder reported by a fresh Doctor", async () => {
  inheritUpdateRun();
  vi.mocked(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).mockRejectedValueOnce(
    new DoctorMaintenanceRefusalError("recovery steps", {
      kind: "deferred",
      reason: "coordinator-contention",
      holder: "unconfirmed",
    }),
  );

  await expect(updateFinalizeCommand(repairOptions)).resolves.toBeUndefined();

  expect(printedOutput()).toContain("recovery steps");
  expect(printedOutput()).not.toMatch(/gateway stop|stop the gateway/iu);
});

function inheritUpdateRun() {
  const run = createUpdateRun({ trigger: "cli" });
  adoptUpdateRun(run.runId);
  vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", run.runId);
  return run;
}

it.each(["coordinator-contention", "admission-unavailable"] as const)(
  "keeps deferred finalization successful for an inherited update driver (%s)",
  async (reason) => {
    const run = inheritUpdateRun();
    vi.mocked(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).mockRejectedValueOnce(
      new DoctorMaintenanceRefusalError("Synthetic maintenance contention", {
        kind: "deferred",
        reason,
      }),
    );

    await expect(updateFinalizeCommand(repairOptions)).resolves.toBeUndefined();

    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "warning",
        coreUpdate: "pending",
        nextAction: expect.stringContaining("openclaw update repair"),
        postUpdate: { doctor: { status: "warning", warnings: expect.any(Array) } },
      }),
    );
    expect(recovery.verifyUpdateFailureRecovery).not.toHaveBeenCalled();
    expect(getUpdateRun(run.runId)?.verification.rollbackOutcome).toBeUndefined();
    expect(getUpdateRun(run.runId)?.status).toBe("running");
    expect(readDeferredPluginMigrations()).toEqual([pending]);
    expect(plugins.updatePluginsAfterCoreUpdate).not.toHaveBeenCalled();
  },
);

it.each([
  "inside-gateway-process-tree",
  "inside-triage-process-tree",
  "service-definition-changed",
])("retains the managed-service refusal through repair history and reports (%s)", async (code) => {
  native.blockCode = code;
  await expect(updateRepairCommand({ json: true, yes: true })).rejects.toMatchObject({
    failureFacts: [{ check: "managed-service", code }],
  });
  const run = listUpdateRuns()[0]!;
  expect(run).toMatchObject({ status: "failed", reason: code });
  expect(run.steps).toContainEqual(
    expect.objectContaining({
      step: "update",
      failureFacts: [{ check: "managed-service", code }],
      exitCode: 1,
    }),
  );
  expect(native.events).toEqual(["running-holder"]);
  expect(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).not.toHaveBeenCalled();
  expect(plugins.updatePluginsAfterCoreUpdate).not.toHaveBeenCalled();
});

it("restores the Gateway and waits for startup after a Doctor repair failure", async () => {
  native.contend = false;
  const failure = new Error("Synthetic repair failure");
  vi.mocked(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).mockRejectedValueOnce(failure);
  await expect(updateRepairCommand({ json: true, yes: true })).rejects.toBe(failure);
  expect(listUpdateRuns()[0]).toMatchObject({ status: "failed", reason: "repair-failed" });

  expect(readDeferredPluginMigrations()).toEqual([pending]);
  expect(native.events).toEqual(["running-holder", "stop-verified", "restart", "restart-verified"]);
  expect(recovery.verifyUpdateFailureRecovery).toHaveBeenLastCalledWith(
    expect.objectContaining({ waitForStartup: true }),
  );
});

it.each([false, true])(
  "preserves source repair failure without waiting for startup (inherited=%s)",
  async (inherited) => {
    if (inherited) {
      inheritUpdateRun();
    }
    const failure = new Error("Synthetic repair failure");
    vi.mocked(recovery.verifyUpdateFailureRecovery).mockReset();
    vi.mocked(updateCheck.resolveUpdateInstallKind).mockResolvedValue("git");
    vi.spyOn(sourceRuntime, "completeSourceUpdateRuntime").mockRejectedValueOnce(failure);
    vi.spyOn(servicePlan, "readManagedGatewayServiceForUpdate").mockResolvedValue(null);
    const health = await vi.importActual<typeof import("../daemon-cli/restart-health.js")>(
      "../daemon-cli/restart-health.js",
    );
    vi.spyOn(restartHealth, "waitForGatewayHealthyRestart").mockImplementationOnce(
      health.waitForGatewayHealthyRestart,
    );
    const inspect = vi
      .spyOn(ports, "inspectPortUsage")
      .mockImplementation(async (port) => ({ port, status: "free", listeners: [], hints: [] }));
    const sleep = vi.spyOn(utils, "sleep").mockImplementation(async () => {
      throw new Error("No Gateway startup was requested before the source repair refusal");
    });
    await expect(updateRepairCommand({ json: true, yes: true })).rejects.toBe(failure);
    const run = listUpdateRuns()[0]!;
    expect(run.status).toBe(inherited ? "running" : "failed");
    if (!inherited) {
      expect(run.reason).toBe("repair-failed");
    }
    const reason = inherited ? "update-failed" : "repair-failed";
    expect(recovery.verifyUpdateFailureRecovery).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ reason }) }),
    );
    expect(native.inspecting).toBe(false);
    expect(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledExactlyOnceWith(19483, expect.anything());
    expect(sleep).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "parks the managed Gateway before repairing source artifacts (stop refusal=%s)",
  async (failStop) => {
    native.contend = false;
    native.blockCode = failStop ? "self-service-stop" : undefined;
    const maintenance = vi.spyOn(doctorMaintenance, "beginDoctorMaintenance");
    let runtimeStartedAt = 0;
    let runtimeTimeoutMs = 0;
    let publicationStartedAt = 0;
    let publicationReturnedAt = 0;
    const preparationElapsedMs = 1_000;
    vi.mocked(updateCheck.resolveUpdateInstallKind).mockResolvedValue("git");
    const afterPublication = new Error("Synthetic Doctor failure after runtime publication");
    vi.spyOn(sourceRuntime, "completeSourceUpdateRuntime").mockImplementationOnce(
      async ({ beforePublication, timeoutMs }) => {
        runtimeStartedAt = Date.now();
        runtimeTimeoutMs = timeoutMs;
        native.elapsedMs += preparationElapsedMs;
        publicationStartedAt = Date.now();
        const publication = beforePublication?.();
        publicationReturnedAt = Date.now();
        await publication;
        if (!native.stopped) {
          throw new Error("Runtime artifacts require an offline Gateway");
        }
        native.events.push("publish");
        return { changed: true };
      },
    );
    vi.mocked(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).mockRejectedValueOnce(
      afterPublication,
    );

    await expect(
      updateRepairCommand({ json: true, yes: true, deferCompletionCache: true, timeout: "3600" }),
    ).rejects.toThrow(
      failStop
        ? "Synthetic managed-service refusal before stopping the Gateway."
        : afterPublication.message,
    );
    expect(native.events).toEqual(
      failStop
        ? ["running-holder"]
        : ["running-holder", "stop-verified", "publish", "restart", "restart-verified"],
    );
    expect(freshDoctor.runUpdateFinalizationDoctorInFreshProcess).toHaveBeenCalledTimes(
      failStop ? 0 : 1,
    );
    expect(maintenance).toHaveBeenCalledTimes(1);
    const inspectionDeadline = maintenance.mock.calls[0]?.[0].serviceInspectionDeadlineAtMs;
    expect(inspectionDeadline).toBeGreaterThan(runtimeStartedAt);
    const remainingRuntimeMs = runtimeTimeoutMs - preparationElapsedMs;
    expect(inspectionDeadline).toBeGreaterThanOrEqual(publicationStartedAt + remainingRuntimeMs);
    expect(inspectionDeadline).toBeLessThanOrEqual(publicationReturnedAt + remainingRuntimeMs);
  },
);
