import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { saveCronJobsStore } from "../cron/store.js";
import { resolveSessionSqliteMigrationRunsDir } from "../infra/session-sqlite-migration-manifest.js";
import { runWithDoctorMigrationBackup } from "../infra/update-doctor-migration-attribution.js";
import {
  createUpdateRun,
  finishUpdateRun,
  recordUpdateRunVerification,
} from "../infra/update-run-ledger.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { withDoctorConfigMaintenance } from "./doctor-config-flow.test-support.js";
import {
  backupDoctorMigrationDatabases,
  backupDoctorSqliteDatabases,
  captureFreshDoctorMigrationTables,
} from "./doctor-migration-backup.js";
import { collectRecoveryInventory } from "./doctor-session-sqlite-recovery-inventory.js";
import {
  applyLegacyCronStoreRepair,
  loadLegacyCronRepairState,
} from "./doctor/cron/legacy-repair.js";
import {
  completeCronRepairBackup,
  repairLegacyCronJobOwnersForDoctor,
} from "./doctor/cron/store-repair.js";

afterEach(() => vi.restoreAllMocks());

const backupPaths = (databasePath: string) =>
  fs
    .readdirSync(path.dirname(databasePath))
    .filter((name) => name.endsWith(".bak"))
    .map((name) => path.join(path.dirname(databasePath), name));

it.each(["owner", "legacy"] as const)(
  "registers the real %s cron repair original through completion and later-update eligibility",
  async (entry) => {
    await withOpenClawTestState({ label: "cron-recovery-registration" }, async (state) => {
      const cfg = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
      const storePath = state.statePath("cron", "jobs.json");
      const job = makeCronJob({ id: "repair-me", enabled: false });
      await saveCronJobsStore(storePath, { version: 1, jobs: [job] });
      const { db, path: databasePath } = openOpenClawStateDatabase();
      if (entry === "legacy") {
        db.prepare(
          "UPDATE cron_jobs SET job_json = json_set(job_json, '$.delivery.mode', ' NoNe ')",
        ).run();
      }
      const before = db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?").get(job.id);
      const inventory = () => collectRecoveryInventory({ cfg, env: state.env });
      await withDoctorConfigMaintenance(async () => {
        const maintenance = getOpenClawDatabaseMaintenanceScope()!;
        const assertCurrent = () => maintenance.assertDatabaseAccess(databasePath);
        const repair = async () => {
          if (entry === "owner") {
            return repairLegacyCronJobOwnersForDoctor(
              { env: state.env },
              { assertCurrent, assertOwnedInTransaction: assertCurrent },
              storePath,
              "main",
            );
          }
          const inspected = await loadLegacyCronRepairState({
            cfg,
            storePath,
            env: state.env,
            readOnly: true,
          });
          expect(inspected).not.toBeNull();
          return applyLegacyCronStoreRepair({ cfg, state: inspected! });
        };
        await repair();
        const backups = backupPaths(databasePath);
        expect(backups).toHaveLength(1);
        expect(
          db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?").get(job.id),
        ).not.toEqual(before);
        expect(inventory().report.artifacts).toContainEqual(
          expect.objectContaining({
            path: backups[0],
            outcome: "protected",
            reason: "awaiting-later-completed-update",
          }),
        );
        const refs = inventory().references.get(backups[0]!)!;
        expect(refs).toHaveLength(1);
        expect(refs[0]!.move.artifact?.classification).toBe("protected");
        expect(refs[0]!.target.plannedMoves[0]?.artifact?.classification).toBe("protected");
        expect(refs[0]!.target.completedMoves[0]?.artifact?.classification).toBe("protected");
        expect(refs[0]!.run.manifest.completedAt).toBeDefined();
        expect(refs[0]!.target.validationBeforeArchive).toBe("passed");
        await repair();
        expect(backupPaths(databasePath)).toEqual(backups);
        const completedAt = inventory().references.get(backups[0]!)![0]!.run.manifest.completedAt!;
        using clock = vi.spyOn(Date, "now");
        clock.mockReturnValue(Date.parse(completedAt) + 1_000);
        const run = createUpdateRun({ trigger: "cli" }, { env: state.env });
        finishUpdateRun(run.runId, { status: "succeeded" }, { env: state.env });
        expect(inventory().report.artifacts).toContainEqual(
          expect.objectContaining({
            path: backups[0],
            outcome: "protected",
            reason: "awaiting-later-completed-update",
          }),
        );
        recordUpdateRunVerification(
          run.runId,
          {
            serviceRunning: true,
            versionMatch: true,
            settled: true,
            readyz: true,
            channelsReady: true,
            coreReady: true,
            pluginErrors: [],
          },
          { env: state.env },
        );
        expect(inventory().report.artifacts).toContainEqual(
          expect.objectContaining({
            path: backups[0],
            outcome: "candidate",
            reason: "producer-verified-original",
          }),
        );
        expect(fs.existsSync(backups[0]!)).toBe(true);
      });
    });
  },
);

