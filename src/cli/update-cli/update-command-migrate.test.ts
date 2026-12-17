import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import * as terminalNote from "../../../packages/terminal-core/src/note.js";
import * as databaseEngine from "../../commands/doctor-database-engine.js";
import { completeDoctorMigrationBackups } from "../../commands/doctor-migration-backup-artifacts.js";
import { backupDoctorSqliteDatabases } from "../../commands/doctor-migration-backup.js";
import { withDoctorSqliteMaintenanceLock } from "../../commands/doctor-sqlite-maintenance-lock.js";
import * as doctorUi from "../../commands/doctor-ui.js";
import * as contributions from "../../flows/doctor-health-contributions.js";
import * as doctor from "../../flows/doctor-health.js";
import * as jsonFiles from "../../infra/json-files.js";
import * as ownedSnapshots from "../../infra/sqlite-readonly-location.js";
import * as snapshots from "../../infra/sqlite-snapshot-source.js";
import * as coldNavigation from "../../infra/state-migrations.cold-navigation.js";
import * as databaseBackup from "../../infra/update-database-backup.js";
import { recordUpdateDoctorDeferredInspectionChecks } from "../../infra/update-doctor-result.js";
import * as updateHistory from "../../infra/update-run-ledger.js";
import { renderUpdateRunSummary } from "../../infra/update-run-notice.js";
import { listUpdateRuns } from "../../infra/update-run-reader.js";
import { defaultRuntime } from "../../runtime.js";
import * as snapshotBackup from "../../snapshot/database-backup.js";
import { completeDeletion } from "../../state/agent-deletion-journal.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import { invalidateOpenClawAgentDatabaseIntegrityBeforeMutation } from "../../state/openclaw-agent-db-lease.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { unregisterOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-state-db-contract.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as readiness from "../daemon-cli/restart-health-probe.js";
import * as sharedUpdate from "./shared.js";
import {
  updateFinishCommand,
  updateMigrateCommand,
  updateRestoreCommand,
} from "./update-command-migrate.js";

afterEach(() => vi.restoreAllMocks());

const nativeDoctorState = {
  scenario: "minimal" as const,
  env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", OPENCLAW_SUPERVISOR_MODE: "external" },
};

const readText = (file: string) => fs.readFile(file, "utf8");

it.each(["current", "old-schema", "wrong-owner", "unregistered-old-schema"] as const)(
  "verifies startup stores before accepting native migration (%s)",
  async (condition) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await state.writeConfig({ agents: { entries: { main: {} } } });
      const agentPath = path.join(state.agentDir(), "openclaw-agent.sqlite");
      const heldDir = state.agentDir("retired");
      const heldPath = path.join(heldDir, "openclaw-agent.sqlite");
      for (const [agentId, pathname] of [
        ["main", agentPath],
        ["retired", heldPath],
      ] as const) {
        openOpenClawAgentDatabase({ agentId, path: pathname, env: state.env });
      }
      let inspectedPath = agentPath;
      if (condition === "unregistered-old-schema") {
        inspectedPath = path.join(state.agentDir("discovered"), "openclaw-agent.sqlite");
        const target = { agentId: "discovered", path: inspectedPath, env: state.env };
        openOpenClawAgentDatabase(target);
        unregisterOpenClawAgentDatabase(target);
      }
      await closeOpenClawAgentDatabasesAsync(state.stateDir);
      {
        using held = new DatabaseSync(heldPath);
        held.exec(`PRAGMA user_version=${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
      }
      completeDeletion(state, "retired", state.path("retired-workspace"));
      await closeOpenClawStateDatabaseAsync();
      const heldBytes = await fs.readFile(heldPath);
      const heldTime = (await fs.stat(heldPath)).mtimeMs;
      vi.spyOn(doctor, "runDoctorHealthFlow").mockImplementation(async () => {
        using database = new DatabaseSync(inspectedPath);
        if (condition === "old-schema" || condition === "unregistered-old-schema") {
          database.exec(`PRAGMA user_version=${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
        } else if (condition === "wrong-owner") {
          database.exec("UPDATE schema_meta SET agent_id='another' WHERE meta_key='primary'");
        }
      });
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const backupRoot = state.path("startup-verification", "native");
      if (condition === "current") {
        await updateMigrateCommand(backupRoot);
        expect(output).toHaveBeenCalledWith(expect.objectContaining({ status: "migrated" }));
      } else {
        await expect(updateMigrateCommand(backupRoot)).rejects.toThrow(
          "Doctor did not complete the candidate database migrations",
        );
        expect(output).not.toHaveBeenCalled();
      }
      const receipt = JSON.parse(await readText(`${backupRoot}.receipt.json`));
      expect(receipt.status).toBe(condition === "current" ? "migrated" : "failed");
      expect((await fs.stat(receipt.backup.directory)).isDirectory()).toBe(true);
      expect(await fs.readFile(heldPath)).toEqual(heldBytes);
      expect((await fs.stat(heldPath)).mtimeMs).toBe(heldTime);
    });
  },
);

