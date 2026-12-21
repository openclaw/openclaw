import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { waitForSignalExitBarriers } from "../cli/signal-exit-barrier.js";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import type { maybeStopManagedServiceBeforeMutableUpdate } from "../cli/update-cli/update-command-service-maintenance.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService, mockSystemAccountHome } from "../daemon/service.test-helpers.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import {
  createOfflineMaintenanceError,
  describeMaintenancePair,
  noteDoctorResources,
} from "../infra/gateway-state-maintenance-holder.js";
import { StateDatabaseOfflineMaintenanceError } from "../infra/gateway-state-owner-errors.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { resolveCommandProcessSignal, withCommandProcessScope } from "../process/exec-spawn.js";
import { createDeferredCore } from "../shared/deferred.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import * as stateReadonly from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { acquireOpenClawStateLeaseInTransaction } from "../state/openclaw-state-lease-store.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as updateAdmission from "./doctor-maintenance-admission.js";
import * as inspection from "./doctor-maintenance-inspection.js";
import * as staleService from "./doctor-maintenance-stale-service.js";
import { beginDoctorRepair } from "./doctor-maintenance.admission.test-support.js";
import { useDoctorMaintenanceRuntimeDirectory } from "./doctor-maintenance.test-support.js";

const boundary = vi.hoisted(() => ({
  stop: vi.fn<typeof maybeStopManagedServiceBeforeMutableUpdate>(),
}));

// The service is synthetic; lease storage, physical contention, and Doctor's reader stay real.
vi.mock("../cli/update-cli/update-command-service-maintenance.js", async (original) => ({
  ...(await original<typeof import("../cli/update-cli/update-command-service-maintenance.js")>()),
  maybeStopManagedServiceBeforeMutableUpdate: boundary.stop,
}));
vi.mock("./doctor-service-repair-policy.js", async (original) => ({
  ...(await original<typeof import("./doctor-service-repair-policy.js")>()),
  shouldManageGatewayService: async () => true,
}));
vi.mock("./doctor-maintenance-stale-service.js", async (original) => ({
  ...(await original<typeof import("./doctor-maintenance-stale-service.js")>()),
  inspectStaleDoctorGateway: async () => undefined,
}));
vi.mock("./doctor-update-refusal.js", async (original) => ({
  ...(await original<typeof import("./doctor-update-refusal.js")>()),
  resolveUpdateDoctorGitRecovery: async () => undefined,
}));

