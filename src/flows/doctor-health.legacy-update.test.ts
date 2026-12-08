// Install fixture mocks before importing the real maintenance owners.
import "./doctor-health.test-support.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatCliCommand } from "../cli/command-format.js";
import * as serviceMaintenance from "../cli/update-cli/update-command-service-maintenance.js";
import { ensureHeartbeatMonitorJobs } from "../commands/doctor-heartbeat-cadence-migration.js";
import { decodeDoctorHeartbeatJobRows } from "../commands/doctor-heartbeat-jobs.js";
import { retireHeartbeatWithDoctor } from "../commands/doctor-heartbeat-retirement.js";
import { recoverDoctorHeartbeatRun } from "../commands/doctor-heartbeat-run-recovery.js";
import { assertStaleDoctorGatewayStopped } from "../commands/doctor-maintenance-stale-service.js";
import * as doctorMaintenance from "../commands/doctor-maintenance.js";
import { runDoctorSessionSqlite } from "../commands/doctor-session-sqlite.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { cronRunLogEntryToDetail } from "../cron/run-history-detail.js";
import { CronService } from "../cron/service.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store.js";
import { resolveCronStoreKeyInDatabase } from "../cron/store/paths.js";
import { readCronQuarantinedJobsInDatabase } from "../cron/store/quarantine.kernel.js";
import {
  loadedCronStoreFromRows,
  loadCronRows,
  upsertCronJobRow,
} from "../cron/store/row-codec.js";
import {
  readCronRunRecordsInDatabase,
  recordCronRunInDatabase,
} from "../cron/store/run-history.kernel.js";
import { readActiveCronRunReceiptsInDatabase } from "../cron/store/run-receipt-read.js";
import {
  claimCronRunReceiptInDatabaseForTest,
  prepareCronRunReceiptClaim,
} from "../cron/store/run-receipt-store.test-support.js";
import { replaceCronRuntimeAuthorityRows } from "../cron/store/save.kernel.js";
import { getCronStoreKysely } from "../cron/store/schema.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import { seedCompletedRuntimePinMigration } from "../daemon/test-helpers/service-audit-runtime-pin.js";
import * as legacyGatewayLock from "../infra/gateway-lock-legacy.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import * as packageJson from "../infra/package-json.js";
import { createDoctorServiceInspectionBudget } from "../infra/update-doctor-deadline.js";
import * as builtRuntime from "../infra/update-git-runtime.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runDoctorHealthFlow } from "./doctor-health.js";
const { mocks, createDoctorRuntime, createDoctorConfig, stubDoctorEnv, withDoctorState } =
  await import("./doctor-health.test-support.js");
const candidateVersion = "2026.9.4";
const candidateBuildId = "2026.9.4-synthetic-candidate";
const runDoctor = (runtime = createDoctorRuntime()) =>
  runDoctorHealthFlow(runtime, { repair: true, nonInteractive: true });
const unverifiedState = { kind: "data-at-risk", reason: "gateway-state-unverified" };
function expectUncalled(...calls: ReturnType<typeof vi.fn>[]) {
  for (const call of calls) {
    expect(call).not.toHaveBeenCalled();
  }
}
function expectResult(resultPath: string, result: Record<string, unknown>) {
  expect(mocks.writeUpdatePostInstallDoctorResult).toHaveBeenCalledWith({
    resultPath,
    result: expect.objectContaining(result),
  });
}
const failureFacts = (...facts: Record<string, unknown>[]) =>
  expect.arrayContaining(facts.map((fact) => expect.objectContaining(fact)));