it("retires verified migration originals only after a later native update is accepted", async () => {
  await withOpenClawTestState(nativeDoctorState, async (state) => {
    vi.spyOn(doctorUi, "maybeRepairUiProtocolFreshness").mockResolvedValue();
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.spyOn(readiness, "waitForGatewayHttpReadiness").mockResolvedValue({
      healthz: null,
      readyz: null,
      coreReady: false,
    });
    const first = state.path("first-update", "native");
    await updateMigrateCommand(first);
    await closeOpenClawStateDatabaseAsync();
    const source = state.statePath("state", "openclaw.sqlite");
    const backup = await withDoctorSqliteMaintenanceLock({
      env: state.env,
      operation: "migration backup retention proof",
      run: async (authority) => {
        const result = await backupDoctorSqliteDatabases({
          env: state.env,
          pendingDatabasePaths: [source],
          databasePaths: [source],
          authority,
        });
        completeDoctorMigrationBackups(state.env, [source]);
        return result.snapshots![0]!.path;
      },
    });
    await updateFinishCommand(first);
    expect((await fs.stat(backup)).size).toBeGreaterThan(0);
    const second = state.path("second-update", "native");
    await updateMigrateCommand(second);
    expect((await fs.stat(backup)).size).toBeGreaterThan(0);
    await updateFinishCommand(second);
    await expect(fs.stat(backup)).rejects.toMatchObject({ code: "ENOENT" });
    const latest = listUpdateRuns({}, { env: state.env })[0]!;
    expect(latest.steps).toContainEqual(
      expect.objectContaining({
        step: "diagnostic:recovery-artifact-cleanup",
        detail: expect.stringContaining("Update backup cleanup removed 1 item ("),
      }),
    );
    await updateFinishCommand(second);
    expect(listUpdateRuns({}, { env: state.env })).toHaveLength(2);
  });
});

it.each(["sqlite", "postgres"] as const)(
  "finishes and retries with %s history when the PostgreSQL connection cannot resolve",
  async (stateEngine) => {
    const dsnKey = "OPENCLAW_TEST_FINISH_UNAVAILABLE_DSN";
    const env = { [dsnKey]: undefined };
    await withOpenClawTestState({ scenario: "minimal", env }, async (state) => {
      vi.spyOn(doctor, "runDoctorHealthFlow").mockResolvedValue();
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const backupRoot = state.path("supervised-update", "native");
      const sqlitePath = openOpenClawStateDatabase({ env: state.env }).path;
      await closeOpenClawStateDatabaseAsync();
      await updateMigrateCommand(backupRoot);
      const receiptPath = `${backupRoot}.receipt.json`;
      const migrated = JSON.parse(await readText(receiptPath));
      await state.writeConfig({
        database: {
          engine: "postgres",
          families: { state: { engine: stateEngine } },
          postgres: { connection: { source: "env", provider: "default", id: dsnKey } },
        },
      });

      for (let attempt = 0; attempt < 2; attempt++) {
        await updateFinishCommand(backupRoot);
        await closeOpenClawStateDatabaseAsync();
        expect(JSON.parse(await readText(receiptPath))).toMatchObject({
          status: "finished",
          runId: migrated.runId,
          configFiles: [],
        });
        await expect(fs.stat(migrated.backup.directory)).rejects.toMatchObject({ code: "ENOENT" });
        const pending =
          stateEngine === "sqlite" ? "Deferred inspections or recovery cleanup" : "Update history";
        expect(output.mock.lastCall?.[0]).toMatchObject({
          status: "finished",
          warning: expect.stringContaining(pending),
        });
        expect(output.mock.lastCall?.[0]).toMatchObject({
          warning: expect.stringContaining("Configure a resolvable PostgreSQL DSN"),
        });

        using db = new DatabaseSync(sqlitePath, { readOnly: true });
        const hasHistory = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'update_runs'")
          .get();
        const rows = hasHistory
          ? db.prepare("SELECT run_id, trigger, status, created_at_ms FROM update_runs").all()
          : [];
        expect(rows).toEqual(
          stateEngine === "sqlite"
            ? [
                {
                  run_id: migrated.runId,
                  trigger: "cli",
                  status: "succeeded",
                  created_at_ms: migrated.startedAtMs,
                },
              ]
            : [],
        );
      }
    });
  },
);