it("reuses an interrupted plan's original but captures a different planned effect", async () => {
  await withOpenClawTestState({ label: "cron-recovery-retry" }, async (state) => {
    const storePath = state.statePath("cron", "jobs.json");
    await saveCronJobsStore(storePath, { version: 1, jobs: [makeCronJob({ id: "ownerless" })] });
    const { path: databasePath } = openOpenClawStateDatabase();
    await withDoctorConfigMaintenance(async () => {
      const assertCurrent = () =>
        getOpenClawDatabaseMaintenanceScope()!.assertDatabaseAccess(databasePath);
      const interrupted = {
        assertCurrent,
        assertOwnedInTransaction() {
          throw new Error("repair interrupted before write");
        },
      };
      const attempt = (owner: string) =>
        repairLegacyCronJobOwnersForDoctor({ env: state.env }, interrupted, storePath, owner);
      await expect(attempt("main")).rejects.toThrow("repair interrupted before write");
      const first = backupPaths(databasePath);
      expect(first).toHaveLength(1);
      expect(collectRecoveryInventory({ cfg: {}, env: state.env }).report.artifacts).toContainEqual(
        expect.objectContaining({
          path: first[0],
          outcome: "protected",
          reason: "incomplete-recovery-operation",
        }),
      );
      const original = fs.readFileSync(first[0]!);
      await expect(attempt("main")).rejects.toThrow("repair interrupted before write");
      expect(backupPaths(databasePath)).toEqual(first);
      await expect(attempt("research")).rejects.toThrow("repair interrupted before write");
      expect(backupPaths(databasePath)).toHaveLength(2);
      const result = await repairLegacyCronJobOwnersForDoctor(
        { env: state.env },
        { assertCurrent, assertOwnedInTransaction: assertCurrent },
        storePath,
        "main",
      );
      expect(result).toMatchObject({ changed: 1, backupPath: first[0] });
      expect(backupPaths(databasePath)).toHaveLength(2);
      expect(fs.readFileSync(first[0]!)).toEqual(original);
      const artifacts = collectRecoveryInventory({ cfg: {}, env: state.env }).report.artifacts;
      expect(artifacts).toContainEqual(
        expect.objectContaining({
          path: first[0],
          outcome: "protected",
          reason: "awaiting-later-completed-update",
        }),
      );
      expect(artifacts).toContainEqual(
        expect.objectContaining({
          outcome: "protected",
          reason: "incomplete-recovery-operation",
        }),
      );
    });
  });
});

it("returns registration failures while retaining the verified original and committed repair", async () => {
  await withOpenClawTestState({ label: "cron-recovery-warning" }, async (state) => {
    const storePath = state.statePath("cron", "jobs.json");
    await saveCronJobsStore(storePath, { version: 1, jobs: [makeCronJob({ id: "ownerless" })] });
    fs.writeFileSync(
      resolveSessionSqliteMigrationRunsDir(state.env),
      "unavailable manifest directory",
    );
    const { db, path: databasePath } = openOpenClawStateDatabase();
    await withDoctorConfigMaintenance(async () => {
      const assertCurrent = () =>
        getOpenClawDatabaseMaintenanceScope()!.assertDatabaseAccess(databasePath);
      const result = await repairLegacyCronJobOwnersForDoctor(
        { env: state.env },
        { assertCurrent, assertOwnedInTransaction: assertCurrent },
        storePath,
        "main",
      );
      expect(result.changed).toBe(1);
      expect(result.warnings).toEqual([expect.stringContaining("cleanup registration failed")]);
      expect(fs.existsSync(result.backupPath!)).toBe(true);
      expect(db.prepare("SELECT agent_id FROM cron_jobs WHERE job_id = 'ownerless'").get()).toEqual(
        {
          agent_id: "main",
        },
      );
    });
  });
});

