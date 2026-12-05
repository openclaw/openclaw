import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  inspectCronJobsForDoctor,
  repairCronJobsForDoctor,
} from "../../src/commands/doctor/cron/store-repair.js";
import type { OpenClawConfig } from "../../src/config/types.js";
import { getCronJobsStoreRevision } from "../../src/cron/store.js";
import type { CronStoredJob } from "../../src/cron/types.js";
import type { EngineConnection } from "../../src/infra/sql-connection.js";
import * as sqliteSnapshot from "../../src/infra/sqlite-snapshot.js";
import type { PluginDoctorRepairAuthority } from "../../src/infra/state-migrations.types.js";
import type {
  PluginDoctorCronInventory,
  PluginDoctorCronJob,
} from "../../src/plugins/doctor-contract-module.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../src/state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { seedCronStoreInCurrentDatabase } from "../helpers/cron/store.js";

afterEach(() => vi.restoreAllMocks());

function makeJob(id: string, fields: Partial<CronStoredJob> = {}): CronStoredJob {
  return {
    id,
    name: `Operator ${id}`,
    enabled: false,
    createdAtMs: 1_800_000_000_000,
    updatedAtMs: 1_800_000_000_005,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: "operator event" },
    state: { nextRunAtMs: 1_800_000_060_000, lastRunStatus: "ok" },
    runtimeAuthorityRecoveryRequired: true,
    ...fields,
  };
}

function readRows(db: EngineConnection) {
  return {
    jobs: db.prepare("SELECT * FROM cron_jobs ORDER BY store_key, job_id").all(),
    scratch: db.prepare("SELECT * FROM cron_job_scratch ORDER BY store_key, job_id").all(),
    authority: db
      .prepare("SELECT * FROM cron_job_runtime_authorities ORDER BY store_key, job_id")
      .all(),
  };
}

type Fixture = {
  scope: { config: OpenClawConfig; env: NodeJS.ProcessEnv };
  activeStore: string;
  retiredStore: string;
  untouchedStore: string;
  databasePath: string;
  db: () => EngineConnection;
};

async function withCronFixture(run: (fixture: Fixture) => Promise<void>) {
  await withOpenClawTestState({ label: "cron-doctor" }, async (state) => {
    const activeStore = state.statePath("cron", "jobs.json");
    const retiredStore = state.statePath("retired", "cron", "jobs.json");
    const untouchedStore = state.statePath("operator", "jobs.json");
    for (const [storePath, jobs] of [
      [
        activeStore,
        [
          makeJob("survivor"),
          makeJob("duplicate", { createdAtMs: 1_800_000_000_100 }),
          makeJob("operator", {
            schedule: { kind: "every", everyMs: 60_000, anchorMs: 1_800_000_000_000 },
          }),
        ],
      ],
      [retiredStore, [makeJob("retired"), makeJob("malformed")]],
      [untouchedStore, [makeJob("survivor")]],
    ] as const) {
      seedCronStoreInCurrentDatabase(storePath, { version: 1, jobs: [...jobs] });
    }
    runOpenClawStateWriteTransaction(({ db }) => {
      db.prepare("UPDATE cron_jobs SET sort_order = 17 WHERE store_key = ? AND job_id = ?").run(
        activeStore,
        "survivor",
      );
      const operator = db
        .prepare("SELECT job_json FROM cron_jobs WHERE store_key = ? AND job_id = ?")
        .get(activeStore, "operator");
      db.prepare("UPDATE cron_jobs SET job_json = ? WHERE store_key = ? AND job_id = ?").run(
        ` \n${String(operator?.job_json)}\n `,
        activeStore,
        "operator",
      );
      db.prepare("UPDATE cron_jobs SET job_json = ? WHERE store_key = ? AND job_id = ?").run(
        "{ malformed legacy definition",
        retiredStore,
        "malformed",
      );
      db.exec(`INSERT INTO cron_job_scratch (store_key, job_id, content, revision, updated_at_ms)
        SELECT store_key, job_id, 'scratch:' || job_id, 3, 1800000000000 FROM cron_jobs`);
    });
    await run({
      scope: { config: {}, env: state.env },
      activeStore,
      retiredStore,
      untouchedStore,
      databasePath: resolveOpenClawStateSqlitePath(state.env),
      db: () => openOpenClawStateDatabase({ env: state.env }).db,
    });
  });
}

function findJob(inventory: PluginDoctorCronInventory, storeKey: string, id: string) {
  const job = inventory.jobs.find((row) => row.storeKey === storeKey && row.id === id);
  if (!job) {
    throw new Error(`Missing fixture row ${storeKey}:${id}`);
  }
  return job;
}

function changeDescription(job: PluginDoctorCronJob) {
  if (!job.definition) {
    throw new Error("Expected a valid fixture definition");
  }
  return { job, definition: { ...job.definition, description: "Doctor repaired definition" } };
}

