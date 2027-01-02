import { channel } from "node:diagnostics_channel";
import { getEnvironmentData } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  openEngineStore,
  runEngineStoreReadSnapshot,
} from "../../plugin-sdk/database-engine-worker-runtime.js";
import { runSqliteReadSnapshotSync as runWorkerReadSnapshot } from "../../plugin-sdk/sqlite-worker-runtime.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { PostgresSyncConnection } from "../postgres-sync/connection.js";
import {
  captureSqliteDatabaseAdmissions,
  revokeSqliteDatabaseAdmissions,
} from "../sqlite-database-admission.js";
import { StartupMaintenanceRequiredError } from "../startup-maintenance-required.js";
import { databaseEngineAdapters } from "./adapters.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import type { StoreSchema } from "./contract.js";
import {
  createPostgresEngineTestFixture,
  openPostgresEngineTestStore,
} from "./engine-store.test-support.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;
const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());
const ddl = `CREATE TABLE items (id BIGINT PRIMARY KEY, value BIGINT NOT NULL DEFAULT 0 CHECK (value >= 0));
CREATE INDEX active_items ON items(value) WHERE value > 0;
CREATE FUNCTION bump() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.value := NEW.value + 1; RETURN NEW; END$$;
CREATE TRIGGER bump BEFORE INSERT ON items FOR EACH ROW EXECUTE FUNCTION bump();`;
const schema: StoreSchema = { id: "fixture", version: 1, sqlite: "", postgres: ddl };

function fixture(
  test: (input: {
    open: (schema?: StoreSchema, existingVersion?: boolean) => PostgresSyncConnection;
    db: PostgresSyncConnection;
    invalidate: () => void;
  }) => void,
) {
  withEngineStoreAdmission(() => {
    using store = createPostgresEngineTestFixture({
      directory: dirs.make("pg-schema-"),
      connection: connection!,
      schemaPrefix: "r2",
      schema,
    });
    const { open, invalidate } = store;
    test({ open, db: open(), invalidate });
  });
}