it("preserves a recoverable cold-navigation deadline in native update receipts", async () => {
  await withOpenClawTestState(nativeDoctorState, async (state) => {
    vi.spyOn(doctorUi, "maybeRepairUiProtocolFreshness").mockResolvedValue();
    const warning =
      "Cold transcript navigation: migrated 2, pending 3; resumes on the next doctor run. Pending archives keep the existing cold-restore path.";
    const migrate = vi.spyOn(coldNavigation, "migrateSessionColdNavigation").mockResolvedValue({
      changes: [],
      warnings: [warning],
      warningDisposition: "recoverable",
    });
    const note = vi.spyOn(terminalNote, "note").mockImplementation(() => {});
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const backupRoot = state.path("cold-navigation-recovery", "native");
    await updateMigrateCommand(backupRoot);
    expect(note).toHaveBeenCalledWith(expect.stringContaining(warning), "Doctor warnings");
    expect(JSON.parse(await readText(`${backupRoot}.receipt.json`))).toMatchObject({
      status: "migrated",
      warnings: expect.arrayContaining([warning]),
    });
    expect(output).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "migrated",
        warnings: expect.arrayContaining([warning]),
      }),
    );
    await updateMigrateCommand(state.path("next-deploy", "native"));
    expect(migrate).toHaveBeenCalledTimes(2);
    vi.spyOn(readiness, "waitForGatewayHttpReadiness").mockResolvedValue({
      healthz: null,
      readyz: null,
      coreReady: false,
    });
    await updateFinishCommand(backupRoot);
    expect(listUpdateRuns({}, { env: state.env })).toContainEqual(
      expect.objectContaining({
        status: "succeeded",
        steps: expect.arrayContaining([
          expect.objectContaining({
            step: expect.stringMatching(/^warning:doctor:/u),
            detail: warning,
          }),
        ]),
      }),
    );
    expect(output).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "finished", warning: expect.stringContaining(warning) }),
    );
  });
});