it("discovers only historical shared cron originals without granting completion or retirement", async () => {
  await withOpenClawTestState({ label: "cron-recovery-unmanifested" }, async (state) => {
    const name =
      "openclaw.sqlite.doctor-cron-1790000000000-12345678-1234-4123-8123-123456789abc.bak";
    const original = state.statePath("state", name);
    const unrelated = [
      state.statePath("state", name.replace("1790000000000", "invalid")),
      state.statePath("state", name.replace("4123", "1123")),
      state.statePath("state", `${name}.copy`),
      path.join(state.agentDir(), name),
    ];
    for (const file of [original, ...unrelated]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "retained original");
    }
    const inventory = collectRecoveryInventory({ cfg: {}, env: state.env });
    expect(inventory.report.artifacts).toEqual([
      expect.objectContaining({
        path: original,
        runs: [],
        outcome: "protected",
        reason: "unmanifested-recovery-original",
      }),
    ]);
    expect(inventory.references.size).toBe(0);
    for (const file of [original, ...unrelated]) {
      expect(fs.readFileSync(file, "utf8")).toBe("retained original");
    }
  });
});

it("does not complete a backup borrowed from another startup repair", async () => {
  await withOpenClawTestState({ label: "cron-recovery-borrowed" }, async (state) => {
    const cfg = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
    const storePath = state.statePath("cron", "jobs.json");
    const job = makeCronJob({ id: "repair-me", enabled: false });
    await saveCronJobsStore(storePath, { version: 1, jobs: [job] });
    const { db, path: databasePath } = openOpenClawStateDatabase();
    db.prepare(
      "UPDATE cron_jobs SET job_json = json_set(job_json, '$.delivery.mode', ' NoNe ')",
    ).run();
    await withDoctorConfigMaintenance(async () => {
      await runWithDoctorMigrationBackup(captureFreshDoctorMigrationTables, async () => {
        const borrowed = await backupDoctorMigrationDatabases({
          env: state.env,
          databasePaths: [databasePath],
          pendingDatabasePaths: [databasePath],
        });
        expect(borrowed.warnings).toEqual([]);
        const backups = backupPaths(databasePath);
        expect(backups).toHaveLength(1);
        const inspected = await loadLegacyCronRepairState({
          cfg,
          storePath,
          env: state.env,
          readOnly: true,
        });
        expect(inspected).not.toBeNull();
        const result = await applyLegacyCronStoreRepair({ cfg, state: inspected! });
        expect(result.warnings).toEqual([]);
        expect(backupPaths(databasePath)).toEqual(backups);
        const inventory = collectRecoveryInventory({ cfg, env: state.env });
        expect(inventory.report.artifacts).toContainEqual(
          expect.objectContaining({
            path: backups[0],
            outcome: "protected",
            reason: "incomplete-recovery-operation",
          }),
        );
        expect(inventory.references.get(backups[0]!)![0]!.run.manifest.completedAt).toBeUndefined();
      });
    });
  });
});

