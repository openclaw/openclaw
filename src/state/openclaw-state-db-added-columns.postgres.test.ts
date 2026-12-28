import { getEnvironmentData } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core/expect";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import { inspectDatabasePort } from "../infra/database-engine/port.worker.js";
import { recordPostgresSchema } from "../infra/database-engine/postgres-schema.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import {
  openExistingStatePostgresConnection,
  stateEngineSchema,
} from "./openclaw-state-db-engine.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import {
  cleanupPostgresStateFixture,
  installPostgresStateFixture,
} from "./openclaw-state-db.postgres-fixture.test-support.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

/** A store as a build without secret_store_entries.injection left it: sealed, one saved entry. */
async function seedStoreWithoutInjection(prefix: string) {
  const directory = tempDirs.make("state-added-columns-postgres-");
  const env = { ...process.env, OPENCLAW_STATE_DIR: directory };
  const pathname = resolveOpenClawStateSqlitePath(env);
  const options = { path: pathname, env };
  const client = new pg.Client({ connectionString: connection });
  await client.connect();
  installPostgresStateFixture(connection!, prefix);
  const namespace = withEngineStoreAdmission(() =>
    runOpenClawStateWriteTransaction(({ db }) => {
      if (!isPostgresSqlConnection(db)) {
        throw new Error("Expected the PostgreSQL state store");
      }
      const { namespace: name } = expectDefined(getPostgresPhysicalFacts(db), "PostgreSQL fixture");
      // Recreate the table from the DDL such a build ran: DROP COLUMN would leave a gap.
      const before = stateEngineSchema.postgresFragments.map((fragment) => ({
        ...fragment,
        sql: fragment.sql.replace('\n  "injection" text COLLATE "C",', ""),
      }));
      const table = expectDefined(
        before.find((item) => item.id === "secret_store_entries"),
        "secret store fragment",
      );
      db.exec("DROP TABLE secret_store_entries");
      db.exec(table.sql);
      db.prepare(
        "INSERT INTO secret_store_entries (scope_kind, scope_id, name, value, kind, created_at_ms, updated_at_ms) VALUES ('team', '', 'REGION', 'eu', 'env', 1, 1)",
      ).run();
      recordPostgresSchema(db, name, {
        ...stateEngineSchema,
        postgresFragments: before,
        postgresAddedColumns: [],
      });
      return name;
    }, options),
  );
  await closeOpenClawStateDatabaseAsync();
  retireSqliteDatabaseAdmissionForPath(pathname);
  const column = async () =>
    (
      await client.query(
        "SELECT collation_name AS collation FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'secret_store_entries' AND column_name = 'injection'",
        [namespace],
      )
    ).rows;
  const entries = async () =>
    (await client.query(`SELECT name, value FROM "${namespace}".secret_store_entries`)).rows;
  const reopenInProcess = async () => {
    withEngineStoreAdmission(() => openOpenClawStateDatabase(options));
    await closeOpenClawStateDatabaseAsync();
  };
  const reopen = async () => {
    await reopenInProcess();
    retireSqliteDatabaseAdmissionForPath(pathname);
  };
  const cleanup = async () => {
    await closeOpenClawStateDatabaseAsync();
    await cleanupPostgresStateFixture(client, pathname, namespace);
  };
  return { client, namespace, pathname, column, entries, reopen, reopenInProcess, cleanup };
}

describe.skipIf(!connection)("PostgreSQL columns added within a schema version", () => {
  it("adds secret_store_entries.injection on the first writable open and keeps entries", async () => {
    const store = await seedStoreWithoutInjection("added_column");
    try {
      expect(await store.column()).toEqual([]);
      await store.reopen();
      expect(await store.column()).toEqual([{ collation: "C" }]);
      expect(await store.entries()).toEqual([{ name: "REGION", value: "eu" }]);
      const seal = async () =>
        (
          await store.client.query(
            `SELECT xmin::text FROM "${store.namespace}".openclaw_schema_meta`,
          )
        ).rows;
      const sealed = await seal();
      await store.reopen();
      expect(await seal()).toEqual(sealed);
    } finally {
      await store.cleanup();
    }
  });

  it("opens a store that lacks the column for inspection without changing it", async () => {
    const store = await seedStoreWithoutInjection("added_column_read");
    try {
      const opened = expectDefined(
        withEngineStoreAdmission(() => openExistingStatePostgresConnection(store.pathname)),
        "PostgreSQL inspection connection",
      );
      expect(opened.close()).toBe(true);
      expect(await store.column()).toEqual([]);
    } finally {
      await store.cleanup();
    }
  });

  it("adds the column on a writable open that follows an inspection", async () => {
    const store = await seedStoreWithoutInjection("added_column_after_read");
    try {
      const opened = expectDefined(
        withEngineStoreAdmission(() => openExistingStatePostgresConnection(store.pathname)),
        "PostgreSQL inspection connection",
      );
      await store.reopenInProcess();
      expect(await store.column()).toEqual([{ collation: "C" }]);
      opened.close();
    } finally {
      await store.cleanup();
    }
  });

  it("inspects a store that lacks the column for a database port", async () => {
    const store = await seedStoreWithoutInjection("added_column_port");
    try {
      const identity = await store.client.query(
        `SELECT store_id FROM "${store.namespace}".openclaw_schema_meta`,
      );
      const inspected = await inspectDatabasePort(
        { engine: "postgres", db: store.client, namespace: store.namespace },
        await loadStatePortDescriptor(),
        String(identity.rows[0]?.store_id),
        true,
      );
      expect(inspected.tables).toHaveProperty("secret_store_entries");
      expect(await store.column()).toEqual([]);
    } finally {
      await store.cleanup();
    }
  });

  it("refuses unrelated drift instead of sealing it with the new column", async () => {
    const store = await seedStoreWithoutInjection("added_column_drift");
    try {
      // The definition check ignores unknown tables, so only the old fingerprint can tell.
      await store.client.query(`CREATE TABLE "${store.namespace}".stray (id bigint)`);
      await expect(store.reopen()).rejects.toThrow("PostgreSQL schema drift detected");
      expect(await store.column()).toEqual([]);
    } finally {
      await store.cleanup();
    }
  });
});
