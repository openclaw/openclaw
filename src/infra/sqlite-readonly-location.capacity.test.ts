import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { formatSqliteReadOnlyInspectionFailure } from "./sqlite-error-diagnostics.js";
import * as sqliteCopy from "./sqlite-file-copy.js";
import { SqliteSnapshotCleanupError } from "./sqlite-lifecycle-errors.js";
import {
  removeTempDirectory,
  removeTempDirectoryAsync,
} from "./sqlite-readonly-location-cleanup.js";
import { inspectSqliteReadOnlyLocation } from "./sqlite-readonly-location.inspection.js";
import {
  prepareSqliteReadOnlyCopyInProcess,
  prepareSqliteReadOnlyLocationInProcess,
  prepareSqliteReadOnlyLocationSyncInProcess,
} from "./sqlite-readonly-location.js";
import {
  createSqliteReadOnlyWorkerFailure,
  readSqliteReadOnlyWorkerValue,
  SqliteReadOnlyInspectionContentionError,
} from "./sqlite-readonly-worker-protocol.js";
import {
  isSqliteSnapshotCapacityError,
  SqliteSnapshotCapacityError,
} from "./sqlite-snapshot-capacity-error.js";
import { SQLITE_SNAPSHOT_PREFIX } from "./sqlite-snapshot-retirement.js";
import {
  createSqliteSnapshotStagingDirectorySync,
  sqliteSnapshotStagingError,
} from "./sqlite-snapshot-staging.js";
import { createVerifiedSqliteSnapshot } from "./sqlite-snapshot.js";
import * as stagingToken from "./sqlite-staging-token.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanup();
  });
});

function createTempDatabasePath(sql: string): string {
  const pathname = path.join(tempDirs.make("sqlite-capacity-source-"), "source.sqlite");
  using database = new (requireNodeSqlite().DatabaseSync)(pathname);
  database.exec(sql);
  return pathname;
}

it.each([
  ["synchronous copy", prepareSqliteReadOnlyLocationSyncInProcess],
  ["asynchronous copy", prepareSqliteReadOnlyCopyInProcess],
] as const)("refuses an undersized cache before an 8.4 GB %s", async (_mode, prepare) => {
  const databasePath = createTempDatabasePath("CREATE TABLE probe(value);");
  const stagingRoot = tempDirs.make("sqlite-snapshot-capacity-");
  const original = fs.readFileSync(databasePath);
  const stat = fs.statSync.bind(fs);
  vi.spyOn(fs, "statSync").mockImplementation((...args) => {
    const result = stat(...args);
    return String(args[0]) === databasePath && result && typeof result.size === "number"
      ? Object.assign(result, { size: 8_400_000_000 })
      : result;
  });
  const space = fs.statfsSync(stagingRoot);
  vi.spyOn(fs, "statfsSync").mockReturnValue(
    Object.assign(space, { bsize: 1, bavail: 1_000_000_000 }),
  );
  let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
  try {
    const preparation = Promise.resolve()
      .then(() => prepare(databasePath, stagingRoot))
      .then((location) => (prepared = location));
    await expect(preparation).rejects.toThrow(
      /8400000000 bytes.*1000000000 bytes.*[Ff]ree disk space/s,
    );
    await expect(preparation).rejects.toBeInstanceOf(SqliteSnapshotCapacityError);
  } finally {
    await prepared?.cleanupAsync();
  }
  expect(fs.readFileSync(databasePath)).toEqual(original);
  expect(fs.readdirSync(stagingRoot)).toEqual([]);
});

it("distinguishes the Windows update override from the worker temporary directory", () => {
  const temporary = tmpdir();
  const updateRoot = path.join(temporary, "update");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
  vi.stubEnv("TMPDIR", updateRoot);
  const failure = (root: string) =>
    sqliteSnapshotStagingError(root, Object.assign(new Error("full"), { code: "ENOSPC" }), true);
  expect(failure(path.join(updateRoot, "openclaw"))).toMatchObject({
    message: expect.stringContaining("set TMPDIR to a writable filesystem"),
  });
  expect(failure(tmpdir())).toMatchObject({
    message: expect.stringContaining("set TEMP to a writable filesystem"),
  });
});