it.each(["env", "trial", "standalone"] as const)(
  "keeps the cron copy protected until the initiating update verifies (%s)",
  async (mode) => {
    await withOpenClawTestState({ label: "cron-recovery-initiating" }, async (state) => {
      const cfg = { agents: { ownership: "explicit" as const, entries: { main: {} } } };
      const storePath = state.statePath("cron", "jobs.json");
      const job = makeCronJob({ id: "repair-me", enabled: false });
      await saveCronJobsStore(storePath, { version: 1, jobs: [job] });
      const { db, path: databasePath } = openOpenClawStateDatabase();
      db.prepare(
        "UPDATE cron_jobs SET job_json = json_set(job_json, '$.delivery.mode', ' NoNe ')",
      ).run();
      const initiating = createUpdateRun({ trigger: "cli" }, { env: state.env });
      if (mode === "env") {
        vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", initiating.runId);
      } else if (mode === "trial") {
        const { resolvePrefix, writeTrial } = await import("../update/store.js");
        await writeTrial(
          {
            v: 2,
            runId: initiating.runId,
            phase: "trial",
            target: "releases/candidate",
            previous: "releases/stable",
            version: "2026.12.26",
            createdAt: Date.now(),
            attempts: 1,
          },
          resolvePrefix(state.env),
        );
      }
      try {
        const runRepair = async () => {
          const inspected = await loadLegacyCronRepairState({
            cfg,
            storePath,
            env: state.env,
            readOnly: true,
          });
          expect(inspected).not.toBeNull();
          const result = await applyLegacyCronStoreRepair({ cfg, state: inspected! });
          expect(result.warnings).toEqual([]);
        };
        if (mode === "trial") {
          const { runWithAdmittedUpdateRunId } =
            await import("../infra/update-doctor-migration-attribution.js");
          await runWithAdmittedUpdateRunId(initiating.runId, async () => {
            await withDoctorConfigMaintenance(runRepair);
          });
        } else {
          await withDoctorConfigMaintenance(runRepair);
        }
      } finally {
        vi.unstubAllEnvs();
      }
      const backups = backupPaths(databasePath);
      expect(backups).toHaveLength(1);
      const verify = (runId: string) =>
        recordUpdateRunVerification(
          runId,
          mode === "trial" && runId === initiating.runId
            ? { serviceRunning: true, versionMatch: true, coreReady: true }
            : {
                serviceRunning: true,
                versionMatch: true,
                settled: true,
                readyz: true,
                channelsReady: true,
                coreReady: true,
                pluginErrors: [],
              },
          { env: state.env },
        );
      const inventory = () =>
        collectRecoveryInventory({
          cfg,
          env: state.env,
          ...(mode === "trial"
            ? { committedTrialRunId: initiating.runId, committedTrialAt: Date.now() }
            : {}),
        });
      expect(inventory().report.artifacts).toContainEqual(
        expect.objectContaining({
          path: backups[0],
          outcome: "protected",
          reason:
            mode === "standalone" ? "awaiting-later-completed-update" : "unfinished-update-run",
        }),
      );
      verify(initiating.runId);
      finishUpdateRun(
        initiating.runId,
        mode === "trial"
          ? { status: "succeeded", confirmedAtMs: Date.now() }
          : { status: "succeeded" },
        { env: state.env },
      );
      expect(inventory().report.artifacts).toContainEqual(
        expect.objectContaining({
          path: backups[0],
          outcome: mode === "standalone" ? "protected" : "candidate",
          reason:
            mode === "standalone" ? "awaiting-later-completed-update" : "verified-update-backup",
        }),
      );
      if (mode === "trial") {
        expect(collectRecoveryInventory({ cfg, env: state.env }).report.artifacts).toContainEqual(
          expect.objectContaining({
            path: backups[0],
            outcome: "candidate",
            reason: "verified-update-backup",
          }),
        );
      }
      if (mode === "standalone") {
        expect(
          collectRecoveryInventory({
            cfg,
            env: state.env,
            committedTrialRunId: initiating.runId,
            committedTrialAt: Date.now() + 60_000,
          }).report.artifacts,
        ).toContainEqual(
          expect.objectContaining({
            path: backups[0],
            outcome: "protected",
            reason: "awaiting-later-completed-update",
          }),
        );
      }
      const completedAt = inventory().references.get(backups[0]!)![0]!.run.manifest.completedAt!;
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(Date.parse(completedAt) + 1_000);
      const later = createUpdateRun({ trigger: "cli" }, { env: state.env });
      verify(later.runId);
      finishUpdateRun(later.runId, { status: "succeeded" }, { env: state.env });
      expect(inventory().report.artifacts).toContainEqual(
        expect.objectContaining({
          path: backups[0],
          outcome: "candidate",
        }),
      );
    });
  },
);

