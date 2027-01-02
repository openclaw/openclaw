// @module-tag postgres-backup
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import "./backup-worker.test-support.js";
import { updateCleanupCommand } from "../../cli/update-cli/cleanup.js";
import {
  updateFinishCommand,
  updateMigrateCommand,
} from "../../cli/update-cli/update-command-migrate.js";
import { backupPostgresCleanupCommand } from "../../commands/backup-postgres-cleanup.js";
import {
  backupDoctorMigrationDatabases,
  captureFreshDoctorMigrationTables,
} from "../../commands/doctor-migration-backup.js";
import { backupDoctorPostgresMigration } from "../../commands/doctor-postgres-migration.js";
import * as doctorStores from "../../commands/doctor-postgres-stores.js";
import { createTestRuntime } from "../../commands/test-runtime-config-helpers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as doctor from "../../flows/doctor-health.js";
import { defaultRuntime } from "../../runtime.js";
import {
  capturePostgresSchema,
  fingerprintPostgresDatabase,
  pruneOrphanedPostgresCaptures,
} from "../../snapshot/database-backup-core.worker.js";
import {
  capturePostgresBackup,
  discardPostgresSchemaCaptures,
  preparePostgresRestore,
  prunePostgresSchemaCaptures,
  readBackupEngine,
  verifyMatchedPostgresBackup,
} from "../../snapshot/database-backup.js";
import * as databaseBackup from "../../snapshot/database-backup.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import {
  claimOpenClawAgentDatabaseLease,
  releaseOpenClawAgentDatabaseLease,
} from "../../state/openclaw-agent-db-lease.js";
import { registerOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../state/openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import * as durability from "../directory-durability.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import * as readOnly from "../sqlite-readonly-location.js";
import { createSqliteReadOnlyWorkerScope } from "../sqlite-readonly-worker-context.js";
import * as updateDatabaseBackup from "../update-database-backup.js";
import { assertUpdateDatabaseEngineContexts } from "../update-database-engine-admission.js";
import { formatUpdateDatabaseSnapshotReceipt } from "../update-database-snapshot-receipt.js";
import { runWithDoctorMigrationBackup } from "../update-doctor-migration-attribution.js";
import {
  type DoctorPostgresRetention,
  ensureDoctorPostgresRetention,
  updateDoctorMigrationContext,
} from "../update-doctor-migration-context.js";
import { createUpdateDoctorDatabaseWriteCapture } from "../update-doctor-result.js";
import { readUpdatePostgresDatabaseGenerations } from "../update-physical-database-generations.js";
import {
  createUpdateRun,
  finishUpdateRun,
  recordUpdateRunStep,
  recordUpdateRunVerification,
} from "../update-run-ledger.js";
import { agentPortProvider } from "./agent-port.js";
import { createUpdateDatabaseBackupWithFixtureTransport } from "./backup-capture.test-support.js";
import { crashCaptureAtCommit } from "./backup-schema-capture-crash.test-support.js";
import { resolveDatabaseEngineSelection } from "./config.js";
import { withDatabaseEngineSelection } from "./context.js";
import { workboardPortFixture, writePortAnchor } from "./port-backup.test-support.js";
import { admitDatabasePortDescriptor } from "./port-descriptor.js";
import * as portWorker from "./port.worker.js";
import { withPostgresConnection } from "./postgres-store-metadata.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;

function withDoctorRetention<T>(limits: DoctorPostgresRetention["limits"], run: () => Promise<T>) {
  return runWithDoctorMigrationBackup(captureFreshDoctorMigrationTables, () => {
    ensureDoctorPostgresRetention(limits);
    return run();
  });
}

type Seeded = {
  state: Parameters<Parameters<typeof withOpenClawTestState>[1]>[0];
  client: Client;
  namespace: string;
  namespaces: Set<string>;
  storeId: string;
  anchorPath: string;
  config: OpenClawConfig;
  descriptor: Awaited<ReturnType<typeof workboardPortFixture>>["descriptor"];
};

function captureStore({ namespace, storeId, anchorPath }: Seeded) {
  return { namespace, storeId, directoryPrefix: `${anchorPath}.pre-startup-migration-` };
}

function serverCaptureDatabase(config: OpenClawConfig) {
  return {
    ...config.database,
    postgres: { ...config.database?.postgres, recoveryCaptures: "server" as const },
  };
}

function offlineReader(config: OpenClawConfig): OpenClawConfig {
  return {
    ...config,
    database: {
      ...config.database,
      postgres: {
        ...config.database?.postgres,
        readConnection: "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
      },
    },
  };
}

it.skipIf(!connection)(
  "keeps protected update admission and fingerprints available without a replica",
  () =>
    withSeededWorkboard(async ({ state, anchorPath, config }) => {
      const split = offlineReader(config);
      await state.writeConfig(split);
      await expect
        .soft(
          assertUpdateDatabaseEngineContexts(
            [{ config: split, env: state.env }],
            ["sqlite", "postgres"],
            ["workboard"],
          ),
        )
        .resolves.toBeUndefined();
      await expect
        .soft(readUpdatePostgresDatabaseGenerations([anchorPath]))
        .resolves.toMatchObject({ [anchorPath]: expect.any(String) });
      await expect(
        databaseBackup.capturePostgresBackup({
          config: split,
          sourcePath: anchorPath,
          directory: state.path("independent-export"),
          profile: "user-backup",
          assertCurrent() {},
        }),
      ).rejects.toThrow(/reader/i);
    }),
);

it.skipIf(!connection)("restores a protected exact backup with the reader offline", () =>
  withSeededWorkboard(
    async ({ state, anchorPath, config, namespace, namespaces, storeId, client }) => {
      const split = offlineReader(config);
      const directory = state.path("protected-backup");
      const expected = (
        await client.query('SELECT title FROM "' + namespace + '".workboard_cards ORDER BY id')
      ).rows;
      expect(expected.length).toBeGreaterThan(0);
      await databaseBackup.capturePostgresBackup({
        config: split,
        sourcePath: anchorPath,
        directory,
        profile: "exact",
        assertCurrent() {},
      });
      const restored = await preparePostgresRestore({
        directory,
        anchorPath: state.path("restored.sqlite"),
        config: split,
        profile: "exact",
        expectedSource: { storeId, namespace },
        assertCurrent() {},
      });
      namespaces.add(restored.namespace);
      expect(restored.namespace).not.toBe(namespace);
      expect(
        (
          await client.query(
            'SELECT title FROM "' + restored.namespace + '".workboard_cards ORDER BY id',
          )
        ).rows,
      ).toEqual(expected);
    },
  ),
);

it.skipIf(!connection)(
  "keeps protected Doctor retention on the writer with a disconnected replica",
  () =>
    withSeededWorkboard(async (seeded) => {
      const selection = await resolveDatabaseEngineSelection(offlineReader(seeded.config));
      const old = await captureDoctorServer(seeded);
      await withDatabaseEngineSelection(selection, () =>
        withDoctorRetention({ maxEntries: 2 }, async () => {
          const original = await captureDoctorServer(seeded);
          const newest = await captureDoctorServer(seeded);
          expect(newest.cleanupWarnings).toEqual([]);
          expect(await present(old.directory)).toBe(false);
          expect(await present(original.directory)).toBe(true);
          expect(await present(newest.directory)).toBe(true);
          expect(await schemaExists(seeded.client, old.schema)).toBe(false);
          expect(await schemaExists(seeded.client, original.schema)).toBe(true);
        }),
      );
    }),
);

async function readCaptureMarker(client: Client, schema: string) {
  const { rows } = await client.query<{ note: string }>(
    "SELECT obj_description(to_regnamespace($1), 'pg_namespace') AS note",
    [schema],
  );
  return rows[0]!.note;
}

async function captureLockWaiters(client: Client, table: string) {
  return (
    await client.query("SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND NOT granted", [
      table,
    ])
  ).rowCount;
}

const schemaExists = async (client: Client, schema: string) =>
  (await client.query("SELECT to_regnamespace($1) IS NOT NULL AS present", [schema])).rows[0]
    .present as boolean;

async function withSeededWorkboard(
  run: (seeded: Seeded) => Promise<void>,
  fixtureConnection = connection,
) {
  assert(fixtureConnection);
  await withOpenClawTestState({ scenario: "minimal", prefix: "pg-schema-" }, async (state) => {
    const client = new Client({ connectionString: fixtureConnection });
    const namespace = `backup_${randomUUID().replaceAll("-", "")}`;
    const namespaces = new Set([namespace]);
    const storeId = randomUUID();
    const anchorPath = state.statePath("plugins", "workboard", "workboard.sqlite");
    const config: OpenClawConfig = {
      database: {
        families: { workboard: { engine: "postgres" } },
        postgres: { connection: fixtureConnection },
      },
      plugins: { entries: { workboard: { enabled: true } } },
    };
    await state.writeConfig(config);
    await fs.mkdir(path.dirname(anchorPath), { recursive: true });
    await client.connect();
    try {
      const { descriptor } = await workboardPortFixture();
      {
        using source = openNodeSqliteDatabase(":memory:", { readBigInts: true });
        source.exec(descriptor.sqlite);
        source.exec(`
          INSERT INTO workboard_boards (id, name, created_at, updated_at) VALUES ('board', '', 1, 1);
          INSERT INTO workboard_cards (id, board_id, title, status, priority, position, created_at, updated_at)
          VALUES ('card', 'board', 'Captured', 'todo', 'normal', 0.5, 1, 1);
          INSERT INTO workboard_card_notifications (id, card_id, ordinal, kind, message, created_at, sequence)
          VALUES ('notification', 'card', 1, 'status', 'synthetic', 3, 9007199254740995);
        `);
        await portWorker.materializeDatabasePort({
          source: { engine: "sqlite", db: source },
          destination: { engine: "postgres", db: client, namespace },
          descriptor,
          storeId,
          assertCurrent() {},
        });
      }
      writePortAnchor(anchorPath, storeId, namespace, true);
      openOpenClawStateDatabase({ env: state.env });
      await closeOpenClawStateDatabaseAsync();
      await run({ state, client, namespace, namespaces, storeId, anchorPath, config, descriptor });
    } finally {
      await closeOpenClawStateDatabaseAsync();
      for (const owned of namespaces) {
        await client.query(`DROP SCHEMA IF EXISTS "${owned}" CASCADE`);
      }
      await client.end();
    }
  });
}

it.skipIf(!connection)(
  "keeps exact update captures in a frozen PostgreSQL schema that rollback copies and retirement drops",
  () =>
    withSeededWorkboard(
      async ({ state, client, namespace, namespaces, storeId, anchorPath, config, descriptor }) => {
        const titles = async (ns: string) =>
          (await client.query(`SELECT title FROM "${ns}".workboard_cards`)).rows;
        const backup = await createUpdateDatabaseBackupWithFixtureTransport({
          backupRoot: state.path("update"),
          stateDir: state.stateDir,
          config,
          env: state.env,
          stopped: true,
          postgresSchemaCaptures: true,
        });
        const shared = backup.databases.find(
          (item) => item.path === state.statePath("state", "openclaw.sqlite"),
        );
        assert(shared);
        expect(shared.exportDirectory).toBeUndefined();
        expect(readBackupEngine(shared.snapshotPath)).toEqual({ engine: "sqlite" });
        const entry = backup.databases.find((item) => item.path === anchorPath);
        assert(entry?.exportDirectory);
        expect((await fs.readdir(entry.exportDirectory)).toSorted()).toEqual([
          "anchor.sqlite",
          "manifest.json",
        ]);
        const manifest = await verifyMatchedPostgresBackup(entry.exportDirectory, "exact", {
          storeId,
          namespace,
        });
        expect(manifest.carrier).toBe("postgres-schema");
        assert(manifest.schema);
        namespaces.add(manifest.schema);
        const { catalog: _catalog, ...live } = await portWorker.inspectDatabasePort(
          { engine: "postgres", db: client, namespace },
          descriptor,
          storeId,
        );
        expect(manifest.verification).toEqual(live);

        await client.query(`UPDATE "${namespace}".workboard_cards SET title = 'Migrated'`);
        for (const attempt of ["first", "retry"]) {
          const restored = await preparePostgresRestore({
            directory: entry.exportDirectory,
            anchorPath: state.path(`restored-${attempt}.sqlite`),
            config,
            profile: "exact",
            expectedSource: { storeId, namespace },
            assertCurrent() {},
          });
          namespaces.add(restored.namespace);
          expect(restored.namespace).not.toBe(manifest.schema);
          expect(await titles(restored.namespace)).toEqual([{ title: "Captured" }]);
        }
        expect(await titles(namespace)).toEqual([{ title: "Migrated" }]);
        const frozen = await portWorker.inspectDatabasePort(
          { engine: "postgres", db: client, namespace: manifest.schema },
          descriptor,
          storeId,
        );
        expect(frozen.tables).toEqual(manifest.verification.tables);

        await discardPostgresSchemaCaptures(config, [entry.exportDirectory]);
        expect(await schemaExists(client, manifest.schema)).toBe(false);
      },
    ),
);

it.skipIf(!connection)("retires server captures through supervised migrate and finish", () =>
  withSeededWorkboard(
    async ({ state, client, namespace, namespaces, storeId, anchorPath, config }) => {
      await state.writeConfig({
        ...config,
        database: serverCaptureDatabase(config),
      });
      const doctorRun = vi.spyOn(doctor, "runDoctorHealthFlow").mockResolvedValue();
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const capture = vi
        .spyOn(updateDatabaseBackup, "createUpdateDatabaseBackup")
        .mockImplementationOnce(createUpdateDatabaseBackupWithFixtureTransport);
      try {
        const backupRoot = state.path("supervised-update");
        await updateMigrateCommand(backupRoot);
        const receipt = JSON.parse(await fs.readFile(`${backupRoot}.receipt.json`, "utf8"));
        const backup = updateDatabaseBackup.UpdateDatabaseBackupSchema.parse(receipt.backup);
        const entry = backup.databases.find((item) => item.path === anchorPath);
        assert(entry?.exportDirectory);
        const manifest = await verifyMatchedPostgresBackup(entry.exportDirectory, "exact", {
          storeId,
          namespace,
        });
        expect(manifest.carrier).toBe("postgres-schema");
        assert(manifest.schema);
        namespaces.add(manifest.schema);
        expect(await schemaExists(client, manifest.schema)).toBe(true);
        expect(await fs.readdir(entry.exportDirectory)).not.toContain("database.sqlite");
        await updateFinishCommand(backupRoot);
        expect(await schemaExists(client, manifest.schema)).toBe(false);
        expect(await schemaExists(client, namespace)).toBe(true);
        await expect(fs.stat(backup.directory)).rejects.toMatchObject({ code: "ENOENT" });
        await updateFinishCommand(backupRoot);
        expect(output.mock.lastCall?.[0]).not.toHaveProperty("warning");
      } finally {
        capture.mockRestore();
        output.mockRestore();
        doctorRun.mockRestore();
      }
    },
  ),
);

it.skipIf(!connection).each(["before", "after"] as const)(
  "keeps capture cleanup metadata atomic when killed %s commit",
  (phase) =>
    withSeededWorkboard(async ({ state, client, namespace, namespaces, storeId, anchorPath }) => {
      assert(connection);
      const prefix = `${anchorPath}.pre-startup-migration-`;
      const captureId = randomUUID();
      const directory = `${prefix}${captureId}.postgres.bak`;
      await fs.mkdir(directory);
      await fs.copyFile(anchorPath, path.join(directory, "anchor.sqlite"));
      const gate = await crashCaptureAtCommit(
        {
          connection,
          namespace,
          storeId,
          directory,
          phase,
          prune: { directoryPrefix: prefix, captureId },
        },
        state.env,
      );
      namespaces.add(gate.namespace);
      await expect
        .poll(
          async () =>
            (
              await client.query("SELECT pid FROM pg_stat_activity WHERE pid = $1", [
                gate.backendPid,
              ])
            ).rows,
        )
        .toEqual([]);
      if (phase === "before") {
        expect(await schemaExists(client, gate.namespace)).toBe(false);
        return;
      }
      expect(
        (
          await client.query(
            "SELECT obj_description(oid, 'pg_namespace') AS note FROM pg_namespace WHERE nspname = $1",
            [gate.namespace],
          )
        ).rows,
      ).toEqual([
        {
          note: JSON.stringify({
            openclawCapture: {
              prefixHash: createHash("sha256").update(prefix).digest("hex"),
              captureId,
            },
          }),
        },
      ]);
      expect(
        (
          await client.query(
            `SELECT store_id, title FROM "${gate.namespace}".openclaw_schema_meta CROSS JOIN "${gate.namespace}".workboard_cards`,
          )
        ).rows,
      ).toEqual([{ store_id: storeId, title: "Captured" }]);
      await fs.rm(directory, { recursive: true });
      expect(
        await pruneOrphanedPostgresCaptures(client, {
          storeId,
          namespace,
          directoryPrefix: prefix,
          assertCurrent() {},
        }),
      ).toEqual([gate.namespace]);
      expect(await schemaExists(client, namespace)).toBe(true);
    }),
  60_000,
);

it.skipIf(!connection)("drops the capture schema when a capture fails after creating it", () =>
  withSeededWorkboard(async ({ state, client, namespace, storeId, anchorPath, descriptor }) => {
    const admitted = await admitDatabasePortDescriptor(
      { engine: "postgres", db: client, namespace },
      descriptor,
    );
    const failures = {
      copy: async () => {
        let calls = 0;
        return () => {
          if (++calls === 4) {
            throw new Error("synthetic copy failure");
          }
        };
      },
      anchor: async () => () => {},
      manifest: async (directory: string) => {
        await fs.writeFile(path.join(directory, "manifest.json"), "{}");
        return () => {};
      },
    };
    for (const [mode, prepare] of Object.entries(failures)) {
      const directory = state.path(`failed-${mode}`);
      await fs.mkdir(directory);
      if (mode !== "anchor") {
        await fs.copyFile(anchorPath, path.join(directory, "anchor.sqlite"));
      }
      const spy = vi.spyOn(client, "query");
      let created: string[];
      try {
        await expect(
          capturePostgresSchema({
            client,
            descriptor: admitted,
            anchor: { engine: "postgres", storeId, namespace },
            directory,
            assertCurrent: await prepare(directory),
          }),
        ).rejects.toThrow();
      } finally {
        created = spy.mock.calls.flatMap(([text]) => {
          const match =
            typeof text === "string" ? /CREATE SCHEMA "(restore_[a-f0-9]{32})"/.exec(text) : null;
          return match ? [match[1]!] : [];
        });
        spy.mockRestore();
      }
      expect(created, mode).toHaveLength(1);
      expect(await schemaExists(client, created[0]!), mode).toBe(false);
    }
  }),
);

it.skipIf(!connection)(
  "lets Doctor drop only its own capture schemas whose backup directory was removed",
  () =>
    withSeededWorkboard(async ({ state, client, namespaces, storeId, anchorPath, config }) => {
      const prefix = `${anchorPath}.pre-startup-migration-`;
      const capture = async (
        directory: string,
        prune?: { directoryPrefix: string; captureId: string },
      ) => {
        const manifest = await capturePostgresBackup({
          sourcePath: anchorPath,
          directory,
          profile: "exact",
          carrier: "postgres-schema",
          ...(prune ? { prune } : {}),
          config,
          assertCurrent() {},
        });
        assert(manifest.schema);
        namespaces.add(manifest.schema);
        return manifest.schema;
      };
      const removedId = randomUUID();
      const keptId = randomUUID();
      const removed = `${prefix}${removedId}.postgres.bak`;
      const kept = `${prefix}${keptId}.postgres.bak`;
      const update = state.path("update.databases", "workboard.sqlite.postgres");
      await fs.mkdir(path.dirname(update));
      const schemas = {
        removed: await capture(removed, { directoryPrefix: prefix, captureId: removedId }),
        kept: await capture(kept, { directoryPrefix: prefix, captureId: keptId }),
        update: await capture(update),
      };
      assert(connection);
      const observerRole = `oc_capture_reader_${randomUUID().replaceAll("-", "")}`;
      await client.query(`CREATE ROLE "${observerRole}" LOGIN`);
      const observerUrl = new URL(connection);
      observerUrl.username = observerRole;
      observerUrl.password = "";
      const observer = new Client({ connectionString: observerUrl.toString() });
      try {
        await observer.connect();
        const note = (
          await observer.query<{ note: string }>(
            "SELECT obj_description(oid, 'pg_namespace') AS note FROM pg_namespace WHERE nspname = $1",
            [schemas.removed],
          )
        ).rows[0]!.note;
        expect(note).not.toContain(path.dirname(anchorPath));
        expect(JSON.parse(note)).toEqual({
          openclawCapture: {
            prefixHash: createHash("sha256").update(prefix).digest("hex"),
            captureId: removedId,
          },
        });
      } finally {
        await observer.end();
        await client.query(`DROP ROLE "${observerRole}"`);
      }
      const restored = await preparePostgresRestore({
        directory: kept,
        anchorPath: state.path("restored.sqlite"),
        config,
        profile: "exact",
        expectedSource: { storeId, namespace: readBackupEngineNamespace(anchorPath) },
        assertCurrent() {},
      });
      namespaces.add(restored.namespace);
      await fs.rm(removed, { recursive: true });
      await fs.rm(path.dirname(update), { recursive: true });

      const prune = () =>
        prunePostgresSchemaCaptures(config, {
          storeId,
          namespace: readBackupEngineNamespace(anchorPath),
          directoryPrefix: prefix,
          assertCurrent() {},
        });
      expect(await prune()).toEqual([schemas.removed]);
      expect(await schemaExists(client, schemas.removed)).toBe(false);
      for (const schema of [schemas.kept, schemas.update, restored.namespace]) {
        expect(await schemaExists(client, schema), schema).toBe(true);
      }
      expect(await prune()).toEqual([]);
    }),
);

it.skipIf(!connection)(
  "keeps Doctor captures portable unless server recovery captures are chosen",
  () =>
    withSeededWorkboard(async ({ client, namespaces, anchorPath }) => {
      assert(connection);
      for (const server of [false, true]) {
        const input = { connection, schemaPrefix: "openclaw" };
        const { changes } = await backupDoctorPostgresMigration(
          anchorPath,
          server ? { ...input, serverRecoveryCaptures: true } : input,
          { assertAdmission() {} },
        );
        const directory = changes.at(-1)!.replace("Saved pre-migration PostgreSQL backup: ", "");
        const manifest = await verifyMatchedPostgresBackup(directory, "exact");
        if (manifest.schema) {
          namespaces.add(manifest.schema);
          expect(await schemaExists(client, manifest.schema)).toBe(true);
        }
        expect(manifest.carrier, String(server)).toBe(server ? "postgres-schema" : undefined);
        expect((await fs.readdir(directory)).includes("database.sqlite")).toBe(!server);
      }
    }),
);

const savedDirectory = (changes: string[]) => {
  const saved = "Saved pre-migration PostgreSQL backup: ";
  return changes.find((line) => line.startsWith(saved))!.slice(saved.length);
};

const present = (directory: string) =>
  fs.stat(directory).then(
    () => true,
    () => false,
  );

it.skipIf(!connection)(
  "keeps only the newest Doctor server captures that retention allows and leaves store schemas alone",
  () =>
    withSeededWorkboard(
      async ({ state, client, namespace, namespaces, storeId, anchorPath, config }) => {
        assert(connection);
        const input = { connection, schemaPrefix: "openclaw" };
        const portable = savedDirectory(
          (await backupDoctorPostgresMigration(anchorPath, input, { assertAdmission() {} }))
            .changes,
        );
        const captures: { directory: string; schema: string }[] = [];
        let restored: string | undefined;
        for (let round = 0; round < 5; round++) {
          const saved = await withDoctorRetention({ maxEntries: 2 }, () =>
            captureDoctorServer({ anchorPath, namespaces }),
          );
          captures.push(saved);
          if (round === 0) {
            restored = (
              await preparePostgresRestore({
                directory: saved.directory,
                anchorPath: state.path("restored.sqlite"),
                config,
                profile: "exact",
                expectedSource: { storeId, namespace },
                assertCurrent() {},
              })
            ).namespace;
            namespaces.add(restored);
          }
        }
        const kept = [];
        for (const { directory, schema } of captures) {
          kept.push([await present(directory), await schemaExists(client, schema)]);
        }
        expect(kept).toEqual([
          [false, false],
          [false, false],
          [false, false],
          [true, true],
          [true, true],
        ]);
        assert(restored);
        for (const schema of [namespace, restored]) {
          expect(await schemaExists(client, schema), schema).toBe(true);
        }
        expect(
          (await client.query(`SELECT title FROM "${namespace}".workboard_cards`)).rows,
        ).toEqual([{ title: "Captured" }]);
        expect(await present(portable)).toBe(true);
      },
    ),
);

it.skipIf(!connection)(
  "retires Doctor server captures older than the retention age but never the newest",
  () =>
    withSeededWorkboard(async (seeded) => {
      const { client } = seeded;
      const capture = () =>
        withDoctorRetention({ maxAgeDays: 7 }, () => captureDoctorServer(seeded));
      const age = (directory: string, days: number) =>
        dateCapture(directory, new Date(Date.now() - days * 86_400_000).toISOString());
      const old = await capture();
      const recent = await capture();
      await age(old.directory, 8);
      await age(recent.directory, 6);
      const newest = await capture();
      const state = [];
      for (const { directory, schema } of [old, recent, newest]) {
        state.push([await present(directory), await schemaExists(client, schema)]);
      }
      expect(state).toEqual([
        [false, false],
        [true, true],
        [true, true],
      ]);
    }),
);

it.skipIf(!connection)("keeps the new Doctor capture and warns when retention cleanup fails", () =>
  withSeededWorkboard(async (seeded) => {
    const { client } = seeded;
    const capture = (retain = false) =>
      withDoctorRetention(retain ? { maxEntries: 2 } : {}, () => captureDoctorServer(seeded));
    const oldest = await capture();
    const older = await capture();
    const recent = await capture();
    await dateCapture(oldest.directory, "2000-01-01T00:00:00.000Z");
    await dateCapture(older.directory, "2000-02-01T00:00:00.000Z");
    await dateCapture(recent.directory, "2000-03-01T00:00:00.000Z");
    const rename = fs.rename;
    const refused = vi.spyOn(fs, "rename").mockImplementation(async (target, destination) => {
      if (String(target) === oldest.directory) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return rename(target, destination);
    });
    let newest: Awaited<ReturnType<typeof capture>>;
    try {
      newest = await capture(true);
    } finally {
      refused.mockRestore();
    }
    expect(newest.cleanupWarnings).toEqual([
      expect.stringMatching(
        /permission denied\. The next standalone Doctor capture of this store retries it\.$/,
      ),
    ]);
    expect(newest.changes).toContainEqual(expect.stringContaining(`backup ${older.directory} (`));
    expect(await present(older.directory)).toBe(false);
    expect(await schemaExists(client, older.schema)).toBe(false);
    expect(await present(newest.directory)).toBe(true);
    expect([await present(oldest.directory), await schemaExists(client, oldest.schema)]).toEqual([
      true,
      true,
    ]);
    expect((await capture(true)).cleanupWarnings).toEqual([]);
    expect(await present(oldest.directory)).toBe(false);
    expect(await schemaExists(client, oldest.schema)).toBe(false);
  }),
);

async function captureDoctorServer(
  seeded: Pick<Seeded, "anchorPath" | "namespaces">,
  maintenance = { assertAdmission() {} },
  captureConnection = connection,
) {
  assert(captureConnection);
  const capture = () =>
    backupDoctorPostgresMigration(
      seeded.anchorPath,
      { connection: captureConnection, schemaPrefix: "openclaw", serverRecoveryCaptures: true },
      maintenance,
    );
  const result = updateDoctorMigrationContext.getStore()?.backup
    ? await capture()
    : await withDoctorRetention({}, capture);
  const directory = savedDirectory(result.changes);
  const manifest = await verifyMatchedPostgresBackup(directory, "exact");
  assert(manifest.schema);
  seeded.namespaces.add(manifest.schema);
  return { ...result, directory, schema: manifest.schema };
}

async function dateCapture(directory: string, createdAt: string) {
  const file = path.join(directory, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, JSON.stringify({ ...manifest, createdAt }));
}

async function registerDoctorSchemas(seeded: Pick<Seeded, "anchorPath" | "namespaces">) {
  for (const name of await fs.readdir(path.dirname(seeded.anchorPath))) {
    if (!name.startsWith(path.basename(seeded.anchorPath) + ".pre-startup-migration-")) {
      continue;
    }
    const file = path.join(path.dirname(seeded.anchorPath), name, "manifest.json");
    const manifest = JSON.parse(await fs.readFile(file, "utf8"));
    if (manifest.schema) {
      seeded.namespaces.add(manifest.schema);
    }
  }
}

it.skipIf(!connection).each(["clock reversal", "timestamp tie", "third capture", "age limit"])(
  "preserves and restores the run's original copy despite %s",
  (scenario) =>
    withSeededWorkboard(async (seeded) => {
      const { client, namespace, namespaces, config, storeId, state } = seeded;
      const old = await captureDoctorServer(seeded);
      const future = "2099-01-01T00:00:00.000Z";
      await dateCapture(old.directory, future);
      await withDoctorRetention({ maxEntries: 2, maxAgeDays: 1 }, async () => {
        const original = await captureDoctorServer(seeded);
        await dateCapture(
          original.directory,
          scenario === "timestamp tie"
            ? future
            : scenario === "age limit"
              ? "2000-01-01T00:00:00.000Z"
              : "2098-01-01T00:00:00.000Z",
        );
        await client.query(`UPDATE "${namespace}".workboard_cards SET title = 'Migrated'`);
        const second = await captureDoctorServer(seeded);
        expect(await present(original.directory)).toBe(true);
        expect(await schemaExists(client, original.schema)).toBe(true);
        expect(await present(old.directory)).toBe(false);
        if (scenario === "third capture") {
          const third = await captureDoctorServer(seeded);
          expect(await present(second.directory)).toBe(false);
          expect(await schemaExists(client, second.schema)).toBe(false);
          expect(await present(third.directory)).toBe(true);
        }
        const restored = await preparePostgresRestore({
          directory: original.directory,
          anchorPath: state.path("original-restored.sqlite"),
          config,
          profile: "exact",
          expectedSource: { storeId, namespace },
          assertCurrent() {},
        });
        namespaces.add(restored.namespace);
        expect(
          (await client.query(`SELECT title FROM "${restored.namespace}".workboard_cards`)).rows,
        ).toEqual([{ title: "Captured" }]);
        expect(
          (await client.query(`SELECT title FROM "${namespace}".workboard_cards`)).rows,
        ).toEqual([{ title: "Migrated" }]);
      });
    }),
);

it
  .skipIf(!connection)
  .each([
    "pending",
    "anchor",
    "timestamp",
    "unreadable",
    "missing schema",
    "wrong marker",
    "changed rows",
    "expired changed rows",
    "missing metadata",
    "regular file",
    "mismatched store",
    "unexpected file",
  ])("does not count or retire an unverifiable %s capture", (failure) =>
  withSeededWorkboard(async (seeded) => {
    const expired = await captureDoctorServer(seeded);
    await dateCapture(expired.directory, "2000-01-01T00:00:00.000Z");
    const good = await captureDoctorServer(seeded);
    const bad = await captureDoctorServer(seeded);
    await dateCapture(bad.directory, "2099-01-01T00:00:00.000Z");
    if (failure === "pending") {
      await fs.writeFile(path.join(bad.directory, ".pending"), "");
    } else if (failure === "anchor") {
      await fs.appendFile(path.join(bad.directory, "anchor.sqlite"), "invalid artifact");
    } else if (failure === "timestamp") {
      await dateCapture(bad.directory, "not-a-date");
    } else if (failure === "missing schema") {
      await seeded.client.query(`DROP SCHEMA "${bad.schema}" CASCADE`);
    } else if (failure === "wrong marker") {
      await seeded.client.query(`COMMENT ON SCHEMA "${bad.schema}" IS NULL`);
    } else if (failure === "changed rows" || failure === "expired changed rows") {
      await seeded.client.query(`UPDATE "${bad.schema}".workboard_cards SET title = 'Changed'`);
      if (failure === "expired changed rows") {
        await dateCapture(bad.directory, "1999-01-01T00:00:00.000Z");
      }
    } else if (failure === "missing metadata") {
      await seeded.client.query(`DROP TABLE "${bad.schema}".openclaw_schema_meta`);
    } else if (failure === "regular file") {
      await fs.rename(bad.directory, seeded.state.path("held-capture"));
      await fs.writeFile(bad.directory, "not a capture directory");
    } else if (failure === "unexpected file") {
      await fs.writeFile(path.join(bad.directory, "notes.txt"), "keep");
    } else if (failure === "mismatched store") {
      const file = path.join(bad.directory, "manifest.json");
      const manifest = JSON.parse(await fs.readFile(file, "utf8"));
      manifest.source.storeId = randomUUID();
      await fs.writeFile(file, JSON.stringify(manifest));
    } else {
      const manifest = path.join(bad.directory, "manifest.json");
      await fs.rename(manifest, path.join(bad.directory, "unavailable.json"));
      await fs.mkdir(manifest);
    }
    const newest = await withDoctorRetention({ maxEntries: 2, maxAgeDays: 30 }, () =>
      captureDoctorServer(seeded),
    );
    expect(newest.cleanupWarnings).toEqual([expect.stringContaining(bad.directory)]);
    expect(await present(expired.directory)).toBe(false);
    expect(await schemaExists(seeded.client, expired.schema)).toBe(false);
    for (const copy of [good, bad, newest]) {
      expect(await present(copy.directory)).toBe(true);
      expect(await schemaExists(seeded.client, copy.schema)).toBe(
        copy !== bad || failure !== "missing schema",
      );
    }
  }),
);

it.skipIf(!connection).each(["rows", "export version", "fragments", "index definition"])(
  "preserves the fallback when the protected original's %s changed",
  (damage) =>
    withSeededWorkboard(async (seeded) => {
      await withDoctorRetention({ maxEntries: 2 }, async () => {
        const first = await captureDoctorServer(seeded);
        const fallback = await captureDoctorServer(seeded);
        if (damage === "rows") {
          await seeded.client.query(
            `UPDATE "${first.schema}".workboard_cards SET title = 'Changed'`,
          );
        } else if (damage === "index definition") {
          await seeded.client.query(
            `ALTER INDEX "${first.schema}".workboard_cards_session_idx RENAME TO renamed_session_idx`,
          );
        } else {
          const file = path.join(first.directory, "manifest.json");
          const manifest = JSON.parse(await fs.readFile(file, "utf8"));
          if (damage === "export version") {
            manifest.exportSchemaVersion++;
          } else {
            manifest.activeFragments.push("missing_fragment");
          }
          await fs.writeFile(file, JSON.stringify(manifest));
        }
        const latest = await captureDoctorServer(seeded);
        expect(latest.cleanupWarnings).toEqual([
          expect.stringContaining(
            damage === "rows"
              ? "differs from its manifest"
              : damage === "export version"
                ? "matching family schema version"
                : damage === "index definition"
                  ? "PostgreSQL catalog differs"
                  : "fragments differ",
          ),
        ]);
        for (const copy of [first, fallback, latest]) {
          expect(await present(copy.directory)).toBe(true);
          expect(await schemaExists(seeded.client, copy.schema)).toBe(true);
        }
      });
    }),
);

it.skipIf(!connection)("reports changed rows even when no copy is due for retirement", () =>
  withSeededWorkboard(async (seeded) => {
    const prior = await captureDoctorServer(seeded);
    await seeded.client.query(`UPDATE "${prior.schema}".workboard_cards SET title = 'Changed'`);
    const latest = await withDoctorRetention({ maxAgeDays: 30 }, () => captureDoctorServer(seeded));
    expect(latest.cleanupWarnings).toEqual([expect.stringContaining(prior.directory)]);
    expect(await present(prior.directory)).toBe(true);
    expect(await schemaExists(seeded.client, prior.schema)).toBe(true);
  }),
);

it.skipIf(!connection).each([true, false])(
  "keeps the latest schema until a replacement succeeds (limits: %s)",
  (limits) =>
    withSeededWorkboard(async (seeded) => {
      await runWithDoctorMigrationBackup(captureFreshDoctorMigrationTables, async () => {
        if (limits) {
          ensureDoctorPostgresRetention({ maxEntries: 2 });
        }
        const original = await captureDoctorServer(seeded);
        const latest = await captureDoctorServer(seeded);
        const moved = seeded.state.path("moved-latest");
        await fs.rename(latest.directory, moved);
        const failure = vi
          .spyOn(databaseBackup, "capturePostgresBackup")
          .mockRejectedValueOnce(new Error("replacement failed"));
        try {
          await expect(captureDoctorServer(seeded)).rejects.toThrow("replacement failed");
        } finally {
          failure.mockRestore();
          await fs.rename(moved, latest.directory);
        }
        expect(await schemaExists(seeded.client, original.schema)).toBe(true);
        expect(await schemaExists(seeded.client, latest.schema)).toBe(true);
        expect((await captureDoctorServer(seeded)).cleanupWarnings).toEqual([]);
        expect(await schemaExists(seeded.client, latest.schema)).toBe(!limits);
      });
    }),
);

function expectedRetirementPath(directory: string, schema: string) {
  return `${directory}.retiring-${schema}`;
}

async function markRetiring(client: Client, schema: string) {
  const { rows } = await client.query<{ store_id: string }>(
    `SELECT store_id FROM "${schema}".openclaw_schema_meta`,
  );
  const anchor = { engine: "postgres" as const, namespace: schema, storeId: rows[0]!.store_id };
  const generation = await fingerprintPostgresDatabase({ client, anchor });
  const { rows: notes } = await client.query<{ note: string }>(
    "SELECT jsonb_set(obj_description(to_regnamespace($1), 'pg_namespace')::jsonb, '{openclawCapture}', (obj_description(to_regnamespace($1), 'pg_namespace')::jsonb -> 'openclawCapture') || $2::jsonb)::text AS note",
    [
      schema,
      JSON.stringify({ retiring: true, storeId: anchor.storeId, retirementGeneration: generation }),
    ],
  );
  await client.query(`COMMENT ON SCHEMA "${schema}" IS ${client.escapeLiteral(notes[0]!.note)}`);
}

it
  .skipIf(!connection)
  .each([
    "published",
    "quoted names",
    "orphan",
    "staged",
    "marker-only",
    "view after rename",
    "statistics after rename",
  ])(
  "keeps a capture and its external reporting object until the dependency is removed (%s)",
  (phase) =>
    withSeededWorkboard(async (seeded) => {
      const { client, namespaces } = seeded;
      assert(connection);
      const url = new URL(connection);
      const quoted = phase === "quoted names";
      if (quoted) {
        url.searchParams.set("options", "-c quote_all_identifiers=on");
      }
      const capture = () =>
        captureDoctorServer(seeded, undefined, quoted ? url.toString() : connection);
      const old = await capture();
      if (quoted) {
        const { config, namespace, state, storeId } = seeded;
        const restored = await preparePostgresRestore({
          directory: old.directory,
          anchorPath: state.path("quoted-restored.sqlite"),
          config: {
            ...config,
            database: { ...config.database, postgres: { connection: url.toString() } },
          },
          profile: "exact",
          expectedSource: { storeId, namespace },
          assertCurrent() {},
        });
        namespaces.add(restored.namespace);
        expect(restored.namespace).not.toBe(old.schema);
        expect(restored.namespace).not.toBe(namespace);
        expect(
          (await client.query(`SELECT title FROM "${restored.namespace}".workboard_cards`)).rows,
        ).toEqual([{ title: "Captured" }]);
      }
      await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
      const reporting = `reporting_${randomUUID().replaceAll("-", "")}`;
      namespaces.add(reporting);
      const dependent = `${reporting}.card_history`;
      const statistics = phase === "statistics after rename";
      const afterRename = phase.endsWith("after rename");
      const table = `"${old.schema}".workboard_cards`;
      const createDependent = () =>
        client.query(
          `CREATE SCHEMA "${reporting}"; ${
            statistics
              ? `CREATE STATISTICS ${dependent} ON title, status FROM ${table}`
              : `CREATE VIEW ${dependent} AS SELECT title FROM ${table}`
          }`,
        );
      if (!afterRename) {
        await createDependent();
      }
      const directory =
        phase === "staged" || afterRename
          ? expectedRetirementPath(old.directory, old.schema)
          : old.directory;
      if (phase === "staged") {
        await fs.rename(old.directory, directory);
      } else if (phase === "marker-only" || phase === "orphan") {
        if (phase === "marker-only") {
          await markRetiring(client, old.schema);
        }
        await fs.rm(directory, { recursive: true });
      }
      const readMarker = () => readCaptureMarker(client, old.schema);
      const initialMarker = await readMarker();
      const run = () => withDoctorRetention({ maxAgeDays: 1 }, capture);
      const rename = fs.rename;
      const late = afterRename
        ? vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
            await rename(from, to);
            if (String(from) === old.directory) {
              await createDependent();
            }
          })
        : undefined;
      const saved = await run().finally(() => late?.mockRestore());
      expect(await schemaExists(client, old.schema)).toBe(true);
      expect(await readMarker()).toBe(initialMarker);
      if (statistics) {
        expect(
          (
            await client.query(
              "SELECT stxname FROM pg_statistic_ext WHERE stxnamespace = to_regnamespace($1)",
              [reporting],
            )
          ).rows,
        ).toEqual([{ stxname: "card_history" }]);
      } else {
        expect((await client.query(`SELECT title FROM ${dependent}`)).rows).toEqual([
          { title: "Captured" },
        ]);
      }
      if (phase !== "marker-only" && phase !== "orphan") {
        expect((await fs.readdir(directory)).toSorted()).toEqual([
          "anchor.sqlite",
          "manifest.json",
        ]);
      }
      expect(saved.cleanupWarnings).toEqual([expect.stringContaining(dependent)]);
      expect(saved.cleanupWarnings[0]).toContain(
        phase === "published" || phase === "quoted names" || phase === "orphan"
          ? "next standalone Doctor capture"
          : "openclaw doctor --fix",
      );
      expect(saved.changes).toEqual([
        expect.stringContaining("Saved pre-migration PostgreSQL backup"),
      ]);
      if (phase === "staged") {
        await fs.rename(directory, old.directory);
        const kept = await withDoctorRetention({}, capture);
        expect(kept.cleanupWarnings).toEqual([]);
        expect((await verifyMatchedPostgresBackup(old.directory, "exact")).schema).toBe(old.schema);
        await fs.rename(old.directory, directory);
      }
      await client.query(`DROP ${statistics ? "STATISTICS" : "VIEW"} ${dependent}`);
      const retry = await run();
      expect(retry.cleanupWarnings).toEqual([]);
      expect(await present(directory)).toBe(false);
      expect(await schemaExists(client, old.schema)).toBe(false);
      for (const schema of [reporting, saved.schema, retry.schema, seeded.namespace]) {
        expect(await schemaExists(client, schema)).toBe(true);
      }
    }),
);