async function expectRefusal(
  run: Promise<void>,
  env: NodeJS.ProcessEnv,
  facts: unknown,
  ...commands: string[]
) {
  await expect(run).rejects.toMatchObject({
    name: "DoctorMaintenanceRefusalError",
    refusal: unverifiedState,
    failureFacts: facts,
  });
  for (const command of commands) {
    await expect(run).rejects.toThrow(formatCliCommand(`openclaw ${command}`, env));
  }
}
function resultState(
  run: (state: OpenClawTestState, resultPath: string, before: Buffer) => Promise<void>,
) {
  return withDoctorState(async (state) => {
    await state.writeConfig({});
    const resultPath = state.path("doctor-result.json");
    vi.stubEnv("OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH", resultPath);
    await run(state, resultPath, fs.readFileSync(state.configPath));
  });
}
function snapshot(runtime: GatewayServiceRuntime, port: number) {
  return {
    runtime,
    portUsage: { port, status: "busy" as const, listeners: [], hints: [] },
    healthy: true,
    staleGatewayPids: [],
    gatewayVersion: candidateVersion,
    gatewayBuildId: candidateBuildId,
    gatewayBootId: "candidate-boot",
  };
}

function managedService(state: OpenClawTestState, events: string[] = []) {
  let running = true;
  let pid = 4200;
  mocks.resident.mockImplementation(() => (running ? { pid } : undefined));
  const stop = vi.fn(async () => {
    events.push("stop");
    running = false;
  });
  const restart = vi.fn(async () => {
    events.push("restart");
    pid += 1;
    running = true;
    return { outcome: "completed" as const };
  });
  const service = {
    readCommand: async () => ({
      programArguments: [
        process.execPath,
        path.join(process.cwd(), "openclaw.mjs"),
        "gateway",
        "--port",
        "19754",
      ],
      environment: { OPENCLAW_STATE_DIR: state.stateDir, OPENCLAW_CONFIG_PATH: state.configPath },
    }),
    readRuntime: async (): Promise<GatewayServiceRuntime> => ({
      status: running ? "running" : "stopped",
      ...(running ? { pid } : {}),
      systemd: { managerUid: process.getuid?.() ?? 2001 },
    }),
    readLoadState: async () => ({ status: running ? "loaded" : "not-loaded" }),
    isLoaded: async () => running,
    // Stopping the process leaves the native autostart policy unchanged.
    isEnabled: async () => true,
    stop,
    restart,
  };
  mocks.service.mockReturnValue(service);
  return service;
}

function inspectStaleBuild() {
  mocks.inspectGatewayRestart.mockImplementation(async (params) => {
    const runtime = await params.service.readRuntime(params.env ?? process.env);
    const stale = runtime.pid === 4200;
    return {
      ...snapshot(runtime, params.port),
      healthy: !stale,
      gatewayBuildId: stale ? "2026.9.4-synthetic-previous" : candidateBuildId,
      gatewayBootId: stale ? "previous-boot" : "candidate-boot",
      ...(stale
        ? {
            buildIdMismatch: { expected: candidateBuildId, actual: "2026.9.4-synthetic-previous" },
          }
        : {}),
    };
  });
}