it("matches an absolute worker path to the relative temporary root used by the preview", () => {
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
  const variable = process.platform === "win32" ? "TEMP" : "TMPDIR";
  vi.stubEnv(variable, "preview-temp");
  const failure = sqliteSnapshotStagingError(
    path.resolve(tmpdir(), `${SQLITE_SNAPSHOT_PREFIX}abc123`),
    Object.assign(new Error("full"), { code: "ENOSPC" }),
    true,
  );
  expect(failure).toMatchObject({
    message: expect.stringContaining(`set ${variable} to a writable filesystem`),
  });
});

it.skipIf(process.platform === "win32" || process.platform === "android")(
  "reports TMPDIR when the preview uses the physical path of its temporary parent",
  () => {
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
    const root = fs.realpathSync(tempDirs.make("sqlite-capacity-alias-"));
    const name = `${SQLITE_SNAPSHOT_PREFIX}abc123`;
    const parent = path.join(root, "volume", name);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const alias = path.join(root, "alias");
    fs.symlinkSync(parent, alias, "dir");
    const relative = path.relative(process.cwd(), alias);
    for (const directory of [relative, `${relative}/../${name}`, `${alias}/../${name}`]) {
      vi.stubEnv("TMPDIR", directory);
      const failure = sqliteSnapshotStagingError(
        path.join(parent, `${SQLITE_SNAPSHOT_PREFIX}def456`),
        Object.assign(new Error("full"), { code: "ENOSPC" }),
      );
      expect(failure).toMatchObject({
        message: expect.stringContaining(`snapshot staging root ${parent}`),
      });
      expect(failure).toMatchObject({
        message: expect.stringContaining("set TMPDIR to a writable filesystem"),
      });
    }
  },
);

it("preserves capacity errors when a relative temporary root has no working directory", () => {
  const absolute = path.resolve("cache");
  vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", "preview-temp");
  const failure = Object.assign(new Error("quota exhausted"), { code: "EDQUOT" });
  const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
    throw new Error("unavailable working directory");
  });
  let errors: unknown[];
  try {
    errors = [absolute, tmpdir()].map((root) => sqliteSnapshotStagingError(root, failure, true));
  } finally {
    cwd.mockRestore();
  }
  for (const error of errors) {
    expect(error).toBeInstanceOf(SqliteSnapshotCapacityError);
    expect(error).toMatchObject({
      cause: failure,
      message: expect.stringContaining("free disk space"),
    });
  }
});

it("reports the worker's temporary parent when a preview cannot fit a closed WAL store", async () => {
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
  const file = createTempDatabasePath("PRAGMA journal_mode=WAL; CREATE TABLE probe(value);");
  const original = fs.readFileSync(file);
  const entries = fs.readdirSync(path.dirname(file));
  const outer = createSqliteSnapshotStagingDirectorySync(tmpdir());
  try {
    const copy = vi.spyOn(sqliteCopy, "copySqliteFile");
    const space = fs.statfsSync(outer);
    vi.spyOn(fs, "statfsSync").mockReturnValue(Object.assign(space, { bavail: 0 }));
    const preparation = prepareSqliteReadOnlyCopyInProcess(file, outer);
    await expect(preparation).rejects.toBeInstanceOf(SqliteSnapshotCapacityError);
    const variable = process.platform === "win32" ? "TEMP" : "TMPDIR";
    await expect(preparation).rejects.toThrow(`set ${variable} to a writable filesystem`);
    expect(copy).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.dirname(file))).toEqual(entries);
    expect(fs.readFileSync(file)).toEqual(original);
  } finally {
    expect(await removeTempDirectoryAsync(outer)).toBe(true);
  }
});