it("migrates the Claws preference through candidate Doctor with a rollback original", async () => {
  await withOpenClawTestState(nativeDoctorState, async (state) => {
    vi.spyOn(doctorUi, "maybeRepairUiProtocolFreshness").mockResolvedValue();
    await state.writeConfig({
      plugins: { enabled: false },
      gateway: {
        mode: "local",
        auth: { mode: "none" },
        controlUi: {
          enabled: false,
          experimental: { customPlugins: true, chatBubbles: true, claws: true },
        },
      },
    });
    const original = await readText(state.configPath);
    const backupRoot = state.path("templates-recovery", "native");
    const engineInspection = vi.spyOn(databaseEngine, "noteDatabaseEngines");
    const progress = vi.spyOn(process.stderr, "write");
    const copies = [
      vi.spyOn(snapshots, "prepareSqliteReadOnlyLocationSync"),
      vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation"),
      vi.spyOn(snapshots, "prepareSqliteReadOnlyLocationAwaited"),
      vi.spyOn(snapshots, "startSqliteReadOnlyLocationAsync"),
      vi.spyOn(ownedSnapshots, "prepareSqliteReadOnlyLocationFromOwnedDatabase"),
    ];
    const checkCopies: number[] = [];
    const runChecks = contributions.runDoctorHealthContributions;
    vi.spyOn(contributions, "runDoctorHealthContributions").mockImplementation(async (...args) => {
      copies.forEach((copy) => copy.mockClear());
      await runChecks(...args);
      checkCopies.push(...copies.map((copy) => copy.mock.calls.length));
    });
    await updateMigrateCommand(backupRoot);
    expect(checkCopies).toEqual([0, 0, 0, 0, 0]);
    expect(
      progress.mock.calls
        .map(([line]) => String(line))
        .filter((line) => /^Doctor: Update (migration [\w ]+|schema admission)\n$/.test(line)),
    ).toEqual([
      "Doctor: Update migration config admission\n",
      "Doctor: Update migration schema preflight\n",
      "Doctor: Update migration database backup\n",
      "Doctor: Update schema admission\n",
      "Doctor: Update migration schema verification\n",
    ]);
    const receipt = JSON.parse(await readText(`${backupRoot}.receipt.json`));
    expect(receipt.status).toBe("migrated");
    expect(engineInspection).not.toHaveBeenCalled();
    expect(receipt.deferredInspectionCheckIds).toEqual([]);
    expect(receipt.configFiles).toContainEqual(
      expect.objectContaining({ path: state.configPath, raw: original }),
    );
    expect(JSON.parse(await readText(state.configPath)).gateway.controlUi.experimental).toEqual({
      customPlugins: true,
      chatBubbles: true,
      templates: true,
    });
    const migration = {
      kind: "migration",
      message:
        "Moved gateway.controlUi.experimental.claws to gateway.controlUi.experimental.templates.",
    };
    expect(receipt.configChanges).toContainEqual(migration);
    const migrated = await readText(state.configPath);
    await updateFinishCommand(backupRoot);
    const [accepted] = listUpdateRuns({}, { env: state.env });
    expect(accepted).toMatchObject({
      runId: receipt.runId,
      status: "succeeded",
      createdAtMs: receipt.startedAtMs,
      steps: expect.arrayContaining([
        expect.objectContaining({ status: "completed", configChange: migration }),
      ]),
    });
    expect(renderUpdateRunSummary(accepted!)).toContain(migration.message);
    await updateFinishCommand(backupRoot);
    const retried = listUpdateRuns({}, { env: state.env });
    expect(retried).toEqual([expect.objectContaining({ runId: receipt.runId })]);
    expect(retried[0]!.steps.filter((step) => step.configChange)).toEqual(
      accepted!.steps.filter((step) => step.configChange),
    );
    expect(await readText(state.configPath)).toBe(migrated);
    await expect(fs.stat(receipt.backup.directory)).rejects.toMatchObject({ code: "ENOENT" });
    const next = state.path("templates-current", "native");
    await updateMigrateCommand(next);
    const current = JSON.parse(await readText(`${next}.receipt.json`));
    expect(current.configChanges ?? []).not.toContainEqual(
      expect.objectContaining({ kind: "migration" }),
    );
    await updateFinishCommand(next);
    expect(renderUpdateRunSummary(listUpdateRuns({}, { env: state.env })[0]!)).not.toContain(
      "Settings changed:",
    );
  });
});

it("migrates retired heartbeat config with its backed-up state only once", async () => {
  await withOpenClawTestState(nativeDoctorState, async (state) => {
    vi.spyOn(doctorUi, "maybeRepairUiProtocolFreshness").mockResolvedValue();
    await state.writeConfig({
      agents: {
        defaults: {
          heartbeat: {
            every: "17m",
            target: "none",
            prompt: "Check the synthetic checklist.",
            activeHours: { start: "09:00", end: "17:00", timezone: "UTC" },
          },
        },
        entries: { main: { workspace: state.workspaceDir } },
      },
      plugins: { enabled: false },
      gateway: { mode: "local", controlUi: { enabled: false }, auth: { mode: "none" } },
    });
    const original = await readText(state.configPath);
    const databasePath = openOpenClawStateDatabase().path;
    await closeOpenClawStateDatabaseAsync();
    {
      using db = new DatabaseSync(databasePath);
      db.exec(`
          PRAGMA user_version=29;
          UPDATE schema_meta SET schema_version=29 WHERE meta_key='primary';
          UPDATE config_machine_state SET value_json='29'
            WHERE state_key='state.schema.contentVersion';
        `);
    }
    const note = vi.spyOn(terminalNote, "note").mockImplementation(() => {});
    const backupRoot = state.path("heartbeat-recovery", "native");
    await updateMigrateCommand(backupRoot);
    const receipt = JSON.parse(await readText(`${backupRoot}.receipt.json`));
    expect(receipt.status).toBe("migrated");
    expect(receipt.configFiles).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: state.configPath, raw: original })]),
    );
    const saved = JSON.parse(await readText(state.configPath));
    expect(saved.agents.defaults).not.toHaveProperty("heartbeat");
    const readJobs = () => {
      using db = new DatabaseSync(databasePath, { readOnly: true });
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_STATE_SCHEMA_VERSION,
      );
      return db
        .prepare("SELECT job_json FROM cron_jobs ORDER BY job_id")
        .all()
        .map((row) => JSON.parse(String(row.job_json)));
    };
    const jobs = readJobs();
    expect(jobs).toEqual([
      expect.objectContaining({
        agentId: "main",
        enabled: true,
        schedule: expect.objectContaining({ kind: "every", everyMs: 1_020_000 }),
        activeHours: { start: "09:00", end: "17:00", timezone: "UTC" },
        payload: expect.objectContaining({
          kind: "agentTurn",
          message: "Check the synthetic checklist.",
        }),
        delivery: { mode: "none" },
      }),
    ]);
    await updateMigrateCommand(state.path("second-recovery", "native"));
    expect(readJobs()).toEqual(jobs);
    expect(
      note.mock.calls.filter(([, title]) => title === "Heartbeat delivery changed"),
    ).toHaveLength(1);
    await updateRestoreCommand(backupRoot);
    expect(await readText(state.configPath)).toBe(original);
    using restored = new DatabaseSync(databasePath, { readOnly: true });
    expect(restored.prepare("PRAGMA user_version").get()?.user_version).toBe(29);
    expect(restored.prepare("SELECT count(*) AS count FROM cron_jobs").get()?.count).toBe(0);
  });
});

