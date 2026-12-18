import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { applySqlitePerformancePragmas, resolveSqlitePerformancePragmas } from "./sqlite-wal.js";

const GIB = 1024 ** 3;

describe("SQLite performance PRAGMA scaling", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("leaves defaults untouched for :memory: and constrained hosts under 8 GiB", () => {
    expect(
      resolveSqlitePerformancePragmas({
        databasePath: ":memory:",
        platform: "linux",
        totalMemoryBytes: 128 * GIB,
        constrainedMemoryBytes: 0,
      }),
    ).toEqual({});
    expect(
      resolveSqlitePerformancePragmas({
        databasePath: "/tmp/test.sqlite",
        platform: "linux",
        totalMemoryBytes: 64 * GIB,
        constrainedMemoryBytes: 4 * GIB,
      }),
    ).toEqual({});
  });

  it("scales cache_size and mmap_size for medium and large POSIX hosts and omits mmap on win32", () => {
    const dir = tempDirs.make("openclaw-sqlite-perf-pragma-");
    const dbPath = path.join(dir, "state.sqlite");
    fs.writeFileSync(dbPath, "");

    expect(
      resolveSqlitePerformancePragmas({
        databasePath: dbPath,
        journalPolicy: "wal",
        platform: "linux",
        totalMemoryBytes: 16 * GIB,
        constrainedMemoryBytes: 0,
      }),
    ).toEqual({
      cacheSizeKiB: 16_384,
      mmapSizeBytes: 256 * 1024 * 1024,
    });

    expect(
      resolveSqlitePerformancePragmas({
        databasePath: dbPath,
        journalPolicy: "wal",
        platform: "linux",
        totalMemoryBytes: 256 * GIB,
        constrainedMemoryBytes: 0,
      }),
    ).toEqual({
      cacheSizeKiB: 65_536,
      mmapSizeBytes: 2 * GIB,
    });

    expect(
      resolveSqlitePerformancePragmas({
        databasePath: dbPath,
        journalPolicy: "rollback",
        platform: "linux",
        totalMemoryBytes: 256 * GIB,
        constrainedMemoryBytes: 0,
      }),
    ).toEqual({
      cacheSizeKiB: 65_536,
    });

    expect(
      resolveSqlitePerformancePragmas({
        databasePath: dbPath,
        journalPolicy: "wal",
        platform: "win32",
        totalMemoryBytes: 128 * GIB,
        constrainedMemoryBytes: 0,
      }),
    ).toEqual({
      cacheSizeKiB: 65_536,
    });
  });

  it("applies resolved cache_size to a real file-backed SQLite database", () => {
    const dir = tempDirs.make("openclaw-sqlite-perf-apply-");
    const dbPath = path.join(dir, "agent.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      const before = db.prepare("PRAGMA cache_size").get() as { cache_size?: number } | undefined;
      const expected = resolveSqlitePerformancePragmas({
        databasePath: dbPath,
        journalPolicy: "wal",
      });
      applySqlitePerformancePragmas(db, { databasePath: dbPath, journalPolicy: "wal" });
      const after = db.prepare("PRAGMA cache_size").get() as { cache_size?: number } | undefined;
      expect(after?.cache_size).toBe(
        expected.cacheSizeKiB !== undefined ? -expected.cacheSizeKiB : before?.cache_size,
      );
    } finally {
      db.close();
    }
  });
});
