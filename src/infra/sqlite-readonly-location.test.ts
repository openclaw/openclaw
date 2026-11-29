import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { defaultPayload } from "./gateway-state-owner-record.js";
import { acquireGatewayStateOwner, resolveGatewayStateOwnerPath } from "./gateway-state-owner.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { startSqliteCheckpointWriter } from "./sqlite-checkpoint-writer.test-support.js";
import { startSqliteConcurrentWriter } from "./sqlite-concurrent-writer.test-support.js";
import * as copies from "./sqlite-file-copy.js";
import { readMainDatabasePosixLocks } from "./sqlite-posix-locks.test-support.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "./sqlite-private-directory.js";
import {
  prepareSqliteReadOnlyCopyInProcess,
  prepareSqliteReadOnlyLocationInProcess,
  prepareSqliteReadOnlyLocationSyncInProcess,
  SqliteSourceChangedError,
} from "./sqlite-readonly-location.js";
import type { PreparedSqliteReadOnlyLocation } from "./sqlite-readonly-location.types.js";
import { withSqliteReadOnlyWorkerScope } from "./sqlite-readonly-worker.js";
import * as policy from "./sqlite-snapshot-policy.js";
import {
  prepareSqliteReadOnlyLocationAwaited as prepareSnapshot,
  prepareSqliteReadOnlyLocation,
  prepareSqliteReadOnlyLocationSync,
} from "./sqlite-snapshot-source.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";
import { sqliteWorkerPreloadEnv } from "./sqlite-worker-preload.test-support.js";

const sqlite = requireNodeSqlite();
const writers: Array<ReturnType<typeof startSqliteConcurrentWriter>> = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await Promise.all(writers.splice(0).map((writer) => writer.stop()));
    } finally {
      cleanup();
    }
  });
});

function createTempDatabasePath(sql?: string): string {
  const pathname = path.join(tempDirs.make("openclaw-sqlite-readonly-"), "state.sqlite");
  if (sql) {
    withDatabase(pathname, (database) => database.exec(sql));
  }
  return pathname;
}

function withDatabase<T>(pathname: string, inspect: (db: DatabaseSync) => T, readOnly = false): T {
  using database = new sqlite.DatabaseSync(pathname, { readOnly });
  return inspect(database);
}

function inspectSnapshot(
  prepared: Awaited<ReturnType<typeof prepareSqliteReadOnlyLocationInProcess>>,
  inspect: (db: DatabaseSync) => void,
) {
  try {
    withDatabase(prepared.location, inspect, true);
  } finally {
    expect(prepared.cleanup()).toBe(true);
  }
}

function readFamily(pathname: string): Map<string, Buffer> {
  const family = new Map<string, Buffer>();
  for (const suffix of ["", "-journal", "-shm", "-wal"]) {
    const memberPath = `${pathname}${suffix}`;
    if (fs.existsSync(memberPath)) {
      family.set(suffix, fs.readFileSync(memberPath));
    }
  }
  return family;
}

function readLogicalFamily(pathname: string): Map<string, Buffer> {
  const family = readFamily(pathname);
  family.delete("-shm");
  return family;
}

it.each(["cache", "update-tmpdir"])(
  "keeps %s inspections byte-neutral across writer commits",
  async (placement) => {
    const cacheRoot = path.join(tempDirs.make("openclaw-sqlite-snapshot-cache-"), "missing");
    const homeCache = path.join(path.dirname(cacheRoot), "home-cache");
    const databasePath = createTempDatabasePath();
    const writer = new sqlite.DatabaseSync(databasePath);
    try {
      writer.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE probe(value TEXT)",
      );
      await withEnvAsync(
        placement === "cache"
          ? { XDG_CACHE_HOME: cacheRoot }
          : {
              XDG_CACHE_HOME: homeCache,
              TMPDIR: cacheRoot,
              TMP: cacheRoot,
              TEMP: cacheRoot,
              OPENCLAW_UPDATE_IN_PROGRESS: "1",
            },
        () =>
          withSqliteReadOnlyWorkerScope(async () => {
            for (const value of ["first", "second"]) {
              writer.prepare("INSERT INTO probe VALUES (?)").run(value);
              const familyBefore = readFamily(databasePath);
              const prepared = await prepareSqliteReadOnlyLocation(databasePath, {
                preserveSourceArtifacts: true,
              });
              inspectSnapshot(prepared, (snapshot) => {
                expect(prepared.location.startsWith(`${cacheRoot}${path.sep}`)).toBe(true);
                expect(fs.statSync(path.dirname(prepared.location)).mode & 0o777).toBe(0o700);
                expect(readFamily(databasePath)).toEqual(familyBefore);
                if (placement === "update-tmpdir") {
                  expect(fs.existsSync(homeCache)).toBe(false);
                }
                expect(
                  snapshot.prepare("SELECT value FROM probe ORDER BY rowid DESC LIMIT 1").get(),
                ).toEqual({ value });
              });
            }
          }),
      );
    } finally {
      writer.close();
    }
  },
);