it("warns when the registered backup record cannot be read back for completion", async () => {
  await withOpenClawTestState({ label: "cron-recovery-unreadable" }, async (state) => {
    const { path: databasePath } = openOpenClawStateDatabase();
    await withDoctorConfigMaintenance(async () => {
      const maintenance = getOpenClawDatabaseMaintenanceScope()!;
      const backup = await backupDoctorSqliteDatabases({
        env: state.env,
        databasePaths: [databasePath],
        pendingDatabasePaths: [databasePath],
        authority: { assertCurrent: () => maintenance.assertDatabaseAccess(databasePath) },
        repair: { key: "unreadable-manifest-test" },
        requireSnapshots: true,
      });
      expect(backup.manifestPath).toBeDefined();
      fs.writeFileSync(backup.manifestPath!, "not json");
      const warnings = await completeCronRepairBackup(
        { env: state.env },
        { backupPath: backup.snapshots![0]!.path, manifestPath: backup.manifestPath },
      );
      expect(warnings).toEqual([expect.stringContaining("completion registration failed")]);
      expect(fs.existsSync(backup.snapshots![0]!.path)).toBe(true);
    });
  });
});

it("keeps an interrupted cron original protected after the update verifies", async () => {
  await withOpenClawTestState({ label: "cron-recovery-interrupted-update" }, async (state) => {
    const storePath = state.statePath("cron", "jobs.json");
    await saveCronJobsStore(storePath, { version: 1, jobs: [makeCronJob({ id: "ownerless" })] });
    const { path: databasePath } = openOpenClawStateDatabase();
    const run = createUpdateRun({ trigger: "cli" }, { env: state.env });
    vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", run.runId);
    try {
      await withDoctorConfigMaintenance(async () => {
        const assertCurrent = () =>
          getOpenClawDatabaseMaintenanceScope()!.assertDatabaseAccess(databasePath);
        await expect(
          repairLegacyCronJobOwnersForDoctor(
            { env: state.env },
            {
              assertCurrent,
              assertOwnedInTransaction() {
                throw new Error("repair interrupted before write");
              },
            },
            storePath,
            "main",
          ),
        ).rejects.toThrow("repair interrupted before write");
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const backups = backupPaths(databasePath);
    expect(backups).toHaveLength(1);
    recordUpdateRunVerification(
      run.runId,
      {
        serviceRunning: true,
        versionMatch: true,
        settled: true,
        readyz: true,
        channelsReady: true,
        coreReady: true,
        pluginErrors: [],
      },
      { env: state.env },
    );
    finishUpdateRun(run.runId, { status: "succeeded" }, { env: state.env });
    expect(collectRecoveryInventory({ cfg: {}, env: state.env }).report.artifacts).toContainEqual(
      expect.objectContaining({
        path: backups[0],
        outcome: "protected",
        reason: "incomplete-recovery-operation",
      }),
    );
  });
});

it("persists the standalone hold when offline Doctor completes an interrupted cron backup", async () => {
  await withOpenClawTestState({ label: "cron-recovery-doctor-complete" }, async (state) => {
    const storePath = state.statePath("cron", "jobs.json");
    await saveCronJobsStore(storePath, { version: 1, jobs: [makeCronJob({ id: "ownerless" })] });
    const { path: databasePath } = openOpenClawStateDatabase();
    await withDoctorConfigMaintenance(async () => {
      const assertCurrent = () =>
        getOpenClawDatabaseMaintenanceScope()!.assertDatabaseAccess(databasePath);
      await expect(
        repairLegacyCronJobOwnersForDoctor(
          { env: state.env },
          {
            assertCurrent,
            assertOwnedInTransaction() {
              throw new Error("repair interrupted before write");
            },
          },
          storePath,
          "main",
        ),
      ).rejects.toThrow("repair interrupted before write");
      const { completeDoctorMigrationBackups } =
        await import("./doctor-migration-backup-artifacts.js");
      completeDoctorMigrationBackups(state.env, [databasePath]);
    });
    const backups = backupPaths(databasePath);
    expect(backups).toHaveLength(1);
    const inventory = collectRecoveryInventory({ cfg: {}, env: state.env });
    expect(inventory.report.artifacts).toContainEqual(
      expect.objectContaining({
        path: backups[0],
        outcome: "protected",
        reason: "awaiting-later-completed-update",
      }),
    );
    const refs = inventory.references.get(backups[0]!)!;
    expect(refs[0]!.target.plannedMoves[0]?.artifact?.classification).toBe("protected");
    expect(refs[0]!.target.completedMoves[0]?.artifact?.classification).toBe("protected");
  });
});