it.skipIf(!connection)(
  "keeps a capture changed by a writer while retirement waits for its lock",
  () =>
    withSeededWorkboard(async (seeded) => {
      const old = await captureDoctorServer(seeded);
      await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
      const staged = expectedRetirementPath(old.directory, old.schema);
      const table = `"${old.schema}".workboard_cards`;
      await seeded.client.query(`BEGIN; UPDATE ${table} SET title = 'Changed'`);
      const run = () => withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded));
      const saving = run();
      try {
        await expect
          .poll(() => captureLockWaiters(seeded.client, table), { timeout: 15000 })
          .toBe(1);
      } finally {
        await seeded.client.query("COMMIT");
      }
      const saved = await saving;
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      expect(saved.cleanupWarnings).toEqual([expect.stringContaining(staged)]);
      expect((await fs.readdir(staged)).toSorted()).toEqual(["anchor.sqlite", "manifest.json"]);
      expect((await run()).cleanupWarnings).toEqual([expect.stringContaining(staged)]);
      await fs.unlink(path.join(staged, "anchor.sqlite"));
      expect((await run()).cleanupWarnings).toEqual([expect.stringContaining(staged)]);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      await seeded.client.query(`UPDATE ${table} SET title = 'Captured'`);
      expect((await run()).cleanupWarnings).toEqual([]);
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection)(
  "preserves legacy Doctor copies with unknown update origin until manual removal",
  () =>
    withSeededWorkboard(async (seeded) => {
      const old = await captureDoctorServer(seeded);
      await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
      await omitCaptureOrigin(seeded.client, old.schema);
      const ambiguous = await captureDoctorServer(seeded);
      await dateCapture(ambiguous.directory, "2000-01-01T00:00:00.000Z");
      const { rows } = await seeded.client.query<{ note: string }>(
        "SELECT jsonb_set(obj_description(to_regnamespace($1),'pg_namespace')::jsonb #- '{openclawCapture,origin}', '{openclawCapture,update}', 'false')::text AS note",
        [ambiguous.schema],
      );
      await seeded.client.query(
        `COMMENT ON SCHEMA "${ambiguous.schema}" IS ${seeded.client.escapeLiteral(rows[0]!.note)}`,
      );
      const saved = await withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded));
      expect(await present(ambiguous.directory)).toBe(true);
      expect(await schemaExists(seeded.client, ambiguous.schema)).toBe(true);
      expect(saved.cleanupWarnings).toEqual([]);
      expect(await present(old.directory)).toBe(true);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      await fs.rm(old.directory, { recursive: true });
      expect((await captureDoctorServer(seeded)).cleanupWarnings).toEqual([]);
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection)("preserves explicit publication membership when retiring a capture", () =>
  withSeededWorkboard(async (seeded) => {
    const { client } = seeded;
    const old = await captureDoctorServer(seeded);
    await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
    const publication = `reporting_${randomUUID().replaceAll("-", "")}`;
    await client.query(
      `CREATE PUBLICATION ${publication} FOR TABLE "${old.schema}".workboard_cards`,
    );
    const run = () => withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded));
    try {
      const saved = await run();
      const { rows } = await client.query(
        "SELECT schemaname, tablename FROM pg_publication_tables WHERE pubname = $1",
        [publication],
      );
      expect(rows).toEqual([{ schemaname: old.schema, tablename: "workboard_cards" }]);
      expect(await present(old.directory)).toBe(true);
      expect(saved.cleanupWarnings).toEqual([expect.stringContaining(publication)]);
    } finally {
      await client.query(`DROP PUBLICATION ${publication}`);
    }
    expect((await run()).cleanupWarnings).toEqual([]);
    expect(await present(old.directory)).toBe(false);
    expect(await schemaExists(client, old.schema)).toBe(false);
  }),
);