// Exercise the published 2026.6.33 parent's markers, not the current updater's builder.
beforeEach(() => {
  stubDoctorEnv({
    OPENCLAW_UPDATE_IN_PROGRESS: "1",
    OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR: "1",
    OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1",
    OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION: undefined,
    OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_SERVICE_REPAIR: undefined,
    OPENCLAW_UPDATE_PARENT_SUPPORTS_GATEWAY_RESTART: undefined,
    OPENCLAW_UPDATE_RUN_HANDOFF: undefined,
    OPENCLAW_UPDATE_RUN_ID: undefined,
    OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH: undefined,
    OPENCLAW_SERVICE_REPAIR_POLICY: undefined,
  });
  mocks.config.mockReset().mockReturnValue({});
  mocks.packageRoot.mockReturnValue(process.cwd());
  mocks.service.mockReset();
  mocks.probePortUsage.mockReset().mockResolvedValue("free");
  mocks.restartedHealthy = true;
  mocks.emulateNativeInstall = true;
  mocks.servicePlatform = undefined;
  mocks.taskDefinitelyStopped.mockReset().mockReturnValue(true);
  mocks.startupFallbackRuntime.mockReset().mockResolvedValue(null);
  mocks.outro.mockClear();
  mocks.runContributions.mockReset().mockResolvedValue(undefined);
  mocks.writeUpdatePostInstallDoctorResult.mockClear();
  vi.spyOn(packageJson, "readPackageVersion").mockResolvedValue(candidateVersion);
  vi.spyOn(builtRuntime, "readBuiltGatewayBuildId").mockResolvedValue(candidateBuildId);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  "stopped",
  "receipt-owner",
  "mismatched-receipt",
  "missing-run-owner",
  "legacy-default",
  "live",
  "unproved",
  "notification",
  "notification-disabled",
  "notification-resume-disabled",
] as const)(
  "keeps update Doctor successful with a %s heartbeat runtime owner",
  async (ownership) => {
    await resultState(async (state, resultPath) => {
      const cfg: OpenClawConfig = createDoctorConfig(state);
      const missingRunOwner = ownership === "missing-run-owner";
      const receiptOwner = ownership === "receipt-owner";
      const mismatchedReceipt = ownership === "mismatched-receipt";
      const legacyDefault = ownership === "legacy-default";
      if (legacyDefault) {
        cfg.agents = { entries: { work: {} } };
      } else if (ownership === "stopped" || receiptOwner || mismatchedReceipt || missingRunOwner) {
        cfg.agents = {
          ...cfg.agents,
          ownership: "explicit",
          entries: { ...cfg.agents?.entries, system: {} },
          defaults: { systemAgent: { agentId: "system" } },
        };
      }
      await state.writeConfig(cfg);
      const configBefore = fs.readFileSync(state.configPath);
      const storePath = resolveCronJobsStorePathFromConfig(cfg, state.env);
      const runningAtMs = Date.now() - 1_000;
      const disabledDuringConversion =
        ownership === "notification-disabled" || ownership === "notification-resume-disabled";
      const startupNotification = ownership === "notification" || disabledDuringConversion;
      const offline =
        ownership === "stopped" ||
        receiptOwner ||
        mismatchedReceipt ||
        missingRunOwner ||
        legacyDefault ||
        startupNotification;
      const storeKey = runOpenClawStateWriteTransaction(
        ({ db }) => {
          const key = resolveCronStoreKeyInDatabase(db, storePath, state.env);
          const job = upsertCronJobRow(
            db,
            key,
            {
              id: "interrupted-monitor",
              name: "Heartbeat",
              ...(legacyDefault ? {} : { agentId: "main", declarationKey: "heartbeat:main" }),
              enabled: true,
              createdAtMs: runningAtMs,
              updatedAtMs: runningAtMs,
              schedule: { kind: "every", everyMs: 900_000, anchorMs: runningAtMs },
              sessionTarget: "main",
              wakeMode: "next-heartbeat",
              payload: { kind: "systemEvent", text: "legacy placeholder" },
              state: { runningAtMs, ...(startupNotification ? { consecutiveErrors: 9 } : {}) },
            },
            0,
          );
          const receipt =
            receiptOwner || mismatchedReceipt || missingRunOwner
              ? claimCronRunReceiptInDatabaseForTest({
                  database: db,
                  prepared: prepareCronRunReceiptClaim({
                    storePath,
                    job,
                    agentId: missingRunOwner ? "retired" : "system",
                    startedAtMs: mismatchedReceipt ? runningAtMs - 1 : runningAtMs,
                  }),
                })
              : undefined;
          replaceCronRuntimeAuthorityRows({ db, storeKey: key, jobs: [job] });
          const row = loadCronRows(db, key)[0]!;
          // Reproduce the discriminator written by the published heartbeat owner.
          executeSqliteQuerySync(
            db,
            getCronStoreKysely(db)
              .updateTable("cron_jobs")
              .set({
                payload_kind: "heartbeat",
                job_json: JSON.stringify({
                  ...JSON.parse(row.job_json),
                  payload: { kind: "heartbeat" },
                }),
                ...(receipt
                  ? {
                      state_json: JSON.stringify({
                        ...JSON.parse(row.state_json),
                        runningReceiptId: receipt.receiptId,
                      }),
                    }
                  : {}),
              })
              .where("store_key", "=", key),
          );
          if (startupNotification) {
            recordCronRunInDatabase(db, {
              storeKey: key,
              jobId: job.id,
              runId: `cron:${job.id}:${runningAtMs}`,
              agentId: "main",
              startedAt: runningAtMs,
              endedAt: runningAtMs + 500,
              status: "failed",
              error: "synthetic provider failure",
              detail: cronRunLogEntryToDetail(
                {
                  ts: runningAtMs + 500,
                  jobId: job.id,
                  action: "finished",
                  status: "error",
                  completionStatus: "failed",
                  error: "synthetic provider failure",
                  runAtMs: runningAtMs,
                  durationMs: 500,
                  // Zero survives history decoding but is not a schedulable occurrence.
                  // Replay queues a schedule notice only for a still-enabled job.
                  nextRunAtMs: 0,
                },
                { storeKey: key },
              ),
            });
          }
          return key;
        },
        { env: state.env },
      );
      const read = () =>
        withExistingOpenClawStateDatabaseReadOnly(
          ({ db }) => ({
            rows: loadCronRows(db, storeKey),
            history: readCronRunRecordsInDatabase(db),
            activeReceipts: readActiveCronRunReceiptsInDatabase(db, storeKey, [
              "interrupted-monitor",
            ]),
          }),
          { env: state.env },
        )!;
      const before = read();
      await seedCompletedRuntimePinMigration(state.env);
      let live: Awaited<ReturnType<typeof acquireGatewayLock>> | undefined;
      try {
        if (!offline) {
          // Admission has its own live-writer refusal coverage. Reach the migration
          // guard here with a real live owner or no established offline custody.
          vi.spyOn(doctorMaintenance, "beginDoctorMaintenance").mockResolvedValue(undefined);
          if (ownership === "live") {
            live = await acquireGatewayLock({
              env: state.env,
              role: "gateway",
              allowInTests: true,
            });
          }
          await expect(retireHeartbeatWithDoctor(cfg, state.env)).rejects.toThrow(
            "is running or its runtime owner is unproved",
          );
        }
        const service = managedService(state);
        mocks.config.mockReturnValue(cfg);
        mocks.runContributions.mockImplementation(async () => {
          if (offline) {
            expect(await service.readRuntime()).toMatchObject({ status: "stopped" });
          }
          if (legacyDefault) {
            // The monitor planner requires an owner. Exercise legacy recovery at its boundary.
            runOpenClawStateWriteTransaction(
              (database) => {
                const [job] = decodeDoctorHeartbeatJobRows(loadCronRows(database.db, storeKey));
                expect(job).toBeDefined();
                expect(job?.agentId).toBeUndefined();
                const recovered = recoverDoctorHeartbeatRun({
                  database,
                  storeKey,
                  job: job!,
                  cfg,
                  nowMs: runningAtMs + 1_000,
                });
                expect(recovered?.state.runningAtMs).toBeUndefined();
              },
              { env: state.env },
            );
            return;
          }
          if (ownership === "notification-resume-disabled") {
            // Reproduce a durable pending receipt left by an interrupted Doctor
            // after payload conversion, before config retirement disabled it.
            await ensureHeartbeatMonitorJobs(cfg, storePath, state.env);
          }
          await retireHeartbeatWithDoctor(
            disabledDuringConversion
              ? { ...cfg, agents: { ...cfg.agents, defaults: { heartbeat: { every: "0m" } } } }
              : cfg,
            state.env,
          );
        });
        const runtime = createDoctorRuntime();
        await expect(runDoctor(runtime)).resolves.toBeUndefined();
        expect(runtime.exit).not.toHaveBeenCalledWith(1);
        const after = read();
        if (legacyDefault) {
          expectResult(resultPath, { status: "ok" });
          expect(after.history).toEqual([
            expect.objectContaining({
              agentId: undefined,
              status: "failed",
              startedAt: runningAtMs,
            }),
          ]);
        } else if (startupNotification) {
          expectResult(resultPath, { status: "ok" });
          expect(loadedCronStoreFromRows(after.rows).store.jobs[0]).toMatchObject({
            payload: { kind: "agentTurn" },
            enabled: !disabledDuringConversion,
            state: { runningAtMs, consecutiveErrors: 9 },
          });
          expect(after.history).toEqual(before.history);
          const notified = Promise.withResolvers<void>();
          const enqueueSessionEvent = vi.fn(async () => {
            notified.resolve();
            return { ok: true as const };
          });
          const cron = new CronService({
            scheduler: createTestGatewayScheduler(),
            storePath,
            cronEnabled: true,
            defaultAgentId: "main",
            nowMs: () => runningAtMs + 1_000,
            log: { debug() {}, info() {}, warn() {}, error() {} },
            enqueueSystemEvent: vi.fn(),
            enqueueSessionEvent,
            runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
          });
          const gateway = await acquireGatewayLock({
            env: state.env,
            role: "gateway",
            allowInTests: true,
          });
          try {
            await gateway!.run(() => cron.start());
            if (!disabledDuringConversion) {
              await notified.promise;
              expect(enqueueSessionEvent).toHaveBeenCalledExactlyOnceWith(
                expect.stringContaining("1 consecutive schedule errors"),
                expect.objectContaining({ agentId: "main", jobId: "interrupted-monitor" }),
              );
            } else {
              // An operator-disabled job needs result settlement, not a new
              // auto-disable transition or its notification.
              expect(enqueueSessionEvent).not.toHaveBeenCalled();
            }
            const settled = read();
            const recovered = loadedCronStoreFromRows(settled.rows).store.jobs[0]!;
            expect(recovered).toMatchObject({
              payload: { kind: "agentTurn" },
              enabled: false,
              state: {
                consecutiveErrors: 10,
                lastRunAtMs: runningAtMs,
                lastRunStatus: "error",
                lastError: "synthetic provider failure",
                lastDurationMs: 500,
              },
            });
            if (!disabledDuringConversion) {
              expect(recovered.state.autoDisabled?.reason).toBe("schedule-errors");
            }
            expect(recovered.state.runningAtMs).toBeUndefined();
            expect(settled.history).toEqual(after.history);
            expect(settled.history).toHaveLength(1);
            expect(
              withExistingOpenClawStateDatabaseReadOnly(
                ({ db }) => readCronQuarantinedJobsInDatabase(db, storeKey),
                { env: state.env },
              ),
            ).toEqual([]);
          } finally {
            cron.stop();
            await cron.waitForIdle();
            await gateway?.release();
          }
        } else if (ownership === "stopped" || receiptOwner) {
          expectResult(resultPath, { status: "ok" });
          expect(after.rows[0]?.payload_kind).toBe("agentTurn");
          expect(JSON.parse(after.rows[0]!.state_json)).toMatchObject({
            lastRunAtMs: runningAtMs,
            lastRunStatus: "error",
          });
          expect(JSON.parse(after.rows[0]!.state_json).runningAtMs).toBeUndefined();
          expect(after.history).toEqual([
            expect.objectContaining({
              jobId: "interrupted-monitor",
              agentId: receiptOwner ? "system" : "main",
              status: "failed",
              startedAt: runningAtMs,
            }),
          ]);
          expect(after.activeReceipts).toEqual([]);
          if (receiptOwner) {
            expect(before.activeReceipts).toEqual([expect.objectContaining({ agentId: "system" })]);
          }
        } else {
          if (mismatchedReceipt) {
            expect(before.activeReceipts).toEqual([
              expect.objectContaining({ agentId: "system", startedAtMs: runningAtMs - 1 }),
            ]);
            expect(runtime.error).toHaveBeenCalledWith(
              expect.stringContaining("has a receipt that does not match its running marker"),
            );
          }
          if (missingRunOwner) {
            expect(before.activeReceipts).toEqual([
              expect.objectContaining({ agentId: "retired" }),
            ]);
            expect(runtime.error).toHaveBeenCalledWith(
              expect.stringContaining('run owner "retired" is not configured'),
            );
          }
          expect(after).toEqual(before);
          expect(fs.readFileSync(state.configPath)).toEqual(configBefore);
          expectResult(resultPath, {
            status: "ok",
            warnings: [expect.stringContaining("Heartbeat migration deferred")],
          });
          expect(runtime.error).toHaveBeenCalledWith(
            expect.stringContaining("Heartbeat migration deferred"),
          );
        }
      } finally {
        await live?.release();
      }
    });
  },
);