it.each([
  { heartbeat: { every: "not-an-interval" } },
  { heartbeat: { every: "30m" }, unknownSetting: true },
])("refuses invalid heartbeat migration input before backup: %j", async (defaults) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await state.writeConfig({ agents: { defaults } });
    const original = await readText(state.configPath);
    const backupRoot = state.path("invalid-recovery", "native");
    await expect(updateMigrateCommand(backupRoot)).rejects.toMatchObject({
      reason: "invalid-config",
    });
    expect(await readText(state.configPath)).toBe(original);
    await expect(fs.stat(`${backupRoot}.receipt.json`)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it.each(["restored", "failed", "finished", "retried", "absent", "symlink", "unchanged"] as const)(
  "settles native migration recovery as %s",
  async (outcome) => {
    const fail = outcome === "failed";
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const shared = openOpenClawStateDatabase({ env: state.env });
      const agentPath = path.join(state.agentDir(), "openclaw-agent.sqlite");
      const agent = openOpenClawAgentDatabase({ agentId: "main", path: agentPath, env: state.env });
      agent.db.exec(
        "CREATE TABLE update_witness(value TEXT); INSERT INTO update_witness VALUES ('before');",
      );
      await closeOpenClawAgentDatabasesAsync(state.stateDir);
      await closeOpenClawStateDatabaseAsync();
      const included = path.join(state.stateDir, "settings.json");
      const original = '{ "$include": "settings.json" }\n';
      const originalIncluded = '{ "gateway": { "mode": "local" } }\n';
      await fs.writeFile(state.configPath, original);
      await fs.writeFile(included, originalIncluded);
      const includeTarget = path.join(state.stateDir, "settings-target.json");
      if (outcome === "symlink") {
        await fs.rename(included, includeTarget);
        await fs.symlink(includeTarget, included);
      }
      const originalIncludeIdentity = await fs.stat(included);
      if (outcome === "absent") {
        await fs.rm(state.configPath);
      }
      let backupRoot = state.path("update-recovery", "native");
      if (outcome === "restored") {
        const alias = state.path("recovery-link");
        await fs.mkdir(path.dirname(backupRoot));
        await fs.symlink(path.dirname(backupRoot), alias, "junction");
        backupRoot = path.join(alias, "native");
      }
      const receiptPath = `${backupRoot}.receipt.json`;
      const readReceipt = async () => JSON.parse(await readText(receiptPath));
      const restore = () => updateRestoreCommand(backupRoot);
      const runDoctor = vi
        .spyOn(doctor, "runDoctorHealthFlow")
        .mockImplementation(async (_runtime, _options, _authority, preflight) => {
          if (outcome === "finished") {
            expect(
              recordUpdateDoctorDeferredInspectionChecks(["core/doctor/database-engine"]),
            ).toEqual(["core/doctor/database-engine"]);
          }
          const receipt = await readReceipt();
          expect(receipt.status).toBe("backed-up");
          const [agentIdentity, sharedIdentity] = await Promise.all([
            fs.stat(agentPath, { bigint: true }),
            fs.stat(shared.path, { bigint: true }),
          ]);
          for (const [file, identity, owner] of [
            [agentPath, agentIdentity, { role: "agent", agentId: "main" }],
            [shared.path, sharedIdentity, { role: "global" }],
          ] as const) {
            expect(preflight?.verifiedSnapshots).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  sourcePath: file,
                  ...owner,
                  dev: identity.dev,
                  ino: identity.ino,
                }),
              ]),
            );
            expect(receipt.databaseIdentities[file]).toEqual({
              dev: Number(identity.dev),
              ino: Number(identity.ino),
            });
          }
          using database = new DatabaseSync(agentPath);
          database.exec("UPDATE update_witness SET value='candidate';");
          await fs.writeFile(state.configPath, '{"gateway":{"mode":"local"}}\n');
          if (outcome !== "absent" && outcome !== "unchanged") {
            await fs.writeFile(included, "{}\n");
          }
          if (fail) {
            throw new Error("synthetic Doctor failure");
          }
        });
      if (fail) {
        await expect(updateMigrateCommand(backupRoot)).rejects.toThrow("synthetic Doctor failure");
      } else {
        await updateMigrateCommand(backupRoot);
      }
      expect(runDoctor).toHaveBeenCalledOnce();
      expect((await readReceipt()).status).toBe(fail ? "failed" : "migrated");
      if (outcome === "finished") {
        const { startedAtMs, deferredInspectionCheckIds, configChanges, ...legacy } =
          await readReceipt();
        expect(configChanges).toEqual([]);
        await fs.writeFile(receiptPath, JSON.stringify(legacy));
        await updateFinishCommand(backupRoot);
        const receipt = await readReceipt();
        expect(receipt).toMatchObject({ status: "finished", configFiles: [] });
        expect(receipt).not.toHaveProperty("configChanges");
        await expect(fs.stat(receipt.backup.directory)).rejects.toMatchObject({ code: "ENOENT" });
        expect(listUpdateRuns({}, { env: state.env })).toEqual([]);
        await fs.writeFile(
          receiptPath,
          JSON.stringify({ ...receipt, startedAtMs, deferredInspectionCheckIds }),
        );
        const candidate = state.path("candidate");
        await fs.mkdir(path.join(candidate, "dist"), { recursive: true });
        vi.spyOn(sharedUpdate, "resolveUpdateRoot").mockResolvedValue(candidate);
        const invocations = path.join(candidate, "lint-invocations.txt");
        const lint = (checksRun: number) =>
          fs.writeFile(
            path.join(candidate, "dist/index.js"),
            `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(invocations)}, "called\\n"); process.stdout.write(JSON.stringify({ ok: false, checksRun: ${checksRun}, findings: [{checkId: "core/doctor/database-engine", severity: "warning", message: "Synthetic engine warning."}] })); process.exitCode = 1;`,
          );
        await lint(0);
        const ready = vi
          .spyOn(readiness, "waitForGatewayHttpReadiness")
          .mockResolvedValue({ healthz: 200, readyz: 200, coreReady: true })
          .mockImplementationOnce(async () => {
            expect(listUpdateRuns({}, { env: state.env })[0]?.steps).toContainEqual(
              expect.objectContaining({
                step: "warning:post-activation doctor inspections",
                detail: expect.stringContaining("are pending"),
              }),
            );
            return { healthz: null, readyz: null, coreReady: false };
          });
        await updateFinishCommand(backupRoot);
        expect((await readReceipt()).deferredInspectionCheckIds).toEqual(
          deferredInspectionCheckIds,
        );
        expect(ready).toHaveBeenCalledWith(
          expect.objectContaining({ attempts: 1, requireChannelHealth: false }),
        );
        await expect(fs.stat(invocations)).rejects.toMatchObject({ code: "ENOENT" });
        await updateFinishCommand(backupRoot);
        expect(await readText(invocations)).toBe("called\n");
        expect((await readReceipt()).deferredInspectionCheckIds).toEqual(
          deferredInspectionCheckIds,
        );
        await lint(1);
        const recordDiagnostic = updateHistory.recordUpdateRunDiagnostic;
        const diagnostic = vi
          .spyOn(updateHistory, "recordUpdateRunDiagnostic")
          .mockImplementationOnce(recordDiagnostic)
          .mockImplementationOnce(() => {
            throw new Error("synthetic history contention");
          });
        await updateFinishCommand(backupRoot);
        expect((await readReceipt()).deferredInspectionCheckIds).toEqual(
          deferredInspectionCheckIds,
        );
        diagnostic.mockRestore();
        await updateFinishCommand(backupRoot);
        expect((await readReceipt()).deferredInspectionCheckIds).toEqual([]);
        const completedInvocations = await readText(invocations);
        await updateFinishCommand(backupRoot);
        expect(await readText(invocations)).toBe(completedInvocations);
        const recorded = listUpdateRuns({}, { env: state.env })[0]!;
        expect(recorded.steps).toContainEqual(
          expect.objectContaining({
            step: "warning:post-activation doctor inspections",
            detail: "core/doctor/database-engine: Synthetic engine warning.",
          }),
        );
        expect(
          recorded.steps.find(
            (step) => step.step === "finalize:doctor-lint:post-activation doctor inspections",
          )?.detail,
        ).toContain('"warning":1');
        expect(
          recorded.steps
            .filter((step) => step.step.startsWith("warning:"))
            .map((step) => step.detail)
            .join("\n"),
        ).not.toContain("did not complete");
        expect(listUpdateRuns({}, { env: state.env })).toEqual([
          expect.objectContaining({
            runId: receipt.runId,
            createdAtMs: startedAtMs,
            status: "succeeded",
          }),
        ]);
        expect(renderUpdateRunSummary(recorded)).not.toContain("Settings changed:");
        await expect(restore()).rejects.toThrow("rollback backup has been retired");
        return;
      }
      if (outcome === "retried") {
        const write = jsonFiles.writeTextAtomic;
        let interrupted = false;
        vi.spyOn(jsonFiles, "writeTextAtomic").mockImplementation(async (...args) => {
          if (args[0] === included && !interrupted) {
            interrupted = true;
            throw new Error("synthetic include restoration failure");
          }
          return write(...args);
        });
        await expect(restore()).rejects.toThrow("synthetic include restoration failure");
        expect((await readReceipt()).status).toBe("restoring-config");
        const later = '{"gateway":{"mode":"local","port":19999}}\n';
        await fs.writeFile(state.configPath, later);
        await expect(restore()).rejects.toThrow("newer bytes were preserved");
        expect(await readText(state.configPath)).toBe(later);
        await fs.writeFile(state.configPath, original);
      }
      await restore();
      const receipt = await readReceipt();
      expect(receipt.status).toBe("restored");
      if (outcome === "absent") {
        await expect(fs.stat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(receipt.configIdentity).toBeNull();
      } else {
        expect(await readText(state.configPath)).toBe(original);
        expect(receipt.configIdentity.ino).toBe((await fs.stat(state.configPath)).ino);
      }
      expect(await readText(included)).toBe(originalIncluded);
      if (outcome === "symlink") {
        expect((await fs.lstat(included)).isSymbolicLink()).toBe(true);
        expect(await readText(includeTarget)).toBe(originalIncluded);
      }
      if (outcome === "unchanged") {
        expect((await fs.stat(included)).ino).toBe(originalIncludeIdentity.ino);
      }
      const displaced = (
        outcome === "absent" || outcome === "unchanged"
          ? [state.configPath]
          : [state.configPath, outcome === "symlink" ? includeTarget : included]
      ).map((file) => `${file}.migrated-${receipt.runId}`);
      expect(receipt.displacedConfigFiles).toEqual(displaced);
      expect(await readText(displaced[0]!)).toBe('{"gateway":{"mode":"local"}}\n');
      if (outcome !== "absent" && outcome !== "unchanged") {
        expect(await readText(displaced[1]!)).toBe("{}\n");
      }
      using restored = new DatabaseSync(agentPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM update_witness").get()?.value).toBe("before");
      expect(receipt.databaseIdentities[agentPath].ino).toBe((await fs.stat(agentPath)).ino);
    });
  },
);