it.skipIf(!connection).for(["table", "schema"])(
  "rolls back retirement if a publication adds the %s just before its drop",
  (target, context) =>
    withSeededWorkboard(async (seeded) => {
      const { client } = seeded;
      if (
        target === "schema" &&
        (await client.query("SHOW is_superuser")).rows[0].is_superuser !== "on"
      ) {
        context.skip("Publishing a whole schema requires a PostgreSQL superuser");
      }
      const old = await captureDoctorServer(seeded);
      const staged = expectedRetirementPath(old.directory, old.schema);
      await fs.rename(old.directory, staged);
      await markRetiring(client, old.schema);
      await client.query("SET default_transaction_isolation = 'repeatable read'");
      const publisher = new Client({ connectionString: connection });
      const publication = `reporting_${randomUUID().replaceAll("-", "")}`;
      const warn = vi.fn();
      await publisher.connect();
      try {
        await publisher.query(`SET lock_timeout = '2s'; CREATE PUBLICATION ${publication}`);
        let published = false;
        await pruneOrphanedPostgresCaptures(client, {
          ...captureStore(seeded),
          async assertCurrent() {
            if (published) {
              return;
            }
            const { rows } = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [
              `${old.schema}.workboard_cards`,
            ]);
            if (rows[0].present === (target === "table")) {
              const subject =
                target === "table"
                  ? `TABLE "${old.schema}".workboard_cards`
                  : `TABLES IN SCHEMA "${old.schema}"`;
              await publisher.query(`ALTER PUBLICATION ${publication} ADD ${subject}`);
              published = true;
            }
          },
          warn,
        });
        expect(published).toBe(true);
        expect(
          (await client.query("SHOW transaction_isolation")).rows[0].transaction_isolation,
        ).toBe("repeatable read");
        expect(
          (
            await publisher.query(
              "SELECT 1 FROM pg_publication_tables WHERE pubname = $1 AND schemaname = $2 AND tablename = 'workboard_cards'",
              [publication, old.schema],
            )
          ).rowCount,
        ).toBe(1);
        expect((await fs.readdir(staged)).toSorted()).toEqual(["anchor.sqlite", "manifest.json"]);
        expect(warn).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith(
          staged,
          expect.objectContaining({ message: expect.stringContaining(publication) }),
          "retirement",
        );
      } finally {
        try {
          await publisher.query(`DROP PUBLICATION IF EXISTS ${publication}`);
        } finally {
          await publisher.end();
        }
      }
      expect((await captureDoctorServer(seeded)).cleanupWarnings).toEqual([]);
      expect(await schemaExists(client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection)("retires healthy expired copies despite a broken orphan", () =>
  withSeededWorkboard(async (seeded) => {
    const expired = await captureDoctorServer(seeded);
    const broken = await captureDoctorServer(seeded);
    await dateCapture(expired.directory, "2000-01-01T00:00:00.000Z");
    await fs.rm(broken.directory, { recursive: true });
    await seeded.client.query(`DROP TABLE "${broken.schema}".openclaw_schema_meta`);
    const latest = await withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded));
    expect(latest.cleanupWarnings).toContainEqual(expect.stringContaining(broken.directory));
    expect(await schemaExists(seeded.client, broken.schema)).toBe(true);
    expect(await present(expired.directory)).toBe(false);
    expect(await schemaExists(seeded.client, expired.schema)).toBe(false);
    expect(await schemaExists(seeded.client, latest.schema)).toBe(true);
  }),
);

it.skipIf(!connection)("protects the original schema even if its directory was moved", () =>
  withSeededWorkboard(async (seeded) => {
    await withDoctorRetention({ maxEntries: 2 }, async () => {
      const first = await captureDoctorServer(seeded);
      const moved = seeded.state.path("moved-original");
      await fs.rename(first.directory, moved);
      const second = await captureDoctorServer(seeded);
      expect(second.cleanupWarnings).toHaveLength(1);
      expect(await schemaExists(seeded.client, first.schema)).toBe(true);
      expect(await schemaExists(seeded.client, second.schema)).toBe(true);
      await fs.rename(moved, first.directory);
      expect((await captureDoctorServer(seeded)).cleanupWarnings).toEqual([]);
      expect(await schemaExists(seeded.client, first.schema)).toBe(true);
      expect(await schemaExists(seeded.client, second.schema)).toBe(false);
    });
  }),
);

it
  .skipIf(!connection)
  .each(["openclaw_schema_meta", "workboard_cards", "orphan drop", "lost control"])(
  "interrupts a blocked historical capture operation before releasing the lock (%s)",
  (operation) =>
    withSeededWorkboard(async (seeded) => {
      const old = await captureDoctorServer(seeded);
      await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
      const lostControl = operation === "lost control";
      const orphan = operation === "orphan drop" || lostControl;
      if (orphan) {
        await fs.rm(old.directory, { recursive: true });
      }
      const table = `"${old.schema}".${orphan ? "workboard_cards" : operation}`;
      const controller = new AbortController();
      const interrupted = new Error("Doctor interrupted");
      const scope = createSqliteReadOnlyWorkerScope({
        signal: controller.signal,
        deadlineOwnedByCaller: false,
      });
      await seeded.client.query(`BEGIN; LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      const connections = lostControl ? vi.spyOn(Client.prototype, "connect") : undefined;
      let failure: unknown;
      const pending = scope
        .run(() => withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded)))
        .catch((error: unknown) => {
          failure = error;
        });
      const waiters = () => captureLockWaiters(seeded.client, table);
      try {
        await expect.poll(waiters, { timeout: 15000 }).toBe(1);
        if (connections) {
          const control = connections.mock.contexts.at(-1);
          assert(control instanceof Client);
          await control.end();
        }
        controller.abort(interrupted);
        await expect.poll(() => failure, { timeout: 3000 }).toBe(interrupted);
        if (!lostControl) {
          expect(await waiters()).toBe(0);
        }
      } finally {
        connections?.mockRestore();
        await seeded.client.query("ROLLBACK");
        await pending;
        await scope.close();
        await registerDoctorSchemas(seeded);
      }
      expect(await present(old.directory)).toBe(!orphan);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      if (lostControl) {
        expect((await seeded.client.query(`SELECT title FROM ${table}`)).rows).toEqual([
          { title: "Captured" },
        ]);
      }
    }),
);

it.skipIf(!connection)("leaves the capture in place when retirement sync is unsupported", () =>
  withSeededWorkboard(async (seeded) => {
    const old = await captureDoctorServer(seeded);
    await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
    const publish = databaseBackup.capturePostgresBackup;
    const sync = durability.syncDirectory;
    let published = false;
    const capture = vi
      .spyOn(databaseBackup, "capturePostgresBackup")
      .mockImplementation(async (...args) => {
        const manifest = await publish(...args);
        published = true;
        return manifest;
      });
    const unsupported = vi
      .spyOn(durability, "syncDirectory")
      .mockImplementation(async (directory) =>
        published && directory === path.dirname(old.directory)
          ? { status: "unsupported", code: "ENOTSUP" }
          : sync(directory),
      );
    try {
      const saved = await withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded));
      expect(saved.cleanupWarnings).toEqual([expect.stringContaining("ENOTSUP")]);
      expect(await present(old.directory)).toBe(true);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      expect(await present(saved.directory)).toBe(true);
    } finally {
      unsupported.mockRestore();
      capture.mockRestore();
    }
  }),
);

it("settles interrupted PostgreSQL cleanup before login completes", async () => {
  const controller = new AbortController();
  const interrupted = new Error("Doctor interrupted during login");
  const port = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((socket) => {
        socket.once("data", () => controller.abort(interrupted));
      }),
  });
  try {
    let failure: unknown;
    const pending = withPostgresConnection(
      {
        connection: `postgresql://127.0.0.1:${port.claim.port}/postgres`,
        schemaPrefix: "openclaw",
      },
      async () => {
        throw new Error("Unexpected PostgreSQL login");
      },
      { signal: controller.signal },
    ).catch((error: unknown) => {
      failure = error;
    });
    await expect.poll(() => failure, { timeout: 3000 }).toBe(interrupted);
    await pending;
  } finally {
    await port.releaseListener();
    await port.claim.release();
  }
});