it("imports retained legacy sessions after verified stop and before any candidate RPC", async () => {
  await withDoctorState(async (state) => {
    const storePath = state.statePath("agents", "main", "sessions", "sessions.json");
    const sessionKey = "agent:main:legacy";
    const sessionId = "retained-legacy-session";
    const cfg = { agents: { entries: { main: {} } }, session: { store: storePath } };
    await state.writeConfig(cfg);
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: { sessionId, updatedAt: 1 } }));
    mocks.config.mockReturnValue(cfg);
    await seedCompletedRuntimePinMigration(state.env);
    const events: string[] = [];
    const service = managedService(state, events);
    const readRuntime = service.readRuntime;
    const settling = vi.fn(readRuntime).mockResolvedValueOnce({
      status: "unknown",
      state: "deactivating",
      pid: 4200,
      systemd: { scope: "user" },
    });
    service.readRuntime = () => (events.at(-1) === "stop" ? settling() : readRuntime());
    vi.spyOn(legacyGatewayLock, "readLegacyGatewayLockIdentity").mockImplementation(async () => {
      const runtime = await readRuntime();
      return runtime.pid === 4200
        ? { pid: 4200, state: "alive", path: state.path("legacy-gateway.lock") }
        : undefined;
    });
    mocks.inspectGatewayRestart.mockImplementation(async () => {
      throw new Error("RPC attempted before retained session import");
    });
    mocks.probePortUsage.mockImplementation(async () => {
      expect(await service.readRuntime()).toMatchObject({ status: "stopped" });
      events.push("verified-stop");
      return "free";
    });
    mocks.runContributions.mockImplementation(async (ctx) => {
      expect(ctx.gatewayMaintenanceActive).toBe(true);
      expect(events).toEqual(["stop", "verified-stop"]);
      expect(service.restart).not.toHaveBeenCalled();
      const imported = await runDoctorSessionSqlite({
        cfg: ctx.cfg,
        env: state.env,
        allAgents: true,
        mode: "import",
      });
      expect(imported.totals).toMatchObject({ importedEntries: 1, archivedLegacyStoreFiles: 1 });
      events.push("import");
    });
    mocks.waitForGatewayHealthyRestart.mockImplementation(async (params) => {
      expect(events).toEqual(["stop", "verified-stop", "import", "restart"]);
      expect(
        loadExactSessionEntry({ env: state.env, agentId: "main", storePath, sessionKey })?.entry
          .sessionId,
      ).toBe(sessionId);
      expect(params).toMatchObject({
        expectedVersion: candidateVersion,
        expectedBuildId: candidateBuildId,
      });
      events.push("verified");
      return {
        ...snapshot(await service.readRuntime(), params.port),
        outcome: "ready",
        waitOutcome: "healthy",
      };
    });

    await runDoctor();

    expect(events).toEqual(["stop", "verified-stop", "import", "restart", "verified"]);
    expect(mocks.inspectGatewayRestart).not.toHaveBeenCalled();
    expect(mocks.outro).toHaveBeenCalledWith("Doctor complete.");
  });
});