it("refuses a future database before capture or Doctor mutation", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentPath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const agent = openOpenClawAgentDatabase({ agentId: "main", path: agentPath, env: state.env });
    agent.db.exec("PRAGMA user_version=999;");
    await closeOpenClawAgentDatabasesAsync(state.stateDir);
    const doctorRun = vi.spyOn(doctor, "runDoctorHealthFlow");
    const backupRoot = state.path("future-recovery");
    await expect(updateMigrateCommand(backupRoot)).rejects.toThrow("schema 999");
    expect(doctorRun).not.toHaveBeenCalled();
    await expect(fs.stat(`${backupRoot}.receipt.json`)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it.each(["main", "beta"])(
  "refuses a corrupt %s agent with its recover hint before capture or Doctor mutation",
  async (agentId) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const agentPath =
        agentId === "main"
          ? path.join(state.agentDir(), "openclaw-agent.sqlite")
          : openOpenClawAgentDatabase({ agentId, env: state.env }).path;
      openOpenClawAgentDatabase({ agentId, path: agentPath, env: state.env });
      await closeOpenClawAgentDatabasesAsync(state.stateDir);
      invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(agentPath);
      await fs.writeFile(agentPath, Buffer.alloc(4096, "X"));
      const doctorRun = vi.spyOn(doctor, "runDoctorHealthFlow");
      const backupRoot = state.path("corrupt-recovery");
      await expect(updateMigrateCommand(backupRoot)).rejects.toThrow(
        `--session-sqlite-agent ${agentId}`,
      );
      expect(doctorRun).not.toHaveBeenCalled();
      await expect(fs.stat(`${backupRoot}.receipt.json`)).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

it.each([false, true])(
  "retires server captures before removing supervised backups (cleanup fails: %s)",
  async (failCleanup) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const config = { database: { postgres: { recoveryCaptures: "server" as const } } };
      await state.writeConfig(config);
      const backupRoot = state.path("server-captures", "native");
      const directory = `${backupRoot}.databases`;
      const exportDirectories = ["agent.postgres", "workboard.postgres"].map((name) =>
        path.join(directory, name),
      );
      const manifest =
        '{"carrier":"postgres-schema","schema":"restore_11111111111111111111111111111111"}';
      vi.spyOn(databaseBackup, "createUpdateDatabaseBackup").mockImplementation(async () => {
        for (const exported of exportDirectories) {
          await fs.mkdir(exported, { recursive: true });
          await fs.writeFile(path.join(exported, "manifest.json"), manifest);
        }
        return {
          directory,
          databases: exportDirectories.map((exportDirectory) => ({
            path: `${exportDirectory}.sqlite`,
            snapshotPath: path.join(exportDirectory, "anchor.sqlite"),
            engine: "postgres",
            exportDirectory,
            userVersion: 1,
            sha256: "0".repeat(64),
            sizeBytes: 0,
          })),
          missingPaths: [],
          sourcePaths: [],
          sourceGenerations: {},
          warnings: [],
        };
      });
      vi.spyOn(doctor, "runDoctorHealthFlow").mockResolvedValue();
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      await updateMigrateCommand(backupRoot);
      const discard = vi
        .spyOn(snapshotBackup, "discardPostgresSchemaCaptures")
        .mockImplementation(async () => {
          for (const exported of exportDirectories) {
            expect(await readText(path.join(exported, "manifest.json"))).toBe(manifest);
          }
          if (failCleanup && discard.mock.calls.length === 1) {
            throw new Error("synthetic schema drop failure");
          }
        });

      await updateFinishCommand(backupRoot);
      expect(discard).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining(config),
        exportDirectories,
      );
      if (failCleanup) {
        expect((await fs.stat(directory)).isDirectory()).toBe(true);
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            status: "finished",
            warning: expect.stringMatching(/cleanup remains pending.*retry update finish/su),
          }),
        );
        await updateFinishCommand(backupRoot);
        expect(discard).toHaveBeenCalledTimes(2);
      }
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "finished", receipt: `${backupRoot}.receipt.json` }),
      );
      expect(output.mock.lastCall?.[0]).not.toHaveProperty("warning");
      await updateFinishCommand(backupRoot);
      expect(discard).toHaveBeenCalledTimes(failCleanup ? 2 : 1);
      expect(output.mock.lastCall?.[0]).not.toHaveProperty("warning");
    });
  },
);

it.each(["server", "portable"] as const)(
  "honors the configured recovery captures in the migration database backup (%s)",
  async (recoveryCaptures) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await state.writeConfig({ database: { postgres: { recoveryCaptures } } });
      vi.spyOn(doctor, "runDoctorHealthFlow").mockImplementation(async () => {});
      vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const backupSpy = vi
        .spyOn(databaseBackup, "createUpdateDatabaseBackup")
        .mockRejectedValue(new Error("stop migration after the backup input is captured"));
      const backupRoot = state.path("recovery-capture-policy", "native");
      await expect(updateMigrateCommand(backupRoot)).rejects.toThrow(
        "stop migration after the backup input is captured",
      );
      expect(backupSpy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          stopped: true,
          postgresSchemaCaptures: recoveryCaptures === "server",
        }),
      );
    });
  },
);