const tty = createCliTtyMock([process.stdin]);
const directories = useAutoCleanupTempDirTracker(afterEach);
useDoctorMaintenanceRuntimeDirectory(() => directories.make("doctor-serving-owner-runtime-"));
afterEach(async () => {
  tty.restore();
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  "current",
  "missing",
  "foreign-host",
  "revoked",
  "cancelled",
  "selected-source",
  "process-exited",
  "startup-deadline",
] as const)("observes the serving Gateway off thread before a service stop: %s", async (kind) => {
  const servingProcess =
    kind === "process-exited"
      ? spawn(resolveTestNodeExecPath(), ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
      : undefined;
  try {
    if (servingProcess) {
      await once(servingProcess, "spawn");
    }
    const servingPid = servingProcess?.pid ?? process.pid;
    await withOpenClawTestState(
      { layout: "home", scenario: "minimal", label: "doctor-serving-owner" },
      async (state) => {
        mockSystemAccountHome();
        const startupDeadline = kind === "startup-deadline";
        vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", startupDeadline ? "1" : undefined);
        if (startupDeadline) {
          tty.set(true);
        }
        vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", undefined);
        vi.stubEnv("OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION", undefined);
        const databasePath = state.statePath("state", "openclaw.sqlite");
        if (kind !== "missing") {
          const { db } = openOpenClawStateDatabase({ env: state.env, path: databasePath });
          const startedAt = getFileLockProcessStartTime(servingPid);
          expect(startedAt).not.toBeNull();
          runSqliteImmediateTransactionSync(db, () => {
            acquireOpenClawStateLeaseInTransaction(
              db,
              { scope: "gateway-owner", key: "global", owner: "serving-gateway" },
              600_000,
              JSON.stringify({
                owner: {
                  pid: servingPid,
                  host: kind === "foreign-host" ? "other-host.invalid" : hostname(),
                  startedAt,
                  processNamespace: readGatewayLockProcessNamespace(),
                },
                port: 19483,
                mode: "supervised",
                supervisor: { kind: "external", name: "synthetic-manager" },
              }),
            );
          });
          await closeOpenClawStateDatabaseAsync();
        }
        const before = fs.existsSync(databasePath) ? fs.readFileSync(databasePath) : undefined;
        const predecessor = acquireGatewayStateOwner({
          databasePath,
          payload: {
            pid: process.pid,
            processNamespace: readGatewayLockProcessNamespace(),
            role: "gateway",
            createdAt: new Date().toISOString(),
            configPath: state.configPath,
            stateDir: state.stateDir,
          },
        });
        let restoreObservation: (() => void) | undefined;
        try {
          const sourceFiles = () =>
            fs.existsSync(path.dirname(databasePath))
              ? fs.readdirSync(path.dirname(databasePath)).toSorted()
              : undefined;
          const beforeFiles = sourceFiles();
          const sql = observeHostDataSql();
          restoreObservation = sql.restore;
          const leaseQueries = () =>
            sql.queries.filter((query) => /from\s+"?state_leases"?/iu.test(query));
          const reachedStop = new Error("synthetic service stop boundary reached");
          boundary.stop.mockReset().mockImplementation(async (params) => {
            params.assertCurrent?.();
            if (params.phase !== "inspect") {
              throw reachedStop;
            }
            return {
              stopped: false,
              inspected: true,
              runtimeInspected: true,
              running: true,
              serviceEnv: state.env,
              servicePid: servingPid,
              serviceUpdateVerdict: {
                kind: "owned",
                root: state.root,
                fingerprint: "synthetic-serving-service",
                refreshDefinition: false,
              },
            };
          });
          const held = ["revoked", "cancelled", "selected-source", "process-exited"].includes(kind);
          const entered = createDeferredCore();
          const resume = createDeferredCore();
          const controller = new AbortController();
          const refused = new Error(`Doctor observation ${kind}`);
          let authorized = true;
          if (held) {
            const execute = stateReadonly.executeExistingOpenClawStateRead;
            vi.spyOn(stateReadonly, "executeExistingOpenClawStateRead").mockImplementation(
              async (...args) => {
                if (args[1].type !== "gatewayOwnerLease.read") {
                  return execute(...args);
                }
                const reply = kind === "selected-source" ? undefined : await execute(...args);
                if (kind === "process-exited") {
                  expect(reply).toMatchObject({
                    ok: true,
                    lease: { pid: servingPid, state: "live" },
                  });
                }
                entered.resolve();
                await resume.promise;
                return reply ?? execute(...args);
              },
            );
          }
          if (startupDeadline) {
            const hold = createOfflineMaintenanceError(
              databasePath,
              "startup maintenance",
              servingPid,
              true,
            );
            vi.spyOn(inspection, "readDoctorGatewayOwnerLease").mockRejectedValueOnce(hold);
            vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
              createMockGatewayService({
                readRuntime: async () => ({ status: "running", pid: servingPid }),
              }),
            );
            const resolveAdmission = updateAdmission.resolveDoctorUpdateAdmission;
            vi.spyOn(updateAdmission, "resolveDoctorUpdateAdmission").mockImplementationOnce(
              (...args) => {
                const admitted = resolveAdmission(...args);
                vi.spyOn(admitted, "assertCurrent").mockImplementationOnce(() => {
                  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 86_400_000);
                  throw hold;
                });
                return admitted;
              },
            );
          }
          const operation = withCommandProcessScope(
            () =>
              beginDoctorRepair({
                root: state.root,
                options: { repair: true, nonInteractive: !startupDeadline },
                assertCurrent: () => {
                  if (!authorized) {
                    throw refused;
                  }
                },
              }),
            controller.signal,
          );
          const settled = operation.catch(() => undefined);
          const live = kind === "current" || kind === "selected-source";
          try {
            if (held) {
              await Promise.race([
                entered.promise,
                settled.then(() => {
                  throw new Error("Doctor settled before the held read");
                }),
              ]);
              if (kind === "revoked") {
                authorized = false;
              } else if (kind === "cancelled") {
                controller.abort(refused);
              } else if (servingProcess) {
                await stopChildProcess(servingProcess, 5000);
              } else {
                vi.stubEnv("OPENCLAW_STATE_DIR", directories.make("doctor-other-installation-"));
              }
              resume.resolve();
            }
            await expect(operation).rejects.toThrow(
              startupDeadline
                ? "Timed out checking the Gateway service during startup maintenance"
                : live
                  ? reachedStop.message
                  : kind === "revoked" || kind === "cancelled"
                    ? refused.message
                    : kind === "missing"
                      ? "Gateway lock owner identity could not be verified"
                      : "OpenClaw state database is busy",
            );
          } finally {
            resume.resolve();
            await settled;
          }
          expect(boundary.stop).toHaveBeenCalledTimes(live ? 2 : 1);
          // Includes the service-stop boundary: no lease query may run on this thread.
          expect(leaseQueries()).toEqual([]);
          expect(fs.existsSync(databasePath)).toBe(before !== undefined);
          if (before) {
            expect(fs.readFileSync(databasePath).equals(before), databasePath).toBe(true);
          }
          expect(sourceFiles()).toEqual(beforeFiles);
        } finally {
          restoreObservation?.();
          predecessor?.release();
        }
      },
    );
  } finally {
    if (servingProcess) {
      await stopChildProcess(servingProcess, 5000);
    }
  }
});