it.each(["active", "deactivating"])(
  "verifies an accepted %s stop within the inspection deadline",
  async (state) => {
    vi.useFakeTimers();
    try {
      const now = performance.now();
      const pending = {
        state,
        status: state === "active" ? "running" : "unknown",
        pid: 4200,
        systemd: {},
      };
      mocks.service.mockReturnValue({
        readRuntime: async () => (performance.now() - now < 20 ? pending : { status: "stopped" }),
      });
      vi.spyOn(legacyGatewayLock, "readLegacyGatewayLockIdentity").mockResolvedValue(undefined);
      const verified = expect(
        assertStaleDoctorGatewayStopped({
          env: {},
          stopped: { stopped: true, inspected: true, runtimeInspected: true, running: true },
          stale: { pid: 4200, port: 19754, version: candidateVersion, buildId: candidateBuildId },
          stopDeadline: now + 500,
          remainingServiceInspectionMs: createDoctorServiceInspectionBudget(Date.now() + 60),
          signal: new AbortController().signal,
        }),
      ).resolves.toBeUndefined();
      await Promise.all([verified, vi.advanceTimersByTimeAsync(60)]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  "manager-refused",
  "old-listener-remains",
  "stop-unconfirmed",
  "identity-uninspectable",
] as const)("reports stale stop failure before repair mutations: %s", async (failure) => {
  await resultState(async (state, resultPath, configBefore) => {
    const service = managedService(state);
    inspectStaleBuild();
    const skipped =
      "Gateway restoration identity could not be inspected; the managed service was not stopped.";
    if (failure === "manager-refused") {
      service.stop.mockRejectedValueOnce(new Error("synthetic native stop refused"));
    } else if (failure === "old-listener-remains") {
      mocks.probePortUsage.mockResolvedValue("busy");
    } else if (failure === "stop-unconfirmed") {
      // The port is free, but the manager reports an unknown state with the old PID.
      const readRuntime = service.readRuntime;
      service.readRuntime = async () =>
        service.stop.mock.calls.length > service.restart.mock.calls.length
          ? { status: "unknown", pid: 4200 }
          : await readRuntime();
      // An unknown state restores through a plain start.
      Object.assign(service, { start: service.restart });
    } else {
      // No user D-Bus: the stop is skipped before the native manager is asked.
      const inspect = serviceMaintenance.maybeStopManagedServiceBeforeMutableUpdate;
      vi.spyOn(serviceMaintenance, "maybeStopManagedServiceBeforeMutableUpdate").mockImplementation(
        async (params) =>
          params.phase === "inspect"
            ? await inspect(params)
            : {
                ...(await inspect({ ...params, phase: "inspect" })),
                stopped: false,
                serviceMutationAllowed: false,
                serviceMutationSkipMessage: skipped,
                serviceUpdateVerdict: { kind: "unavailable" as const, message: skipped },
              },
      );
    }
    const facts = failureFacts({ check: "gateway-stop", code: "stale-gateway-stop-failed" });
    const run = runDoctor();

    await expectRefusal(run, state.env, facts, "gateway restart", "gateway status --deep");
    if (failure === "identity-uninspectable") {
      // The message must not claim a stop was attempted for a PID that still runs.
      await expect(run).rejects.toThrow(
        `Stale Gateway PID 4200 was not stopped: ${skipped} Observed: service=running, PID=4200,`,
      );
      expect(service.stop).not.toHaveBeenCalled();
    } else {
      expect(service.stop).toHaveBeenCalledOnce();
    }
    if (failure === "stop-unconfirmed") {
      // A free port and an unknown state do not show the old Gateway still running.
      await expect(run).rejects.toThrow(
        "Stale Gateway PID 4200 could not be confirmed stopped: service=unknown, PID=4200, port 19754=free",
      );
    }
    expectUncalled(mocks.config, mocks.runContributions);
    expect(fs.readFileSync(state.configPath)).toEqual(configBefore);
    expectResult(resultPath, {
      status: "error",
      configHash: "unchanged",
      maintenanceRefusal: unverifiedState,
      failureFacts: facts,
    });
    expect(mocks.outro).not.toHaveBeenCalledWith("Doctor complete.");
  });
});

it("records advisory restoration when the service runs without verified readiness", async () => {
  // Exercise Gateway readiness after repair, not runtime capability admission.
  vi.spyOn(runtimePaths, "resolveNodeRuntimeInfo").mockResolvedValue({
    status: "supported",
    version: "26.8.1",
    sqliteVersion: "3.53.4",
    sqliteProbe: { available: true, version: "3.53.4", text: true, blob: true, json: true },
    nodeSharedSqlite: false,
  });
  await resultState(async (state, resultPath) => {
    await seedCompletedRuntimePinMigration(state.env);
    const events: string[] = [];
    const service = managedService(state, events);
    inspectStaleBuild();
    mocks.runContributions.mockImplementation(async () => {
      events.push("repair");
    });
    mocks.waitForGatewayHealthyRestart.mockImplementation(async (params) => {
      expect(events).toEqual(["stop", "repair", "restart"]);
      return {
        ...snapshot(await service.readRuntime(), params.port),
        healthy: false,
        gatewayBuildId: null,
        gatewayBootId: undefined,
        probeError: "synthetic replacement identity unavailable",
        outcome: "failed",
        waitOutcome: "timeout",
      };
    });
    const runtime = createDoctorRuntime();
    await expect(runDoctor(runtime)).resolves.toBeUndefined();
    expectResult(resultPath, {
      status: "ok",
      warnings: expect.arrayContaining(
        [
          "Gateway started after Doctor maintenance, but readiness was not verified",
          "synthetic readiness failure",
          ...["status --deep", "diagnostics export"].map((command) =>
            formatCliCommand(`openclaw gateway ${command}`, state.env),
          ),
        ].map((warning) => expect.stringContaining(warning)),
      ),
    });
    expectUncalled(runtime.error);
    expect(runtime.exit).not.toHaveBeenCalledWith(1);
    expect(mocks.outro).toHaveBeenCalledWith("Doctor complete.");
    expect(events).toEqual(["stop", "repair", "restart"]);
    expect(runtime.log).not.toHaveBeenCalledWith(
      "Gateway restarted and verified after Doctor maintenance.",
    );
  });
});

it.each([false, true])(
  "refuses repair behind a live legacy tempfile lock (external=%s)",
  async (external) => {
    if (external) {
      vi.stubEnv("OPENCLAW_SERVICE_REPAIR_POLICY", "external");
    }
    await resultState(async (state, resultPath, configBefore) => {
      const legacyTmpDir = state.path("legacy-tmp");
      const uid = process.getuid?.();
      const lockDir = path.join(legacyTmpDir, uid === undefined ? "openclaw" : `openclaw-${uid}`);
      fs.mkdirSync(lockDir, { recursive: true });
      const configHash = createHash("sha256").update(state.configPath).digest("hex").slice(0, 8);
      const lockPath = path.join(lockDir, `gateway.${configHash}.lock`);
      const startTime = getFileLockProcessStartTime(process.pid);
      expect(startTime).not.toBeNull();
      // 6.33's lock has no port or role; Linux uses the real /proc starttime.
      const lockBefore = JSON.stringify({
        pid: process.pid,
        startTime,
        createdAt: new Date().toISOString(),
        configPath: state.configPath,
      });
      fs.writeFileSync(lockPath, lockBefore);
      const tmpdir = vi.spyOn(os, "tmpdir").mockReturnValue(legacyTmpDir);
      const service = managedService(state);
      service.readCommand = async () => {
        throw new Error("synthetic native manager unavailable");
      };

      try {
        const serviceFailure = failureFacts({ code: "stale-gateway-service-unverified" });
        const run = runDoctor();
        await expectRefusal(
          run,
          state.env,
          external ? [] : serviceFailure,
          external ? "doctor --fix" : "gateway status --deep",
        );

        expectUncalled(service.stop, service.restart, mocks.config, mocks.runContributions);
        expect(fs.readFileSync(state.configPath)).toEqual(configBefore);
        expect(fs.readFileSync(lockPath, "utf8")).toBe(lockBefore);
        expect(fs.existsSync(resolveOpenClawStateSqlitePath(state.env))).toBe(false);
        expectResult(resultPath, {
          status: "error",
          configHash: "unchanged",
          maintenanceRefusal: unverifiedState,
          failureFacts: external
            ? [
                expect.objectContaining({
                  check: "doctor",
                  code: "doctor-failed",
                  message: expect.stringContaining("Legacy Gateway lock"),
                }),
              ]
            : serviceFailure,
        });
        expect(mocks.outro).not.toHaveBeenCalledWith("Doctor complete.");
      } finally {
        tmpdir.mockRestore();
      }
    });
  },
);
