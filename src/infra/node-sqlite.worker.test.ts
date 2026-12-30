import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveForwardedNodeCompilerArgs } from "../bootstrap/node-compiler-args.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { retireSqliteDatabaseAdmissionForPath } from "./sqlite-database-admission.js";
import { assertSqliteIntegrity } from "./sqlite-integrity.js";
import { admitSqliteSchema } from "./sqlite-schema-facts.js";
import { readDatabaseIdentityBirthtime } from "./sqlite-worker-identity.js";
import { storageProcessTestEntrypoints } from "./storage-process-runtime.test-support.js";

it("admits the loaded SQLite library once before sibling workers open databases", async ({
  signal,
}) => {
  const flags = resolveForwardedNodeCompilerArgs();
  const sqliteUrl = resolveRuntimeWorkerUrl(storageProcessTestEntrypoints.nodeSqlite);
  const runtimeUrl = resolveRuntimeWorkerUrl(storageProcessTestEntrypoints.sqliteRuntimeInitialize);
  const workerSource = `
    const { parentPort } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    let probes = 0;
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql.includes("sqlite_version()")) probes++;
      return prepare.call(this, sql);
    };
    import(${JSON.stringify(sqliteUrl.href)}).then(({ openNodeSqliteDatabase }) => {
      const db = openNodeSqliteDatabase(":memory:");
      const row = db.prepare("SELECT 42 AS value").get();
      db.close();
      parentPort.postMessage({ probes, value: row.value });
    });
  `;
  const result = await runNodeScript(
    (workerArgv) => [
      ...workerArgv(runtimeUrl).slice(0, -1),
      "--input-type=module",
      "-e",
      `
        import { once } from "node:events";
        import { DatabaseSync } from "node:sqlite";
        import { Worker } from "node:worker_threads";
        let probes = 0;
        const prepare = DatabaseSync.prototype.prepare;
        DatabaseSync.prototype.prepare = function (sql) {
          if (sql.includes("sqlite_version()")) probes++;
          return prepare.call(this, sql);
        };
        const { initializeSqliteRuntime } = await import(${JSON.stringify(runtimeUrl.href)});
        await initializeSqliteRuntime();
        const workers = [0, 1].map(() => new Worker(${JSON.stringify(workerSource)}, {
          eval: true, execArgv: ${JSON.stringify(workerArgv(sqliteUrl).slice(flags.length, -1))},
        }));
        const rows = await Promise.all(workers.map(async (worker) => {
          const exited = once(worker, "exit");
          const [row] = await once(worker, "message");
          await exited;
          return row;
        }));
        console.log(JSON.stringify({ probes, rows, flags: process.execArgv.slice(0, ${flags.length}) }));
      `,
    ],
    { ...process.env, NODE_OPTIONS: "" },
    undefined,
    { signal },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    flags,
    probes: 1,
    rows: [
      { probes: 0, value: 42 },
      { probes: 0, value: 42 },
    ],
  });
});

const descriptorDirectories = useAutoCleanupTempDirTracker(afterEach);
it("prepares a cold owned descriptor after runtime initialization and only then admits prepared locations", async ({
  signal,
}) => {
  const location = path.join(
    descriptorDirectories.make("sqlite-owned-descriptor-"),
    "owner.sqlite",
  );
  const database = openNodeSqliteDatabase(location);
  try {
    database.exec("CREATE TABLE proof(value INTEGER); INSERT INTO proof VALUES(42)");
    admitSqliteSchema(database);
    assertSqliteIntegrity(database, "cold descriptor fixture");
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    database.close();
    retireSqliteDatabaseAdmissionForPath(location);
  }
  const file = fs.statSync(location, { bigint: true });
  const expectedIdentity = {
    key: `file:${file.dev}:${file.ino}`,
    birthtime: readDatabaseIdentityBirthtime(file),
  };
  const admissionUrl = resolveRuntimeWorkerUrl(
    storageProcessTestEntrypoints.sqliteDatabaseAdmission,
  );
  const runtimeUrl = resolveRuntimeWorkerUrl(storageProcessTestEntrypoints.sqliteRuntimeInitialize);
  const result = await runNodeScript(
    (workerArgv) => [
      ...workerArgv(admissionUrl).slice(0, -1),
      "--input-type=module",
      "-e",
      `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { DatabaseSync } from "node:sqlite";
        const admission = await import(${JSON.stringify(admissionUrl.href)});
        const { initializeSqliteRuntime } = await import(${JSON.stringify(runtimeUrl.href)});
        await initializeSqliteRuntime();
        const location = ${JSON.stringify(location)};
        const expectedIdentity = ${JSON.stringify(expectedIdentity)};
        const filesystem = {};
        let observing = false;
        let nativeProbes = 0;
        const prepare = DatabaseSync.prototype.prepare;
        DatabaseSync.prototype.prepare = function (sql) {
          if (observing && sql.includes("sqlite_version()")) nativeProbes++;
          return prepare.call(this, sql);
        };
        const originals = Object.getOwnPropertyDescriptors(fs);
        for (const [name, original] of Object.entries(fs)) {
          if (!name.endsWith("Sync") || typeof original !== "function") continue;
          const measured = (...args) => {
            if (observing) filesystem[name] = (filesystem[name] ?? 0) + 1;
            return Reflect.apply(original, fs, args);
          };
          Object.defineProperties(measured, Object.getOwnPropertyDescriptors(original));
          Object.defineProperty(fs, name, { ...originals[name], value: measured });
        }
        const native = fs.realpathSync.native;
        Object.defineProperty(fs.realpathSync, "native", {
          ...Object.getOwnPropertyDescriptor(fs.realpathSync, "native"),
          value: (...args) => {
            if (observing) filesystem["realpathSync.native"] = (filesystem["realpathSync.native"] ?? 0) + 1;
            return Reflect.apply(native, fs.realpathSync, args);
          },
        });
        syncBuiltinESMExports();
        const before = admission.retainPreparedSqliteDatabaseAdmissionLocation(location, expectedIdentity);
        observing = true;
        try {
          await admission.prepareOwnedSqliteDatabaseAdmission({ location, expectedIdentity, assertCurrent() {} });
        } finally {
          observing = false;
          Object.defineProperties(fs, originals);
          syncBuiltinESMExports();
        }
        const after = admission.retainPreparedSqliteDatabaseAdmissionLocation(location, expectedIdentity);
        const record = admission.captureSqliteDatabaseAdmissions(undefined, { location })[0];
        const verified = record?.facts.has("sqlite.full-verification") ?? false;
        admission.retireSqliteDatabaseAdmissionForPath(location);
        console.log(JSON.stringify({ filesystem, nativeProbes, before, after, verified }));
      `,
    ],
    { ...process.env, NODE_OPTIONS: "" },
    undefined,
    { signal, executable: process.execPath },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    filesystem: {},
    nativeProbes: 0,
    before: false,
    after: true,
    verified: false,
  });
});
