import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createManagedHandoffTestBinding } from "../../test/helpers/managed-handoff-isolation.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeFixtureJson } from "../cli/cli-fixtures.test-support.js";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { recordLaunchAgentOperatorDisable } from "../daemon/launchd-operator-disable.js";
import { resolveGatewayTaskScriptPath } from "../daemon/paths.js";
import { withDaemonRuntimePinStore } from "../daemon/runtime-pin-store.js";
import { captureGatewayServiceRebind } from "../daemon/service-rebind.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { GatewayServiceAuthorityError } from "../daemon/service-update-authority.js";
import type { GatewayService } from "../daemon/service.js";
import { createMockGatewayService, mockSystemAccountHome } from "../daemon/service.test-helpers.js";
import { readLoadedSystemdServiceRuntime } from "../daemon/systemd-loaded-runtime.js";
import { writeDoctorGatewayConfig } from "../flows/doctor-health-contribution-runners.gateway.js";
import { callGatewayCli } from "../gateway/call.js";
import { resolveClientCredentialStorePath } from "../infra/client-credential-paths.js";
import { storeDeviceAuthToken } from "../infra/device-auth-store.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { StateDatabaseOfflineMaintenanceError } from "../infra/gateway-state-owner-errors.js";
import { tryAcquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import * as processAncestry from "../infra/restart-stale-pids.js";
import * as sqliteSnapshotSource from "../infra/sqlite-snapshot-source.js";
import { migrateDaemonRuntimePins } from "../infra/state-migrations.daemon-runtime-pins.js";
import { resolveManagedUpdateLeaseDatabasePath } from "../infra/update-managed-service-handoff-lease.js";
import { readUpdateRunDriver } from "../infra/update-run-driver.js";
import { createUpdateRun } from "../infra/update-run-ledger.js";
import * as updateRunReader from "../infra/update-run-reader.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { readSecretStoreValue } from "../secrets/store/secret-store.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../test-utils/env.js";
import { maybeRepairGatewayServiceConfig } from "./doctor-gateway-services.js";
import { prepareWriterContext } from "./doctor-gateway-services.writer-order.test-support.js";
import { doctorMaintenanceTestEnv } from "./doctor-maintenance.admission.test-support.js";
import { beginDoctorMaintenance } from "./doctor-maintenance.js";
import { mockDoctorServicePlatform } from "./doctor-maintenance.state-owner.test-support.js";
import {
  stoppedSystemdBinding,
  useDoctorMaintenanceRuntimeDirectory,
} from "./doctor-maintenance.test-support.js";
import { createDoctorPrompter } from "./doctor-prompter.js";

const mocks = vi.hoisted(() => ({
  service: vi.fn<() => GatewayService>(),
  gatewayPid: Math.max(process.pid, process.ppid, 1) + 1,
  resident: vi.fn<() => { pid: number } | undefined>(),
  activeRoot: "",
  runtimePath: "",
  installPlanBuilt: false,
  audit: vi.fn<typeof import("../daemon/service-audit.js").auditGatewayServiceConfig>(),
  confirm: vi.fn(),
  note: vi.fn(),
  health: vi.fn(async () => ({ outcome: "ready", healthy: true })),
  suspend:
    vi.fn<typeof import("../daemon/schtasks-control.js").suspendScheduledTaskAutoStartForUpdate>(),
  resume:
    vi.fn<typeof import("../daemon/schtasks-control.js").resumeScheduledTaskAutoStartAfterUpdate>(),
  task: vi.fn<typeof import("../daemon/schtasks-state-probe.js").probeScheduledTaskState>(),
}));
vi.mock("../daemon/service-process-membership.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service-process-membership.js")>()),
  // This in-memory service places Doctor outside its synthetic process scope.
  inspectServiceProcessMembershipSync: (pid: number) =>
    pid === mocks.gatewayPid ? "outside" : "unknown",
}));
vi.mock("../gateway/call.js", async (original) => {
  const { gatewayMaintenanceResponse } = await import("../gateway/health-response.test-support.js");
  return {
    ...(await original<typeof import("../gateway/call.js")>()),
    callGatewayCli: vi.fn(gatewayMaintenanceResponse(() => mocks.resident())),
  };
});

vi.mock("../daemon/systemd-exec.js", async (original) => {
  const { gatewayMaintenanceSystemdShow } =
    await import("../gateway/health-response.test-support.js");
  return {
    ...(await original<typeof import("../daemon/systemd-exec.js")>()),
    execSystemctlUser: gatewayMaintenanceSystemdShow,
  };
});

vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  confirm: mocks.confirm,
}));
vi.mock("../daemon/schtasks-control.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/schtasks-control.js")>()),
  suspendScheduledTaskAutoStartForUpdate: mocks.suspend,
  resumeScheduledTaskAutoStartAfterUpdate: mocks.resume,
}));
vi.mock("../daemon/schtasks-state-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/schtasks-state-probe.js")>()),
  probeScheduledTaskState: mocks.task,
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: () => mocks.service(),
}));
vi.mock("./doctor-service-repair-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-service-repair-policy.js")>()),
  shouldManageGatewayService: async () => true,
}));
vi.mock("./daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan: async ({ port }: { port: number }) => {
    mocks.installPlanBuilt = true;
    return {
      programArguments: [
        mocks.runtimePath,
        path.join(mocks.activeRoot, "dist/index.js"),
        "gateway",
        "--port",
        String(port),
      ],
      environment: {
        HOME: process.env.HOME,
        PATH: "/usr/bin:/bin",
        OPENCLAW_PROFILE: process.env.OPENCLAW_PROFILE,
      },
    };
  },
}));
// Installation consent owns the launcher drift; runtime capability is a separate probe.
vi.mock("../daemon/runtime-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/runtime-paths.js")>()),
  resolveNodeRuntimeInfo: async () => ({
    status: "supported" as const,
    version: "26.8.1",
    sqliteVersion: "3.53.4",
    sqliteProbe: { available: true, version: "3.53.4", text: true, blob: true, json: true },
    nodeSharedSqlite: false,
  }),
}));
vi.mock("../daemon/service-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service-audit.js")>()),
  auditGatewayServiceConfig: mocks.audit,
}));
vi.mock("../cli/daemon-cli/restart-health.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/daemon-cli/restart-health.js")>()),
  waitForGatewayHealthyRestart: mocks.health,
}));
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: mocks.note }));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let handoffBinding: ReturnType<typeof createManagedHandoffTestBinding>;
useDoctorMaintenanceRuntimeDirectory(() => {
  const runtimeDirectory = realpathSync(tempDirs.make("openclaw-doctor-installation-runtime-"));
  handoffBinding = createManagedHandoffTestBinding(runtimeDirectory);
  vi.stubEnv(
    "NODE_OPTIONS",
    `${process.env.NODE_OPTIONS ?? ""} ${handoffBinding.nodeOption}`.trim(),
  );
  return runtimeDirectory;
});
const ttyMock = createCliTtyMock([process.stdin]);
beforeEach(() => {
  handoffBinding.assertPath(resolveManagedUpdateLeaseDatabasePath());
  vi.clearAllMocks();
  // Synthetic service platforms cannot inspect the host's native process ancestry.
  vi.spyOn(processAncestry, "inspectSelfAndAncestorPidsSync").mockReturnValue({
    pids: new Set([process.pid, process.ppid, 1]),
    complete: true,
  });
  mocks.resident.mockReset();
  mocks.audit.mockResolvedValue({ ok: true, issues: [] });
  mocks.installPlanBuilt = false;
});
afterEach(() => {
  ttyMock.restore();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function runInstallationCase(params: {
  platform: "linux" | "darwin" | "win32";
  mode: "maintenance" | "direct";
  bun?: boolean;
  launcherOverride?: boolean;
  windowsStartupEntry?: boolean;
  installFails?: boolean;
  stopFailsWithPairedDevice?: boolean;
  stateBusyDuringStop?: boolean;
  callerRevokedDuringStop?: boolean;
  tokenRecovery?: "success" | "writer-unavailable" | "no-consent";
  revoked?: "unchanged" | "restored" | "unclassified";
  initiallyStopped?: boolean;
  operatorDisabled?: boolean;
  nativePolicy?:
    | "disabled-before"
    | "disabled-during"
    | "disabled-before-activation"
    | "disabled-before-install"
    | "unavailable-before";
  releaseStateBeforeFinish?: boolean;
  pendingRuntimePinMigration?: boolean;
  inspectionFailure?: "lost-before-install";
  restorationInspectionFailure?: "unknown-runtime";
  inspectionScenario?: "slow-admission" | "competing-update";
  invocationPort?: string;
  updateInProgress?: boolean;
  definitionRepair?: "repaired" | "tampered" | "not-needed" | "blocked";
  consent?: {
    aggressive: boolean;
    approved: boolean;
    interactive: boolean;
    mixed?: "custom-argv" | "version-managed-runtime";
  };
}) {
  const { installFails, initiallyStopped } = params;
  if (params.consent) {
    const { auditGatewayServiceConfig } = await vi.importActual<
      typeof import("../daemon/service-audit.js")
    >("../daemon/service-audit.js");
    mocks.audit.mockImplementation(auditGatewayServiceConfig);
    mocks.confirm.mockResolvedValue(params.consent.approved);
    ttyMock.set(params.consent.interactive);
  }
  if (params.tokenRecovery) {
    ttyMock.set(params.tokenRecovery !== "no-consent");
    mocks.confirm.mockResolvedValue(true);
  }
  const home = await fs.realpath(tempDirs.make("openclaw-doctor-installation-"));
  mocks.runtimePath =
    params.consent?.mixed === "version-managed-runtime"
      ? path.join(home, ".nvm", "versions", "node", "v26.8.1", "bin", "node")
      : path.join(home, "runtime", params.bun ? "bun" : "node");
  const oldRoot = path.join(home, "prefix-a/lib/node_modules/openclaw");
  mocks.activeRoot = params.definitionRepair
    ? oldRoot
    : path.join(home, "prefix-b/lib/node_modules/openclaw");
  for (const [root, version] of [
    [oldRoot, "2026.9.4"],
    [mocks.activeRoot, "2026.9.17"],
  ] as const) {
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await writeFixtureJson(path.join(root, "package.json"), { name: "openclaw", version });
    await fs.writeFile(path.join(root, "dist/index.js"), "export {};\n");
  }
  await withEnvAsync(
    {
      ...doctorMaintenanceTestEnv,
      HOME: home,
      USERPROFILE: home,
      OPENCLAW_GATEWAY_PORT: params.invocationPort,
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_UPDATE_IN_PROGRESS: params.updateInProgress ? "1" : undefined,
    },
    async () => {
      if (params.pendingRuntimePinMigration) {
        expect(process.platform).toBe("linux");
      } else {
        expect((await migrateDaemonRuntimePins(process.env)).warnings).toEqual([]);
        mockDoctorServicePlatform(params.platform);
      }
      mockSystemAccountHome();
      if (params.operatorDisabled) {
        await recordLaunchAgentOperatorDisable(process.env);
      }
      const sourcePath =
        params.platform === "win32" ? resolveGatewayTaskScriptPath(process.env) : undefined;
      if (sourcePath) {
        await fs.mkdir(path.dirname(sourcePath), { recursive: true });
        await fs.writeFile(sourcePath, "@echo off\nrem Synthetic service launcher\n");
      }
      if (params.inspectionScenario) {
        openOpenClawStateDatabase();
        closeOpenClawStateDatabaseForTest();
      }
      let command: GatewayServiceCommandConfig = {
        ...(sourcePath ? { sourcePath } : {}),
        ...(params.windowsStartupEntry
          ? { startupEntryPaths: [path.join(home, "Startup", "OpenClaw Gateway.vbs")] }
          : {}),
        programArguments: [
          mocks.runtimePath,
          path.join(oldRoot, "dist/index.js"),
          ...(params.consent?.aggressive ? ["node", "run"] : ["gateway"]),
          "--port",
          "19989",
          ...(params.consent?.mixed === "custom-argv" ? ["--verbose"] : []),
        ],
        environment: {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ...(params.definitionRepair
            ? { NODE_EXTRA_CA_CERTS: "/state/secret-egress-proxy/gateway-old/trust-bundle.pem" }
            : {}),
          ...(params.tokenRecovery ? { OPENCLAW_GATEWAY_TOKEN: "maintenance-fixture-token" } : {}),
        },
      };
      if (params.launcherOverride) {
        command = {
          ...command,
          managedDefinition: structuredClone(command),
          managedOverrides: { launcher: "command" },
        };
      }
      const originalCommand = structuredClone(command);
      const expectOriginal = (expectedEvents: string[], expectedRunning: boolean) =>
        expect({ events, running, command }).toEqual({
          events: expectedEvents,
          running: expectedRunning,
          command: originalCommand,
        });
      const expectInstallation = (expectedEvents: string[], root = oldRoot) =>
        expect([events, command.programArguments[1]]).toEqual([
          expectedEvents,
          path.join(root, "dist/index.js"),
        ]);
      if (params.definitionRepair && params.definitionRepair !== "not-needed") {
        ttyMock.set(true);
        mocks.confirm.mockResolvedValue(true);
        mocks.audit.mockImplementation(async () => ({
          ok: !command.environment?.NODE_EXTRA_CA_CERTS,
          issues: command.environment?.NODE_EXTRA_CA_CERTS
            ? [{ code: "gateway-egress-proxy-env-embedded", message: "temporary CA" }]
            : [],
        }));
      }
      let stopping = false;
      let callerRevoked = false;
      if (params.stateBusyDuringStop) {
        const createReader = updateRunReader.createUpdateRunAdmissionReader;
        vi.spyOn(updateRunReader, "createUpdateRunAdmissionReader").mockImplementation(
          (...args) => {
            const read = createReader(...args);
            return () => {
              if (stopping) {
                throw new StateDatabaseOfflineMaintenanceError(
                  resolveOpenClawStateSqlitePath(process.env),
                  "Gateway startup holds offline maintenance during native stop",
                );
              }
              return read();
            };
          },
        );
      }
      let running = !initiallyStopped;
      let enabled = params.nativePolicy !== "disabled-before";
      mocks.task.mockImplementation(() =>
        params.windowsStartupEntry
          ? { status: "missing" }
          : { status: "found", state: running ? 4 : enabled ? 3 : 1, enabled },
      );
      for (const [native, next] of [
        [mocks.suspend, false],
        [mocks.resume, true],
      ] as const) {
        native.mockImplementation(async (_env, options) => {
          if (!next && !enabled) {
            return false;
          }
          options?.assertCurrent?.();
          await options?.beforeMutation?.();
          options?.assertCurrent?.();
          enabled = next;
          return true;
        });
      }
      const pid = mocks.gatewayPid;
      mocks.resident.mockImplementation(() => (running ? { pid } : undefined));
      let nativeInspectionReads = 0;
      let inspectionClock = 0;
      let inspectingRuntime = false;
      let competingUpdateStarted = false;
      const installationInspectionElapsedMs: number[] = [];
      const events: string[] = [];
      let writerContext: Awaited<ReturnType<typeof prepareWriterContext>> | undefined;
      let configPath: string | undefined;
      let originalConfig: string | undefined;
      const service = createMockGatewayService({
        isAbsent: async () => false,
        isEnabled: params.nativePolicy === "unavailable-before" ? undefined : async () => enabled,
        isLoaded: async () => params.platform !== "darwin" || running,
        readDefinitionMutationCapability: async () =>
          params.definitionRepair === "blocked"
            ? { kind: "unknown", reason: "unsafe-permissions", path: "/fixture/service.d" }
            : { kind: "writable" },
        readCommand: async (_env, options) =>
          sourcePath && !params.windowsStartupEntry && options?.requireLoaded
            ? {
                ...command,
                workingDirectory: path.dirname(sourcePath),
                managedDefinition: command,
                managedOverrides: {},
              }
            : command,
        readRuntime: async (env, opts) => {
          if (params.definitionRepair === "tampered" && events.includes("install")) {
            command.environment = { ...command.environment, FOREIGN_EDIT: "after-repair" };
          }
          nativeInspectionReads += 1;
          if (
            (params.inspectionFailure === "lost-before-install" && nativeInspectionReads > 1) ||
            (params.restorationInspectionFailure === "unknown-runtime" &&
              events.includes("repair-state"))
          ) {
            return { status: "unknown" };
          }
          if (!running && params.inspectionScenario && opts?.loadForInspection) {
            const started = inspectionClock;
            const installationInspection = mocks.installPlanBuilt;
            inspectingRuntime = true;
            try {
              return await readLoadedSystemdServiceRuntime(
                env,
                opts.timeoutMs,
                opts.loadForInspection,
                stoppedSystemdBinding(() => {
                  if (
                    installationInspection &&
                    params.inspectionScenario === "competing-update" &&
                    !competingUpdateStarted
                  ) {
                    competingUpdateStarted = true;
                    createUpdateRun({
                      trigger: "cli",
                      origin: { driver: readUpdateRunDriver() },
                    });
                  }
                }),
              );
            } finally {
              inspectingRuntime = false;
              if (installationInspection) {
                installationInspectionElapsedMs.push(inspectionClock - started);
              }
            }
          }
          return {
            status: running ? "running" : "stopped",
            ...(running ? { pid } : {}),
            systemd: { managerUid: 2001 },
          };
        },
        stop: async (args) => {
          events.push("stop");
          if (params.stopFailsWithPairedDevice) {
            throw new Error("Synthetic native stop failure");
          }
          running = false;
          if (params.stateBusyDuringStop || params.callerRevokedDuringStop) {
            stopping = true;
            args.onMutation?.({ mode: "schtasks-stop" });
            callerRevoked = params.callerRevokedDuringStop === true;
            args.assertCurrent?.();
            events.push("stop-settled");
            stopping = false;
          }
        },
        start: async () => {
          events.push("start");
          running = true;
        },
        install: async (plan) => {
          if (params.nativePolicy === "disabled-before-install") {
            enabled = false;
          }
          await plan.beforeMutation?.();
          return await captureGatewayServiceRebind(
            () =>
              mocks.service().readCommand(process.env, {
                requireEffective: true,
                requireLoaded: params.platform === "win32",
              }),
            () => plan.assertCurrent?.(),
            async () => {
              expect(getOpenClawDatabaseMaintenanceScope()).toBeUndefined();
              if (params.pendingRuntimePinMigration) {
                expect(
                  withDaemonRuntimePinStore(process.env, false, (db) =>
                    db
                      .prepare("SELECT source_state, phase FROM daemon_runtime_pin_migration")
                      .get(),
                  ),
                ).toEqual({
                  source_state: resolveOpenClawStateSqlitePath(process.env),
                  phase: "complete",
                });
              }
              events.push("install");
              if (params.tokenRecovery) {
                const ref = JSON.parse(await fs.readFile(configPath!, "utf8")).gateway.auth.token;
                expect(ref).toMatchObject({ source: "store" });
                expect(writerContext?.cfgForPersistence.gateway?.auth?.token).toEqual(ref);
                const stored = await readSecretStoreValue({
                  scope: { kind: "team" },
                  name: ref.id,
                });
                expect(stored.ok && stored.value === "maintenance-fixture-token").toBe(true);
              }
              if (params.revoked) {
                throw new GatewayServiceAuthorityError(
                  new Error("Doctor custody was released"),
                  params.revoked === "unclassified" ? undefined : params.revoked,
                );
              }
              if (installFails) {
                throw new Error("Synthetic native install rollback");
              }
              command = {
                ...(sourcePath ? { sourcePath } : {}),
                programArguments: plan.programArguments,
                environment: { HOME: home },
              };
              if (params.platform === "win32") {
                enabled = true;
              }
              running = true;
            },
          );
        },
        restart: async (args) => {
          if (params.nativePolicy === "disabled-before-activation") {
            enabled = false;
          }
          await args.beforeMutation?.();
          if (params.nativePolicy === "disabled-before") {
            expect(args.preserveAutoStart).toBe(true);
          }
          events.push("restart");
          running = true;
          return { outcome: "completed" };
        },
      });
      if (params.windowsStartupEntry) {
        service.isEnabled = vi.fn().mockRejectedValue(new Error("Scheduled Task not found"));
      }
      mocks.service.mockReturnValue(service);
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      if (params.mode === "direct") {
        await maybeRepairGatewayServiceConfig(
          { gateway: { auth: { mode: "token", token: "synthetic-doctor-token" } } },
          "local",
          runtime,
          createDoctorPrompter({
            runtime,
            options: { repair: true, nonInteractive: !params.consent?.interactive },
          }),
          {
            writeConfig: async () => {
              throw new Error("Installation-only repair must not request a config write.");
            },
          },
        );
        const notes = mocks.note.mock.calls.flat().join("\n");
        expect(notes).toContain(`Gateway service's 2026.9.4 at ${oldRoot}`);
        expect(notes).toContain(`CLI 2026.9.17 at ${mocks.activeRoot}`);
        expect(notes.match(/differs from the Gateway service's/g)).toHaveLength(1);
        if (params.launcherOverride) {
          expectOriginal([], true);
          expect(notes).toContain("systemctl --user cat openclaw-gateway.service");
          expect(notes).not.toContain("controlled by another owner");
          expect(notes).not.toContain("openclaw doctor --fix");
          expect(notes).not.toContain("openclaw gateway install --force");
          return;
        }
        expect(notes).toContain("openclaw doctor --fix");
        expect(notes).toContain("openclaw gateway install --force");
        if (params.bun) {
          expectOriginal([], true);
          expect(notes).toContain("automatic installation repair was skipped");
          return;
        }
        if (params.updateInProgress) {
          expect(notes).toContain("deferred to update finalization");
          expectInstallation([]);
          expect(mocks.confirm).not.toHaveBeenCalled();
          return;
        }
        if (params.consent) {
          const { interactive, aggressive, mixed } = params.consent;
          expect(mocks.confirm).toHaveBeenCalledTimes(
            Number(interactive && Boolean(aggressive || mixed)),
          );
          if (params.consent.aggressive) {
            expect(notes).toContain("Service command does not include the gateway subcommand");
          }
        }
        if (
          params.inspectionFailure ||
          ((params.consent?.aggressive || params.consent?.mixed) && !params.consent.approved)
        ) {
          expectInstallation([]);
        } else {
          expectInstallation(
            params.platform === "win32" ? ["install", "restart"] : ["install"],
            mocks.activeRoot,
          );
          expect(command.programArguments).toContain(params.invocationPort ?? "19989");
          expect(notes).toContain("reconciled with the active CLI");
        }
        return;
      }
      if (params.tokenRecovery) {
        configPath = await writeOpenClawConfig(home, {
          gateway: { mode: "local", port: 19989 },
          plugins: { enabled: false },
        });
        originalConfig = await fs.readFile(configPath, "utf8");
        writerContext = await prepareWriterContext(configPath);
      }
      let pairedDeviceDatabasePath: string | undefined;
      let pairedDeviceCredentialPath: string | undefined;
      if (params.stopFailsWithPairedDevice) {
        const identity = loadOrCreateDeviceIdentity();
        pairedDeviceDatabasePath = openOpenClawStateDatabase().path;
        pairedDeviceCredentialPath = resolveClientCredentialStorePath(process.env);
        await storeDeviceAuthToken({
          deviceId: identity.deviceId,
          role: "operator",
          token: "synthetic-maintenance-device-token",
          scopes: ["operator.admin"],
        });
        await closeOpenClawStateDatabaseAsync();
      }
      const authWorkerRun = pairedDeviceDatabasePath
        ? vi.spyOn(WorkerTaskPool.prototype, "run")
        : undefined;
      const admission = beginDoctorMaintenance({
        root: mocks.activeRoot,
        options: {
          repair: true,
          nonInteractive:
            !params.definitionRepair &&
            (!params.tokenRecovery || params.tokenRecovery === "no-consent"),
        },
        runtime,
        assertCurrent: params.callerRevokedDuringStop
          ? () => {
              if (callerRevoked) {
                throw new Error("Synthetic caller authority ended");
              }
            }
          : undefined,
      });
      if (params.callerRevokedDuringStop) {
        await expect(admission).rejects.toThrow();
        expect(events).toEqual(["stop"]);
        expect(enabled).toBe(false);
        expect(running).toBe(false);
        return;
      }
      if (params.updateInProgress) {
        await expect(admission).rejects.toThrow(oldRoot);
        expectOriginal([], true);
        return;
      }
      if (pairedDeviceDatabasePath && authWorkerRun) {
        const usedAuthPools = () =>
          authWorkerRun.mock.contexts.filter(
            (pool, index): pool is WorkerTaskPool<unknown, unknown> => {
              const input = authWorkerRun.mock.calls[index]?.[0];
              return (
                pool instanceof WorkerTaskPool &&
                typeof input === "object" &&
                input !== null &&
                "root" in input &&
                typeof input.root === "string" &&
                resolveClientCredentialStorePath({ OPENCLAW_STATE_DIR: input.root }) ===
                  pairedDeviceCredentialPath
              );
            },
          );
        try {
          await expect(admission).rejects.toThrow("Synthetic native stop failure");
          expect(events).toEqual(["stop"]);
          expect(running).toBe(true);
          expect(
            vi
              .mocked(callGatewayCli)
              .mock.calls.some(
                ([request]) =>
                  request.method === "status" &&
                  request.preparedDeviceAuth?.token === "synthetic-maintenance-device-token",
              ),
          ).toBe(true);
          const authPools = usedAuthPools();
          expect(authPools.length).toBeGreaterThan(0);
          expect(authPools.every((pool) => pool.isClosed)).toBe(true);
          const nextOwner = tryAcquireGatewayStateOwner(pairedDeviceDatabasePath);
          expect(nextOwner).not.toBeNull();
          nextOwner?.release();
        } finally {
          try {
            await Promise.all(usedAuthPools().map((pool) => pool.close()));
          } finally {
            await closeOpenClawStateDatabaseAsync();
          }
        }
        return;
      }
      if (params.nativePolicy === "unavailable-before") {
        await expect(admission).rejects.toThrow(
          "autostart policy could not be verified before stopping",
        );
        expectOriginal([], true);
        return;
      }
      const maintenance = await admission;
      if (params.inspectionScenario) {
        vi.spyOn(performance, "now").mockImplementation(() => inspectionClock);
        // Charge every update-ledger read (fresh byte validation and fallback
        // snapshots) made while native inspection runs.
        const readVersion = sqliteSnapshotSource.readSqliteSourceContentVersionSync;
        vi.spyOn(sqliteSnapshotSource, "readSqliteSourceContentVersionSync").mockImplementation(
          (pathname) => {
            const version = readVersion(pathname);
            if (inspectingRuntime) {
              inspectionClock += 100;
            }
            return version;
          },
        );
        const prepareSnapshot = sqliteSnapshotSource.prepareSqliteReadOnlyLocationSync;
        vi.spyOn(sqliteSnapshotSource, "prepareSqliteReadOnlyLocationSync").mockImplementation(
          (pathname) => {
            const prepared = prepareSnapshot(pathname);
            if (inspectingRuntime) {
              inspectionClock += 100;
            }
            return prepared;
          },
        );
      }
      try {
        expect(maintenance).toBeDefined();
        maintenance?.run(() => {
          expect(running).toBe(false);
          events.push("repair-state");
          if (params.nativePolicy === "disabled-during") {
            enabled = false;
          }
        });
        if (params.releaseStateBeforeFinish) {
          await maintenance?.releaseState();
        }
        if (params.pendingRuntimePinMigration) {
          expect(withDaemonRuntimePinStore(process.env, false, () => true)).toBeUndefined();
        }
        let finishError: unknown;
        try {
          await maintenance?.finish(
            writerContext?.cfg ?? {
              gateway: { auth: { mode: "token", token: "synthetic-doctor-token" } },
            },
            writerContext && params.tokenRecovery !== "writer-unavailable"
              ? async (nextConfig) => {
                  events.push("write-config");
                  return writeDoctorGatewayConfig(writerContext!, nextConfig);
                }
              : params.definitionRepair
                ? async (nextConfig) => nextConfig
                : undefined,
          );
        } catch (error) {
          finishError = error;
        }
        if (params.nativePolicy) {
          if (params.nativePolicy === "disabled-before" && params.platform === "win32") {
            // A disabled Scheduled Task cannot run; Doctor names the start command instead.
            expect(finishError).toBeUndefined();
            expectOriginal(["stop", "repair-state"], false);
            expect(runtime.log).toHaveBeenCalledWith(
              expect.stringContaining("Scheduled Task is disabled"),
            );
          } else if (params.nativePolicy === "disabled-before") {
            expect(finishError).toBeUndefined();
            expectOriginal(
              [
                ...(initiallyStopped ? [] : ["stop"]),
                "repair-state",
                ...(params.operatorDisabled ? [] : ["restart"]),
              ],
              !params.operatorDisabled,
            );
          } else {
            expect(String(finishError)).toContain("autostart policy changed");
            expectOriginal(["stop", "repair-state"], false);
            expect(mocks.health).not.toHaveBeenCalled();
          }
          expect(enabled).toBe(false);
          return;
        }
        if (params.tokenRecovery) {
          expect(finishError).toBeUndefined();
          const bytes = await fs.readFile(configPath!, "utf8");
          const refused =
            params.tokenRecovery === "writer-unavailable" || params.tokenRecovery === "no-consent";
          expect(events).toEqual([
            "stop",
            "repair-state",
            ...(refused ? [] : ["write-config", "install"]),
          ]);
          if (refused) {
            expect(bytes).toBe(originalConfig);
            expect(writerContext?.cfg.gateway?.auth?.token).toBeUndefined();
            expectOriginal(["stop", "repair-state"], false);
            expect(mocks.health).not.toHaveBeenCalled();
            if (params.tokenRecovery === "no-consent") {
              expect(
                mocks.note.mock.calls.map(([message]) => String(message)).join("\n"),
              ).toContain("Skipped Gateway token preservation and service repair");
            }
          } else {
            expect(JSON.parse(bytes).gateway.auth.token).toMatchObject({ source: "store" });
            expect(writerContext?.cfgForPersistence).toEqual(writerContext?.cfg);
            expect(running).toBe(!installFails);
          }
          expect(bytes.includes("maintenance-fixture-token")).toBe(false);
          return;
        }
        if (params.definitionRepair) {
          if (params.definitionRepair === "blocked") {
            expectOriginal(["stop", "repair-state", "restart"], true);
            expect(finishError).toBeUndefined();
            expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("repair blocked"));
            expect(runtime.log).toHaveBeenCalledWith(
              "Gateway restarted and verified after Doctor maintenance.",
            );
            expect(mocks.health).toHaveBeenCalled();
          } else if (params.definitionRepair === "not-needed" || params.revoked) {
            expect(command).toEqual(originalCommand);
            expect(events).toContain("restart");
            expect(finishError).toBeUndefined();
            expect(running).toBe(true);
            if (params.stateBusyDuringStop) {
              expect(enabled).toBe(true);
            }
            if (params.revoked) {
              expect(maintenance?.warnings).toContainEqual(
                expect.stringContaining("Restoring the previously running service"),
              );
            }
          } else if (params.definitionRepair === "tampered") {
            expect(command.environment?.NODE_EXTRA_CA_CERTS).toBeUndefined();
            expect(finishError).toMatchObject({
              message: expect.stringContaining("changed after its recorded repair"),
            });
            expect(mocks.health).not.toHaveBeenCalled();
          } else {
            expect(events).toContain("install");
            expect(command.environment?.NODE_EXTRA_CA_CERTS).toBeUndefined();
            expect(finishError).toBeUndefined();
            expect(running).toBe(true);
            expect(mocks.health).toHaveBeenCalled();
          }
          return;
        }
        if (params.inspectionScenario === "competing-update") {
          expect(competingUpdateStarted).toBe(true);
          expect(finishError).toMatchObject({
            message: expect.stringContaining("remains recorded as running"),
          });
          expectInstallation(["stop", "repair-state"]);
          expect(running).toBe(false);
          expect(mocks.health).not.toHaveBeenCalled();
          return;
        }
        if (params.revoked) {
          const outcome = params.revoked === "unclassified" ? "recovery-pending" : params.revoked;
          const code = `service-authority-revoked-${outcome}`;
          expectInstallation(["stop", "repair-state", "install"]);
          expect(running).toBe(false);
          expect(maintenance?.failureFacts).toEqual([
            expect.objectContaining({ check: "gateway-restoration", code }),
          ]);
          expect(maintenance?.warnings).toEqual([
            expect.stringContaining("openclaw gateway install --force --port 19989"),
            ...(outcome === "recovery-pending"
              ? [expect.stringContaining("Keep the Gateway stopped until Doctor")]
              : []),
          ]);
          expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(outcome));
          expect(mocks.health).not.toHaveBeenCalled();
          if (outcome === "recovery-pending") {
            expect(finishError).toMatchObject({
              failureFacts: [expect.objectContaining({ code })],
            });
          } else {
            expect(finishError).toBeUndefined();
          }
          return;
        }
        expect(finishError).toBeUndefined();
        if (params.restorationInspectionFailure) {
          expectOriginal(["stop", "repair-state"], false);
          expect(maintenance?.warnings).toEqual([expect.stringContaining("could not reconcile")]);
          expect(maintenance?.warnings?.[0]).toContain("state compatibility is unverified");
          expect(runtime.log).toHaveBeenCalledWith(maintenance?.warnings?.[0]);
          expect(runtime.log).not.toHaveBeenCalledWith(
            "Gateway restarted and verified after Doctor maintenance.",
          );
          expect(mocks.health).not.toHaveBeenCalled();
          return;
        }
        if (params.inspectionScenario === "slow-admission") {
          // Slow update-ledger reads stay out of native inspection: admission is
          // reread before each native mutation, not at every inspection boundary.
          expect(installationInspectionElapsedMs.length).toBeGreaterThan(0);
          expect(installationInspectionElapsedMs.every((elapsed) => elapsed === 0)).toBe(true);
        }
        if (initiallyStopped) {
          expectInstallation(["repair-state"]);
          expect(running).toBe(false);
          expect(maintenance?.warnings).toEqual([
            expect.stringContaining(
              "Stopped service definitions are preserved; run `openclaw gateway install --force --port 19989` from the active CLI.",
            ),
          ]);
          expect(maintenance?.warnings?.[0]).not.toContain("doctor --fix");
          expect(runtime.log).toHaveBeenCalledWith(
            expect.stringContaining(`Gateway service's 2026.9.4 at ${oldRoot}`),
          );
          expect(runtime.log).toHaveBeenCalledWith(
            expect.stringContaining(`CLI 2026.9.17 at ${mocks.activeRoot}`),
          );
          expect(mocks.health).not.toHaveBeenCalled();
          return;
        }
        expectInstallation(
          ["stop", "repair-state", "install"],
          installFails ? oldRoot : mocks.activeRoot,
        );
        expect(running).toBe(!installFails);
        expect(command.programArguments).toContain(params.invocationPort ?? "19989");
        expect(maintenance?.warnings).toEqual(
          installFails ? [expect.stringContaining("could not reconcile")] : [],
        );
        if (installFails) {
          expect(mocks.health).not.toHaveBeenCalled();
          expect(maintenance?.warnings).toEqual([
            expect.stringContaining("state compatibility is unverified"),
          ]);
        } else {
          expect(mocks.health).toHaveBeenCalledWith(expect.objectContaining({ port: 19989 }));
        }
        if (params.platform === "win32") {
          expect(mocks.suspend).toHaveBeenCalledOnce();
          expect(enabled).toBe(!installFails);
        }
      } finally {
        await maintenance?.release();
      }
      if (params.platform === "win32") {
        expect(mocks.resume).not.toHaveBeenCalled();
      }
    },
  );
}

type InstallationCase = Omit<Parameters<typeof runInstallationCase>[0], "mode">;

it.skipIf(process.platform !== "linux")(
  "migrates pending runtime pins before restoring the service under existing custody",
  async () =>
    runInstallationCase({
      platform: "linux",
      mode: "maintenance",
      pendingRuntimePinMigration: true,
    }),
);

it.each<InstallationCase>([
  { platform: "linux", definitionRepair: "repaired" },
  { platform: "linux", definitionRepair: "tampered" },
  { platform: "linux", definitionRepair: "not-needed" },
  { platform: "linux", definitionRepair: "blocked" },
  { platform: "linux", definitionRepair: "repaired", revoked: "restored" },
  { platform: "linux", tokenRecovery: "success", installFails: false },
  { platform: "linux", tokenRecovery: "writer-unavailable", installFails: false },
  { platform: "linux", tokenRecovery: "no-consent", installFails: false },
  { platform: "linux", initiallyStopped: true },
  { platform: "linux", updateInProgress: true, nativePolicy: "disabled-before" },
  { platform: "linux", restorationInspectionFailure: "unknown-runtime" },
  { platform: "linux", inspectionScenario: "slow-admission" },
  { platform: "linux", stopFailsWithPairedDevice: true },
  { platform: "linux", inspectionScenario: "competing-update" },
  { platform: "win32" },
  { platform: "win32", installFails: true, releaseStateBeforeFinish: true },
  { platform: "win32", definitionRepair: "not-needed", windowsStartupEntry: true },
  { platform: "linux", revoked: "unchanged" },
  { platform: "linux", revoked: "restored" },
  { platform: "linux", revoked: "unclassified" },
])("reconciles installation drift under maintenance authority (%j)", async (scenario) =>
  runInstallationCase({ ...scenario, mode: "maintenance" }),
);

it("retains native stop custody while Gateway startup owns state", async () =>
  runInstallationCase({
    platform: "win32",
    mode: "maintenance",
    definitionRepair: "not-needed",
    stateBusyDuringStop: true,
  }));

it("retains the caller guard after native stop reports its effect", async () =>
  runInstallationCase({
    platform: "win32",
    mode: "maintenance",
    definitionRepair: "not-needed",
    callerRevokedDuringStop: true,
  }));

it.each<InstallationCase>([
  { platform: "win32" },
  { platform: "linux", invocationPort: "19990" },
  { platform: "darwin", consent: { aggressive: true, approved: true, interactive: true } },
  { platform: "darwin", consent: { aggressive: true, approved: false, interactive: false } },
  {
    platform: "darwin",
    consent: { aggressive: false, approved: false, interactive: true, mixed: "custom-argv" },
  },
  {
    platform: "darwin",
    consent: {
      aggressive: false,
      approved: false,
      interactive: true,
      mixed: "version-managed-runtime",
    },
  },
  { platform: "linux", inspectionFailure: "lost-before-install" },
  { platform: "linux", updateInProgress: true },
  { platform: "linux", bun: true },
  { platform: "linux", launcherOverride: true },
])("repairs installation drift with doctor --fix (%j)", async (scenario) =>
  runInstallationCase({ ...scenario, mode: "direct" }),
);

it.each(["not-needed", undefined] as const)(
  "leaves a disabled Windows Scheduled Task stopped and names the start command (definition repair: %s)",
  async (definitionRepair) =>
    runInstallationCase({
      platform: "win32",
      mode: "maintenance",
      definitionRepair,
      nativePolicy: "disabled-before",
    }),
);

it.each([false, true])(
  "recovers a disabled, unloaded LaunchAgent unless the operator requested the stop (operator disable: %s)",
  async (operatorDisabled) =>
    runInstallationCase({
      platform: "darwin",
      mode: "maintenance",
      initiallyStopped: true,
      definitionRepair: "not-needed",
      nativePolicy: "disabled-before",
      operatorDisabled,
    }),
);

it.each([
  "disabled-before",
  "disabled-during",
  "disabled-before-activation",
  "disabled-before-install",
  "unavailable-before",
] as const)(
  "preserves native autostart policy during Doctor restoration (%s)",
  async (nativePolicy) =>
    runInstallationCase({
      platform: "darwin",
      mode: "maintenance",
      definitionRepair: nativePolicy === "disabled-before-install" ? "repaired" : "not-needed",
      nativePolicy,
    }),
);