it("leaves contradictory lease evidence unknown without exposing or changing either error", () => {
  const fact = {
    ownerId: "private-lease",
    createdAt: "private-time",
    role: "sqlite-maintenance",
  } as const;
  const first = createOfflineMaintenanceError("private-db", "private-original", 41, true, fact);
  const second = createOfflineMaintenanceError("private-db", "private-recheck", 42, true, fact);
  const before = JSON.stringify([first, second]);
  noteDoctorResources(first, false);
  noteDoctorResources(second, true);
  expect(describeMaintenancePair(first, second, 41)).toBe(
    ", holder=sqlite/sqlite, service=same-pid/different-pid, lease=unknown, resources=absent/present",
  );
  expect(JSON.stringify([first, second])).toBe(before);
});

it.for([
  { update: true, managed: true, interactive: false },
  { update: true, managed: true, interactive: true },
  { update: true, managed: false, interactive: false },
  { update: false, managed: true, interactive: false },
  { update: true, managed: true, interactive: false, interrupt: true },
])(
  "admits repair after startup maintenance only for its updating Gateway: %j",
  async (mode, { signal }) => {
    await withOpenClawTestState(
      { layout: "home", scenario: "minimal", label: "doctor-startup-admission" },
      async (state) => {
        mockSystemAccountHome();
        tty.set(mode.interactive);
        vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", mode.update ? "1" : undefined);
        vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", undefined);
        vi.stubEnv("OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION", undefined);
        const databasePath = state.statePath("state", "openclaw.sqlite");
        openOpenClawStateDatabase({ env: state.env, path: databasePath });
        await closeOpenClawStateDatabaseAsync();
        const before = fs.readFileSync(databasePath);
        const admission = mode.interactive
          ? updateAdmission.resolveDoctorUpdateAdmission(state.env)
          : undefined;
        const executable = resolveTestNodeExecPath();
        const ownerUrl = resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.gatewayStateOwner);
        const holder = spawn(
          executable,
          [
            ...resolveRuntimeWorkerArgv(ownerUrl, executable).slice(0, -1),
            "--input-type=module",
            "-e",
            `import { acquireGatewayStateOwner } from ${JSON.stringify(ownerUrl.href)};
           const acquire = () => acquireGatewayStateOwner({
             databasePath: ${JSON.stringify(databasePath)},
             payload: { pid: process.pid, role: "sqlite-maintenance", createdAt: new Date().toISOString() }
           });
           let owner = acquire();
           process.on("message", (action) => {
             if (action === "acquire") owner = acquire();
             else owner.release();
             process.send(action);
           });
           process.send("ready");`,
          ],
          { env: process.env, stdio: ["ignore", "ignore", "inherit", "ipc"] },
        );
        const ready = once(holder, "message");
        const closed = once(holder, "close");
        const changeLease = async (action: "acquire" | "release") => {
          const changed = once(holder, "message");
          holder.send(action);
          await withinTest(
            awaitGateBeforeSettlement(changed, closed, "Maintenance owner exited"),
            signal,
          );
        };
        const actual = await vi.importActual<typeof staleService>(
          "./doctor-maintenance-stale-service.js",
        );
        vi.spyOn(staleService, "inspectStaleDoctorGateway").mockImplementationOnce(
          async (params) => {
            const stale = await actual.inspectStaleDoctorGateway(params);
            if (mode.interactive) {
              await changeLease("acquire");
            }
            return stale;
          },
        );
        const interrupt = "interrupt" in mode && mode.interrupt === true;
        let nativeReadCancelled = false;
        let drained: Promise<unknown> | undefined;
        let stopped = false;
        const reachedStop = new Error("normal service stop reached after maintenance");
        boundary.stop.mockReset().mockImplementation(async (params) => {
          params.assertCurrent?.();
          if (params.phase !== "inspect") {
            stopped = true;
            throw reachedStop;
          }
          return {
            stopped: false,
            inspected: true,
            runtimeInspected: true,
            running: true,
            serviceEnv: state.env,
            servicePid: holder.pid,
            serviceUpdateVerdict: {
              kind: "owned",
              root: state.root,
              fingerprint: "synthetic-starting-service",
              refreshDefinition: false,
            },
          };
        });
        vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
          createMockGatewayService({
            readCommand: async () => {
              await changeLease("acquire");
              return null;
            },
            readRuntime: async (_env, opts) => {
              expect(fs.readFileSync(databasePath)).toEqual(before);
              if (interrupt) {
                drained = waitForSignalExitBarriers(undefined, "startup inspection").catch(
                  (error: unknown) => error,
                );
                nativeReadCancelled = resolveCommandProcessSignal()?.aborted === true;
              } else if (mode.managed && !mode.interactive) {
                expect(opts?.timeoutMs).toBeLessThanOrEqual(30_000);
              }
              if (mode.managed) {
                await changeLease("release");
              }
              return { status: "running", pid: mode.managed ? holder.pid : process.pid };
            },
          }),
        );
        try {
          await withinTest(
            awaitGateBeforeSettlement(ready, closed, "Maintenance owner exited before readiness"),
            signal,
          );
          if (admission) {
            const refusal = () => {
              try {
                admission.recordContinuation();
              } catch (error) {
                expect(error).toBeInstanceOf(StateDatabaseOfflineMaintenanceError);
                return error;
              }
              throw new Error("Expected admission to refuse the existing offline lease");
            };
            const first = refusal();
            const next = refusal();
            expect(describeMaintenancePair(first, next, holder.pid)).toBe(
              ", holder=sqlite/sqlite, service=same-pid/same-pid, lease=same, resources=unknown/unknown",
            );
            expect(describeMaintenancePair(first, next, undefined)).toContain(
              "service=unknown/unknown",
            );
            expect(describeMaintenancePair(first, first, holder.pid)).toContain("lease=unknown");
            await changeLease("release");
            admission.recordContinuation();
            await changeLease("acquire");
            expect(describeMaintenancePair(first, refusal(), holder.pid)).toBe(
              ", holder=sqlite/sqlite, service=same-pid/same-pid, lease=changed, resources=unknown/unknown",
            );
          }
          await expect(
            beginDoctorRepair({
              root: state.root,
              options: { repair: true, nonInteractive: !mode.interactive },
              serviceInspectionDeadlineAtMs: Date.now() + 30_000,
            }),
          ).rejects.toThrow(
            interrupt
              ? "Doctor interrupted"
              : mode.update && mode.managed
                ? reachedStop.message
                : "undergoing offline maintenance",
          );
          expect(stopped).toBe(mode.update && mode.managed && !interrupt);
          if (interrupt) {
            expect(nativeReadCancelled).toBe(true);
          }
        } finally {
          await stopChildProcess(holder, 1_000, { force: true });
          await closed;
          await drained;
        }
      },
    );
  },
);