it.each([
  ["synchronous copy", prepareSqliteReadOnlyLocationSyncInProcess],
  ["asynchronous copy", prepareSqliteReadOnlyCopyInProcess],
  ["online backup", prepareSqliteReadOnlyLocationInProcess],
] as const)("reads and cleans up a %s snapshot despite EXDEV renames", async (_mode, prepare) => {
  const databasePath = createTempDatabasePath(
    "CREATE TABLE probe(value); INSERT INTO probe VALUES(7);",
  );
  const stagingRoot = tempDirs.make("sqlite-efs-publication-");
  const before = fs.readFileSync(databasePath);
  vi.spyOn(fs, "renameSync").mockImplementation(() => {
    throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
  });
  const prepared = await prepare(databasePath, stagingRoot);
  try {
    withDatabase(
      prepared.location,
      (db) => {
        expect(db.prepare("SELECT value FROM probe").all()).toEqual([{ value: 7 }]);
      },
      true,
    );
    if (process.platform !== "win32") {
      expect(fs.statSync(prepared.location).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(databasePath)).toEqual(before);
  } finally {
    expect(await prepared.cleanupAsync()).toBe(true);
  }
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

it("preserves other rename errors and removes the failed snapshot", async () => {
  const databasePath = createTempDatabasePath("CREATE TABLE probe(value);");
  const stagingRoot = tempDirs.make("sqlite-rename-refusal-");
  vi.spyOn(fs, "renameSync").mockImplementation(() => {
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  });
  await expect(prepareSqliteReadOnlyLocationInProcess(databasePath, stagingRoot)).rejects.toThrow(
    "operation not permitted",
  );
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

it.each([13, 778])(
  "retains SQLite destination write failure %i and identifies the snapshot cache",
  async (errcode) => {
    const cacheRoot = tempDirs.make("openclaw-sqlite-snapshot-full-");
    const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot({
      ...process.env,
      XDG_CACHE_HOME: cacheRoot,
    });
    const databasePath = createTempDatabasePath("CREATE TABLE probe (value TEXT);");
    const quotaError = Object.assign(new Error("disk I/O error"), {
      code: "ERR_SQLITE_ERROR",
      errcode,
    });
    vi.spyOn(sqlite, "backup").mockImplementationOnce(async (_source, destination) => {
      fs.writeFileSync(String(destination), "partial snapshot");
      throw quotaError;
    });
    const space = fs.statfsSync(cacheRoot);
    space.bsize = 4096;
    space.bavail = 2;
    vi.spyOn(fs, "statfsSync").mockReturnValue(space);

    await withEnvAsync({ XDG_CACHE_HOME: cacheRoot }, async () => {
      const failure = await prepareSqliteReadOnlyLocationInProcess(databasePath).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({
        cause: quotaError,
        message: expect.stringContaining(`SQLite errcode=${errcode}`),
      });
      if (errcode === 13) {
        expect((failure as Error).message).toContain(
          `estimated ${fs.statSync(databasePath).size} bytes needed; 8192 bytes available`,
        );
        expect((failure as Error).message).not.toContain("doctor --fix");
        expect((failure as Error).message).toContain("source has no live WAL sidecars");
      }
    });
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  },
);

it("reports live WAL capacity without retrying or retaining an incomplete backup", async () => {
  const databasePath = createTempDatabasePath("CREATE TABLE writes(id INTEGER PRIMARY KEY)");
  const cacheRoot = tempDirs.make("openclaw-live-snapshot-full-");
  const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot({
    ...process.env,
    XDG_CACHE_HOME: cacheRoot,
  });
  const writer = startSqliteConcurrentWriter(databasePath, "WAL");
  writers.push(writer);
  await writer.waitFor("ready");
  const backup = vi.spyOn(sqlite, "backup").mockImplementationOnce(async (_source, destination) => {
    fs.writeFileSync(String(destination), "partial snapshot");
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  });
  await withEnvAsync({ XDG_CACHE_HOME: cacheRoot }, async () => {
    await expect(prepareSqliteReadOnlyLocationInProcess(databasePath)).rejects.toThrow(
      /estimated \d+ bytes needed; \d+ bytes available; source has live WAL sidecars/,
    );
  });
  expect(backup).toHaveBeenCalledOnce();
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

it.each([
  ["async backup", prepareSqliteReadOnlyLocationInProcess, false, "EDQUOT"],
  ["async copy", prepareSqliteReadOnlyLocationInProcess, true, "EACCES"],
  ["sync copy", prepareSqliteReadOnlyLocationSyncInProcess, false, "EROFS"],
] as const)(
  "identifies %s private cache allocation failure before backup or copying",
  async (_mode, prepare, empty, code) => {
    const cacheRoot = tempDirs.make("openclaw-sqlite-snapshot-allocation-");
    const databasePath = createTempDatabasePath(
      empty ? undefined : "CREATE TABLE probe (value TEXT);",
    );
    if (empty) {
      fs.writeFileSync(databasePath, "");
    }
    const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot({
      ...process.env,
      XDG_CACHE_HOME: cacheRoot,
    });
    const allocationError = Object.assign(new Error("snapshot directory allocation failed"), {
      code,
      path: path.join(stagingRoot, "openclaw-sqlite-readonly-stage"),
    });
    const backup = vi.spyOn(sqlite, "backup");
    const write = vi.spyOn(fs, "writeSync");
    vi.spyOn(fs, "mkdtempSync").mockImplementationOnce(() => {
      throw allocationError;
    });

    await withEnvAsync({ XDG_CACHE_HOME: cacheRoot }, async () => {
      const error = await Promise.resolve()
        .then(() => prepare(databasePath))
        .catch((cause: unknown) => cause);
      expect(error).toMatchObject({
        cause: allocationError,
        message: expect.stringContaining(stagingRoot),
      });
      expect((error as Error).message).toContain("XDG_CACHE_HOME");
      expect((error as Error).message.includes("free disk space/quota")).toBe(code === "EDQUOT");
      expect((error as Error).message.match(/snapshot staging root/gu)).toHaveLength(1);
    });

    expect(backup).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  },
);

it("preserves source failures inside the snapshot cache without staging guidance", async () => {
  const cacheRoot = tempDirs.make("openclaw-sqlite-snapshot-cached-source-");
  const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot({
    ...process.env,
    XDG_CACHE_HOME: cacheRoot,
  });
  const databasePath = path.join(stagingRoot, "source.sqlite");
  withDatabase(databasePath, (database) => database.exec("CREATE TABLE probe (value TEXT);"));
  const sourceError = Object.assign(new Error("source permission denied"), {
    code: "EACCES",
    path: databasePath,
  });
  vi.spyOn(sqlite, "backup").mockRejectedValueOnce(sourceError);

  await withEnvAsync({ XDG_CACHE_HOME: cacheRoot }, async () => {
    const error = await prepareSqliteReadOnlyLocationInProcess(databasePath).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBe(sourceError);
    expect((error as Error).message).not.toMatch(/staging|quota|XDG_CACHE_HOME/u);
  });
  expect(fs.readdirSync(stagingRoot)).toEqual(["source.sqlite"]);
});

it("identifies filesystem failures whose path belongs to the staging destination", async () => {
  const cacheRoot = tempDirs.make("openclaw-sqlite-snapshot-destination-path-");
  const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot({
    ...process.env,
    XDG_CACHE_HOME: cacheRoot,
  });
  const databasePath = createTempDatabasePath("CREATE TABLE probe (value TEXT);");
  vi.spyOn(sqlite, "backup").mockImplementationOnce(async (_source, destination) => {
    throw Object.assign(new Error("destination permission denied"), {
      code: "EACCES",
      path: String(destination),
    });
  });

  await withEnvAsync({ XDG_CACHE_HOME: cacheRoot }, async () => {
    await expect(prepareSqliteReadOnlyLocationInProcess(databasePath)).rejects.toMatchObject({
      cause: { code: "EACCES", path: expect.stringContaining(cacheRoot) },
      message: expect.stringContaining(cacheRoot),
    });
  });
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

it("preserves source corruption across acquisition and validation without staging quota errors", async () => {
  const cacheRoot = tempDirs.make("openclaw-sqlite-snapshot-corrupt-source-");
  const databasePath = createTempDatabasePath(
    "CREATE TABLE probe (value TEXT); INSERT INTO probe VALUES ('corrupt');",
  );

  const descriptor = fs.openSync(databasePath, "r+");
  try {
    fs.writeSync(descriptor, Buffer.from([0]), 0, 1, 100);
  } finally {
    fs.closeSync(descriptor);
  }
  const sourceBefore = fs.readFileSync(databasePath);
  const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot({
    ...process.env,
    XDG_CACHE_HOME: cacheRoot,
  });

  withDatabase(
    databasePath,
    (corruptSource) => {
      expect(() => corruptSource.prepare("PRAGMA quick_check;").get()).toThrow(
        /database disk image is malformed/u,
      );
    },
    true,
  );

  await withEnvAsync({ XDG_CACHE_HOME: cacheRoot }, async () => {
    for (const prepare of [prepareSqliteReadOnlyLocationInProcess, prepareSqliteReadOnlyLocation]) {
      let prepared: PreparedSqliteReadOnlyLocation | undefined;
      let failure: unknown;
      try {
        prepared = await prepare(databasePath);
        // Acquisition may reject malformed pages while reading their footprint.
        // Otherwise the raw image must retain the damage for consumer validation.
        withDatabase(
          prepared.location,
          (snapshot) => snapshot.prepare("PRAGMA quick_check;").get(),
          true,
        );
      } catch (error) {
        failure = error;
      } finally {
        if (prepared) {
          expect(await prepared.cleanupAsync()).toBe(true);
        }
      }
      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain("database disk image is malformed");
      expect(message).not.toMatch(/staging|quota|XDG_CACHE_HOME/u);
      if (prepared || prepare === prepareSqliteReadOnlyLocationInProcess) {
        expect(failure).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 11 });
      } else {
        expect(message).toContain("(code=ERR_SQLITE_ERROR, errcode=11)");
      }
      expect(fs.readFileSync(databasePath)).toEqual(sourceBefore);
      expect(fs.readdirSync(stagingRoot)).toEqual([]);
    }
  });
});

it("keeps synchronous destination EDQUOT actionable without changing the source", async () => {
  const cacheRoot = tempDirs.make("openclaw-sqlite-snapshot-sync-full-");
  const stagingRoot = resolvePrivateSqliteSnapshotStagingRoot({
    ...process.env,
    XDG_CACHE_HOME: cacheRoot,
  });
  const databasePath = createTempDatabasePath("CREATE TABLE probe (value TEXT);");
  const before = readFamily(databasePath);
  const quotaError = Object.assign(new Error("Disk quota exceeded"), { code: "EDQUOT" });
  const statfs = fs.statfsSync.bind(fs);
  let measuredBeforeCleanup = false;
  vi.spyOn(fs, "statfsSync").mockImplementation((...args) => {
    measuredBeforeCleanup = fs.readdirSync(stagingRoot).length > 0;
    return statfs(...args);
  });
  const sync = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
    throw quotaError;
  });

  await withEnvAsync({ XDG_CACHE_HOME: cacheRoot }, async () => {
    expect(() => prepareSqliteReadOnlyLocationSyncInProcess(databasePath)).toThrowError(
      expect.objectContaining({
        cause: quotaError,
        message: expect.stringContaining(cacheRoot),
      }),
    );
  });
  expect(sync).toHaveBeenCalledOnce();
  expect(measuredBeforeCleanup).toBe(true);
  expect(readFamily(databasePath)).toEqual(before);
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

it("keeps worker stderr valid at the Node buffer end", async () => {
  const stderr = `${"x".repeat(1024 * 1024 - 1)}🤖${"x".repeat(4_096)}`;
  const tempDir = tempDirs.make("openclaw-sqlite-readonly-stderr-");
  const preloadPath = path.join(tempDir, "stderr-preload.cjs");
  fs.writeFileSync(
    preloadPath,
    `process.once("beforeExit", () => process.stderr.write(${JSON.stringify(stderr)}));`,
  );
  const missingPath = path.join(tempDir, "missing.db");

  await withEnvAsync(sqliteWorkerPreloadEnv(preloadPath), async () => {
    let message = "";
    try {
      await prepareSqliteReadOnlyLocation(missingPath);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message.split("stderr (tail): ")[1]).toBe(`${"x".repeat(3_999)}�`);
  });
});

it("names retry count and guidance for artifact-preserving synchronous inspection", () => {
  const databasePath = createTempDatabasePath(
    "PRAGMA journal_mode = WAL; CREATE TABLE probe (value TEXT); INSERT INTO probe VALUES ('ok');",
  );
  const canonicalPath = fs.realpathSync.native(databasePath);
  const openSync = fs.openSync.bind(fs);
  vi.spyOn(fs, "openSync").mockImplementation((pathname, flags, mode) => {
    if (path.resolve(String(pathname)) === canonicalPath) {
      throw Object.assign(new Error("simulated source disappearance"), { code: "ENOENT" });
    }
    return openSync(pathname, flags, mode);
  });

  let error: unknown;
  try {
    prepareSqliteReadOnlyLocationSyncInProcess(databasePath);
  } catch (caught) {
    error = caught;
  }
  assert(error instanceof Error);
  expect.soft(error.message).toContain("after 10 read-only inspection attempts");
  expect.soft(error.message).toContain("reason=source-disappeared, attempts=10");
  expect
    .soft(error.message)
    .toContain("Wait a moment for write activity to settle, then retry the inspection");
  expect.soft(error.message).not.toContain(canonicalPath);
  expect.soft(error.cause).toBeInstanceOf(SqliteSourceChangedError);
  expect.soft(error.cause).toMatchObject({ reason: "source-disappeared" });
  expect.soft(error.message).not.toContain("SQLite source disappeared");
});

it.runIf(process.platform === "linux")(
  "keeps a live WAL connection's POSIX locks in the owning process",
  async () => {
    const databasePath = createTempDatabasePath();
    const writer = new sqlite.DatabaseSync(databasePath);
    writer.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE writes (id INTEGER PRIMARY KEY);
        INSERT INTO writes DEFAULT VALUES;
      `);
    const locksBefore = readMainDatabasePosixLocks(databasePath);
    const cleanups: Array<() => boolean> = [];
    try {
      expect(locksBefore).toEqual([
        { length: 510, pid: process.pid, start: 1073741826, type: "read" },
      ]);

      const preparedAsync = await prepareSqliteReadOnlyLocation(databasePath);
      cleanups.push(preparedAsync.cleanup);
      expect(readMainDatabasePosixLocks(databasePath)).toEqual(locksBefore);
      expect(preparedAsync.cleanup()).toBe(true);

      const preparedSync = prepareSqliteReadOnlyLocationSync(databasePath);
      cleanups.push(preparedSync.cleanup);
      expect(readMainDatabasePosixLocks(databasePath)).toEqual(locksBefore);
      expect(preparedSync.cleanup()).toBe(true);

      await withSqliteReadOnlyWorkerScope(async () => {
        for (const preserveSourceArtifacts of [true, false, true]) {
          const prepared = await prepareSqliteReadOnlyLocation(databasePath, {
            preserveSourceArtifacts,
          });
          cleanups.push(prepared.cleanup);
          expect(readMainDatabasePosixLocks(databasePath)).toEqual(locksBefore);
          expect(prepared.cleanup()).toBe(true);
        }
      });

      const characterized = prepareSqliteReadOnlyLocationSyncInProcess(databasePath);
      cleanups.push(characterized.cleanup);
      expect(readMainDatabasePosixLocks(databasePath)).toEqual([]);
      expect(characterized.cleanup()).toBe(true);
    } finally {
      for (const cleanup of cleanups) {
        cleanup();
      }
      writer.close();
    }
  },
);

it("retries a same-size WAL reset and publishes only the new consistent pair", async () => {
  const livePath = createTempDatabasePath();
  const writer = new sqlite.DatabaseSync(livePath);
  writer.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE before_reset (value TEXT PRIMARY KEY);
      CREATE TABLE after_reset (value TEXT PRIMARY KEY);
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO before_reset VALUES ('A');
    `);
  const databasePath = createTempDatabasePath();
  fs.copyFileSync(livePath, databasePath);
  fs.copyFileSync(`${livePath}-wal`, `${databasePath}-wal`);
  writer.close();
  expect(fs.existsSync(`${databasePath}-shm`)).toBe(false);
  const walSizeBeforeReset = fs.statSync(`${databasePath}-wal`).size;
  const fsyncSync = fs.fsyncSync.bind(fs);
  let injected = false;
  let raceWriter: DatabaseSync | undefined;
  let sourceAfterReset: Map<string, Buffer> | undefined;
  vi.spyOn(fs, "fsyncSync").mockImplementation((descriptor) => {
    fsyncSync(descriptor);
    if (!injected) {
      injected = true;
      raceWriter = new sqlite.DatabaseSync(databasePath);
      raceWriter.exec(`
          PRAGMA wal_checkpoint(TRUNCATE);
          INSERT INTO after_reset VALUES ('B');
        `);
      sourceAfterReset = readLogicalFamily(databasePath);
    }
  });

  try {
    const prepared = await prepareSqliteReadOnlyLocationInProcess(databasePath);
    inspectSnapshot(prepared, (snapshot) => {
      expect(snapshot.prepare("SELECT value FROM before_reset").all()).toEqual([{ value: "A" }]);
      expect(snapshot.prepare("SELECT value FROM after_reset").all()).toEqual([{ value: "B" }]);
      expect(snapshot.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    });
    expect(injected).toBe(true);
    expect(fs.statSync(`${databasePath}-wal`).size).toBe(walSizeBeforeReset);
    expect(readLogicalFamily(databasePath)).toEqual(sourceAfterReset);
  } finally {
    raceWriter?.close();
  }
});

it("rolls back contended MEMORY writes before committing another batch", async () => {
  const databasePath = createTempDatabasePath();
  const reader = new sqlite.DatabaseSync(databasePath);
  reader.exec(
    "CREATE TABLE pair (name TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT INTO pair VALUES ('left', 0), ('right', 0); BEGIN;",
  );
  expect(reader.prepare("SELECT value FROM pair ORDER BY name").all()).toEqual([
    { value: 0 },
    { value: 0 },
  ]);
  const writer = startSqliteConcurrentWriter(databasePath, "MEMORY", 0);
  writers.push(writer);
  try {
    // Hold a native reader until COMMIT reports BUSY. Only the producer
    // wait is disabled; real locking and rollback still own the outcome.
    expect(await writer.waitFor("busy")).toEqual({
      event: "busy",
      commits: 0,
      transaction: false,
    });
    expect(reader.prepare("SELECT value FROM pair ORDER BY name").all()).toEqual([
      { value: 0 },
      { value: 0 },
    ]);
    reader.exec("ROLLBACK");
    expect((await writer.waitFor("ready")).commits).toBeGreaterThan(0);
    expect((await writer.progress()).commits).toBeGreaterThan(1);
    await writer.stop();
    const values = reader
      .prepare("SELECT value FROM pair ORDER BY name")
      .all()
      .map((row) => row.value);
    expect(values).toHaveLength(2);
    expect(values[0]).toBeGreaterThan(0);
    expect(values[0]).toBe(values[1]);
    expect(reader.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally {
    reader.close();
    await writer.stop();
  }
});

it("backs up live MEMORY-journal transactions atomically", async () => {
  const databasePath = createTempDatabasePath(`
      CREATE TABLE pair (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO pair VALUES ('left', 0), ('right', 0);
      CREATE TABLE payload (data BLOB NOT NULL);
      INSERT INTO payload VALUES (zeroblob(8388608));
    `);
  const writer = startSqliteConcurrentWriter(databasePath, "MEMORY");
  writers.push(writer);
  try {
    const ready = await writer.waitFor("ready");
    expect(ready.commits).toBeGreaterThan(0);
    expect(writer.pid).not.toBe(process.pid);
    // Hold a real half-written transaction so read admission does not race
    // an unbounded stream of commits; the snapshot must exclude that write.
    const held = await writer.holdTransaction();
    expect(held.commits).toBeGreaterThanOrEqual(ready.commits);
    expect(held.transaction).toBe(true);
    expect(held.values).toEqual([held.commits + 1, held.commits]);

    const prepared = await prepareSqliteReadOnlyLocationInProcess(databasePath);
    inspectSnapshot(prepared, (snapshot) => {
      const values = snapshot
        .prepare("SELECT value FROM pair ORDER BY name")
        .all()
        .map((row) => (row as { value: number }).value);
      expect(values).toEqual([held.commits, held.commits]);
      expect(snapshot.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    });
    const progress = await writer.progress();
    expect(progress.commits).toBeGreaterThan(held.commits);
    expect(progress.transaction).toBe(false);
    const unfinished = await writer.holdTransaction();
    expect(unfinished.transaction).toBe(true);
    expect(unfinished.values).toEqual([unfinished.commits + 1, unfinished.commits]);
    await writer.stop();
    withDatabase(
      databasePath,
      (source) => {
        expect(source.prepare("SELECT value FROM pair ORDER BY name").all()).toEqual([
          { value: unfinished.commits },
          { value: unfinished.commits },
        ]);
        expect(source.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      },
      true,
    );
  } finally {
    await writer.stop();
  }
});

it("retries a transient missing pathname without publishing the unverified attempt", async () => {
  const databasePath = createTempDatabasePath(
    "CREATE TABLE probe (value TEXT); INSERT INTO probe VALUES ('ok');",
  );
  const canonicalDatabasePath = fs.realpathSync.native(databasePath);
  const statSync = fs.statSync.bind(fs);
  let injected = false;
  vi.spyOn(fs, "statSync").mockImplementation(((pathname, options) => {
    if (!injected && path.resolve(String(pathname)) === canonicalDatabasePath) {
      injected = true;
      const error = new Error("missing");
      (error as NodeJS.ErrnoException).code = "ENOENT";
      throw error;
    }
    return statSync(pathname, options as never);
  }) as typeof fs.statSync);

  const prepared = await prepareSqliteReadOnlyLocationInProcess(databasePath);
  inspectSnapshot(prepared, (snapshot) => {
    expect(snapshot.prepare("SELECT value FROM probe").all()).toEqual([{ value: "ok" }]);
    expect(injected).toBe(true);
  });
});

it("copies an orphan SHM privately without creating a source WAL", async () => {
  const databasePath = createTempDatabasePath(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE probe (value TEXT);
      INSERT INTO probe VALUES ('committed');
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
  fs.rmSync(`${databasePath}-wal`, { force: true });
  const orphanShm = Buffer.alloc(32 * 1024, 0x5a);
  fs.writeFileSync(`${databasePath}-shm`, orphanShm, { mode: 0o600 });
  const beforeMain = fs.readFileSync(databasePath);
  const beforeEntries = fs.readdirSync(path.dirname(databasePath)).toSorted();

  const prepared = await prepareSqliteReadOnlyLocationInProcess(databasePath);
  inspectSnapshot(prepared, (snapshot) => {
    expect(snapshot.prepare("SELECT value FROM probe").all()).toEqual([{ value: "committed" }]);
  });

  expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
  expect(fs.readFileSync(`${databasePath}-shm`)).toEqual(orphanShm);
  expect(fs.readFileSync(databasePath)).toEqual(beforeMain);
  expect(fs.readdirSync(path.dirname(databasePath)).toSorted()).toEqual(beforeEntries);
});

it.each([
  { mode: "async", prepare: prepareSqliteReadOnlyLocationInProcess },
  { mode: "sync", prepare: prepareSqliteReadOnlyLocationSync },
  {
    mode: "artifact-preserving",
    prepare: (pathname: string) =>
      prepareSqliteReadOnlyLocation(pathname, { preserveSourceArtifacts: true }),
  },
])(
  "backs up an active WAL database during $mode inspection while another connection keeps writing",
  async ({ prepare }) => {
    const databasePath = createTempDatabasePath();
    const seed = new sqlite.DatabaseSync(databasePath);
    seed.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE writes (sequence INTEGER PRIMARY KEY);
    CREATE TABLE payload (data BLOB NOT NULL);
    INSERT INTO payload VALUES (zeroblob(16777216));
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
    seed.close();
    const writer = startSqliteConcurrentWriter(databasePath, "WAL");
    writers.push(writer);
    try {
      const ready = await writer.waitFor("ready");
      expect(ready.commits).toBeGreaterThan(0);
      expect(writer.pid).not.toBe(process.pid);

      const prepared = await prepare(databasePath);
      inspectSnapshot(prepared, (snapshot) => {
        expect(snapshot.prepare("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        expect(snapshot.prepare("SELECT COUNT(*) AS count FROM payload").get()).toEqual({
          count: 1,
        });
        expect(
          snapshot.prepare("SELECT COUNT(*) AS count FROM writes").get()?.count,
        ).toBeGreaterThan(0);
      });
      expect((await writer.progress()).commits).toBeGreaterThan(ready.commits);
    } finally {
      await writer.stop();
    }
  },
);

it("takes one read transaction when a writer that keeps committing invalidates a raw copy", async () => {
  const root = tempDirs.make("sqlite-live-metadata-");
  const source = path.join(root, "state", "openclaw.sqlite");
  const staging = path.join(root, "staging");
  fs.mkdirSync(path.dirname(source));
  fs.mkdirSync(staging);
  const writer = await startSqliteCheckpointWriter(source);
  const owner = acquireGatewayStateOwner({
    databasePath: source,
    payload: { ...defaultPayload(source), role: "gateway" },
  });
  try {
    const copy = copies.copySqliteFile;
    const raw = vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
      const result = await copy(...args);
      // Each copy overlaps a real checkpoint in the independent writer process.
      await writer.commit();
      return result;
    });
    const fallback = await prepareSqliteReadOnlyCopyInProcess(source, staging);
    // The writer commits again within the retry backoff, so no second raw copy is made.
    expect(raw).toHaveBeenCalledTimes(1);
    raw.mockRestore();
    try {
      using db = new (requireNodeSqlite().DatabaseSync)(fallback.location, { readOnly: true });
      const rows = db.prepare("SELECT generation FROM snapshot_pair ORDER BY id").all();
      expect(rows[0]?.generation).toBeGreaterThan(0);
      expect(rows[0]).toEqual(rows[1]);
    } finally {
      expect(fallback.cleanup()).toBe(true);
    }
    // A verified live owner skips the raw attempts and takes that transaction directly.
    const prepared = await prepareSnapshot(source, snapshotOptions(source));
    try {
      using db = new (requireNodeSqlite().DatabaseSync)(prepared.location, { readOnly: true });
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      const rows = db.prepare("SELECT generation FROM snapshot_pair ORDER BY id").all();
      expect(rows[0]?.generation).toBeGreaterThan(0);
      expect(rows[0]).toEqual(rows[1]);
      expect(db.prepare("SELECT length(data) AS bytes FROM snapshot_payload").get()).toEqual({
        bytes: 33554432,
      });
      const directory = path.dirname(prepared.location);
      const retainedBytes = fs
        .readdirSync(directory)
        .reduce((bytes, name) => bytes + fs.statSync(path.join(directory, name)).size, 0);
      expect(retainedBytes).toBeLessThan(34 * 1024 * 1024);
    } finally {
      expect(await prepared.cleanupAsync()).toBe(true);
    }
    expect(fs.readdirSync(staging)).toEqual([]);
  } finally {
    await writer.stop();
    owner.release();
  }
});

const familyBytes = (source: string) =>
  ["", "-wal", "-shm"].map((suffix) =>
    fs.existsSync(`${source}${suffix}`) ? fs.readFileSync(`${source}${suffix}`) : null,
  );

it("byte-copies a crashed WAL family with its index and no writer, never opening it", async () => {
  const root = tempDirs.make("sqlite-crashed-family-");
  const source = path.join(root, "openclaw.sqlite");
  let family: (Buffer | null)[];
  {
    using db = new (requireNodeSqlite().DatabaseSync)(source);
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(v); INSERT INTO t VALUES(1);",
    );
    family = familyBytes(source);
  }
  // The holder vanished without checkpointing: WAL frames and index remain on disk.
  ["", "-wal", "-shm"].forEach((suffix, index) =>
    fs.writeFileSync(`${source}${suffix}`, family[index]!),
  );
  const raw = vi.spyOn(copies, "copySqliteFile");
  const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
  expect(raw).toHaveBeenCalledTimes(1); // one byte-copy attempt
  expect(familyBytes(source)).toEqual(family);
  expect(prepared.cleanup()).toBe(true);
});

it("keeps copying bytes when the writer closes right after invalidating the first copy", async () => {
  const root = tempDirs.make("sqlite-closing-writer-");
  const source = path.join(root, "openclaw.sqlite");
  const writer = await startSqliteCheckpointWriter(source);
  const copy = copies.copySqliteFile;
  let copiesMade = 0;
  const raw = vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
    const result = await copy(...args);
    if (args[1].endsWith("database.sqlite.partial") && ++copiesMade === 1) {
      await writer.commit();
      await writer.stop();
    }
    return result;
  });
  const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
  raw.mockRestore();
  // A closed family proves no live writer: as on main, the next byte copy succeeds.
  expect(copiesMade).toBe(2);
  expect(fs.existsSync(`${source}-shm`)).toBe(false);
  expect(prepared.cleanup()).toBe(true);
});

const familyDigests = (source: string) =>
  familyBytes(source).map((bytes) => bytes && createHash("sha256").update(bytes).digest("hex"));

// The writer commits once to invalidate the first raw copy, then dies or idles.
async function copyAfterOneInvalidatingCommit(
  name: string,
  after: (writer: Awaited<ReturnType<typeof startSqliteCheckpointWriter>>) => Promise<void>,
) {
  const source = path.join(tempDirs.make(name), "openclaw.sqlite");
  const writer = await startSqliteCheckpointWriter(source, { idle: true });
  try {
    vi.spyOn(policy, "waitForSnapshotRetrySync").mockImplementation(() => {});
    const copy = copies.copySqliteFile;
    let copiesMade = 0;
    let settled: (string | null)[] = [];
    vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
      const result = await copy(...args);
      if (args[1].endsWith("database.sqlite.partial") && ++copiesMade === 1) {
        await writer.commit();
        await after(writer);
        settled = familyDigests(source);
      }
      return result;
    });
    const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
    expect(prepared.cleanup()).toBe(true);
    return { copiesMade, settled, family: familyDigests(source) };
  } finally {
    await writer.stop();
  }
}

it("byte-copies a family whose writer crashes right after invalidating the first copy", async () => {
  const result = await copyAfterOneInvalidatingCommit("sqlite-crashed-writer-", (writer) =>
    writer.crash(),
  );
  // No commit follows the crash, so no native open rebuilds the abandoned index.
  expect(result.settled.every(Boolean)).toBe(true);
  expect(result.family).toEqual(result.settled);
  expect(result.copiesMade).toBe(2);
});

it("keeps copying bytes while a live writer idles after invalidating the first copy", async () => {
  const result = await copyAfterOneInvalidatingCommit("sqlite-idle-writer-", async () => {});
  expect(result.copiesMade).toBe(2);
  expect(result.family).toEqual(result.settled);
});

it("keeps a WAL family without its index byte-neutral when every raw copy changes", async () => {
  const root = tempDirs.make("sqlite-unindexed-churn-");
  const source = path.join(root, "openclaw.sqlite");
  {
    using db = new (requireNodeSqlite().DatabaseSync)(source);
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE probe(value); INSERT INTO probe VALUES('kept');",
    );
  }
  fs.writeFileSync(`${source}-wal`, Buffer.alloc(0));
  fs.rmSync(`${source}-shm`, { force: true });
  const before = fs.readFileSync(source);
  const copy = copies.copySqliteFile;
  const raw = vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
    const result = await copy(...args);
    if (args[1].endsWith("database.sqlite.partial")) {
      const bytes = fs.readFileSync(args[1]);
      bytes.writeUInt32BE(bytes.readUInt32BE(60) + 1, 60);
      fs.writeFileSync(args[1], bytes);
    }
    return result;
  });
  try {
    await expect(prepareSqliteReadOnlyCopyInProcess(source)).rejects.toThrow(
      "reason=main-changed-during-copy, attempts=10",
    );
  } finally {
    raw.mockRestore();
  }
  expect(fs.existsSync(`${source}-shm`)).toBe(false);
  expect(fs.readFileSync(`${source}-wal`)).toEqual(Buffer.alloc(0));
  expect(fs.readFileSync(source)).toEqual(before);
});

it.each(["absent", "unverifiable"])(
  "keeps %s ownership byte-neutral, refuses unknown holders, and rejects a replaced source identity",
  async (owner) => {
    const root = tempDirs.make("sqlite-offline-metadata-");
    const source = path.join(root, "openclaw.sqlite");
    {
      using db = new (requireNodeSqlite().DatabaseSync)(source);
      db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE probe(value); INSERT INTO probe VALUES('offline');",
      );
    }
    if (owner === "unverifiable") {
      const ownerPath = resolveGatewayStateOwnerPath(source);
      fs.mkdirSync(path.dirname(ownerPath), { recursive: true });
      fs.writeFileSync(
        ownerPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
          configPath: path.join(root, "openclaw.json"),
          role: "gateway",
        }),
      );
    }
    const entries = fs.readdirSync(root);
    const before = fs.readFileSync(source);
    const options = snapshotOptions(source);
    if (owner === "unverifiable") {
      await expect(prepareSnapshot(source, options)).rejects.toThrow(
        "cannot verify Gateway ownership from this process",
      );
    } else {
      const prepared = await prepareSnapshot(source, options);
      expect(await prepared.cleanupAsync()).toBe(true);
    }
    expect(fs.readFileSync(source)).toEqual(before);
    expect(fs.readdirSync(root)).toEqual(entries);
    fs.renameSync(source, path.join(root, "original.sqlite"));
    fs.writeFileSync(source, before);
    await expect(prepareSnapshot(source, options)).rejects.toThrow(/identity changed/);
  },
);

function snapshotOptions(source: string) {
  return {
    signal: new AbortController().signal,
    expectedSourceIdentity: readDatabasePathIdentitySync(source),
    allowLiveOwner: true,
  };
}