it.skipIf(!connection)(
  "applies cleanup timeouts in-session for PostgreSQL session poolers",
  async () => {
    assert(connection);
    await withPostgresConnection(
      { connection, schemaPrefix: "openclaw" },
      async (client) => {
        const { rows } = await client.query(
          "SELECT name, setting, source FROM pg_settings WHERE name IN ('lock_timeout', 'statement_timeout') ORDER BY name",
        );
        expect(rows).toEqual([
          { name: "lock_timeout", setting: "60000", source: "session" },
          { name: "statement_timeout", setting: "3600000", source: "session" },
        ]);
      },
      { signal: new AbortController().signal },
    );
  },
);

it
  .skipIf(!connection)
  .each([
    "initial prune",
    "locked staged update",
    "verification with signal",
    "verification without signal",
    "verification without a work connection",
    "after verification",
    "locked after verification",
  ])(
  "defers automatic retirement on one connection and retries on the next capture (%s)",
  async (phase) => {
    assert(connection);
    const admin = new Client({ connectionString: connection });
    const role = `oc_prune_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(connection);
    url.username = role;
    url.password = "";
    await admin.connect();
    const database = admin.escapeIdentifier(
      (await admin.query("SELECT current_database() AS name")).rows[0].name,
    );
    try {
      await admin.query(
        `CREATE ROLE "${role}" LOGIN; GRANT CREATE ON DATABASE ${database} TO "${role}"`,
      );
      await withSeededWorkboard(async (seeded) => {
        const capture = () => captureDoctorServer(seeded, undefined, url.toString());
        const expired = await capture();
        await dateCapture(expired.directory, "2000-01-01T00:00:00.000Z");
        const run = () => withDoctorRetention({ maxAgeDays: 1 }, capture);
        const noSlot = phase === "verification without a work connection";
        const afterVerification =
          phase === "after verification" || phase === "locked after verification";
        const limit = () => admin.query(`ALTER ROLE "${role}" CONNECTION LIMIT ${noSlot ? 1 : 2}`);
        const older = [expired];
        let staged: string | undefined;
        const verify = databaseBackup.verifyPostgresCaptureRows;
        const check = vi.spyOn(databaseBackup, "verifyPostgresCaptureRows");
        const scope =
          phase === "verification with signal" ? createSqliteReadOnlyWorkerScope() : undefined;
        let saved: Awaited<ReturnType<typeof capture>>;
        try {
          if (phase === "initial prune" || phase === "locked staged update") {
            const interrupted = await capture();
            older.push(interrupted);
            staged = expectedRetirementPath(interrupted.directory, interrupted.schema);
            await fs.rename(interrupted.directory, staged);
            await limit();
            if (phase === "locked staged update") {
              await admin.query(
                `BEGIN; LOCK TABLE "${interrupted.schema}".openclaw_schema_meta IN ACCESS EXCLUSIVE MODE`,
              );
            }
          } else if (afterVerification) {
            check.mockImplementationOnce(async (...args) => {
              await verify(...args);
              await limit();
              if (phase === "locked after verification") {
                await admin.query(
                  `BEGIN; LOCK TABLE "${expired.schema}".openclaw_schema_meta IN ACCESS EXCLUSIVE MODE`,
                );
              }
            });
          } else {
            const another = await capture();
            older.push(another);
            await dateCapture(another.directory, "2000-01-01T00:00:00.000Z");
            check.mockImplementation(async (config, manifest, signal) => {
              if (check.mock.calls.length === 1) {
                await limit();
              }
              return verify(config, manifest, scope ? signal : undefined);
            });
          }
          if (phase === "locked staged update") {
            try {
              saved = await withEnvAsync({ OPENCLAW_UPDATE_IN_PROGRESS: "1" }, capture);
            } finally {
              await admin.query("ROLLBACK");
            }
          } else {
            saved = await (scope ? scope.run(run) : run());
          }
          expect(await present(expired.directory)).toBe(true);
          if (staged) {
            expect(await present(path.join(staged, "manifest.json"))).toBe(true);
            expect(await present(path.join(staged, "anchor.sqlite"))).toBe(true);
          } else {
            for (const copy of older) {
              expect(await present(copy.directory)).toBe(true);
            }
          }
          const pending =
            staged ?? (afterVerification ? expired.directory : path.dirname(expired.directory));
          expect(saved.cleanupWarnings).toEqual([expect.stringContaining(pending)]);
          expect(check).toHaveBeenCalledTimes(staged ? 0 : 1);
        } finally {
          if (phase === "locked after verification") {
            await admin.query("ROLLBACK");
          }
          check.mockRestore();
          await scope?.close();
        }
        if (phase === "locked staged update") {
          expect(saved.cleanupWarnings[0]).toContain("standalone Doctor");
        } else {
          expect(saved.cleanupWarnings[0]).toContain(
            noSlot ? "no connection" : "second connection",
          );
          expect(saved.cleanupWarnings[0]).toContain("next standalone Doctor capture");
        }
        if (staged) {
          expect(saved.cleanupWarnings[0]).toContain("openclaw doctor --fix");
        }
        expect(saved.changes).toEqual([
          expect.stringContaining("Saved pre-migration PostgreSQL backup"),
        ]);
        for (const copy of [...older, saved]) {
          expect(await schemaExists(admin, copy.schema)).toBe(true);
        }
        await admin.query(`ALTER ROLE "${role}" CONNECTION LIMIT 3`);
        const retried = await run();
        expect(retried.cleanupWarnings).toEqual([]);
        expect(await present(expired.directory)).toBe(false);
        if (staged) {
          expect(await present(staged)).toBe(false);
        }
        for (const copy of older) {
          expect(await schemaExists(admin, copy.schema)).toBe(false);
        }
        for (const copy of [saved, retried]) {
          expect(await schemaExists(admin, copy.schema)).toBe(true);
        }
      }, url.toString());
    } finally {
      await admin.query(
        `REVOKE CREATE ON DATABASE ${database} FROM "${role}"; DROP ROLE "${role}"`,
      );
      await admin.end();
    }
  },
);

it.skipIf(!connection)(
  "preserves published and staged captures when track_counts is off",
  (context) =>
    withSeededWorkboard(async (seeded) => {
      assert(connection);
      if ((await seeded.client.query("SHOW is_superuser")).rows[0].is_superuser !== "on") {
        context.skip("Disabling PostgreSQL track_counts requires a superuser");
      }
      const old = await captureDoctorServer(seeded);
      await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
      const interrupted = await captureDoctorServer(seeded);
      const staged = expectedRetirementPath(interrupted.directory, interrupted.schema);
      await fs.rename(interrupted.directory, staged);
      const url = new URL(connection);
      url.searchParams.set("options", "-c track_counts=off");
      const run = (input: string) =>
        withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded, undefined, input));
      const saved = await run(url.toString());
      expect(await present(old.directory)).toBe(true);
      expect((await verifyMatchedPostgresBackup(old.directory, "exact")).schema).toBe(old.schema);
      expect(await fs.readdir(staged).then((files) => files.toSorted())).toEqual([
        "anchor.sqlite",
        "manifest.json",
      ]);
      for (const copy of [old, interrupted]) {
        expect(await schemaExists(seeded.client, copy.schema)).toBe(true);
        expect(
          (
            await seeded.client.query(
              "SELECT obj_description(to_regnamespace($1), 'pg_namespace')::json #>> '{openclawCapture,retiring}' AS retiring",
              [copy.schema],
            )
          ).rows,
        ).toEqual([{ retiring: null }]);
      }
      expect(saved.cleanupWarnings).toEqual(
        expect.arrayContaining([expect.stringContaining("track_counts")]),
      );
      expect(saved.changes).toEqual([
        expect.stringContaining("Saved pre-migration PostgreSQL backup"),
      ]);
      const retry = await run(connection);
      expect(retry.cleanupWarnings).toEqual([]);
      for (const copy of [old, interrupted]) {
        expect(await schemaExists(seeded.client, copy.schema)).toBe(false);
      }
      expect(await present(staged)).toBe(false);
      expect(await present(old.directory)).toBe(false);
    }),
);

it.skipIf(!connection)(
  "leaves staged server retirement pending during portable Doctor backup",
  () =>
    withSeededWorkboard(async (seeded) => {
      assert(connection);
      const old = await captureDoctorServer(seeded);
      const staged = expectedRetirementPath(old.directory, old.schema);
      await fs.rename(old.directory, staged);
      const saved = await withDoctorRetention({}, () =>
        backupDoctorPostgresMigration(
          seeded.anchorPath,
          { connection, schemaPrefix: "openclaw" },
          { assertAdmission() {} },
          seeded.state.env,
        ),
      );
      expect(saved.changes).toEqual([expect.stringContaining("Saved pre-migration")]);
      expect(await present(staged)).toBe(true);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      await captureDoctorServer(seeded);
      expect(await present(staged)).toBe(false);
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection).each(["supervised", "environment", "startup"])(
  "defers interrupted retirement outside standalone Doctor with two connections (%s)",
  (mode) =>
    withSeededWorkboard(async (seeded) => {
      const capture = () => captureDoctorServer(seeded);
      const interrupted = await capture();
      const marked = await capture();
      const manual = await capture();
      const replaced = await capture();
      const unrelated = expectedRetirementPath(replaced.directory, replaced.schema);
      await fs.rename(replaced.directory, unrelated);
      await seeded.client.query(
        `UPDATE "${replaced.schema}".openclaw_schema_meta SET store_id = $1`,
        [randomUUID()],
      );
      const staged = expectedRetirementPath(interrupted.directory, interrupted.schema);
      await fs.rename(interrupted.directory, staged);
      await fs.rm(manual.directory, { recursive: true });
      await fs.rm(marked.directory, { recursive: true });
      await markRetiring(seeded.client, marked.schema);
      const update = createUpdateDoctorDatabaseWriteCapture(
        {},
        {
          env: seeded.state.env,
          signal: new AbortController().signal,
          warn: (message) => {
            throw new Error(message);
          },
        },
      );
      assert(update);
      const captureTwice = () =>
        runWithDoctorMigrationBackup(captureFreshDoctorMigrationTables, async () => {
          const first = await capture();
          const second = await capture();
          expect(second.cleanupWarnings).toEqual([]);
          expect(second.changes).toEqual([
            expect.stringContaining("Saved pre-migration PostgreSQL backup"),
          ]);
          return first;
        });
      if (mode !== "startup") {
        await seeded.client.query(
          `BEGIN; LOCK TABLE "${marked.schema}".openclaw_schema_meta IN ACCESS EXCLUSIVE MODE`,
        );
      }
      let saved: Awaited<ReturnType<typeof capture>>;
      const inspect = vi.spyOn(portWorker, "inspectDatabasePort");
      try {
        if (mode === "startup") {
          saved = await captureTwice();
        } else {
          saved =
            mode === "supervised"
              ? await update.run(captureTwice)
              : await withEnvAsync({ OPENCLAW_UPDATE_IN_PROGRESS: "1" }, captureTwice);
        }
        expect(inspect).not.toHaveBeenCalled();
      } finally {
        inspect.mockRestore();
        if (mode !== "startup") {
          await seeded.client.query("ROLLBACK");
        }
      }
      expect(await fs.readdir(staged).then((files) => files.toSorted())).toEqual([
        "anchor.sqlite",
        "manifest.json",
      ]);
      if (mode === "startup") {
        expect(saved.cleanupWarnings).toEqual([]);
      } else {
        expect(saved.cleanupWarnings).toEqual([expect.stringContaining(staged)]);
        expect(saved.cleanupWarnings[0]).toContain(marked.directory);
        expect(saved.cleanupWarnings[0]).not.toContain(unrelated);
        expect(saved.cleanupWarnings[0]).toContain("update");
        expect(saved.cleanupWarnings[0]).toContain("standalone Doctor");
        expect(saved.cleanupWarnings[0]).toContain("openclaw doctor --fix");
        expect(saved.cleanupWarnings[0]).not.toContain("next standalone Doctor capture");
      }
      expect(saved.changes).toEqual([
        expect.stringContaining(manual.schema),
        expect.stringContaining("Saved pre-migration PostgreSQL backup"),
      ]);
      expect(await schemaExists(seeded.client, manual.schema)).toBe(false);
      for (const copy of [interrupted, marked, saved]) {
        expect(await schemaExists(seeded.client, copy.schema)).toBe(true);
      }
      await dateCapture(saved.directory, "2000-01-01T00:00:00.000Z");
      const retried = await withDoctorRetention({ maxAgeDays: 1 }, capture);
      expect(retried.cleanupWarnings).toEqual([]);
      expect(await present(saved.directory)).toBe(true);
      expect(await present(staged)).toBe(false);
      for (const copy of [interrupted, marked]) {
        expect(await schemaExists(seeded.client, copy.schema)).toBe(false);
      }
      expect(await present(unrelated)).toBe(true);
      for (const schema of [seeded.namespace, replaced.schema, saved.schema, retried.schema]) {
        expect(await schemaExists(seeded.client, schema)).toBe(true);
      }
    }),
);

it.skipIf(!connection)("reserves cancellation only for work before a PostgreSQL capture", () =>
  withSeededWorkboard(async (seeded) => {
    const old = await captureDoctorServer(seeded);
    const prune = (manualOnly?: "startup" | "update") =>
      prunePostgresSchemaCaptures(seeded.config, {
        ...captureStore(seeded),
        signal: new AbortController().signal,
        manualOnly,
        assertCurrent() {},
      });
    using connect = vi.spyOn(Client.prototype, "connect");
    for (const mode of [undefined, "startup", "update"] as const) {
      connect.mockClear();
      expect(await prune(mode)).toEqual([]);
      expect.soft(connect, mode ?? "standalone").toHaveBeenCalledTimes(1);
    }
    await fs.rm(old.directory, { recursive: true });
    connect.mockClear();
    expect(await prune("update")).toEqual([old.schema]);
    expect(connect).toHaveBeenCalledTimes(2);
  }),
);

it.skipIf(!connection)("reclaims a manual orphan with track_counts off", (context) =>
  withSeededWorkboard(async (seeded) => {
    const { client, namespace, storeId, anchorPath } = seeded;
    if ((await client.query("SHOW is_superuser")).rows[0].is_superuser !== "on") {
      context.skip("Disabling PostgreSQL track_counts requires a superuser");
    }
    const old = await captureDoctorServer(seeded);
    await fs.rm(old.directory, { recursive: true });
    await client.query("SET track_counts = off");
    const dropped = await pruneOrphanedPostgresCaptures(client, {
      namespace,
      storeId,
      directoryPrefix: `${anchorPath}.pre-startup-migration-`,
      assertCurrent() {},
    });
    expect(dropped).toEqual([old.schema]);
    expect(await schemaExists(client, old.schema)).toBe(false);
    expect(await schemaExists(client, namespace)).toBe(true);
  }),
);

it.skipIf(!connection)("reclaims a manually removed capture without directory sync support", () =>
  withSeededWorkboard(async (seeded) => {
    const old = await captureDoctorServer(seeded);
    await fs.rm(old.directory, { recursive: true });
    const unsupported = vi.spyOn(durability, "syncDirectory").mockResolvedValue({
      status: "unsupported",
      code: "ENOTSUP",
    });
    try {
      await expect(
        prunePostgresSchemaCaptures(seeded.config, {
          ...captureStore(seeded),
          assertCurrent() {},
        }),
      ).resolves.toEqual([old.schema]);
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
      expect(await schemaExists(seeded.client, seeded.namespace)).toBe(true);
    } finally {
      unsupported.mockRestore();
    }
  }),
);

it.skipIf(!connection).each([
  { cleanup: "manual", session: "off", expected: "off" },
  { cleanup: "manual", session: "local", expected: "local" },
  { cleanup: "automatic", session: "off", expected: "on" },
  { cleanup: "automatic", session: "remote_apply", expected: "remote_apply" },
])(
  "uses the correct synchronous_commit for $cleanup cleanup (session: $session)",
  ({ cleanup, session, expected }) =>
    withSeededWorkboard(async (seeded) => {
      const old = await captureDoctorServer(seeded);
      const staged = expectedRetirementPath(old.directory, old.schema);
      if (cleanup === "automatic") {
        await fs.rename(old.directory, staged);
      } else {
        await fs.rm(old.directory, { recursive: true });
      }
      await seeded.client.query("SELECT set_config('synchronous_commit', $1, false)", [session]);
      let markerCommit: string | undefined;
      let dropCommit: string | undefined;
      await pruneOrphanedPostgresCaptures(seeded.client, {
        ...captureStore(seeded),
        async assertCurrent() {
          const { rows } = await seeded.client.query<{
            mode: string;
            dropped: boolean;
            retiring: boolean | null;
          }>(
            `SELECT current_setting('synchronous_commit') AS mode,
                  to_regnamespace($1) IS NULL AS dropped,
                  obj_description(to_regnamespace($1), 'pg_namespace')::json #>> '{openclawCapture,retiring}' = 'true' AS retiring`,
            [old.schema],
          );
          const state = rows[0]!;
          if (state.dropped) {
            dropCommit = state.mode;
          } else if (state.retiring && (await present(path.join(staged, "manifest.json")))) {
            markerCommit ??= state.mode;
          }
        },
      });
      expect(markerCommit).toBe(cleanup === "automatic" ? expected : undefined);
      expect(dropCommit).toBe(expected);
      expect(
        (await seeded.client.query("SHOW synchronous_commit")).rows[0].synchronous_commit,
      ).toBe(session);
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection)("requires a confirmed marker before removing staged recovery files", () =>
  withSeededWorkboard(async (seeded) => {
    assert(connection);
    const old = await captureDoctorServer(seeded);
    const staged = expectedRetirementPath(old.directory, old.schema);
    await fs.rename(old.directory, staged);
    const warn = vi.fn();
    const abort = new AbortController();
    const params = {
      ...captureStore(seeded),
      assertCurrent() {},
      signal: abort.signal,
      warn,
    };
    const marker = () => readCaptureMarker(seeded.client, old.schema);
    const original = await marker();
    await withPostgresConnection(
      { connection, schemaPrefix: "openclaw" },
      async (client, reserveControl) => {
        const query = client.query.bind(client);
        let connected = false;
        let cancellations = 2;
        let writingMarker = false;
        Object.defineProperty(client, "query", {
          value: (...args: unknown[]) => {
            const sql = args[0];
            if (typeof sql === "string" && sql.includes("synchronous_standby_names")) {
              return query("SELECT 'on' AS track_counts, 'replica' AS standbys");
            }
            if (typeof sql === "string" && sql.includes("pg_stat_replication")) {
              return query("SELECT $1::boolean AS connected", [connected]);
            }
            if (typeof sql === "string" && sql.startsWith(`COMMENT ON SCHEMA "${old.schema}"`)) {
              writingMarker = true;
            }
            if (sql === "COMMIT" && writingMarker && cancellations > 0) {
              writingMarker = false;
              cancellations--;
              client.emit("notice", {
                severity: "WARNING",
                code: "57014",
                message: "canceling wait for synchronous replication due to user request",
              });
            }
            return Reflect.apply(query, client, args);
          },
        });
        const run = () =>
          pruneOrphanedPostgresCaptures(client, params, { reserveControl, commitAbort: abort });
        const check = async (reason: string) => {
          expect(warn).toHaveBeenCalledExactlyOnceWith(
            staged,
            expect.objectContaining({ message: expect.stringContaining(reason) }),
            "retirement",
          );
          expect((await fs.readdir(staged)).toSorted()).toEqual(["anchor.sqlite", "manifest.json"]);
          warn.mockClear();
        };
        await run();
        await check("standby");
        connected = true;
        await pruneOrphanedPostgresCaptures(client, params);
        await check("second connection");
        expect(await marker()).toBe(original);
        for (const remaining of [1, 0]) {
          await run();
          await check("standby");
          expect(cancellations).toBe(remaining);
          expect(JSON.parse(await marker())).toMatchObject({ openclawCapture: { retiring: true } });
        }
        expect(await run()).toEqual([old.schema]);
        expect(warn).not.toHaveBeenCalled();
      },
      { signal: abort.signal },
    );
    expect(await present(staged)).toBe(false);
    expect(await schemaExists(seeded.client, old.schema)).toBe(false);
  }),
);

