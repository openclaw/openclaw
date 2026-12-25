import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as hostMemory from "./host-memory.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { withCreatedSqliteFiles } from "./sqlite-database-admission-descriptor.js";
import { applySqlitePerformancePragmas } from "./sqlite-wal.js";

const GIB = 1024 ** 3;
const originalPlatform = process.platform;

function withHostEnvironment<T>(
  env: {
    platform: NodeJS.Platform;
    totalMemoryBytes: number;
    constrainedMemoryBytes: number;
  },
  fn: () => T,
): T {
  const totalMemSpy = vi.spyOn(os, "totalmem").mockReturnValue(env.totalMemoryBytes);
  const limitSpy = vi
    .spyOn(hostMemory, "readProcessMemoryLimitBytes")
    .mockReturnValue(env.constrainedMemoryBytes);
  Object.defineProperty(process, "platform", { value: env.platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    limitSpy.mockRestore();
    totalMemSpy.mockRestore();
  }
}

function captureAppliedPragmas(
  db: DatabaseSync,
  options?: Parameters<typeof applySqlitePerformancePragmas>[1],
): string[] {
  const statements: string[] = [];
  const execSpy = vi.spyOn(db, "exec").mockImplementation((sql: string) => {
    statements.push(sql);
  });
  try {
    applySqlitePerformancePragmas(db, options);
  } finally {
    execSpy.mockRestore();
  }
  return statements;
}

describe("SQLite performance PRAGMA scaling", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("leaves defaults untouched for :memory: and constrained hosts under 8 GiB", () => {
    const memoryDb = new DatabaseSync(":memory:");
    try {
      const memoryStatements = withHostEnvironment(
        { platform: "linux", totalMemoryBytes: 128 * GIB, constrainedMemoryBytes: 0 },
        () => captureAppliedPragmas(memoryDb, { databasePath: ":memory:", journalPolicy: "wal" }),
      );
      expect(memoryStatements).toEqual([]);
    } finally {
      memoryDb.close();
    }

    const dir = tempDirs.make("openclaw-sqlite-perf-constrained-");
    const dbPath = path.join(dir, "constrained.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      const before = db.prepare("PRAGMA cache_size").get() as { cache_size?: number } | undefined;
      withHostEnvironment(
        { platform: "linux", totalMemoryBytes: 64 * GIB, constrainedMemoryBytes: 4 * GIB },
        () => applySqlitePerformancePragmas(db, { databasePath: dbPath, journalPolicy: "wal" }),
      );
      const after = db.prepare("PRAGMA cache_size").get() as { cache_size?: number } | undefined;
      expect(after?.cache_size).toBe(before?.cache_size);
    } finally {
      db.close();
    }
  });

  it("scales cache_size and mmap_size for medium and large POSIX hosts and omits mmap on win32 or non-WAL", () => {
    const dir = tempDirs.make("openclaw-sqlite-perf-pragma-");
    const dbPath = path.join(dir, "state.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      expect(
        withHostEnvironment(
          { platform: "linux", totalMemoryBytes: 16 * GIB, constrainedMemoryBytes: 0 },
          () => captureAppliedPragmas(db, { databasePath: dbPath, journalPolicy: "wal" }),
        ),
      ).toEqual(["PRAGMA cache_size = -16384;", `PRAGMA mmap_size = ${256 * 1024 * 1024};`]);

      expect(
        withHostEnvironment(
          { platform: "linux", totalMemoryBytes: 256 * GIB, constrainedMemoryBytes: 0 },
          () => captureAppliedPragmas(db, { databasePath: dbPath, journalPolicy: "wal" }),
        ),
      ).toEqual(["PRAGMA cache_size = -65536;", `PRAGMA mmap_size = ${2 * GIB};`]);

      expect(
        withHostEnvironment(
          { platform: "linux", totalMemoryBytes: 256 * GIB, constrainedMemoryBytes: 0 },
          () => captureAppliedPragmas(db, { databasePath: dbPath, journalPolicy: "rollback" }),
        ),
      ).toEqual(["PRAGMA cache_size = -65536;"]);

      expect(
        withHostEnvironment(
          { platform: "linux", totalMemoryBytes: 256 * GIB, constrainedMemoryBytes: 0 },
          () => captureAppliedPragmas(db, { databasePath: dbPath }),
        ),
      ).toEqual(["PRAGMA cache_size = -65536;"]);

      expect(
        withHostEnvironment(
          { platform: "win32", totalMemoryBytes: 128 * GIB, constrainedMemoryBytes: 0 },
          () => captureAppliedPragmas(db, { databasePath: dbPath, journalPolicy: "wal" }),
        ),
      ).toEqual(["PRAGMA cache_size = -65536;"]);
    } finally {
      db.close();
    }
  });

  it("keeps mapped reads off only for files created in the observed first-write scope", async () => {
    const dir = tempDirs.make("openclaw-sqlite-first-write-");
    const fresh = path.join(dir, "new.sqlite");
    const capture = (db: DatabaseSync) =>
      withHostEnvironment(
        { platform: "darwin", totalMemoryBytes: 16 * GIB, constrainedMemoryBytes: 0 },
        () => captureAppliedPragmas(db, { journalPolicy: "wal" }),
      );
    const ordinary = ["PRAGMA cache_size = -16384;", "PRAGMA mmap_size = 268435456;"];
    using retained = openNodeSqliteDatabase(path.join(dir, "retained.sqlite"));
    await withCreatedSqliteFiles(async () => {
      using created = openNodeSqliteDatabase(fresh);
      expect(capture(created)).toEqual(["PRAGMA cache_size = -16384;", "PRAGMA mmap_size = 0;"]);
      expect(capture(retained)).toEqual(ordinary);
    });
    using later = openNodeSqliteDatabase(fresh);
    expect(capture(later)).toEqual(ordinary);
  });

  it("keeps the connection usable when optional cache tuning is rejected", () => {
    const dir = tempDirs.make("openclaw-sqlite-perf-rejected-");
    const dbPath = path.join(dir, "state.sqlite");
    const db = new DatabaseSync(dbPath);
    const exec = vi.spyOn(db, "exec").mockImplementationOnce(() => {
      throw new Error("Optional cache tuning rejected");
    });
    try {
      expect(() =>
        withHostEnvironment(
          { platform: "linux", totalMemoryBytes: 16 * GIB, constrainedMemoryBytes: 0 },
          () => applySqlitePerformancePragmas(db, { databasePath: dbPath, journalPolicy: "wal" }),
        ),
      ).not.toThrow();
      expect(db.prepare("SELECT 1 AS ready").get()).toEqual({ ready: 1 });
    } finally {
      exec.mockRestore();
      db.close();
    }
  });

  it("applies resolved cache_size to a real file-backed SQLite database", () => {
    const dir = tempDirs.make("openclaw-sqlite-perf-apply-");
    const dbPath = path.join(dir, "agent.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      withHostEnvironment(
        { platform: "linux", totalMemoryBytes: 128 * GIB, constrainedMemoryBytes: 0 },
        () => applySqlitePerformancePragmas(db, { databasePath: dbPath, journalPolicy: "wal" }),
      );
      const after = db.prepare("PRAGMA cache_size").get() as { cache_size?: number } | undefined;
      expect(after?.cache_size).toBe(-65_536);
    } finally {
      db.close();
    }
  });
});
