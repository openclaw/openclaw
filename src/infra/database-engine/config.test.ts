import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.js";
import { resolveDatabaseEngineInput, resolveDatabaseEngineSelection } from "./config.js";
import { createSqliteFamilyEngines } from "./selection-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const connection = "postgresql://localhost/synthetic";
const unavailable = { connection: { source: "file", provider: "missing", id: "/dsn" } } as const;
const input = (database: OpenClawConfig["database"]) => resolveDatabaseEngineInput({ database });
const select = (database: OpenClawConfig["database"], env?: NodeJS.ProcessEnv) =>
  resolveDatabaseEngineSelection({ database }, env);

const sqliteEngines = createSqliteFamilyEngines();

describe("host database engine selection", () => {
  it.each([undefined, "sqlite", "postgres"] as const)(
    "keeps the public default independent of family overrides: %s",
    async (engine) => {
      const isPostgres = engine === "postgres";
      const sqlite = { engine: "sqlite" } as const;
      const families: NonNullable<OpenClawConfig["database"]>["families"] = isPostgres
        ? {
            state: sqlite,
            agent: sqlite,
            workboard: sqlite,
            logbook: sqlite,
            "team-reports": sqlite,
          }
        : { state: { engine: "postgres" } };
      await expect(
        input({ engine, families, postgres: isPostgres ? { connection } : unavailable }),
      ).resolves.toEqual(isPostgres ? { connection, schemaPrefix: "openclaw" } : undefined);
    },
  );

  it("captures a frozen connection from the supplied host environment for an override", async () => {
    const selection = await select(
      {
        engine: "sqlite",
        families: { state: { engine: "postgres" }, agent: { engine: "sqlite" } },
        postgres: { connection: { source: "env", provider: "default", id: "TEST_DATABASE_DSN" } },
      },
      { TEST_DATABASE_DSN: connection },
    );
    expect(selection).toEqual({
      effectiveEngines: { ...sqliteEngines, state: "postgres" },
      postgres: { connection, schemaPrefix: "openclaw", connectionEnvKey: "TEST_DATABASE_DSN" },
    });
    expect(Object.isFrozen(selection)).toBe(true);
    expect(Object.isFrozen(selection.effectiveEngines)).toBe(true);
    expect(Object.isFrozen(selection.postgres)).toBe(true);
  });

  it("resolves a separate reader without making its credential a writer prerequisite", async () => {
    const readConnection = { source: "env", provider: "default", id: "TEST_READER_DSN" } as const;
    const database = { engine: "postgres", postgres: { connection, readConnection } } as const;
    const replica = "postgresql://localhost/replica";
    const expected = { connection, schemaPrefix: "openclaw" };
    expect((await select(database, {})).postgres).toEqual({
      ...expected,
      reader: {
        connection: "",
        connectionEnvKey: "TEST_READER_DSN",
        maxLagMs: 5000,
        timeoutMs: 1500,
      },
    });
    const resolved = await select(
      { ...database, postgres: { ...database.postgres, readMaxLagMs: 200, readTimeoutMs: 50 } },
      { TEST_READER_DSN: replica },
    );
    expect(resolved.postgres).toEqual({
      ...expected,
      reader: {
        connection: replica,
        connectionEnvKey: "TEST_READER_DSN",
        maxLagMs: 200,
        timeoutMs: 50,
      },
    });
    expect(Object.isFrozen(resolved.postgres?.reader)).toBe(true);
  });

  it("refuses a store-backed bootstrap reader", async () => {
    await expect(
      input({
        engine: "postgres",
        postgres: {
          connection,
          readConnection: { source: "store", provider: "default", id: "replica" },
        },
      }),
    ).rejects.toThrow(/store-backed SecretRef/);
  });

  it.each([undefined, { engine: "sqlite", postgres: unavailable }] as const)(
    "defaults to SQLite without resolving unused credentials %#",
    async (database) => {
      await expect(select(database)).resolves.toEqual({ effectiveEngines: sqliteEngines });
    },
  );

  it("applies the PostgreSQL default only to capable families and honors SQLite overrides", async () => {
    await expect(
      select({
        engine: "postgres",
        families: { workboard: { engine: "sqlite" }, agent: { engine: "sqlite" } },
        postgres: { connection },
      }),
    ).resolves.toEqual({
      effectiveEngines: {
        ...sqliteEngines,
        state: "postgres",
        logbook: "postgres",
        "team-reports": "postgres",
      },
      postgres: { connection, schemaPrefix: "openclaw" },
    });
  });

  it("resolves a file SecretRef on the host with the configured prefix", async () => {
    const file = path.join(tempDirs.make("workboard-database-secret-"), "connection.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ dsn: connection, reader: "postgresql://localhost/replica" }),
      { mode: 0o600 },
    );
    await expect(
      resolveDatabaseEngineInput({
        database: {
          engine: "postgres",
          postgres: {
            connection: { source: "file", provider: "database", id: "/dsn" },
            readConnection: { source: "file", provider: "database", id: "/reader" },
            schemaPrefix: "fixture",
          },
        },
        secrets: { providers: { database: { source: "file", path: file } } },
      }),
    ).resolves.toEqual({
      connection,
      schemaPrefix: "fixture",
      reader: { connection: "postgresql://localhost/replica", maxLagMs: 5000, timeoutMs: 1500 },
    });
  });

  it.each([undefined, "portable", "server"] as const)(
    "keeps rollback captures portable unless server captures are chosen: %s",
    async (recoveryCaptures) => {
      const selection = await select({
        engine: "postgres",
        postgres: { connection, ...(recoveryCaptures ? { recoveryCaptures } : {}) },
      });
      expect(selection.postgres?.serverRecoveryCaptures).toBe(
        recoveryCaptures === "server" ? true : undefined,
      );
    },
  );

  it("keeps Doctor retention out of the shared engine input", async () => {
    const database = {
      engine: "postgres" as const,
      postgres: {
        connection,
        recoveryCaptures: "server" as const,
        recoveryCaptureRetention: { maxEntries: 3 },
      },
    };
    await expect(input(database)).resolves.toEqual({
      connection,
      schemaPrefix: "openclaw",
      serverRecoveryCaptures: true,
    });
  });

  it.each([undefined, "state-directory", "installation"] as const)(
    "keeps server captures independent of ownership: %s",
    async (ownership) => {
      const database = {
        engine: "postgres" as const,
        postgres: {
          connection,
          recoveryCaptures: "server" as const,
          ...(ownership ? { ownership } : {}),
        },
      };
      const expected = {
        connection,
        schemaPrefix: "openclaw",
        serverRecoveryCaptures: true,
        ...(ownership === "installation" ? { ownership } : {}),
      };
      expect((await select(database)).postgres).toEqual(expected);
      await expect(input(database)).resolves.toEqual(expected);
    },
  );

  it.each([
    undefined,
    unavailable,
    { connection: { source: "store", provider: "default", id: "database-dsn" } },
  ] as const)(
    "refuses missing, unresolved or store-backed family credentials %#",
    async (postgres) => {
      const error =
        postgres?.connection.source === "store"
          ? /store-backed SecretRef/
          : postgres === undefined
            ? /missing.*database\.postgres\.connection/i
            : /database.postgres.connection.*(?:Configure|configured)/;
      await expect(
        select({ engine: "sqlite", families: { workboard: { engine: "postgres" } }, postgres }),
      ).rejects.toThrow(error);
    },
  );
});