it.skipIf(!connection)("requires sync on retry even after removing the staged directory", () =>
  withSeededWorkboard(async (seeded) => {
    const old = await captureDoctorServer(seeded);
    await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
    const retired = expectedRetirementPath(old.directory, old.schema);
    const sync = durability.syncDirectory;
    const refuse = vi.spyOn(durability, "syncDirectory").mockImplementation(async (directory) => {
      if (
        directory === path.dirname(old.directory) &&
        !(await present(old.directory)) &&
        !(await present(retired))
      ) {
        return { status: "unsupported", code: "ENOTSUP" } as const;
      }
      return sync(directory);
    });
    try {
      const saved = await withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded));
      expect(saved.cleanupWarnings).toEqual([expect.stringContaining("ENOTSUP")]);
      expect(saved.cleanupWarnings[0]).toContain("openclaw doctor --fix");
      expect(saved.cleanupWarnings[0]).not.toContain("next standalone Doctor capture");
      expect(saved.changes).not.toContainEqual(expect.stringContaining("Removed pre-migration"));
      expect(
        (
          await seeded.client.query(
            "SELECT obj_description(to_regnamespace($1), 'pg_namespace')::json #>> '{openclawCapture,storeId}' AS owner",
            [old.schema],
          )
        ).rows,
      ).toEqual([{ owner: seeded.storeId }]);
      await expect(
        pruneOrphanedPostgresCaptures(seeded.client, {
          ...captureStore(seeded),
          assertCurrent() {},
        }),
      ).rejects.toThrow("ENOTSUP");
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
    } finally {
      refuse.mockRestore();
    }
    const retried = await captureDoctorServer(seeded);
    expect(retried.changes).toContainEqual(
      expect.stringContaining(`Removed pre-migration PostgreSQL backup ${old.directory}`),
    );
    expect(await schemaExists(seeded.client, old.schema)).toBe(false);
  }),
);

it.skipIf(!connection).each(["retirement sync failed", "ENOTSUP"])(
  "keeps the schema until the retirement parent sync succeeds (%s)",
  (failure) =>
    withSeededWorkboard(async (seeded) => {
      const old = await captureDoctorServer(seeded);
      await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
      const sync = durability.syncDirectory;
      const refuse = vi.spyOn(durability, "syncDirectory").mockImplementation(async (directory) => {
        if (directory === path.dirname(old.directory) && !(await present(old.directory))) {
          if (failure === "ENOTSUP") {
            return { status: "unsupported", code: failure } as const;
          }
          throw new Error(failure);
        }
        return sync(directory);
      });
      try {
        const saved = await withDoctorRetention({ maxAgeDays: 1 }, () =>
          captureDoctorServer(seeded),
        );
        expect(saved.cleanupWarnings).toEqual([expect.stringContaining(failure)]);
        expect(saved.cleanupWarnings[0]).toContain(
          expectedRetirementPath(old.directory, old.schema),
        );
        expect(saved.changes).not.toContainEqual(expect.stringContaining("Removed pre-migration"));
        expect(await present(old.directory)).toBe(false);
        expect(await schemaExists(seeded.client, old.schema)).toBe(true);
        expect(await present(saved.directory)).toBe(true);
        await expect(
          pruneOrphanedPostgresCaptures(seeded.client, {
            ...captureStore(seeded),
            assertCurrent() {},
          }),
        ).rejects.toThrow(failure);
        expect(await schemaExists(seeded.client, old.schema)).toBe(true);
        const retired = expectedRetirementPath(old.directory, old.schema);
        const recovered = seeded.state.path("recovered", path.basename(old.directory));
        await fs.cp(retired, recovered, { recursive: true });
        expect((await verifyMatchedPostgresBackup(recovered, "exact")).schema).toBe(old.schema);
      } finally {
        refuse.mockRestore();
      }
      const retried = await captureDoctorServer(seeded);
      expect(retried.cleanupWarnings).toEqual([]);
      expect(retried.changes).toContainEqual(
        expect.stringContaining(`Removed pre-migration PostgreSQL backup ${old.directory}`),
      );
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection)(
  "keeps both staged recovery files when an unexpected entry prevents cleanup",
  () =>
    withSeededWorkboard(async (seeded) => {
      const old = await captureDoctorServer(seeded);
      const staged = expectedRetirementPath(old.directory, old.schema);
      await fs.rename(old.directory, staged);
      const recoveryFiles = () =>
        Promise.all(
          ["manifest.json", "anchor.sqlite"].map((name) => fs.readFile(path.join(staged, name))),
        );
      const original = await recoveryFiles();
      const extra = path.join(staged, ".DS_Store");
      await fs.writeFile(extra, "unrelated");
      const readMarker = () => readCaptureMarker(seeded.client, old.schema);
      const marker = await readMarker();
      const saved = await captureDoctorServer(seeded);
      expect(await readMarker()).toBe(marker);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      expect(await recoveryFiles()).toEqual(original);
      expect(await fs.readFile(extra, "utf8")).toBe("unrelated");
      expect(saved.cleanupWarnings).toEqual([expect.stringContaining(staged)]);
      await fs.unlink(extra);
      expect((await captureDoctorServer(seeded)).cleanupWarnings).toEqual([]);
      expect(await present(staged)).toBe(false);
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection).each(["anchor", "server copy"])(
  "keeps an unverified staged capture unmarked until the %s matches",
  (part) =>
    withSeededWorkboard(async (seeded) => {
      const old = await captureDoctorServer(seeded);
      const staged = expectedRetirementPath(old.directory, old.schema);
      await fs.rename(old.directory, staged);
      const anchor = path.join(staged, "anchor.sqlite");
      const original = await fs.readFile(anchor);
      if (part === "anchor") {
        await fs.appendFile(anchor, "changed");
      } else {
        await seeded.client.query(`UPDATE "${old.schema}".workboard_cards SET title = 'Changed'`);
      }
      const saved = await captureDoctorServer(seeded);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
      expect(saved.cleanupWarnings).toEqual([expect.stringContaining(staged)]);
      expect(
        (
          await seeded.client.query(
            "SELECT obj_description(to_regnamespace($1), 'pg_namespace')::json #>> '{openclawCapture,retiring}' AS retiring",
            [old.schema],
          )
        ).rows,
      ).toEqual([{ retiring: null }]);
      expect((await fs.readdir(staged)).toSorted()).toEqual(["anchor.sqlite", "manifest.json"]);
      if (part === "anchor") {
        await fs.writeFile(anchor, original);
      } else {
        await seeded.client.query(`UPDATE "${old.schema}".workboard_cards SET title = 'Captured'`);
      }
      expect((await captureDoctorServer(seeded)).cleanupWarnings).toEqual([]);
      expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    }),
);

it.skipIf(!connection)("finishes a partially removed retired capture on retry", () =>
  withSeededWorkboard(async (seeded) => {
    const old = await captureDoctorServer(seeded);
    await dateCapture(old.directory, "2000-01-01T00:00:00.000Z");
    const run = () => withDoctorRetention({ maxAgeDays: 1 }, () => captureDoctorServer(seeded));
    const unlink = fs.unlink;
    const refuse = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
      if (
        String(file).startsWith(old.directory) &&
        path.basename(String(file)) === "anchor.sqlite"
      ) {
        throw new Error("anchor is busy");
      }
      return unlink(file);
    });
    try {
      expect((await run()).cleanupWarnings).toEqual([expect.stringContaining("anchor is busy")]);
      expect(await present(old.directory)).toBe(false);
      expect(await schemaExists(seeded.client, old.schema)).toBe(true);
    } finally {
      refuse.mockRestore();
    }
    expect((await run()).cleanupWarnings).toEqual([]);
    expect(await schemaExists(seeded.client, old.schema)).toBe(false);
    expect(
      (await fs.readdir(path.dirname(old.directory))).some((name) =>
        name.startsWith(path.basename(old.directory)),
      ),
    ).toBe(false);
  }),
);

it.skipIf(!connection)(
  "saves new copies while orphan pruning fails and retries the orphan later",
  () =>
    withSeededWorkboard(async (seeded) => {
      const orphan = await captureDoctorServer(seeded);
      await fs.rm(orphan.directory, { recursive: true });
      const prune = vi
        .spyOn(databaseBackup, "prunePostgresSchemaCaptures")
        .mockRejectedValueOnce(new Error("schema drop timed out"))
        .mockRejectedValueOnce(new Error("schema drop timed out"));
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const saved = await captureDoctorServer(seeded);
          expect(saved.cleanupWarnings).toEqual([expect.stringContaining("schema drop timed out")]);
          expect(await present(saved.directory)).toBe(true);
          expect(await schemaExists(seeded.client, orphan.schema)).toBe(true);
        }
      } finally {
        prune.mockRestore();
      }
      expect((await captureDoctorServer(seeded)).cleanupWarnings).toEqual([]);
      expect(await schemaExists(seeded.client, orphan.schema)).toBe(false);
    }),
);

it.skipIf(!connection).each(["ownership", "anchor"])(
  "stops schema pruning when %s changes during the candidate scan",
  (failure) =>
    withSeededWorkboard(async (seeded) => {
      const orphan = await captureDoctorServer(seeded);
      await fs.rm(orphan.directory, { recursive: true });
      let owned = true;
      const stat = fs.lstat;
      const change = vi.spyOn(fs, "lstat").mockImplementation((file, options) => {
        if (String(file) === orphan.directory) {
          if (failure === "ownership") {
            owned = false;
          } else {
            using db = openNodeSqliteDatabase(seeded.anchorPath);
            db.prepare("UPDATE openclaw_engine_anchor SET schema = ?").run(orphan.schema);
          }
        }
        return stat(file, options);
      });
      try {
        await expect(
          captureDoctorServer(seeded, {
            assertAdmission() {
              if (!owned) {
                throw new Error("maintenance ownership lost");
              }
            },
          }),
        ).rejects.toThrow(failure === "ownership" ? /ownership lost/ : /anchor changed/);
        expect(await schemaExists(seeded.client, orphan.schema)).toBe(true);
        expect(await schemaExists(seeded.client, seeded.namespace)).toBe(true);
      } finally {
        change.mockRestore();
      }
    }),
);

it.skipIf(!connection)("does not retire another directory or schema after custody is lost", () =>
  withSeededWorkboard(async (seeded) => {
    const prior = [
      await captureDoctorServer(seeded),
      await captureDoctorServer(seeded),
      await captureDoctorServer(seeded),
    ];
    let owned = true;
    const removed: string[] = [];
    const rename = fs.rename;
    const lose = vi.spyOn(fs, "rename").mockImplementation(async (file, destination) => {
      await rename(file, destination);
      if (prior.some((copy) => copy.directory === String(file))) {
        removed.push(String(file));
        owned = false;
      }
    });
    try {
      await expect(
        withDoctorRetention({ maxEntries: 2 }, () =>
          captureDoctorServer(seeded, {
            assertAdmission() {
              if (!owned) {
                throw new Error("maintenance ownership lost");
              }
            },
          }),
        ),
      ).rejects.toThrow("maintenance ownership lost");
      expect(removed).toHaveLength(1);
      for (const copy of prior) {
        expect(await schemaExists(seeded.client, copy.schema)).toBe(true);
      }
    } finally {
      lose.mockRestore();
      await registerDoctorSchemas(seeded);
    }
  }),
);

