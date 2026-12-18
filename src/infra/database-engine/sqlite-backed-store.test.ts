import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openSqliteBackedEngineStore } from "./sqlite-backed-store.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const fixtureSchema = {
  id: "fixture",
  version: 1,
  sqlite: "CREATE TABLE IF NOT EXISTS fixture_rows (id TEXT PRIMARY KEY) STRICT",
};

describe("openSqliteBackedEngineStore", () => {
  it("hardens directory, database, and WAL/SHM sidecar permissions when hardenFiles is enabled", () => {
    const dir = tempDirs.make("sqlite-backed-store-harden-");
    const dbDir = path.join(dir, "nested");
    const dbPath = path.join(dbDir, "store.sqlite");
    const handle = openSqliteBackedEngineStore({
      dbPath,
      schema: fixtureSchema,
      storeLabel: "Fixture",
      databaseLabel: "fixture database",
      checkpointIntervalMs: 0,
      hardenFiles: true,
      openSqlite: (anchor) => {
        anchor.exec(fixtureSchema.sqlite);
        anchor.prepare("INSERT INTO fixture_rows (id) VALUES (?)").run("row-1");
      },
    });
    try {
      if (process.platform !== "win32") {
        expect(fs.statSync(dbDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
        for (const suffix of ["-wal", "-shm"]) {
          const sidecar = `${dbPath}${suffix}`;
          if (fs.existsSync(sidecar)) {
            expect(fs.statSync(sidecar).mode & 0o777).toBe(0o600);
          }
        }
      }
      expect(handle.db.prepare("SELECT id FROM fixture_rows").all()).toEqual([{ id: "row-1" }]);
    } finally {
      handle.close();
      // Verify close is idempotent.
      handle.close();
    }
  });

  it("closes the SQLite anchor on openSqlite failure when retainClose is not provided", () => {
    const dir = tempDirs.make("sqlite-backed-store-rollback-");
    const dbPath = path.join(dir, "store.sqlite");
    let capturedAnchor: { prepare: (sql: string) => unknown } | undefined;

    expect(() =>
      openSqliteBackedEngineStore({
        dbPath,
        schema: fixtureSchema,
        storeLabel: "Fixture",
        checkpointIntervalMs: 0,
        openSqlite: (anchor) => {
          capturedAnchor = anchor;
          throw new Error("schema boom");
        },
      }),
    ).toThrow("schema boom");

    expect(capturedAnchor).toBeDefined();
    expect(() => capturedAnchor?.prepare("SELECT 1")).toThrow(/database is not open/i);
  });

  it("delegates rollback cleanup to retainClose when provided", () => {
    const dir = tempDirs.make("sqlite-backed-store-retain-");
    const dbPath = path.join(dir, "store.sqlite");
    let retainedClose: (() => void) | undefined;
    let capturedAnchor: { prepare: (sql: string) => unknown } | undefined;

    expect(() =>
      openSqliteBackedEngineStore({
        dbPath,
        schema: fixtureSchema,
        storeLabel: "Fixture",
        checkpointIntervalMs: 0,
        hardenFiles: true,
        retainClose: (close) => {
          retainedClose = close;
        },
        openSqlite: (anchor) => {
          capturedAnchor = anchor;
          throw new Error("retained failure");
        },
      }),
    ).toThrow("retained failure");

    expect(retainedClose).toBeTypeOf("function");
    expect(() => capturedAnchor?.prepare("SELECT 1")).not.toThrow();
    retainedClose?.();
    expect(() => capturedAnchor?.prepare("SELECT 1")).toThrow(/database is not open/i);
  });

  it("supports async maintenance teardown when asyncStop is true", async () => {
    const dir = tempDirs.make("sqlite-backed-store-async-");
    const dbPath = path.join(dir, "store.sqlite");
    const handle = openSqliteBackedEngineStore({
      dbPath,
      schema: fixtureSchema,
      storeLabel: "Fixture",
      databaseLabel: "fixture",
      enableKyselyStatementCache: true,
      asyncStop: true,
      openSqlite: (anchor) => {
        anchor.exec(fixtureSchema.sqlite);
      },
    });
    expect(handle.db.prepare("SELECT 1 AS ok").get()).toEqual({ ok: 1 });
    await handle.close();
    expect(() => handle.db.prepare("SELECT 1")).toThrow(/database is not open/i);
  });
});