describe.skipIf(!connection)("PostgreSQL schema admission", () => {
  function withSessionWriter(writer: PostgresSyncConnection, check: () => void) {
    revokeSqliteDatabaseAdmissions(writer.anchor);
    const connect = databaseEngineAdapters.postgres.openConnection;
    using _ = vi
      .spyOn(databaseEngineAdapters.postgres, "openConnection")
      .mockImplementation((store) => {
        const db = connect(store);
        db.exec("SET lock_timeout = '250ms'");
        return db;
      });
    writer.runTransaction(check, { postgresSessionKey: "session:writing" });
  }

  it.each(["fresh", "outdated", "unsealed"] as const)(
    "locks the %s store for maintenance but not its next cold open",
    (state) => {
      withEngineStoreAdmission(() => {
        using store = createPostgresEngineTestFixture({
          directory: dirs.make("pg-open-lock-"),
          connection: connection!,
          schemaPrefix: "r2",
          schema,
        });
        let target = schema;
        if (state !== "fresh") {
          const original = store.open();
          if (state === "unsealed") {
            original.exec("UPDATE openclaw_schema_meta SET fingerprint = NULL, ddl_hash = NULL");
          } else {
            const sql = "ALTER TABLE items ADD COLUMN label TEXT";
            const postgres = ddl + sql;
            target = {
              ...schema,
              version: 2,
              postgres,
              postgresMigrations: [
                { version: 2, sql, fromSchema: { postgres: ddl }, schema: { postgres } },
              ],
            };
          }
          revokeSqliteDatabaseAdmissions(original.anchor);
        }
        using queries = vi.spyOn(PostgresSyncConnection.prototype, "query");
        const writer = store.open(target);
        const exclusive = expect.stringContaining(
          `pg_advisory_xact_lock(${writer.advisoryLockKey})`,
        );
        expect(queries).toHaveBeenCalledWith(exclusive);
        expect(queries).toHaveBeenCalledWith(
          expect.stringContaining("SET LOCAL statement_timeout"),
        );
        const seal = writer
          .prepare("SELECT version, fingerprint, ddl_hash FROM openclaw_schema_meta")
          .get();
        expect(seal).toEqual({
          version: target.version,
          fingerprint: expect.any(String),
          ddl_hash: expect.any(String),
        });
        withSessionWriter(writer, () => {
          queries.mockClear();
          const opened = store.open(target);
          expect(queries).not.toHaveBeenCalledWith(exclusive);
          expect(queries).toHaveBeenCalledWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
          expect(
            queries.mock.calls.filter(([sql]) => sql.startsWith("WITH captured")),
          ).toHaveLength(1);
          expect(getPostgresPhysicalFacts(opened)?.schemaHash).toBe(seal?.ddl_hash);
          expect(opened.prepare("SELECT id FROM items").all()).toEqual([]);
        });
      });
    },
  );

  it("commits a plugin admission write on a cold reopen of a sealed store", () => {
    fixture(({ db }) => {
      revokeSqliteDatabaseAdmissions(db.anchor);
      const plugin = openEngineStore({
        anchor: db.anchor,
        schema,
        input: { connection: connection!, schemaPrefix: "r2" },
        openSqlite: () => {},
        prepareAnchor: () => {},
        inspectSqlite: () => ({ hasExistingData: false, hasEngineAnchor: true }),
        admitPostgres(database, fresh) {
          expect(fresh).toBe(false);
          expect(database.isTransaction).toBe(true);
          database.prepare("INSERT INTO items(id, value) VALUES (?, ?)").run(1, 5);
        },
      });
      try {
        expect(db.prepare("SELECT value FROM items WHERE id = 1").get()).toEqual({ value: 6 });
      } finally {
        plugin.close();
      }
    });
  });

  it("verifies an unsealed catalog in a quoted namespace", () => {
    withEngineStoreAdmission(() => {
      using store = createPostgresEngineTestFixture({
        directory: dirs.make("pg-quoted-catalog-"),
        connection: connection!,
        schemaPrefix: "quoted",
        schema: { ...schema, id: "fixture-hyphen" },
      });
      store.open().exec("UPDATE openclaw_schema_meta SET fingerprint = NULL, ddl_hash = NULL");
      store.invalidate();
      expect(store.open().prepare("SELECT id FROM items").all()).toEqual([]);
    });
  });

  it.each([false, true])(
    "admits a sealed additive newer writer without rewriting metadata (readOnly=%s)",
    (readOnly) => {
      fixture(({ db, open, invalidate }) => {
        const additiveSql =
          "ALTER TABLE items ADD COLUMN label TEXT; CREATE TABLE future_items (id BIGINT PRIMARY KEY);";
        const nextDdl = `${ddl}\n${additiveSql}`;
        const compatibleStep = {
          version: 2,
          minReader: 1,
          sql: `${additiveSql}
            ALTER TABLE openclaw_schema_meta ADD COLUMN IF NOT EXISTS min_reader BIGINT;
            UPDATE openclaw_schema_meta SET min_reader = 1;`,
          fromSchema: { postgres: ddl },
          schema: { postgres: nextDdl },
        };
        expect(db.prepare("SELECT * FROM openclaw_schema_meta").get()).not.toHaveProperty(
          "min_reader",
        );
        const next = {
          ...schema,
          version: 2,
          postgres: nextDdl,
          postgresMigrations: [compatibleStep],
        };
        const writer = open(next);
        const read = (target = schema) =>
          openPostgresEngineTestStore({
            anchor: writer.anchor,
            schema: target,
            input: { connection: connection!, schemaPrefix: "r2", readOnly: readOnly || undefined },
          });
        expect(
          writer.prepare("SELECT version, min_reader FROM openclaw_schema_meta").get(),
        ).toEqual({
          version: 2,
          min_reader: 1,
        });
        invalidate();
        const before = writer.prepare("SELECT * FROM openclaw_schema_meta").get();
        const reader = read();
        try {
          expect(getPostgresPhysicalFacts(reader)).toMatchObject({ version: 2, minReader: 1 });
          expect(reader.prepare("SELECT id, value FROM items").all()).toEqual([]);
          if (!readOnly) {
            reader.exec("INSERT INTO items (id, value) VALUES (1, 5)");
            expect(reader.prepare("SELECT id, value FROM items").all()).toEqual([
              { id: 1, value: 6 },
            ]);
          }
          expect(writer.prepare("SELECT * FROM openclaw_schema_meta").get()).toEqual(before);
        } finally {
          reader.close();
        }
        invalidate();
        const strictWriter = open({
          ...next,
          version: 3,
          postgresMigrations: [
            compatibleStep,
            {
              version: 3,
              sql: "SELECT 1",
              fromSchema: compatibleStep.schema,
              schema: compatibleStep.schema,
            },
          ],
        });
        expect(
          strictWriter.prepare("SELECT version, min_reader FROM openclaw_schema_meta").get(),
        ).toEqual({ version: 3, min_reader: null });
        invalidate();
        expect(() =>
          read({ ...schema, postgres: "SELECT forbidden_schema_work_before_reader_floor" }),
        ).toThrow(StartupMaintenanceRequiredError);
      });
    },
  );

  it.each(["absent", "null"] as const)("uses the writer version for a legacy %s floor", (floor) => {
    fixture(({ db, open, invalidate }) => {
      if (floor === "null") {
        db.exec("ALTER TABLE openclaw_schema_meta ADD COLUMN min_reader BIGINT");
      }
      invalidate();
      expect(getPostgresPhysicalFacts(open())).toMatchObject({ version: 1, minReader: 1 });
      db.exec("UPDATE openclaw_schema_meta SET version = 2");
      invalidate();
      expect(() => open()).toThrow(/schema 2 requires minimum reader 2/);
    });
  });

  it.each([-1, 0, 2])("refuses invalid minimum reader %s for writer version 1", (minReader) => {
    fixture(({ db, open, invalidate }) => {
      db.exec("ALTER TABLE openclaw_schema_meta ADD COLUMN min_reader BIGINT");
      db.prepare("UPDATE openclaw_schema_meta SET min_reader = ?").run(minReader);
      invalidate();
      expect(() => open()).toThrow("Cannot read PostgreSQL catalog or metadata");
    });
  });

  it.each(["unsealed", "server major", "constrained extra"] as const)(
    "refuses a newer writer with %s without rewriting metadata",
    (change) => {
      fixture(({ db, open, invalidate }) => {
        db.exec("ALTER TABLE openclaw_schema_meta ADD COLUMN min_reader BIGINT");
        db.exec("UPDATE openclaw_schema_meta SET version = 2, min_reader = 1");
        if (change === "unsealed") {
          db.exec("UPDATE openclaw_schema_meta SET fingerprint = NULL, ddl_hash = NULL");
        } else if (change === "server major") {
          db.exec("UPDATE openclaw_schema_meta SET server_major = 0");
        } else {
          db.exec("ALTER TABLE items ADD COLUMN unsafe TEXT NOT NULL DEFAULT 'unsafe'");
        }
        const before = db.prepare("SELECT * FROM openclaw_schema_meta").get();
        invalidate();
        expect(() => open()).toThrow(/schema seal|schema drift/);
        expect(db.prepare("SELECT * FROM openclaw_schema_meta").get()).toEqual(before);
      });
    },
  );

  it.each([
    ["bare nullable", "TEXT", true],
    ["not null", "TEXT NOT NULL DEFAULT 'unsafe'", false],
    ["default", "TEXT DEFAULT 'unsafe'", false],
    ["unique", "TEXT UNIQUE", false],
    ["check", "TEXT CHECK (extra IS NULL)", false],
    ["foreign key", "BIGINT REFERENCES items(id)", false],
    ["generated", "BIGINT GENERATED ALWAYS AS (value + 1) STORED", false],
    ["domain", "future_domain", false],
  ] as const)("validates unsealed same-version %s extras", (_name, definition, allowed) => {
    fixture(({ db, open, invalidate }) => {
      db.exec("CREATE DOMAIN future_domain AS TEXT CHECK (VALUE IS NULL)");
      db.exec(`ALTER TABLE items ADD COLUMN extra ${definition};
        CREATE TABLE future_items (id BIGINT PRIMARY KEY);
        UPDATE openclaw_schema_meta SET fingerprint = NULL, ddl_hash = NULL`);
      invalidate();
      if (allowed) {
        const reopened = open();
        expect(getPostgresPhysicalFacts(reopened)).toMatchObject({ version: 1, minReader: 1 });
        reopened.exec("INSERT INTO items (id, value) VALUES (1, 5)");
        expect(reopened.prepare("SELECT id, value FROM items").all()).toEqual([
          { id: 1, value: 6 },
        ]);
      } else {
        expect(() => open()).toThrow("schema drift detected against generated DDL");
      }
    });
  });

  it("keeps literal SQL commits and isolates arbitrary SDK snapshot callbacks", () => {
    fixture(({ db }) => {
      const timeout = () => db.prepare("SHOW statement_timeout").get()!.statement_timeout;
      db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      db.exec("SET statement_timeout = '37s'");
      db.exec("COMMIT");
      expect(timeout()).toBe("37s");
      db.exec(`CREATE FUNCTION change_read_setting() RETURNS text LANGUAGE sql AS $$
        SELECT set_config('statement_timeout', '11s', false)
      $$`);
      for (const snapshot of [runEngineStoreReadSnapshot, runWorkerReadSnapshot]) {
        snapshot(db, () => {
          db.prepare("SELECT change_read_setting()").get();
          expect(timeout()).toBe("11s");
        });
        expect(timeout()).toBe("37s");
      }
    });
  });

  it("restores runtime statement limits after maintenance commits and nested rollbacks", () => {
    fixture(({ db, open, invalidate }) => {
      db.exec("SET statement_timeout = '37s'");
      const timeout = () => db.prepare("SHOW statement_timeout").get()!.statement_timeout;
      const runtime = timeout();
      db.runTransaction(
        () => {
          db.exec("SET LOCAL statement_timeout = '3s'; SET statement_timeout = '11s'; SELECT 1");
          expect(timeout()).toBe("11s");
        },
        undefined,
        true,
      );
      expect(timeout()).toBe(runtime);
      db.runTransaction(
        () => {
          expect(timeout()).not.toBe(runtime);
          db.exec("INSERT INTO items(id) VALUES (1)");
        },
        { maintenance: true },
      );
      expect(timeout()).toBe(runtime);
      db.runTransaction(() => {
        for (const fail of [false, true]) {
          const nested = () =>
            db.runTransaction(
              () => {
                expect(timeout()).not.toBe(runtime);
                db.exec(`INSERT INTO items(id) VALUES (${fail ? 3 : 2})`);
                if (fail) {
                  throw new Error("maintenance failed");
                }
              },
              { maintenance: true },
            );
          if (fail) {
            expect(nested).toThrow("maintenance failed");
          } else {
            nested();
          }
          expect(timeout()).toBe(runtime);
        }
      });
      expect(db.prepare("SELECT id FROM items ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]);
      expect(timeout()).toBe(runtime);
      const nextDdl = `${ddl}\nALTER TABLE items ADD COLUMN migrated BOOLEAN NOT NULL DEFAULT true;`;
      invalidate();
      const migrated = open({
        ...schema,
        version: 2,
        postgres: nextDdl,
        postgresMigrations: [
          {
            version: 2,
            fromSchema: { postgres: ddl },
            schema: { postgres: nextDdl },
            sql: `DO $$ BEGIN
            IF current_setting('statement_timeout')::interval <= interval '90 seconds' THEN
              RAISE EXCEPTION 'migration still has a runtime statement limit';
            END IF;
          END $$; ALTER TABLE items ADD COLUMN migrated BOOLEAN NOT NULL DEFAULT true;`,
          },
        ],
      });
      expect(migrated.prepare("SELECT id, migrated FROM items ORDER BY id").all()).toEqual([
        { id: 1, migrated: 1 },
        { id: 2, migrated: 1 },
      ]);
      expect(migrated.prepare("SHOW statement_timeout").get()!.statement_timeout).toBe("90s");
    });
  });

  it("keeps migration callbacks out of worker admission snapshots", () => {
    fixture(({ open, invalidate }) => {
      invalidate();
      open({
        ...schema,
        postgresMigrations: [
          {
            version: 2,
            fromSchema: { postgres: ddl },
            schema: { postgres: ddl },
            sql: "",
            backup: {
              id: "fixture",
              version: 1,
              minimumPostgresVersion: 16,
              tables: [],
              sqlite: "",
              preData: "",
              postData: "",
              expectedCatalog: [],
              postgresPostData: () => "",
            },
          },
        ],
      });
      expect(() => structuredClone(captureSqliteDatabaseAdmissions())).not.toThrow();
    });
  });

  it("reads an existing anchor while another handle holds write admission", () => {
    fixture(({ db }) => {
      db.exec("INSERT INTO items (id) VALUES (1)");
      const location = db.anchor.location();
      if (!location) {
        throw new Error("Expected a file-backed PostgreSQL anchor");
      }
      using reader = openNodeSqliteDatabase(location);
      revokeSqliteDatabaseAdmissions(db.anchor);
      db.anchor.exec("BEGIN IMMEDIATE");
      try {
        const opened = openPostgresEngineTestStore({
          anchor: reader,
          schema,
          input: { connection: connection!, schemaPrefix: "r2" },
          existingOnly: true,
        });
        try {
          expect(opened.prepare("SELECT value FROM items").all()).toEqual([{ value: 1 }]);
        } finally {
          opened.close();
        }
      } finally {
        db.anchor.exec("ROLLBACK");
      }
    });
  });

  it.each([
    ["default value", "ALTER TABLE items ALTER COLUMN value SET DEFAULT 2"],
    [
      "CHECK expression",
      "ALTER TABLE items DROP CONSTRAINT items_value_check; ALTER TABLE items ADD CONSTRAINT items_value_check CHECK (value >= 1)",
    ],
    [
      "partial-index predicate",
      "DROP INDEX active_items; CREATE INDEX active_items ON items(value) WHERE value > 1",
    ],
    [
      "trigger body",
      "CREATE OR REPLACE FUNCTION bump() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.value := NEW.value + 2; RETURN NEW; END$$",
    ],
  ])("refuses changed %s", (_name, sql) => {
    fixture(({ db, open }) => {
      db.exec(sql);
      withSessionWriter(db, () => {
        expect(() => open()).toThrow("schema drift");
      });
    });
  });

  it("admits unchanged stores with one catalog read and rechecks a changed server major", () => {
    fixture(({ db, open, invalidate }) => {
      invalidate();
      const queries: { sql: string; durationMs: number }[] = [];
      const listener = (message: unknown) => {
        const event = message as { engine: string; sql: string; durationMs: number };
        if (event.engine === "postgres") {
          queries.push(event);
        }
      };
      const observations = channel("openclaw.database.statement");
      observations.subscribe(listener);
      try {
        open();
        const catalog = queries.filter((event) => event.sql.startsWith("WITH captured"));
        expect(catalog).toHaveLength(1);
        expect(queries.some((event) => event.sql.startsWith("CREATE SCHEMA"))).toBe(false);
        const catalogMs = catalog[0]!.durationMs;
        db.exec("UPDATE openclaw_schema_meta SET server_major = 0");
        invalidate();
        queries.length = 0;
        const started = performance.now();
        open();
        const scratchMs = performance.now() - started;
        expect(queries.filter((event) => event.sql.startsWith("CREATE SCHEMA"))).toHaveLength(1);
        expect(
          db.prepare("SELECT server_major FROM openclaw_schema_meta").get()?.server_major,
        ).toBe(getPostgresPhysicalFacts(db)?.capabilities.serverMajor);
        expect(queries.filter((event) => event.sql.startsWith("DROP SCHEMA"))).toHaveLength(1);
        console.info(JSON.stringify({ catalogMs, scratchMs }));
      } finally {
        observations.unsubscribe(listener);
      }
    });
  });

  it("verifies unsealed port metadata and drops scratch on refusal", () => {
    fixture(({ db, open, invalidate }) => {
      db.exec(
        "ALTER TABLE openclaw_schema_meta DROP COLUMN fingerprint, DROP COLUMN ddl_hash, DROP COLUMN server_major",
      );
      invalidate();
      open();
      expect(db.prepare("SELECT length(fingerprint) AS n FROM openclaw_schema_meta").get()?.n).toBe(
        64,
      );
      db.exec(
        "ALTER TABLE items ALTER COLUMN value SET DEFAULT 2; UPDATE openclaw_schema_meta SET server_major = 0",
      );
      invalidate();
      const exec = Reflect.get(
        PostgresSyncConnection.prototype,
        "exec",
      ) as PostgresSyncConnection["exec"];
      const scratches: string[] = [];
      vi.spyOn(PostgresSyncConnection.prototype, "exec").mockImplementation(function (
        this: PostgresSyncConnection,
        sql,
      ) {
        const match = /^CREATE SCHEMA "(openclaw_check_[^"]+)"$/.exec(sql);
        if (match) {
          scratches.push(match[1]!);
        }
        exec.call(this, sql);
      });
      expect(() => open()).toThrow("schema drift detected against generated DDL");
      expect(scratches).toHaveLength(1);
      for (const namespace of scratches) {
        expect(
          db.prepare("SELECT nspname FROM pg_namespace WHERE nspname = ?").get(namespace),
        ).toBeUndefined();
      }
    });
  });

  it("re-admits equivalent DDL text after exact catalog comparison", () => {
    fixture(({ db, open, invalidate }) => {
      db.runTransaction(() => db.exec("INSERT INTO items VALUES (1, 5)"));
      const previous = db.prepare("SELECT ddl_hash FROM openclaw_schema_meta").get()?.ddl_hash;
      invalidate();
      const reopened = open({ ...schema, postgres: `-- Equivalent fragment grouping\n${ddl}` });
      expect(reopened.prepare("SELECT value FROM items WHERE id = 1").get()?.value).toBe(6);
      expect(
        reopened.prepare("SELECT ddl_hash FROM openclaw_schema_meta").get()?.ddl_hash,
      ).not.toBe(previous);
    });
  });

  it("inspects reconstructed predecessor DDL without changing its seal before migration", () => {
    fixture(({ db, open, invalidate }) => {
      db.runTransaction(() => db.exec("INSERT INTO items VALUES (1, 5)"));
      const original = db.prepare("SELECT * FROM openclaw_schema_meta").get();
      const nextDdl = `${ddl}\nALTER TABLE items ADD COLUMN label TEXT;`;
      const target: StoreSchema = {
        ...schema,
        version: 2,
        postgres: nextDdl,
        postgresMigrations: [
          {
            version: 2,
            fromSchema: { postgres: `-- Reconstructed predecessor\n${ddl}` },
            schema: { postgres: nextDdl },
            sql: "ALTER TABLE items ADD COLUMN label TEXT; UPDATE items SET label = 'migrated'",
          },
        ],
      };
      invalidate();
      expect(() =>
        open(
          {
            ...target,
            postgresMigrations: [
              {
                ...target.postgresMigrations![0]!,
                fromSchema: { postgres: ddl.replace("DEFAULT 0", "DEFAULT 9") },
              },
            ],
          },
          true,
        ),
      ).toThrow("schema drift detected against generated DDL");
      const inspected = open(target, true);
      expect(inspected.prepare("SELECT * FROM openclaw_schema_meta").get()).toEqual(original);
      expect(getPostgresPhysicalFacts(inspected)?.version).toBe(1);
      invalidate();
      const migrated = open(target);
      expect(migrated.prepare("SELECT * FROM items").all()).toEqual([
        { id: 1, value: 6, label: "migrated" },
      ]);
      expect(getPostgresPhysicalFacts(migrated)?.version).toBe(2);
      expect(
        migrated.prepare("SELECT ddl_hash FROM openclaw_schema_meta").get()?.ddl_hash,
      ).not.toBe(original?.ddl_hash);
    });
  });

  it("rejects a generated DDL change at the same version", () => {
    fixture(({ open, invalidate }) => {
      invalidate();
      expect(() => open({ ...schema, postgres: ddl.replace("DEFAULT 0", "DEFAULT 9") })).toThrow(
        "schema drift detected against generated DDL",
      );
    });
  });

  it("migrates two versions atomically and rolls back both steps on failure", () => {
    fixture(({ db, open }) => {
      db.runTransaction(() => db.exec("INSERT INTO items VALUES (1, 5)"));
      const v2 = `${ddl}\nALTER TABLE items ADD COLUMN label TEXT;`;
      const v3 = `${v2}\nALTER TABLE items ADD COLUMN revision BIGINT NOT NULL DEFAULT 1;`;
      const target: StoreSchema = {
        ...schema,
        version: 3,
        postgres: v3,
        postgresMigrations: [
          {
            version: 2,
            fromSchema: { postgres: ddl },
            sql: "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory') THEN RAISE EXCEPTION 'no writer lock'; END IF; END $$; ALTER TABLE items ADD COLUMN label TEXT; UPDATE items SET label = 'migrated'",
            schema: { postgres: v2 },
          },
          {
            version: 3,
            fromSchema: { postgres: v2 },
            sql: "ALTER TABLE items ADD COLUMN revision BIGINT NOT NULL DEFAULT 1; SELECT missing_column FROM items",
            schema: { postgres: v3 },
          },
        ],
      };
      const before = db.prepare("SELECT * FROM openclaw_schema_meta").get();
      expect(before).toMatchObject({ version: 1 });
      expect(() => open(target)).toThrow("missing_column");
      expect(db.prepare("SELECT * FROM openclaw_schema_meta").get()).toEqual(before);
      expect(db.prepare("SELECT * FROM items").all()).toEqual([{ id: 1, value: 6 }]);
      expect(getPostgresPhysicalFacts(db)?.version).toBe(1);
      target.postgresMigrations = target.postgresMigrations!.map((step) => ({
        version: step.version,
        fromSchema: step.fromSchema,
        schema: step.schema,
        sql: step.sql.split("; SELECT")[0]!,
      }));
      const secondStep = target.postgresMigrations![1]!;
      secondStep.sql = secondStep.sql.replace("DEFAULT 1", "DEFAULT 2");
      expect(() => open(target)).toThrow("generated DDL");
      expect(db.prepare("SELECT * FROM openclaw_schema_meta").get()).toEqual(before);
      expect(db.prepare("SELECT * FROM items").all()).toEqual([{ id: 1, value: 6 }]);
      secondStep.sql = secondStep.sql.replace("DEFAULT 2", "DEFAULT 1");
      db.exec("UPDATE openclaw_schema_meta SET server_major = 0");
      const storeId = getPostgresPhysicalFacts(db)?.storeId;
      const exec = Reflect.get(
        PostgresSyncConnection.prototype,
        "exec",
      ) as PostgresSyncConnection["exec"];
      let commitObserved = false;
      vi.spyOn(PostgresSyncConnection.prototype, "exec").mockImplementation(function (
        this: PostgresSyncConnection,
        sql,
      ) {
        if (sql === "COMMIT") {
          commitObserved = true;
          const published = captureSqliteDatabaseAdmissions().flatMap((record) => [
            record.facts.get("database.engine.schema")?.value,
          ]);
          for (const version of [2, 3]) {
            expect(published).not.toContainEqual(expect.objectContaining({ storeId, version }));
          }
        }
        exec.call(this, sql);
      });
      const migrated = open(target);
      expect(commitObserved).toBe(true);
      expect(migrated.prepare("SELECT * FROM items").all()).toEqual([
        { id: 1, value: 6, label: "migrated", revision: 1 },
      ]);
      expect(getPostgresPhysicalFacts(migrated)?.version).toBe(3);
      expect(migrated.prepare("SELECT version FROM openclaw_schema_meta").get()).toEqual({
        version: 3,
      });
      expect(() => open(schema)).toThrow(/minimum reader 3.*reverse-port/);
    });
  });

  it.each([
    [150000, "UTF8", "UTF8"],
    [170000, "SQL_ASCII", "UTF8"],
    [170000, "UTF8", "LATIN1"],
  ])(
    "refuses unsupported capabilities at admission (%s, %s, %s)",
    (version, serverEncoding, clientEncoding) => {
      const prepare = Reflect.get(
        PostgresSyncConnection.prototype,
        "prepare",
      ) as PostgresSyncConnection["prepare"];
      vi.spyOn(PostgresSyncConnection.prototype, "prepare").mockImplementation(function (
        this: PostgresSyncConnection,
        sql,
      ) {
        const statement = prepare.call(this, sql);
        if (sql.startsWith("SELECT current_setting")) {
          vi.spyOn(statement, "get").mockReturnValue({
            version,
            server_encoding: serverEncoding,
            client_encoding: clientEncoding,
          });
        }
        return statement;
      });
      expect(() => fixture(() => {})).toThrow(/version 16 or newer and UTF8/);
    },
  );
});