it.skipIf(!connection)("rolls back a blocked schema drop when maintenance custody changes", () =>
  withSeededWorkboard(async (seeded) => {
    const old = await captureDoctorServer(seeded);
    await fs.rm(old.directory, { recursive: true });
    const table = `"${old.schema}".workboard_cards`;
    await seeded.client.query(`BEGIN; LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    let owned = true;
    const pending = prunePostgresSchemaCaptures(seeded.config, {
      ...captureStore(seeded),
      assertCurrent() {
        if (!owned) {
          throw new Error("maintenance ownership lost");
        }
      },
    });
    try {
      await expect.poll(() => captureLockWaiters(seeded.client, table), { timeout: 15000 }).toBe(1);
      owned = false;
    } finally {
      await seeded.client.query("ROLLBACK");
    }
    await expect(pending).rejects.toThrow("maintenance ownership lost");
    expect(await schemaExists(seeded.client, old.schema)).toBe(true);
  }),
);

it.skipIf(!connection)("rechecks custody before every orphan schema drop", () =>
  withSeededWorkboard(async (seeded) => {
    const a = await captureDoctorServer(seeded);
    const b = await captureDoctorServer(seeded);
    await fs.rm(a.directory, { recursive: true });
    await fs.rm(b.directory, { recursive: true });
    const dropped: string[] = [];
    await expect(
      prunePostgresSchemaCaptures(seeded.config, {
        ...captureStore(seeded),
        dropped,
        assertCurrent() {
          if (dropped.length) {
            throw new Error("maintenance ownership lost");
          }
        },
      }),
    ).rejects.toThrow("maintenance ownership lost");
    expect(dropped).toHaveLength(1);
    expect(
      [
        await schemaExists(seeded.client, a.schema),
        await schemaExists(seeded.client, b.schema),
      ].filter(Boolean),
    ).toHaveLength(1);
    expect(await schemaExists(seeded.client, seeded.namespace)).toBe(true);
  }),
);

it.skipIf(!connection)("never drops the schema a store's anchor points at", async () => {
  assert(connection);
  const client = new Client({ connectionString: connection });
  const schema = `restore_${randomUUID().replaceAll("-", "")}`;
  const prefix = `/missing-${randomUUID()}/state/openclaw.sqlite.pre-startup-migration-`;
  const storeId = randomUUID();
  await client.connect();
  try {
    const marker = JSON.stringify({
      openclawCapture: {
        prefixHash: createHash("sha256").update(prefix).digest("hex"),
        captureId: randomUUID(),
      },
    });
    await client.query(`CREATE SCHEMA "${schema}";
      CREATE TABLE "${schema}".openclaw_schema_meta (store_id text);
      INSERT INTO "${schema}".openclaw_schema_meta VALUES ('${storeId}');
      COMMENT ON SCHEMA "${schema}" IS ${client.escapeLiteral(marker)}`);
    expect(
      await pruneOrphanedPostgresCaptures(client, {
        storeId,
        namespace: schema,
        directoryPrefix: prefix,
        assertCurrent() {},
      }),
    ).toEqual([]);
    expect(await schemaExists(client, schema)).toBe(true);
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
  }
});

it.skipIf(!connection)(
  "limits one-slot cleanup to manual orphans and leaves another role's capture alone",
  async ({ onTestFinished }) => {
    assert(connection);
    const admin = new Client({ connectionString: connection });
    const id = () => randomUUID().replaceAll("-", "");
    const [runtime, foreign] = [`oc_runtime_${id()}`, `oc_foreign_${id()}`];
    const schemas = {
      manual: `restore_${id()}`,
      foreign: `restore_${id()}`,
      staged: `restore_${id()}`,
      marked: `restore_${id()}`,
      predecessor: `restore_${id()}`,
    };
    const prefix = path.join(
      useAutoCleanupTempDirTracker(onTestFinished).make("pg-prune-"),
      "openclaw.sqlite.pre-startup-migration-",
    );
    const stagedId = randomUUID();
    const markedId = randomUUID();
    const predecessorId = randomUUID();
    const predecessorStore = randomUUID();
    const ids: Record<string, string> = {
      staged: stagedId,
      marked: markedId,
      predecessor: predecessorId,
    };
    const staged = expectedRetirementPath(`${prefix}${stagedId}.postgres.bak`, schemas.staged);
    const storeId = randomUUID();
    await admin.connect();
    const url = new URL(connection);
    url.username = runtime;
    url.password = "";
    const client = new Client({ connectionString: url.toString() });
    try {
      await admin.query(
        `CREATE ROLE "${runtime}" LOGIN CONNECTION LIMIT 1; CREATE ROLE "${foreign}" NOLOGIN`,
      );
      for (const [kind, schema] of Object.entries(schemas)) {
        const owner = kind === "foreign" ? foreign : runtime;
        const marker = JSON.stringify({
          openclawCapture: {
            prefixHash: createHash("sha256").update(prefix).digest("hex"),
            captureId: ids[kind] ?? randomUUID(),
            ...(["staged", "marked", "predecessor"].includes(kind)
              ? { retiring: true, storeId: kind === "predecessor" ? predecessorStore : storeId }
              : {}),
          },
        });
        await admin.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${owner}";
        CREATE TABLE "${schema}".openclaw_schema_meta (store_id text, store text DEFAULT 'workboard', version bigint DEFAULT 1);
        ALTER TABLE "${schema}".openclaw_schema_meta OWNER TO "${owner}";
        INSERT INTO "${schema}".openclaw_schema_meta VALUES ('${kind === "predecessor" ? predecessorStore : storeId}');
        COMMENT ON SCHEMA "${schema}" IS '${marker}'`);
      }
      await fs.mkdir(staged);
      const manifest = path.join(staged, "manifest.json");
      await fs.writeFile(manifest, "retained");
      const warn = vi.fn();
      const prune = {
        storeId,
        namespace: `openclaw_${id()}`,
        directoryPrefix: prefix,
        assertCurrent() {},
      };
      const reclaim = (signal?: AbortSignal, manualOnly?: "update") =>
        prunePostgresSchemaCaptures(
          { database: { engine: "postgres", postgres: { connection: url.toString() } } },
          { ...prune, signal, warn, manualOnly },
        );
      await client.connect();
      for (const schema of [schemas.staged, schemas.marked, schemas.predecessor]) {
        await markRetiring(client, schema);
      }
      await expect(reclaim(new AbortController().signal)).rejects.toMatchObject({ code: "53300" });
      expect(await schemaExists(admin, schemas.manual)).toBe(true);
      await client.end();
      const onSingleConnection = vi.fn();
      await withPostgresConnection(
        { connection: url.toString(), schemaPrefix: "openclaw" },
        async (db) => {
          const { rows } = await db.query(
            "SELECT current_setting('lock_timeout') AS lock_wait, current_setting('statement_timeout') AS statement",
          );
          expect(rows).toEqual([{ lock_wait: "1s", statement: "1h" }]);
        },
        { signal: new AbortController().signal, onSingleConnection },
      );
      expect(onSingleConnection).toHaveBeenCalledOnce();
      const table = `"${schemas.manual}".openclaw_schema_meta`;
      await admin.query(`BEGIN; LOCK TABLE ${table} IN ACCESS SHARE MODE`);
      const controller = new AbortController();
      const interrupted = new Error("Doctor interrupted");
      const pending = reclaim(controller.signal).catch((error: unknown) => error);
      try {
        await expect.poll(() => captureLockWaiters(admin, table), { timeout: 15000 }).toBe(1);
        controller.abort(interrupted);
        expect(await pending).toBe(interrupted);
        expect(await captureLockWaiters(admin, table)).toBe(0);
      } finally {
        await admin.query("ROLLBACK");
        await pending;
      }
      expect(await schemaExists(admin, schemas.manual)).toBe(true);
      warn.mockClear();
      await expect(reclaim(new AbortController().signal)).resolves.toEqual([schemas.manual]);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.[0]).not.toContain(predecessorId);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(staged),
        expect.objectContaining({ message: expect.stringContaining("second connection") }),
        "retirement",
      );
      warn.mockClear();
      await expect(reclaim()).resolves.toEqual([]);
      expect(warn).toHaveBeenCalledOnce();
      expect(await fs.readFile(manifest, "utf8")).toBe("retained");
      expect(await schemaExists(admin, schemas.staged)).toBe(true);
      expect(await schemaExists(admin, schemas.marked)).toBe(true);
      await admin.query(
        `BEGIN; LOCK TABLE "${schemas.marked}".openclaw_schema_meta, "${schemas.predecessor}".openclaw_schema_meta IN ACCESS EXCLUSIVE MODE`,
      );
      try {
        warn.mockClear();
        await expect(reclaim()).resolves.toEqual([]);
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0]?.[0]).toContain(markedId);
        expect(warn.mock.calls[0]?.[0]).not.toContain(predecessorId);
      } finally {
        await admin.query("ROLLBACK");
      }
      await admin.query(`ALTER ROLE "${runtime}" CONNECTION LIMIT 2`);
      warn.mockClear();
      expect((await reclaim(new AbortController().signal)).toSorted()).toEqual(
        [schemas.staged, schemas.marked].toSorted(),
      );
      expect(warn).not.toHaveBeenCalled();
      expect(await present(staged)).toBe(false);
      expect(await schemaExists(admin, schemas.manual)).toBe(false);
      expect(await schemaExists(admin, schemas.foreign)).toBe(true);
      expect(await schemaExists(admin, schemas.predecessor)).toBe(true);
      await admin.query(`ALTER ROLE "${runtime}" CONNECTION LIMIT 1`);
      await expect(reclaim()).resolves.toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      const unverified = expectedRetirementPath(
        `${prefix}${predecessorId}.postgres.bak`,
        schemas.predecessor,
      );
      await fs.mkdir(unverified);
      const prior = await admin.query<{ note: string }>(
        "SELECT (obj_description(to_regnamespace($1), 'pg_namespace')::jsonb #- '{openclawCapture,storeId}')::text AS note",
        [schemas.predecessor],
      );
      await admin.query(
        `COMMENT ON SCHEMA "${schemas.predecessor}" IS ${admin.escapeLiteral(prior.rows[0]!.note)}`,
      );
      for (const slots of [1, 2]) {
        await admin.query(`ALTER ROLE "${runtime}" CONNECTION LIMIT ${slots}`);
        await admin.query(
          `BEGIN; LOCK TABLE "${schemas.predecessor}".openclaw_schema_meta IN ACCESS EXCLUSIVE MODE`,
        );
        try {
          if (slots === 1) {
            await expect(reclaim()).resolves.toEqual([]);
            expect(warn).not.toHaveBeenCalled();
          }
          await expect(reclaim(undefined, "update")).resolves.toEqual([]);
          if (slots === 1) {
            expect(warn).not.toHaveBeenCalled();
          } else {
            expect(warn).toHaveBeenCalledExactlyOnceWith(
              expect.stringContaining(`${unverified} (store identity unavailable)`),
              expect.objectContaining({ message: expect.stringContaining("during an update") }),
              "retirement",
            );
          }
        } finally {
          await admin.query("ROLLBACK");
        }
      }
    } finally {
      await client.end().catch(() => {});
      for (const schema of Object.values(schemas)) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
      await admin.query(`DROP ROLE IF EXISTS "${runtime}"; DROP ROLE IF EXISTS "${foreign}"`);
      await admin.end();
    }
  },
);

function readBackupEngineNamespace(anchorPath: string) {
  const anchor = readBackupEngine(anchorPath);
  assert(anchor.engine === "postgres");
  return anchor.namespace;
}

async function omitCaptureOrigin(client: Client, schema: string) {
  const { rows } = await client.query<{ note: string; id: string }>(
    "SELECT (note #- '{openclawCapture,update}' #- '{openclawCapture,origin}')::text AS note, note #>> '{openclawCapture,captureId}' AS id FROM (SELECT obj_description(to_regnamespace($1),'pg_namespace')::jsonb AS note) AS marker",
    [schema],
  );
  await client.query(`COMMENT ON SCHEMA "${schema}" IS ${client.escapeLiteral(rows[0]!.note)}`);
  return rows[0]!.id;
}

async function withSeededAgent(
  run: (seeded: Omit<Seeded, "anchorPath" | "descriptor"> & { agentPath: string }) => Promise<void>,
) {
  assert(connection);
  await withOpenClawTestState({ scenario: "minimal", prefix: "pg-mixed-" }, async (state) => {
    const client = new Client({ connectionString: connection });
    const namespace = `agent_${randomUUID().replaceAll("-", "")}`;
    const namespaces = new Set([namespace]);
    const storeId = randomUUID();
    const agentPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const config: OpenClawConfig = {
      database: {
        families: { agent: { engine: "postgres" } },
        postgres: { connection, schemaPrefix: "mixed" },
      },
    };
    await state.writeConfig(config);
    await fs.mkdir(path.dirname(agentPath), { recursive: true });
    await client.connect();
    try {
      const descriptor = await agentPortProvider.loadDescriptor();
      {
        using source = openNodeSqliteDatabase(":memory:", { readBigInts: true });
        source.exec(descriptor.sqlite);
        source.exec(`INSERT INTO schema_meta VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', NULL, 1, 1);
            INSERT INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);`);
        await portWorker.materializeDatabasePort({
          source: { engine: "sqlite", db: source },
          destination: { engine: "postgres", db: client, namespace },
          descriptor,
          storeId,
          assertCurrent() {},
        });
      }
      writePortAnchor(agentPath, storeId, namespace);
      await descriptor.admit?.(agentPath, { connection, schemaPrefix: "mixed" });
      openOpenClawStateDatabase({ env: state.env });
      await closeOpenClawStateDatabaseAsync();
      await run({ state, client, namespace, namespaces, storeId, agentPath, config });
    } finally {
      await closeOpenClawStateDatabaseAsync();
      for (const owned of namespaces) {
        await client.query(`DROP SCHEMA IF EXISTS "${owned}" CASCADE`);
      }
      await client.end();
    }
  });
}

it.skipIf(!connection)(
  "captures an agent store on PostgreSQL in a schema while state stays on SQLite",
  () =>
    withSeededAgent(
      async ({ state, client, namespace, namespaces, storeId, agentPath, config }) => {
        const backup = await createUpdateDatabaseBackupWithFixtureTransport({
          backupRoot: state.path("update"),
          stateDir: state.stateDir,
          config,
          env: state.env,
          stopped: true,
          postgresSchemaCaptures: true,
        });
        const shared = backup.databases.find(
          (item) => item.path === state.statePath("state", "openclaw.sqlite"),
        );
        assert(shared);
        expect(readBackupEngine(shared.snapshotPath)).toEqual({ engine: "sqlite" });
        expect(shared.exportDirectory).toBeUndefined();
        const agent = backup.databases.find((item) => item.path === agentPath);
        assert(agent?.exportDirectory);
        expect((await fs.readdir(agent.exportDirectory)).toSorted()).toEqual([
          "anchor.sqlite",
          "manifest.json",
        ]);
        const manifest = await verifyMatchedPostgresBackup(agent.exportDirectory, "exact", {
          storeId,
          namespace,
        });
        assert(manifest.schema);
        namespaces.add(manifest.schema);
        expect(manifest).toMatchObject({ carrier: "postgres-schema", source: { owner: "agent" } });
        expect(
          (await client.query(`SELECT main_key FROM "${manifest.schema}".session_key_contract`))
            .rows,
        ).toEqual([{ main_key: "main" }]);
        const manual = await captureDoctorServer({ anchorPath: agentPath, namespaces });
        const marked = await captureDoctorServer({ anchorPath: agentPath, namespaces });
        const previous = await captureDoctorServer({ anchorPath: agentPath, namespaces });
        const staged = expectedRetirementPath(previous.directory, previous.schema);
        await fs.rename(previous.directory, staged);
        const env = { ...state.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" };
        const selection = await resolveDatabaseEngineSelection(
          {
            database: serverCaptureDatabase(config),
          },
          env,
        );
        const maintenance = createOpenClawDatabaseMaintenanceScope({
          schemaMaintenance: true,
          assertOwnerCurrent() {},
        });
        try {
          const warnings: string[] = [];
          await withEnvAsync({ OPENCLAW_UPDATE_IN_PROGRESS: undefined }, () =>
            withDatabaseEngineSelection(selection, () =>
              maintenance.run(async () => {
                for (let i = 0; i < 2; i++) {
                  const saved = await backupDoctorMigrationDatabases({
                    env,
                    pendingDatabasePaths: [agentPath],
                    databasePaths: [agentPath],
                    onPostgresCleanupWarning: (warning) => warnings.push(warning),
                  });
                  const next = await verifyMatchedPostgresBackup(
                    savedDirectory(saved.changes),
                    "exact",
                  );
                  assert(next.schema);
                  namespaces.add(next.schema);
                  expect(saved.warnings).toEqual([]);
                }
              }),
            ),
          );
          expect(await present(staged)).toBe(true);
          expect(warnings).toEqual([expect.stringContaining(staged)]);
          expect(await schemaExists(client, previous.schema)).toBe(true);
          await markRetiring(client, marked.schema);
          await fs.rm(marked.directory, { recursive: true });
          await fs.rm(manual.directory, { recursive: true });
          const current = (environment: NodeJS.ProcessEnv) =>
            backupDoctorMigrationDatabases({
              env: environment,
              pendingDatabasePaths: [],
              databasePaths: [agentPath],
              versionMigrationsOnly: true,
            });
          await withDatabaseEngineSelection(selection, () =>
            maintenance.run(async () => {
              const files = (await fs.readdir(path.dirname(agentPath))).toSorted();
              expect(await current(state.env)).toEqual({ changes: [], warnings: [] });
              expect(await withDoctorRetention({}, () => current(env))).toEqual({
                changes: [],
                warnings: [],
              });
              expect(await schemaExists(client, marked.schema)).toBe(true);
              expect(await present(staged)).toBe(true);
              using connect = vi.spyOn(Client.prototype, "connect");
              const retry = await withDoctorRetention({}, () => current(state.env));
              expect(connect).toHaveBeenCalledTimes(2);
              connect.mockClear();
              expect(retry.warnings).toEqual([]);
              expect(retry.changes.toSorted()).toEqual(
                [previous.directory, marked.directory]
                  .toSorted()
                  .map((dir) =>
                    expect.stringContaining(`Removed pre-migration PostgreSQL backup ${dir}`),
                  ),
              );
              expect((await fs.readdir(path.dirname(agentPath))).toSorted()).toEqual(
                files.filter((name) => name !== path.basename(staged)),
              );
              expect(await schemaExists(client, previous.schema)).toBe(false);
              expect(await schemaExists(client, marked.schema)).toBe(false);
              expect(await schemaExists(client, manual.schema)).toBe(true);
              expect(await schemaExists(client, namespace)).toBe(true);
              expect(await withDoctorRetention({}, () => current(state.env))).toEqual({
                changes: [],
                warnings: [],
              });
              expect(connect).toHaveBeenCalledTimes(1);
            }),
          );
        } finally {
          await maintenance.close();
        }
      },
    ),
);

async function legacyAgentCapture(
  seeded: Pick<Seeded, "client" | "namespaces"> & { agentPath: string },
  date: string,
) {
  const saved = await captureDoctorServer({
    anchorPath: seeded.agentPath,
    namespaces: seeded.namespaces,
  });
  await dateCapture(saved.directory, date);
  const id = await omitCaptureOrigin(seeded.client, saved.schema);
  return { ...saved, id };
}

it.skipIf(!connection)("discovers live anchors once per Doctor recovery pass", () =>
  withSeededAgent(async ({ state, agentPath, config, namespaces }) => {
    const otherPath = path.join(state.agentDir("other"), "openclaw-agent.sqlite");
    await fs.mkdir(path.dirname(otherPath), { recursive: true });
    const other = await databaseBackup.clonePostgresUpgrade(agentPath, otherPath, config);
    namespaces.add(other.namespace);
    const selection = await resolveDatabaseEngineSelection(
      {
        database: serverCaptureDatabase(config),
      },
      state.env,
    );
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent() {},
    });
    using inventory = vi.spyOn(doctorStores, "readDoctorPostgresStores");
    try {
      for (const count of [1, 2]) {
        const result = await withDatabaseEngineSelection(selection, () =>
          maintenance.run(() =>
            withDoctorRetention({}, () =>
              backupDoctorMigrationDatabases({
                env: state.env,
                pendingDatabasePaths: [],
                databasePaths: [agentPath, otherPath],
                versionMigrationsOnly: true,
              }),
            ),
          ),
        );
        expect(result).toEqual({ changes: [], warnings: [] });
        expect.soft(inventory).toHaveBeenCalledTimes(count);
      }
    } finally {
      await maintenance.close();
    }
  }),
);

it.skipIf(!connection)(
  "protects a configured external anchor through automatic expiry and retirement retry",
  () =>
    withSeededAgent(async ({ state, client, agentPath, namespaces, storeId, config }) => {
      const capture = () => captureDoctorServer({ anchorPath: agentPath, namespaces });
      const live = await capture();
      const expired = await capture();
      for (const copy of [live, expired]) {
        await dateCapture(copy.directory, "2000-01-01T00:00:00.000Z");
      }
      const external = path.join(state.home, "external.sqlite");
      writePortAnchor(external, storeId, live.schema);
      const cfg = {
        ...config,
        session: { store: external },
        database: serverCaptureDatabase(config),
      };
      await state.writeConfig(cfg);
      const selection = await resolveDatabaseEngineSelection(cfg, state.env);
      const input = selection.postgres;
      assert(input);
      const run = (mode: "capture" | "resume") =>
        withDatabaseEngineSelection(selection, () =>
          withDoctorRetention({ maxAgeDays: 1 }, () =>
            backupDoctorPostgresMigration(
              agentPath,
              input,
              { assertAdmission() {} },
              state.env,
              mode,
            ),
          ),
        );
      const saved = await run("capture");
      await registerDoctorSchemas({ anchorPath: agentPath, namespaces });
      expect(saved.cleanupWarnings).toEqual([]);
      expect(await schemaExists(client, expired.schema)).toBe(false);
      expect(await present(live.directory)).toBe(true);
      expect(await schemaExists(client, live.schema)).toBe(true);
      const staged = expectedRetirementPath(live.directory, live.schema);
      await fs.rename(live.directory, staged);
      await run("resume");
      expect(await present(staged)).toBe(true);
      expect(await schemaExists(client, live.schema)).toBe(true);
      await fs.rename(staged, live.directory);
    }),
);