it.each(["overwrite WAL", "WAL-only growth"] as const)(
  "budgets the logical image instead of retained %s frames",
  async (workload) => {
    const directory = tempDirs.make("sqlite-native-capacity-");
    const databasePath = path.join(directory, "source.sqlite");
    const targetPath = path.join(directory, "snapshot.sqlite");
    const stagingRoot = tempDirs.make("sqlite-native-capacity-staging-");
    const sqlite = requireNodeSqlite();
    using source = new sqlite.DatabaseSync(databasePath);
    source.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE payload(value BLOB NOT NULL);
    `);
    if (workload === "overwrite WAL") {
      source.exec("INSERT INTO payload VALUES(zeroblob(32768));");
    }
    source.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    if (workload === "WAL-only growth") {
      source.exec("INSERT INTO payload VALUES(zeroblob(32768));");
    }
    const update = source.prepare("UPDATE payload SET value = ?;");
    for (let generation = 1; generation <= 8; generation++) {
      update.run(Buffer.alloc(32768, generation));
    }

    const pageSize = Number(source.prepare("PRAGMA page_size;").get()?.page_size);
    const logicalBytes = Number(source.prepare("PRAGMA page_count;").get()?.page_count) * pageSize;
    const mainBytes = fs.statSync(databasePath).size;
    const familyBytes = mainBytes + fs.statSync(`${databasePath}-wal`).size;
    const availableBytes = 2 * logicalBytes;
    expect(familyBytes).toBeGreaterThan(availableBytes);
    if (workload === "WAL-only growth") {
      expect(mainBytes).toBeLessThan(logicalBytes - pageSize);
    }
    const space = fs.statfsSync(stagingRoot);
    const statfs = vi
      .spyOn(fs, "statfsSync")
      .mockReturnValue(Object.assign({}, space, { bsize: 1, bavail: logicalBytes - pageSize }));
    await expect(
      prepareSqliteReadOnlyLocationInProcess(databasePath, stagingRoot),
    ).rejects.toBeInstanceOf(SqliteSnapshotCapacityError);
    expect(fs.readdirSync(stagingRoot)).toEqual([]);

    statfs.mockReturnValue(Object.assign({}, space, { bsize: 1, bavail: availableBytes }));
    await expect(
      prepareSqliteReadOnlyCopyInProcess(databasePath, stagingRoot),
    ).rejects.toBeInstanceOf(SqliteSnapshotCapacityError);
    expect(fs.readdirSync(stagingRoot)).toEqual([]);

    await createVerifiedSqliteSnapshot({ sourcePath: databasePath, targetPath });
    using snapshot = new sqlite.DatabaseSync(targetPath, { readOnly: true });
    expect(
      snapshot
        .prepare("SELECT length(value) AS bytes, hex(substr(value, 1, 1)) AS marker FROM payload;")
        .get(),
    ).toEqual({ bytes: 32768, marker: "08" });
    expect(snapshot.prepare("PRAGMA integrity_check;").get()).toEqual({
      integrity_check: "ok",
    });
  },
);

function decodeCleanupFailure(failure: unknown) {
  const reply = createSqliteReadOnlyWorkerFailure(
    failure,
    formatSqliteReadOnlyInspectionFailure(failure),
  );
  expect(reply.cleanup?.messages).toEqual(
    expect.arrayContaining([expect.stringContaining("EACCES")]),
  );
  let decoded: unknown;
  try {
    readSqliteReadOnlyWorkerValue(
      {
        kind: "launched",
        stdout: JSON.stringify(reply),
        stderr: "",
        status: 1,
        failure: "exited with code 1",
      },
      "sync",
    );
  } catch (error) {
    decoded = error;
  }
  expect(decoded).toBeInstanceOf(SqliteSnapshotCleanupError);
  return decoded;
}

it.each([{ errcode: 261 }, { code: "SQLITE_LOCKED" }])(
  "keeps staging token contention retryable after cleanup: %o",
  async (lock) => {
    const root = tempDirs.make("sqlite-capacity-token-");
    vi.spyOn(stagingToken, "acquireSqliteStagingToken").mockImplementationOnce(() => {
      throw Object.assign(new Error("token locked"), lock);
    });
    const reply = await inspectSqliteReadOnlyLocation(["staging-create", root], new Map(), vi.fn());
    expect(fs.readdirSync(root)).toEqual([]);
    expect(reply).toMatchObject({ ok: false, operation: "snapshot" });
    expect(() =>
      readSqliteReadOnlyWorkerValue(
        { kind: "launched", stdout: JSON.stringify(reply), stderr: "", status: 1 },
        "staging-create",
      ),
    ).toThrow(SqliteReadOnlyInspectionContentionError);
  },
);

it("retains both ownership and cleanup failures when allocation cannot finish", () => {
  const root = tempDirs.make("sqlite-capacity-token-");
  const full = Object.assign(new Error("ownership file full"), { code: "ENOSPC" });
  const denied = Object.assign(new Error("cleanup denied"), { code: "EACCES" });
  const write = fs.writeFileSync;
  let directory = "";
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    if (path.basename(String(file)) === "owner.sqlite") {
      directory = path.dirname(String(file));
      throw full;
    }
    write(file, data, options);
  });
  const remove = fs.rmSync;
  const cleanup = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
    if (target === directory) {
      throw denied;
    }
    remove(target, options);
  });
  let failure: unknown;
  try {
    createSqliteSnapshotStagingDirectorySync(root);
  } catch (error) {
    failure = error;
  } finally {
    cleanup.mockRestore();
  }
  expect(path.dirname(directory)).toBe(root);
  expect(removeTempDirectory(directory)).toBe(true);
  expect(fs.readdirSync(root)).toEqual([]);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({
    errors: [expect.any(SqliteSnapshotCapacityError), denied],
    cause: { cause: full },
  });
  expect(isSqliteSnapshotCapacityError(failure)).toBe(false);
  const decoded = decodeCleanupFailure(failure);
  expect(decoded).toMatchObject({ message: expect.stringContaining(directory) });
  expect(decoded).toMatchObject({
    cause: {
      errors: expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringMatching(/ownership file full.*free disk space/),
        }),
        expect.objectContaining({ message: expect.stringMatching(/cleanup denied.*EACCES/) }),
      ]),
    },
  });
});

it.each([false, true])(
  "keeps a failed copy blocking when snapshot cleanup also fails (staged=%s)",
  async (staged) => {
    const databasePath = createTempDatabasePath("CREATE TABLE probe(value);");
    const original = fs.readFileSync(databasePath);
    const stagingRoot = tempDirs.make("sqlite-capacity-cleanup-");
    const copyFailure = Object.assign(new Error("copy destination full"), {
      code: staged ? "EDQUOT" : "ENOSPC",
    });
    const cleanupFailure = Object.assign(new Error("snapshot cleanup denied"), { code: "EACCES" });
    const owned = staged ? createSqliteSnapshotStagingDirectorySync(stagingRoot) : undefined;
    let partial = "";
    const copy = vi
      .spyOn(sqliteCopy, "copySqliteFile")
      .mockImplementationOnce((_source, target) => {
        partial = target;
        fs.writeFileSync(target, "partial");
        return Promise.reject(copyFailure);
      });
    const remove = fs.rmSync.bind(fs);
    let cleanupAttempted = false;
    const cleanup = vi.spyOn(fs, "rmSync").mockImplementation((directory, options) => {
      if (staged ? directory === partial : path.dirname(String(directory)) === stagingRoot) {
        cleanupAttempted = true;
        throw cleanupFailure;
      }
      remove(directory, options);
    });

    const error = await prepareSqliteReadOnlyCopyInProcess(
      databasePath,
      owned ? { directory: owned } : stagingRoot,
      undefined,
      { copyOnly: true },
    )
      .catch((cause: unknown) => cause)
      .finally(() => cleanup.mockRestore());
    expect(copy).toHaveBeenCalledTimes(1);
    expect(cleanupAttempted).toBe(true);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error instanceof AggregateError && error.errors[1]).toBe(cleanupFailure);
    expect(isSqliteSnapshotCapacityError(error)).toBe(false);
    expect(error instanceof Error && isSqliteSnapshotCapacityError(error.cause)).toBe(true);
    const decoded = decodeCleanupFailure(error);
    expect(decoded).toMatchObject({
      message: expect.stringMatching(/copy destination full.*snapshot cleanup denied.*EACCES/),
      cause: {
        errors: expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringMatching(/snapshot cleanup denied.*EACCES/),
          }),
        ]),
      },
    });
    expect(decoded).toMatchObject({
      message: expect.stringContaining(staged ? "EDQUOT" : "ENOSPC"),
    });
    expect(path.dirname(path.dirname(partial))).toBe(stagingRoot);
    expect(removeTempDirectory(path.dirname(partial))).toBe(true);
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
    expect(fs.readFileSync(databasePath)).toEqual(original);
  },
);

it("does not report unrelated aggregate errors as snapshot cleanup failures", () => {
  const unrelated = new AggregateError([new Error("read failed"), new Error("other failure")]);
  expect(createSqliteReadOnlyWorkerFailure(unrelated, "unrelated")).toEqual({
    ok: false,
    message: "unrelated",
  });
});
