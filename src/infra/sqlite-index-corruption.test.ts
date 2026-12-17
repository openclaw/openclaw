import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as fileDescriptor from "./file-descriptor.js";
import { corruptSqliteIndexKey } from "./sqlite-index-corruption.test-support.js";
import {
  backupDoctorSqliteRepair,
  repairDoctorSqliteIndexCorruption as repairDoctor,
  repairDoctorSqliteIndexCorruptionAsync as repairDoctorAsync,
} from "./sqlite-index-recovery.js";
import { repairSqliteIndexCorruption as repair } from "./sqlite-index-schema.js";
import { withSqliteReadOnlyWorkerScope } from "./sqlite-readonly-worker.js";
import * as snapshots from "./sqlite-snapshot-source.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all();
const image = (db: DatabaseSync) => ({
  findings: rows(db, "PRAGMA integrity_check"),
  rows: rows(db, "SELECT * FROM audit_events NOT INDEXED"),
  links: rows(db, "SELECT event_id FROM audit_links"),
});

function fixture(replacement = "bravo") {
  const pathname = path.join(tempDirs.make("index-corruption-"), "state.sqlite");
  const db = new DatabaseSync(pathname);
  db.exec(`
    CREATE TABLE audit_events (id INTEGER PRIMARY KEY, event_id TEXT UNIQUE, value TEXT);
    CREATE INDEX audit_value ON audit_events(value);
    INSERT INTO audit_events VALUES (1, 'alpha', 'first'), (2, 'omega', 'later');
    CREATE TABLE audit_links (event_id TEXT REFERENCES audit_events(event_id));
    INSERT INTO audit_links VALUES ('alpha');
  `);
  db.close();
  corruptSqliteIndexKey(pathname, "sqlite_autoindex_audit_events_1", "alpha", replacement);
  const reopened = new DatabaseSync(pathname);
  return { pathname, db: reopened, [Symbol.dispose]: () => reopened.close() };
}