it.skipIf(!connection)(
  "keeps owned legacy PostgreSQL copies selectable beside a configured external store",
  () =>
    withSeededAgent(async (seeded) => {
      const { state, client, config, storeId, agentPath, namespaces } = seeded;
      const old = await legacyAgentCapture(seeded, "2000-01-01T00:00:00.000Z");
      const live = await legacyAgentCapture(seeded, "2000-02-01T00:00:00.000Z");
      const keep = await captureDoctorServer({ anchorPath: agentPath, namespaces });
      const external = path.join(state.home, "external.sqlite");
      writePortAnchor(external, storeId, live.schema);
      const original = await fs.readFile(external);
      await state.writeConfig({
        session: { store: external },
        database: serverCaptureDatabase(config),
      });
      const runtime = createTestRuntime();
      const preview = await backupPostgresCleanupCommand(runtime, {}, state.env);
      expect(preview).toMatchObject({ excludedStores: [external] });
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(external));
      expect(preview.copies.find((copy) => copy.captureId === live.id)?.reason).toBe("live-store");
      expect(preview.copies.find((copy) => copy.captureId === old.id)?.status).toBe("candidate");
      const blocked = await backupPostgresCleanupCommand(
        runtime,
        { remove: [live.id], yes: true },
        state.env,
      );
      expect(blocked).toMatchObject({ complete: false, removedBytes: 0 });
      expect(blocked.copies.find((copy) => copy.captureId === live.id)).toMatchObject({
        status: "protected",
        reason: "live-store",
      });
      expect(runtime.exit).toHaveBeenCalledWith(1);
      const result = await backupPostgresCleanupCommand(
        runtime,
        { remove: [old.id], yes: true, json: true },
        state.env,
      );
      expect(result.complete).toBe(true);
      expect(await schemaExists(client, old.schema)).toBe(false);
      expect(await schemaExists(client, live.schema)).toBe(true);
      expect(await schemaExists(client, keep.schema)).toBe(true);
      expect(await fs.readFile(external)).toEqual(original);
    }),
);