function makeAuthority(): PluginDoctorRepairAuthority {
  return {
    assertCurrent() {},
    assertOwnedInTransaction(db) {
      expect(db.isTransaction).toBe(true);
    },
  };
}

function afterBackup(callback: () => void) {
  const actual = sqliteSnapshot.createVerifiedSqliteSnapshot;
  return vi
    .spyOn(sqliteSnapshot, "createVerifiedSqliteSnapshot")
    .mockImplementation(async (input) => {
      const result = await actual(input);
      callback();
      return result;
    });
}

async function listBackups(databasePath: string) {
  const prefix = `${path.basename(databasePath)}.pre-startup-migration-`;
  return (await fs.readdir(path.dirname(databasePath)))
    .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
    .map((name) => path.join(path.dirname(databasePath), name))
    .toSorted();
}

function revisions(fixture: Fixture) {
  return {
    active: getCronJobsStoreRevision(fixture.activeStore),
    retired: getCronJobsStoreRevision(fixture.retiredStore),
    untouched: getCronJobsStoreRevision(fixture.untouchedStore),
  };
}

describe("host Cron Doctor repair", () => {
  it("inspects absent and pre-cron databases without creating or migrating state", async () => {
    await withOpenClawTestState({ label: "cron-doctor-absent" }, async (state) => {
      const scope = { config: {}, env: state.env };
      const databasePath = resolveOpenClawStateSqlitePath(state.env);
      const before = await fs.readdir(state.stateDir);
      await expect(inspectCronJobsForDoctor(scope)).resolves.toEqual({
        jobs: [],
      });
      expect(await fs.readdir(state.stateDir)).toEqual(before);
      await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });

      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      const legacy = new DatabaseSync(databasePath);
      legacy.exec("CREATE TABLE legacy_marker(value TEXT); PRAGMA user_version = 1");
      legacy.close();
      const bytes = await fs.readFile(databasePath);
      expect((await inspectCronJobsForDoctor(scope)).jobs).toEqual([]);
      expect(await fs.readFile(databasePath)).toEqual(bytes);
    });
  });

  it("includes inactive partitions and malformed definitions without repairing any row", async () => {
    await withCronFixture(async (fixture) => {
      const before = readRows(fixture.db());
      await closeOpenClawStateDatabaseAsync();
      const bytes = await fs.readFile(fixture.databasePath);
      const databaseDir = path.dirname(fixture.databasePath);
      const entries = (await fs.readdir(databaseDir)).toSorted();
      const inventory = await inspectCronJobsForDoctor(fixture.scope);
      expect(inventory.jobs).toHaveLength(6);
      expect(findJob(inventory, fixture.activeStore, "survivor").sortOrder).toBe(17);
      expect(findJob(inventory, fixture.untouchedStore, "survivor").definition).toMatchObject({
        name: "Operator survivor",
      });
      expect(findJob(inventory, fixture.retiredStore, "malformed")).toMatchObject({
        definitionJson: "{ malformed legacy definition",
        definition: null,
      });
      expect(await fs.readFile(fixture.databasePath)).toEqual(bytes);
      expect((await fs.readdir(databaseDir)).toSorted()).toEqual(entries);
      expect(readRows(fixture.db())).toEqual(before);
    });
  });

  it("backs up and repairs selected definitions without clobbering runtime changes", async () => {
    await withCronFixture(async (fixture) => {
      const { activeStore, retiredStore } = fixture;
      const inventory = await inspectCronJobsForDoctor(fixture.scope);
      const before = readRows(fixture.db());
      const previousRevisions = revisions(fixture);
      const runtimeJson = '{ "nextRunAtMs": 1800000999999, "lastRunStatus": "error" }';
      afterBackup(() => {
        runOpenClawStateWriteTransaction(({ db }) => {
          db.prepare(`UPDATE cron_jobs SET state_json = ?, runtime_updated_at_ms = 1800000000999
            WHERE store_key = ? AND job_id = 'survivor'`).run(runtimeJson, activeStore);
        });
      });
      const repair = await repairCronJobsForDoctor(fixture.scope, makeAuthority(), inventory, [
        changeDescription(findJob(inventory, activeStore, "survivor")),
        { job: findJob(inventory, activeStore, "duplicate"), definition: null },
        changeDescription(findJob(inventory, retiredStore, "retired")),
      ]);
      expect(repair.changed).toBe(3);
      expect(await listBackups(fixture.databasePath)).toEqual([repair.backupPath]);
      if (!repair.backupPath) {
        throw new Error("Repair did not retain a backup");
      }
      const recovered = new DatabaseSync(repair.backupPath, { readOnly: true });
      try {
        expect(readRows(recovered)).toEqual(before);
      } finally {
        recovered.close();
      }

      const after = readRows(fixture.db());
      expect(
        after.jobs.find((row) => row.store_key === activeStore && row.job_id === "survivor"),
      ).toMatchObject({
        sort_order: 17,
        description: "Doctor repaired definition",
        state_json: runtimeJson,
        runtime_updated_at_ms: 1_800_000_000_999,
      });
      expect(
        after.jobs.find((row) => row.store_key === retiredStore && row.job_id === "retired"),
      ).toMatchObject({ description: "Doctor repaired definition" });
      const isDeleted = (row: Record<string, unknown>) =>
        row.store_key === activeStore && row.job_id === "duplicate";
      const isUnaffected = (row: Record<string, unknown>) =>
        !(
          (row.store_key === activeStore &&
            ["survivor", "duplicate"].includes(String(row.job_id))) ||
          (row.store_key === retiredStore && row.job_id === "retired")
        );
      for (const table of ["jobs", "scratch", "authority"] as const) {
        expect(after[table].filter(isUnaffected)).toEqual(before[table].filter(isUnaffected));
        expect(after[table].some(isDeleted)).toBe(false);
      }
      expect(after.scratch).toEqual(before.scratch.filter((row) => !isDeleted(row)));
      const committedRevisions = revisions(fixture);
      expect(committedRevisions.active).toBeGreaterThan(previousRevisions.active);
      expect(committedRevisions.retired).toBeGreaterThan(previousRevisions.retired);
      expect(committedRevisions.untouched).toBe(previousRevisions.untouched);
    });
  });

  it("does not back up or publish unchanged definitions", async () => {
    await withCronFixture(async (fixture) => {
      const inventory = await inspectCronJobsForDoctor(fixture.scope);
      const job = findJob(inventory, fixture.activeStore, "survivor");
      const before = readRows(fixture.db());
      const previousRevisions = revisions(fixture);
      await expect(
        repairCronJobsForDoctor(fixture.scope, makeAuthority(), inventory, [
          { job, definition: structuredClone(job.definition) },
        ]),
      ).resolves.toEqual({ changed: 0 });
      expect(readRows(fixture.db())).toEqual(before);
      expect(await listBackups(fixture.databasePath)).toEqual([]);
      expect(revisions(fixture)).toEqual(previousRevisions);
    });
  });

  it.each([
    ["after backup", "Doctor repair owner expired"],
    ["inside transaction", "Doctor repair owner expired"],
    ["concurrent definition", "Cron definitions changed during Doctor repair"],
    ["retirement", "fixture refuses retirement"],
  ] as const)(
    "rejects repair at %s without partial changes or publication",
    async (phase, error) => {
      await withCronFixture(async (fixture) => {
        const inventory = await inspectCronJobsForDoctor(fixture.scope);
        let expectedRows = readRows(fixture.db());
        const previousRevisions = revisions(fixture);
        let active = true;
        const authority = makeAuthority();
        authority.assertCurrent = () => {
          if (!active) {
            throw new Error("Doctor repair owner expired");
          }
        };
        authority.assertOwnedInTransaction = (db) => {
          expect(db.isTransaction).toBe(true);
          if (phase === "inside transaction") {
            throw new Error("Doctor repair owner expired");
          }
          if (phase === "retirement") {
            db.exec(`CREATE TEMP TRIGGER refuse_doctor_delete BEFORE DELETE ON main.cron_jobs
            WHEN OLD.job_id = 'duplicate'
            BEGIN SELECT RAISE(ABORT, 'fixture refuses retirement'); END`);
          }
        };
        afterBackup(() => {
          if (phase === "after backup") {
            active = false;
          }
          if (phase === "concurrent definition") {
            runOpenClawStateWriteTransaction(({ db }) => {
              db.prepare(
                "UPDATE cron_jobs SET job_json = job_json || ' ' WHERE job_id = 'operator'",
              ).run();
            });
            expectedRows = readRows(fixture.db());
          }
        });
        try {
          await expect(
            repairCronJobsForDoctor(fixture.scope, authority, inventory, [
              changeDescription(findJob(inventory, fixture.activeStore, "survivor")),
              ...(phase === "retirement" || phase === "concurrent definition"
                ? [
                    {
                      job:
                        phase === "retirement"
                          ? findJob(inventory, fixture.activeStore, "duplicate")
                          : findJob(inventory, fixture.retiredStore, "retired"),
                      definition: null,
                    },
                  ]
                : []),
            ]),
          ).rejects.toThrow(error);
        } finally {
          if (phase === "retirement") {
            fixture.db().exec("DROP TRIGGER IF EXISTS temp.refuse_doctor_delete");
          }
        }
        expect(readRows(fixture.db())).toEqual(expectedRows);
        expect(revisions(fixture)).toEqual(previousRevisions);
        expect(await listBackups(fixture.databasePath)).toHaveLength(1);
      });
    },
  );
});