it.each(["bravo", "omega"])(
  "preserves table rows and backs up before UNIQUE index repair (%s)",
  (replacement) => {
    using state = fixture(replacement);
    const { pathname, db } = state;
    const before = rows(db, "SELECT * FROM audit_events NOT INDEXED");
    const backup = vi.fn(() => {
      expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).not.toBe("ok");
      expect(rows(db, "SELECT * FROM audit_events NOT INDEXED")).toEqual(before);
    });
    expect(repair(db, pathname, { backup, assertCurrent: () => {} })).toEqual([
      "sqlite_autoindex_audit_events_1",
    ]);
    expect(backup).toHaveBeenCalledOnce();
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(rows(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(rows(db, "SELECT event_id FROM audit_links")).toEqual([{ event_id: "alpha" }]);
    expect(rows(db, "SELECT * FROM audit_events NOT INDEXED")).toEqual(before);
    expect(db.prepare("SELECT id FROM audit_events WHERE event_id = 'alpha'").get()).toEqual({
      id: 1,
    });
    expect(() => db.exec("INSERT INTO audit_events(event_id) VALUES ('alpha')")).toThrow(/UNIQUE/);
  },
);

it.each([
  ["backup", "", "backup full"],
  ["UNIQUE constraint", "INSERT INTO audit_events(event_id) VALUES ('alpha')", /UNIQUE/],
  [
    "foreign-key check",
    "PRAGMA foreign_keys=OFF; INSERT INTO audit_links VALUES ('absent')",
    /foreign_key_check failed/,
  ],
  ["authority", "", "maintenance authority lost after rebuild"],
] as const)("preserves the image after %s failure", (failure, sql, error) => {
  using state = fixture();
  const { pathname, db } = state;
  if (sql) {
    db.exec(sql);
  }
  const before = image(db),
    authority = new AbortController();
  const backup = vi.fn(() => {
    if (failure === "backup") {
      throw new Error("backup full");
    }
  });
  if (failure === "authority") {
    const exec = db.exec.bind(db);
    vi.spyOn(db, "exec").mockImplementation((statement) => {
      exec(statement);
      if (statement.startsWith("REINDEX ")) {
        authority.abort(new Error(error));
      }
    });
  }
  const attempt = () =>
    failure === "authority"
      ? repairDoctor(db, pathname, {
          label: "audit",
          assertCurrent: () => authority.signal.throwIfAborted(),
        })
      : repair(db, pathname, { backup, assertCurrent: () => {} });
  expect(attempt).toThrow(error);
  expect(db.isTransaction).toBe(false);
  expect(image(db)).toEqual(before);
  if (failure === "authority") {
    const recovery = fs
      .readdirSync(path.dirname(pathname))
      .find((name) => name.startsWith("openclaw-index-recovery-"));
    expect(recovery).toBeDefined();
    using snapshot = new DatabaseSync(
      path.join(path.dirname(pathname), recovery!, "database.sqlite"),
      { readOnly: true },
    );
    expect(image(snapshot)).toEqual(before);
  } else {
    expect(backup).toHaveBeenCalledOnce();
  }
});

it("refuses structural damage mixed with an index finding without attempting repair", () => {
  const { pathname, db } = fixture();
  db.exec("CREATE TABLE damaged (value TEXT); INSERT INTO damaged VALUES ('intact');");
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  const rootPage = Number(
    db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'damaged'").get()?.rootpage,
  );
  db.close();
  const bytes = fs.readFileSync(pathname);
  bytes[(rootPage - 1) * pageSize] = 0;
  fs.writeFileSync(pathname, bytes);
  using damaged = new DatabaseSync(pathname);
  const backup = vi.fn();
  expect(() => repair(damaged, pathname, { backup, assertCurrent: () => {} })).toThrow(
    /malformed|Unrecognized SQLite integrity finding/,
  );
  expect(backup).not.toHaveBeenCalled();
  expect(fs.readFileSync(pathname)).toEqual(bytes);
});

it("keeps the damaged image when authority is lost while its async backup is prepared", async () => {
  using state = fixture();
  const { pathname, db } = state;
  const before = image(db);
  const recoveries = () =>
    fs
      .readdirSync(path.dirname(pathname))
      .filter((name) => name.startsWith("openclaw-index-recovery-"));
  await expect(
    repairDoctorAsync(db, pathname, {
      label: "audit",
      assertCurrent() {
        if (recoveries().length > 0) {
          throw new Error("maintenance authority lost during backup");
        }
      },
    }),
  ).rejects.toThrow("maintenance authority lost during backup");
  expect(db.isTransaction).toBe(false);
  expect(image(db)).toEqual(before);
  expect(recoveries()).toHaveLength(1);
  using backup = new DatabaseSync(
    path.join(path.dirname(pathname), recoveries()[0]!, "database.sqlite"),
    { readOnly: true },
  );
  expect(image(backup)).toEqual(before);
});

it("does not create a backup for a clean async index inspection", async () => {
  const pathname = path.join(tempDirs.make("clean-index-inspection-"), "state.sqlite");
  using db = new DatabaseSync(pathname);
  db.exec("CREATE TABLE clean(value TEXT); INSERT INTO clean VALUES ('retained')");
  await expect(
    repairDoctorAsync(db, pathname, { label: "clean", assertCurrent() {} }),
  ).resolves.toEqual([]);
  expect(
    fs
      .readdirSync(path.dirname(pathname))
      .filter((name) => name.startsWith("openclaw-index-recovery-")),
  ).toEqual([]);
  expect(db.prepare("SELECT value FROM clean").get()).toEqual({ value: "retained" });
});

it("removes incomplete recovery output when its copy is cancelled", async () => {
  using state = fixture();
  const { pathname, db } = state;
  const before = image(db);
  const preparedRoots: string[] = [];
  const prepare = snapshots.prepareSqliteReadOnlyLocation;
  vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation").mockImplementation(async (...args) => {
    const prepared = await prepare(...args);
    const root = prepared.cleanupRoot ?? path.dirname(prepared.location);
    expect(fs.existsSync(root)).toBe(true);
    preparedRoots.push(root);
    return prepared;
  });
  const cancellation = new AbortController();
  const failure = new Error("controlled recovery copy cancellation");
  vi.spyOn(fileDescriptor, "copyFileHandle").mockImplementationOnce(async (_source, output) => {
    await output.write("incomplete backup");
    cancellation.abort(failure);
    throw failure;
  });
  await expect(
    withSqliteReadOnlyWorkerScope(
      () => repairDoctorAsync(db, pathname, { label: "audit", assertCurrent() {} }),
      { signal: cancellation.signal, deadlineOwnedByCaller: true },
    ),
  ).rejects.toThrow("controlled recovery copy cancellation");
  expect(image(db)).toEqual(before);
  expect(db.isTransaction).toBe(false);
  expect(
    fs
      .readdirSync(path.dirname(pathname))
      .filter((name) => name.startsWith("openclaw-index-recovery-")),
  ).toEqual([]);
  expect(preparedRoots).toHaveLength(1);
  for (const root of preparedRoots) {
    expect(fs.existsSync(root)).toBe(false);
  }
});

it.each([false, true])(
  "prepares the private recovery snapshot before publication (failure: %s)",
  async (fail) => {
    const directory = tempDirs.make("prepared-recovery-");
    const pathname = path.join(directory, "state.sqlite");
    using source = new DatabaseSync(pathname);
    source.exec("CREATE TABLE saved(value TEXT); INSERT INTO saved VALUES ('original')");
    let prepared = false;
    const backup = withSqliteReadOnlyWorkerScope(() =>
      backupDoctorSqliteRepair(pathname, "transcript-directives", {
        async prepareSnapshot(database) {
          expect(database.location()).not.toBe(pathname);
          await Promise.resolve();
          database.exec("PRAGMA journal_mode = WAL; UPDATE saved SET value = 'prepared'");
          prepared = true;
          if (fail) {
            throw new Error("snapshot preparation failed");
          }
        },
      }),
    );
    if (fail) {
      await expect(backup).rejects.toThrow("snapshot preparation failed");
      expect(
        fs
          .readdirSync(directory)
          .filter((name) => name.startsWith("openclaw-transcript-directives-recovery-")),
      ).toEqual([]);
    } else {
      const backupPath = await backup;
      using copy = new DatabaseSync(backupPath, { readOnly: true });
      expect(copy.prepare("SELECT value FROM saved").get()).toEqual({ value: "prepared" });
      expect(copy.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
      expect(fs.existsSync(`${backupPath}-wal`)).toBe(false);
    }
    expect(prepared).toBe(true);
    expect(source.prepare("SELECT value FROM saved").get()).toEqual({ value: "original" });
  },
);