it.skipIf(!connection).each(["delete", "wal"] as const)(
  "previews and retires legacy PostgreSQL copies from a registered suffix beside ordinary SQLite (%s)",
  (mode) =>
    withSeededAgent(async (seeded) => {
      const { state, config, client, namespaces } = seeded;
      const agentPath = path.join(state.stateDir, "shared.main.sqlite");
      await fs.rename(seeded.agentPath, agentPath);
      const sibling = path.join(state.stateDir, "shared.sqlite");
      {
        using db = openNodeSqliteDatabase(sibling);
        db.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE notes (value TEXT)`);
      }
      expect(readOnly.readSourceJournalMode(sibling)).toBe(mode === "wal" ? "wal" : "rollback");
      expect(readOnly.readSourceSidecars(sibling)).toEqual({
        wal: false,
        shm: false,
        journal: false,
      });
      const before = await fs.readFile(sibling);
      registerOpenClawAgentDatabase({
        agentId: "main",
        path: agentPath,
        env: state.env,
        schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      await closeOpenClawStateDatabaseAsync();
      await state.writeConfig({
        session: { store: path.join(state.stateDir, "shared.json") },
        database: serverCaptureDatabase(config),
      });
      const old = await legacyAgentCapture(
        { client, namespaces, agentPath },
        "2000-01-01T00:00:00.000Z",
      );
      const keep = await captureDoctorServer({ anchorPath: agentPath, namespaces });
      const prepare = readOnly.prepareSqliteReadOnlyCopyInProcess;
      using snapshots = vi
        .spyOn(readOnly, "prepareSqliteReadOnlyCopyInProcess")
        .mockImplementation(async (file, ...options) => {
          if (file === sibling) {
            throw Object.assign(new Error("No staging space for SQLite sibling"), {
              code: "ENOSPC",
            });
          }
          return prepare(file, ...options);
        });
      const runtime = createTestRuntime();
      const preview = await backupPostgresCleanupCommand(runtime, {}, state.env);
      expect(preview.copies.find((copy) => copy.captureId === old.id)).toMatchObject({
        store: agentPath,
        status: "candidate",
      });
      const applied = await backupPostgresCleanupCommand(
        runtime,
        { remove: [old.id], yes: true },
        state.env,
      );
      expect(applied.complete).toBe(true);
      expect(await schemaExists(client, old.schema)).toBe(false);
      expect(await schemaExists(client, keep.schema)).toBe(true);
      expect(snapshots.mock.calls.some(([file]) => file === sibling)).toBe(false);
      expect(await fs.readFile(sibling)).toEqual(before);
      expect(readOnly.readSourceSidecars(sibling)).toEqual({
        wal: false,
        shm: false,
        journal: false,
      });
    }),
);

it.skipIf(!connection)("explains a reporting view protecting a legacy PostgreSQL copy", () =>
  withSeededAgent(async (seeded) => {
    const { state, config, client, namespaces, agentPath } = seeded;
    await state.writeConfig({
      database: serverCaptureDatabase(config),
    });
    const old = await legacyAgentCapture(seeded, "2000-01-01T00:00:00.000Z");
    const unrelated = await legacyAgentCapture(seeded, "2000-02-01T00:00:00.000Z");
    const keep = await captureDoctorServer({ anchorPath: agentPath, namespaces });
    const reporting = `reporting_${randomUUID().replaceAll("-", "")}`;
    namespaces.add(reporting);
    const view = `${reporting}.session_history`;
    await client.query(
      `CREATE SCHEMA "${reporting}"; CREATE VIEW ${view} AS SELECT main_key FROM "${old.schema}".session_key_contract`,
    );
    const selection = { remove: [unrelated.id, old.id], yes: true };
    for (const json of [false, true]) {
      const runtime = createTestRuntime();
      const preview = await backupPostgresCleanupCommand(runtime, { json }, state.env);
      const protectedCopy = preview.copies.find((copy) => copy.captureId === old.id);
      expect(protectedCopy).toMatchObject({
        status: "protected",
        reason: "external-dependency",
        nextStep: expect.stringContaining(view),
      });
      const eligible = preview.copies.find((copy) => copy.captureId === unrelated.id);
      expect(eligible?.status).toBe("candidate");
      expect(preview.reclaimableBytes).toBe(eligible?.bytes);
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(view));
      runtime.log.mockClear();
      const refused = await backupPostgresCleanupCommand(
        runtime,
        { ...selection, json },
        state.env,
      );
      expect(refused.complete).toBe(false);
      expect(refused.error).toContain(view);
      expect(refused.removedBytes).toBe(0);
      expect(refused.copies.find((copy) => copy.captureId === unrelated.id)).toMatchObject({
        status: "not-attempted",
        reason: "batch-stopped",
        nextStep: expect.not.stringContaining(view),
      });
      expect(await present(unrelated.directory)).toBe(true);
      expect(await schemaExists(client, unrelated.schema)).toBe(true);
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("resolve the dependency"));
      expect(runtime.exit).toHaveBeenCalledWith(1);
    }
    expect(await present(old.directory)).toBe(true);
    expect((await client.query(`SELECT main_key FROM ${view}`)).rows).toEqual([
      { main_key: "main" },
    ]);
    await client.query(`DROP VIEW ${view}`);
    const applied = await backupPostgresCleanupCommand(createTestRuntime(), selection, state.env);
    expect(applied.complete).toBe(true);
    expect(await schemaExists(client, unrelated.schema)).toBe(false);
    expect(await schemaExists(client, old.schema)).toBe(false);
    expect(await schemaExists(client, keep.schema)).toBe(true);
  }),
);

it.skipIf(!connection).each(["directory sync", "active lease"] as const)(
  "keeps reviewed legacy PostgreSQL copies published on refusal: %s",
  (reason) =>
    withSeededAgent(async (seeded) => {
      const { state, config, client, agentPath, namespaces } = seeded;
      await state.writeConfig({
        database: serverCaptureDatabase(config),
      });
      const selected = [
        await legacyAgentCapture(seeded, "2000-01-01T00:00:00.000Z"),
        await legacyAgentCapture(seeded, "2000-02-01T00:00:00.000Z"),
      ];
      await captureDoctorServer({ anchorPath: agentPath, namespaces });
      const leased = reason === "active lease";
      const lease = leased
        ? claimOpenClawAgentDatabaseLease({ agentId: "main", path: agentPath, env: state.env })
        : undefined;
      await closeOpenClawStateDatabaseAsync();
      const sync = durability.syncDirectory;
      using syncSpy = vi
        .spyOn(durability, "syncDirectory")
        .mockImplementation(async (dir) =>
          !leased && dir === path.dirname(agentPath)
            ? ({ status: "unsupported", code: "ENOTSUP" } as const)
            : sync(dir),
        );
      try {
        for (const json of [true, false]) {
          const runtime = createTestRuntime();
          const result = await backupPostgresCleanupCommand(
            runtime,
            { json, remove: selected.map((copy) => copy.id), yes: true },
            state.env,
          );
          expect(runtime.exit).toHaveBeenCalledWith(1);
          expect(result.removedBytes).toBe(0);
          for (const item of selected) {
            expect(await present(item.directory)).toBe(true);
            expect((await verifyMatchedPostgresBackup(item.directory, "exact")).schema).toBe(
              item.schema,
            );
            expect(await schemaExists(client, item.schema)).toBe(true);
          }
          const message = leased
            ? "Stop the Gateway and other OpenClaw processes"
            : "directory synchronization";
          expect(result.error).toContain(message);
          expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(message));
          if (leased) {
            for (const item of selected) {
              expect(result.copies.find((copy) => copy.captureId === item.id)).toMatchObject({
                status: "not-attempted",
                reason: "agent-database-in-use",
                nextStep: expect.stringContaining(message),
              });
            }
          } else {
            expect(syncSpy).toHaveBeenCalledWith(path.dirname(agentPath));
            expect(result.copies.filter((copy) => copy.status === "not-removed")).toHaveLength(1);
          }
        }
      } finally {
        if (lease) {
          releaseOpenClawAgentDatabaseLease(lease, { env: state.env });
        }
      }
    }),
);

it.skipIf(!connection).each(["staged", "marker-only"] as const)(
  "directs interrupted legacy retirement to local sync recovery (%s)",
  (phase) =>
    withSeededAgent(async (seeded) => {
      const { state, config, client, agentPath, namespaces } = seeded;
      await state.writeConfig({
        database: serverCaptureDatabase(config),
      });
      const old = await legacyAgentCapture(seeded, "2000-01-01T00:00:00.000Z");
      const untouched = await legacyAgentCapture(seeded, "2000-02-01T00:00:00.000Z");
      const keep = await captureDoctorServer({ anchorPath: agentPath, namespaces });
      const staged = expectedRetirementPath(old.directory, old.schema);
      const sync = durability.syncDirectory;
      const runtime = createTestRuntime();
      {
        using failure = vi.spyOn(durability, "syncDirectory").mockImplementation(async (dir) => {
          if (
            dir === path.dirname(old.directory) &&
            !(await present(old.directory)) &&
            (await present(staged)) === (phase === "staged")
          ) {
            if (phase === "staged") {
              throw Object.assign(new Error("private filesystem detail"), { code: "EIO" });
            }
            return { status: "unsupported", code: "ENOTSUP" } as const;
          }
          return sync(dir);
        });
        const result = await backupPostgresCleanupCommand(
          runtime,
          { remove: [old.id], yes: true, json: phase === "marker-only" },
          state.env,
        );
        expect(failure).toHaveBeenCalledWith(path.dirname(old.directory));
        expect(runtime.exit).toHaveBeenCalledWith(1);
        expect(result.removedBytes).toBe(0);
        expect(await present(old.directory)).toBe(false);
        expect(await present(staged)).toBe(phase === "staged");
        expect(await schemaExists(client, old.schema)).toBe(true);
        expect(result.error).toContain(phase === "staged" ? "EIO" : "ENOTSUP");
        const outcome = result.copies.find((copy) => copy.captureId === old.id);
        expect(outcome).toMatchObject({
          status: "pending",
          reason: "directory-sync-unavailable",
          nextStep: expect.stringContaining("openclaw doctor --fix"),
        });
        expect(outcome?.nextStep).toContain("directory synchronization");
        expect(JSON.stringify(result)).not.toMatch(
          /standby|replication|private filesystem detail/i,
        );
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("openclaw doctor --fix"));
      }
      for (const options of [{ dryRun: true }, { yes: true, json: true }]) {
        const blocked = createTestRuntime();
        const report = await backupPostgresCleanupCommand(
          blocked,
          { ...options, remove: [untouched.id, old.id] },
          state.env,
        );
        expect(report).toMatchObject({
          complete: false,
          removedBytes: 0,
          error: expect.stringContaining("openclaw doctor --fix"),
        });
        expect(report.copies.find((copy) => copy.captureId === old.id)).toMatchObject({
          status: "protected",
          reason: "pending-retirement",
          nextStep: report.error,
        });
        expect(report.copies.find((copy) => copy.captureId === untouched.id)?.status).toBe(
          options.yes ? "not-attempted" : "candidate",
        );
        expect(blocked.log).toHaveBeenCalledWith(expect.stringContaining("openclaw doctor --fix"));
        expect(blocked.exit).toHaveBeenCalledWith(1);
        expect(await present(staged)).toBe(phase === "staged");
        expect(await schemaExists(client, old.schema)).toBe(true);
        expect(await present(untouched.directory)).toBe(true);
        expect(await schemaExists(client, untouched.schema)).toBe(true);
      }
      const retry = await captureDoctorServer({ anchorPath: agentPath, namespaces });
      expect(retry.cleanupWarnings).toEqual([]);
      expect(await schemaExists(client, old.schema)).toBe(false);
      expect(await schemaExists(client, keep.schema)).toBe(true);
      expect(await schemaExists(client, seeded.namespace)).toBe(true);
    }),
);

it.skipIf(!connection)(
  "reports the required track_counts setting for blocked legacy PostgreSQL copies",
  (context) =>
    withSeededAgent(async (seeded) => {
      const { client, state, config, agentPath, namespaces } = seeded;
      assert(connection);
      if ((await client.query("SHOW is_superuser")).rows[0].is_superuser !== "on") {
        context.skip("Disabling PostgreSQL track_counts requires a superuser");
      }
      const old = await legacyAgentCapture(seeded, "2000-01-01T00:00:00.000Z");
      await captureDoctorServer({ anchorPath: agentPath, namespaces });
      const url = new URL(connection);
      url.searchParams.set("options", "-c track_counts=off");
      await state.writeConfig({
        database: {
          ...config.database,
          postgres: {
            ...config.database?.postgres,
            connection: url.toString(),
            recoveryCaptures: "server",
          },
        },
      });
      for (const json of [true, false]) {
        const runtime = createTestRuntime();
        const result = await backupPostgresCleanupCommand(
          runtime,
          { json, yes: true, remove: [old.id] },
          state.env,
        );
        expect(result.complete).toBe(false);
        expect(result.error).toContain("track_counts");
        expect(result.copies.find((copy) => copy.captureId === old.id)).toMatchObject({
          status: "not-removed",
          reason: "track-counts-disabled",
          nextStep: expect.stringContaining("track_counts"),
        });
        expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("track_counts"));
        expect(runtime.exit).toHaveBeenCalledWith(1);
        expect(await present(old.directory)).toBe(true);
        expect(await schemaExists(client, old.schema)).toBe(true);
      }
    }),
);

it.skipIf(!connection).each(["running", "failed", "rolled-back", "succeeded"] as const)(
  "reports every confirmed legacy ID as not attempted for unverified or active update history (%s)",
  (status) =>
    withSeededAgent(async (seeded) => {
      const { state, client, config, agentPath, namespaces } = seeded;
      await state.writeConfig({
        database: serverCaptureDatabase(config),
      });
      const selected = [
        await legacyAgentCapture(seeded, "2000-01-01T00:00:00.000Z"),
        await legacyAgentCapture(seeded, "2000-02-01T00:00:00.000Z"),
      ];
      const keep = await captureDoctorServer({ anchorPath: agentPath, namespaces });
      const remove = selected.map((copy) => copy.id);
      const ledger = { env: state.env };
      const { runId } = createUpdateRun({ trigger: "cli" }, ledger);
      const active = status === "running";
      if (!active) {
        finishUpdateRun(runId, { status }, ledger);
      }
      await closeOpenClawStateDatabaseAsync();
      for (const json of [true, false]) {
        const runtime = createTestRuntime();
        const result = await backupPostgresCleanupCommand(
          runtime,
          { yes: true, remove, json },
          state.env,
        );
        expect(result).toMatchObject({
          dryRun: false,
          complete: false,
          removedBytes: 0,
          error: expect.stringContaining(active ? "update or recovery" : "openclaw update status"),
        });
        expect(result.copies.filter((copy) => copy.status === "removed")).toHaveLength(0);
        expect(
          result.copies
            .filter((copy) => copy.status === "not-attempted")
            .map((copy) => copy.captureId)
            .toSorted(),
        ).toEqual(remove.toSorted());
        for (const copy of selected) {
          expect(result.copies.find((item) => item.captureId === copy.id)).toMatchObject({
            reason: active ? "update-or-recovery-pending" : "unverified-update",
            nextStep: expect.stringContaining("preview"),
          });
          expect(await present(copy.directory)).toBe(true);
          expect(await schemaExists(client, copy.schema)).toBe(true);
        }
        expect(runtime.log).toHaveBeenCalledWith(
          expect.stringContaining(active ? "update-or-recovery-pending" : "unverified-update"),
        );
        expect(runtime.exit).toHaveBeenCalledWith(1);
      }
      const verifiedRunId = active ? runId : createUpdateRun({ trigger: "cli" }, ledger).runId;
      recordUpdateRunVerification(
        verifiedRunId,
        {
          serviceRunning: true,
          versionMatch: true,
          settled: true,
          coreReady: true,
          pluginErrors: [],
        },
        ledger,
      );
      finishUpdateRun(verifiedRunId, { status: "succeeded" }, ledger);
      await closeOpenClawStateDatabaseAsync();
      const retry = await backupPostgresCleanupCommand(
        createTestRuntime(),
        { yes: true, remove },
        state.env,
      );
      expect(retry.complete).toBe(true);
      expect(retry.copies.filter((copy) => copy.status === "removed")).toHaveLength(2);
      expect(await schemaExists(client, keep.schema)).toBe(true);
    }),
);

it.skipIf(!connection).each(["portable preview", "server removal"] as const)(
  "reports an interrupted restore before reading an invalid replacement (%s)",
  (mode) =>
    withOpenClawTestState({ scenario: "minimal", prefix: "restore-refusal-" }, async (state) => {
      const dryRun = mode === "portable preview";
      await state.writeConfig({
        database: {
          families: { agent: { engine: "postgres" } },
          postgres: { connection, recoveryCaptures: dryRun ? "portable" : "server" },
        },
      });
      const file = state.statePath("state", "openclaw.sqlite");
      const retained = path.join(path.dirname(file), ".openclaw-restore-interrupted");
      await fs.mkdir(retained, { recursive: true });
      const displaced = path.join(retained, "displaced");
      await fs.writeFile(displaced, "retained original");
      await fs.writeFile(file, "incomplete database");
      const runtime = createTestRuntime();
      const remove = ["first", "second"];
      const report = await backupPostgresCleanupCommand(
        runtime,
        { dryRun, yes: !dryRun, remove, json: true },
        state.env,
      );
      expect(report).toMatchObject({
        dryRun,
        complete: false,
        removedBytes: 0,
        error: expect.stringContaining("#interrupted-state-restore"),
        copies: remove.map((captureId) => ({
          captureId,
          status: "not-attempted",
          reason: "interrupted-state-restore",
          nextStep: expect.stringContaining("Keep that directory"),
        })),
      });
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(await fs.readFile(displaced, "utf8")).toBe("retained original");
      expect(await fs.readFile(file, "utf8")).toBe("incomplete database");
    }),
);

it.skipIf(!connection).each(["before-cleanup", "between-stores"] as const)(
  "reports interrupted state restores without losing capture outcomes (%s)",
  (interruption) =>
    withSeededAgent(async (seeded) => {
      const { state, client, config, agentPath, namespaces } = seeded;
      await state.writeConfig({
        database: serverCaptureDatabase(config),
      });
      const otherPath = path.join(state.agentDir("other"), "openclaw-agent.sqlite");
      await fs.mkdir(path.dirname(otherPath), { recursive: true });
      const other = await databaseBackup.clonePostgresUpgrade(agentPath, otherPath, config);
      namespaces.add(other.namespace);
      registerOpenClawAgentDatabase({
        agentId: "other",
        path: otherPath,
        env: state.env,
        schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      await closeOpenClawStateDatabaseAsync();
      const selected = [];
      const kept = [];
      for (const file of [agentPath, otherPath]) {
        selected.push(
          await legacyAgentCapture(
            { client, namespaces, agentPath: file },
            "2000-01-01T00:00:00.000Z",
          ),
        );
        kept.push(await captureDoctorServer({ anchorPath: file, namespaces }));
      }
      const ids = selected.map((copy) => copy.id);
      const preview = await backupPostgresCleanupCommand(
        createTestRuntime(),
        { dryRun: true, remove: ids },
        state.env,
      );
      expect(preview.copies.filter((copy) => copy.status === "candidate")).toHaveLength(2);
      const statePath = state.statePath("state", "openclaw.sqlite");
      const original = await fs.readFile(statePath);
      const retained = path.join(path.dirname(statePath), ".openclaw-restore-interrupted");
      const displaced = path.join(retained, "displaced");
      const interruptPublication = async () => {
        await closeOpenClawStateDatabaseAsync();
        await fs.mkdir(retained);
        await fs.rename(statePath, displaced);
        await fs.copyFile(displaced, statePath);
      };
      if (interruption === "before-cleanup") {
        await interruptPublication();
        const runtime = createTestRuntime();
        const refused = await backupPostgresCleanupCommand(
          runtime,
          { dryRun: true, remove: ids, json: true },
          state.env,
        );
        expect(refused).toMatchObject({
          dryRun: true,
          complete: false,
          removedBytes: 0,
          error: expect.stringContaining("#interrupted-state-restore"),
          copies: ids.map((captureId) => ({
            captureId,
            status: "not-attempted",
            reason: "interrupted-state-restore",
            nextStep: expect.stringContaining("Keep that directory"),
          })),
        });
        expect(runtime.exit).toHaveBeenCalledWith(1);
      }
      const prune = databaseBackup.prunePostgresSchemaCaptures;
      const completed: string[] = [];
      using retirement = vi
        .spyOn(databaseBackup, "prunePostgresSchemaCaptures")
        .mockImplementation(async (...args) => {
          const result = await prune(...args);
          completed.push(...(args[1].legacySelection?.keys() ?? []));
          await interruptPublication();
          return result;
        });
      const runtime = createTestRuntime();
      const result = await backupPostgresCleanupCommand(
        runtime,
        { yes: true, remove: ids, json: true },
        state.env,
      );
      const expectedRemoved = interruption === "between-stores" ? 1 : 0;
      expect(retirement).toHaveBeenCalledTimes(expectedRemoved);
      expect(result.complete).toBe(false);
      expect(result.error).toContain("Keep that directory");
      expect(result.error).toContain("#interrupted-state-restore");
      expect(result.copies.filter((copy) => copy.status === "removed")).toHaveLength(
        expectedRemoved,
      );
      const untouched = selected.filter((copy) => !completed.includes(copy.directory));
      expect(
        result.copies
          .filter((copy) => copy.status === "not-attempted")
          .map((copy) => copy.captureId)
          .toSorted(),
      ).toEqual(untouched.map((copy) => copy.id).toSorted());
      for (const copy of untouched) {
        expect(result.copies.find((item) => item.captureId === copy.id)).toMatchObject({
          status: "not-attempted",
          reason: "interrupted-state-restore",
          nextStep: result.error,
        });
        expect(await present(copy.directory)).toBe(true);
        expect(await schemaExists(client, copy.schema)).toBe(true);
      }
      const removedBytes = preview.copies.reduce(
        (sum, copy) =>
          sum + (copy.directory && completed.includes(copy.directory) ? (copy.bytes ?? 0) : 0),
        0,
      );
      expect(result.removedBytes).toBe(removedBytes);
      expect(
        result.copies
          .filter((copy) => copy.status === "removed")
          .reduce((sum, copy) => sum + (copy.bytes ?? 0), 0),
      ).toBe(removedBytes);
      expect(await fs.readFile(displaced)).toEqual(original);
      expect(await fs.readFile(statePath)).toEqual(original);
      for (const copy of kept) {
        expect(await present(copy.directory)).toBe(true);
        expect(await schemaExists(client, copy.schema)).toBe(true);
      }
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("interrupted-state-restore"),
      );
      expect(runtime.exit).toHaveBeenCalledWith(1);
    }),
);

it.skipIf(!connection)(
  "previews legacy PostgreSQL copies and retires only confirmed, verified IDs",
  () =>
    withSeededAgent(async (seeded) => {
      const { state, client, namespace, namespaces, agentPath, config } = seeded;
      await state.writeConfig({
        database: serverCaptureDatabase(config),
      });
      const capture = () => captureDoctorServer({ anchorPath: agentPath, namespaces });
      const legacy = (date: string) => legacyAgentCapture(seeded, date);
      const old = await legacy("2000-01-01T00:00:00.000Z");
      const shadow = agentPath + ".upgrade";
      const clone = await databaseBackup.clonePostgresUpgrade(agentPath, shadow, config);
      namespaces.add(clone.namespace);
      expect(clone.namespace).not.toBe(namespace);
      await fs.rename(shadow, agentPath);
      const keep = await legacy("2001-01-01T00:00:00.000Z");
      const broken = await legacy("2000-02-01T00:00:00.000Z");
      await fs.writeFile(path.join(broken.directory, ".pending"), "");
      const update = await withEnvAsync({ OPENCLAW_UPDATE_IN_PROGRESS: "1" }, capture);
      const runtime = createTestRuntime();
      const cleanup = (options: Parameters<typeof backupPostgresCleanupCommand>[1]) =>
        backupPostgresCleanupCommand(runtime, { json: true, ...options }, state.env);
      const preview = await cleanup({ dryRun: true });
      const selected = preview.copies.find((item) => item.captureId === old.id);
      expect(selected).toMatchObject({
        status: "candidate",
        reason: "legacy-origin-unknown",
        bytes: expect.any(Number),
        ageMs: expect.any(Number),
      });
      expect(preview.reclaimableBytes).toBeGreaterThan(0);
      expect(preview.reclaimableBytes).toBe(selected?.bytes);
      expect(preview.copies.find((item) => item.captureId === keep.id)?.reason).toBe(
        "newest-verified-copy",
      );
      expect(preview.copies.find((item) => item.captureId === broken.id)?.status).toBe("protected");
      expect(preview.copies.find((item) => item.schema === update.schema)?.reason).toBe(
        "update-capture",
      );
      expect(await present(old.directory)).toBe(true);
      expect(await schemaExists(client, old.schema)).toBe(true);
      await expect(cleanup({ yes: true })).rejects.toThrow("--remove");
      await expect(cleanup({ remove: [old.id] })).rejects.toThrow("--yes");
      const missingId = randomUUID();
      const stale = await cleanup({ yes: true, remove: [old.id, missingId] });
      expect(stale).toMatchObject({ complete: false, removedBytes: 0 });
      expect(stale.copies.find((copy) => copy.captureId === missingId)).toMatchObject({
        status: "not-attempted",
        reason: "missing-capture",
        nextStep: expect.stringContaining("--dry-run"),
      });
      expect(stale.copies.find((copy) => copy.captureId === old.id)?.reason).toBe("batch-stopped");
      expect(runtime.exit).toHaveBeenCalledWith(1);
      runtime.exit.mockClear();
      const mixed = await cleanup({ yes: true, remove: [old.id, keep.id] });
      expect(mixed).toMatchObject({ complete: false, removedBytes: 0 });
      expect(mixed.copies.find((copy) => copy.captureId === keep.id)).toMatchObject({
        status: "protected",
        reason: "newest-verified-copy",
      });
      expect(mixed.copies.find((copy) => copy.captureId === old.id)?.status).toBe("not-attempted");
      expect(runtime.exit).toHaveBeenCalledWith(1);
      runtime.exit.mockClear();
      const pending = path.join(old.directory, ".pending");
      await fs.writeFile(pending, "");
      const incomplete = await cleanup({ yes: true, remove: [old.id] });
      expect(incomplete).toMatchObject({ complete: false, removedBytes: 0 });
      expect(incomplete.copies.find((copy) => copy.captureId === old.id)).toMatchObject({
        status: "protected",
        reason: "unverifiable",
      });
      expect(runtime.exit).toHaveBeenCalledWith(1);
      runtime.exit.mockClear();
      expect(await schemaExists(client, old.schema)).toBe(true);
      await fs.unlink(pending);
      const batch = [
        old,
        await legacy("2000-03-01T00:00:00.000Z"),
        await legacy("2000-04-01T00:00:00.000Z"),
      ];
      const attempted: string[] = [];
      const rename = fs.rename;
      {
        const denied = Object.assign(new Error("private filesystem detail"), { code: "EACCES" });
        using prune = vi.spyOn(databaseBackup, "prunePostgresSchemaCaptures");
        using failure = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
          if (batch.some((copy) => copy.directory === from)) {
            attempted.push(String(from));
            if (attempted.length === 2) {
              throw denied;
            }
          }
          return rename(from, to);
        });
        const partial = await cleanup({ yes: true, remove: batch.map((copy) => copy.id) });
        expect(failure).toHaveBeenCalled();
        expect(attempted).toHaveLength(2);
        expect(partial.complete).toBe(false);
        expect(runtime.exit).toHaveBeenCalledWith(1);
        const removed = partial.copies.find((copy) => copy.directory === attempted[0]);
        expect(removed?.status).toBe("removed");
        expect(partial.removedBytes).toBe(removed?.bytes);
        const failed = batch.find((copy) => copy.directory === attempted[1]);
        assert(failed);
        expect(partial.copies.find((copy) => copy.directory === failed.directory)).toMatchObject({
          status: "not-removed",
          reason: "staging-failed",
          nextStep: partial.error,
        });
        expect(partial.error).toContain("EACCES");
        expect(partial.error).toContain(expectedRetirementPath(failed.directory, failed.schema));
        expect(partial.error).toContain(
          "write and search permissions on " + path.dirname(failed.directory),
        );
        expect(partial.error).toContain("openclaw backup cleanup-postgres --dry-run");
        expect(partial.error).toContain(
          `openclaw backup cleanup-postgres --remove ${failed.id} --yes`,
        );
        expect(JSON.stringify(partial)).not.toContain(denied.message);
        const outcome = prune.mock.settledResults.at(-1);
        assert(outcome?.type === "rejected" && outcome.value instanceof Error);
        expect(outcome.value.cause).toBe(denied);
        expect(partial.copies.filter((copy) => copy.status === "not-attempted")).toHaveLength(1);
        for (const copy of batch) {
          expect(await present(copy.directory)).toBe(copy.directory !== attempted[0]);
          expect(await schemaExists(client, copy.schema)).toBe(copy.directory !== attempted[0]);
        }
      }
      const remaining = batch
        .filter((copy) => copy.directory !== attempted[0])
        .map((copy) => copy.id);
      const result = await cleanup({ yes: true, remove: remaining });
      expect(result.complete).toBe(true);
      expect(
        result.copies
          .filter((copy) => copy.status === "removed")
          .map((copy) => copy.captureId)
          .toSorted(),
      ).toEqual(remaining.toSorted());
      for (const copy of batch) {
        expect(await present(copy.directory)).toBe(false);
        expect(await schemaExists(client, copy.schema)).toBe(false);
      }
      for (const copy of [keep, broken, update]) {
        expect(await present(copy.directory)).toBe(true);
        expect(await schemaExists(client, copy.schema)).toBe(true);
      }
      expect(await schemaExists(client, namespace)).toBe(true);
      expect(await schemaExists(client, clone.namespace)).toBe(true);
      expect((await cleanup({})).reclaimableBytes).toBe(0);
    }),
);

it.skipIf(!connection)(
  "update cleanup drops a superseded snapshot's server captures before removing it and keeps it while the drop fails",
  () =>
    withSeededWorkboard(
      async ({ state, client, namespace, namespaces, storeId, anchorPath, config }) => {
        const env = state.env;
        const backup = await createUpdateDatabaseBackupWithFixtureTransport({
          backupRoot: path.join(state.home, ".openclaw.package-backup-4242-1795000000000"),
          stateDir: state.stateDir,
          config,
          env,
          stopped: true,
          postgresSchemaCaptures: true,
        });
        const exported = backup.databases.find((item) => item.path === anchorPath)?.exportDirectory;
        assert(exported);
        const expected = { storeId, namespace };
        const { schema } = await verifyMatchedPostgresBackup(exported, "exact", expected);
        assert(schema);
        namespaces.add(schema);
        const clock = vi.spyOn(Date, "now");
        let now = Date.UTC(2026, 10, 1);
        for (const status of ["failed", "succeeded"] as const) {
          clock.mockReturnValue((now += 60_000));
          const { runId } = createUpdateRun({ trigger: "cli" }, { env });
          const detail = formatUpdateDatabaseSnapshotReceipt(backup.directory);
          const step = {
            step: "diagnostic:database snapshot",
            status: "completed",
            detail,
          } as const;
          const healthy = {
            serviceRunning: true,
            versionMatch: true,
            settled: true,
            coreReady: true,
          };
          if (status === "failed") {
            recordUpdateRunStep(runId, step, { env });
          } else {
            recordUpdateRunVerification(runId, { ...healthy, pluginErrors: [] }, { env });
          }
          clock.mockReturnValue((now += 60_000));
          finishUpdateRun(runId, { status }, { env });
        }
        clock.mockRestore();
        await closeOpenClawStateDatabaseAsync();
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined as never);
        const cleanup = async () => {
          await updateCleanupCommand({ yes: true, json: true });
          await closeOpenClawStateDatabaseAsync();
          const report = output.mock.lastCall?.[0] as { artifacts: Array<{ path: string }> };
          return report.artifacts.find((item) => item.path === backup.directory);
        };
        try {
          const postgres = { connection: "postgresql://postgres@127.0.0.1:1/postgres" };
          await state.writeConfig({ ...config, database: { ...config.database, postgres } });
          expect(await cleanup()).toMatchObject({
            outcome: "failed",
            reason: "database-snapshot-retirement-failed",
            detail: expect.stringContaining("PostgreSQL capture cleanup remains pending at"),
          });
          expect(await schemaExists(client, schema)).toBe(true);
          expect(await fs.readdir(exported)).toContain("manifest.json");
          await state.writeConfig(config);
          expect(await cleanup()).toMatchObject({ outcome: "removed" });
          expect(await schemaExists(client, schema)).toBe(false);
          expect(await schemaExists(client, namespace)).toBe(true);
          await expect(fs.stat(backup.directory)).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          exit.mockRestore();
          output.mockRestore();
        }
      },
    ),
);
