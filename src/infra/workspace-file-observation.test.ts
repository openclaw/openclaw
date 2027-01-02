import fs from "node:fs";
import path from "node:path";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runFsSafeFilesystemTask } from "./fs-safe-filesystem-worker.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import {
  readMainDatabasePosixLocks,
  readSqliteShmPosixLocks,
} from "./sqlite-posix-locks.test-support.js";
import { observeWorkspacePath } from "./workspace-file-observation.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runs = it.skipIf(process.platform !== "linux" && process.platform !== "darwin");

runs("probe keeps POSIX locks on a live database and its sidecars", async () => {
  const directory = tempDirs.make("workspace-file-probe-lock-");
  const databasePath = path.join(directory, "openclaw.sqlite");
  const database = openNodeSqliteDatabase(databasePath);
  try {
    database.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE entry(id); INSERT INTO entry(id) VALUES(1)",
    );
    const held = readMainDatabasePosixLocks(databasePath);
    const shmHeld = readSqliteShmPosixLocks(`${databasePath}-shm`);
    expect(held.length).toBeGreaterThan(0);
    expect(shmHeld.length).toBeGreaterThan(0);
    for (const target of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
      const direct = await observeWorkspacePath({
        type: "probe-workspace-file",
        nativeMode: getFsSafeNativeConfig().mode,
        path: target,
      });
      expect(direct).toEqual({
        type: "probe-workspace-file",
        stat: { size: expect.any(Number), mtimeMs: expect.any(Number) },
      });
      expect(readMainDatabasePosixLocks(databasePath)).toEqual(held);
      expect(readSqliteShmPosixLocks(`${databasePath}-shm`)).toEqual(shmHeld);
    }
    const reply = await runFsSafeFilesystemTask({
      type: "probe-workspace-file",
      nativeMode: getFsSafeNativeConfig().mode,
      rootDir: directory,
      path: "openclaw.sqlite",
    });
    expect(reply).toEqual({
      type: "probe-workspace-file",
      stat: { size: expect.any(Number), mtimeMs: expect.any(Number) },
    });
    expect(readMainDatabasePosixLocks(databasePath)).toEqual(held);
    expect(readSqliteShmPosixLocks(`${databasePath}-shm`)).toEqual(shmHeld);
  } finally {
    if (database.isOpen) {
      database.close();
    }
  }
});

runs("confirms a readable POSIX file without opening it in the caller", async () => {
  const directory = tempDirs.make("workspace-file-probe-readable-");
  const file = path.join(directory, "readable.txt");
  fs.writeFileSync(file, "readable");
  expect(
    await observeWorkspacePath({
      type: "probe-workspace-file",
      nativeMode: getFsSafeNativeConfig().mode,
      rootDir: directory,
      path: "readable.txt",
    }),
  ).toEqual({
    type: "probe-workspace-file",
    stat: { size: expect.any(Number), mtimeMs: expect.any(Number) },
  });
});

runs("reports unavailable for a missing file", async () => {
  const directory = tempDirs.make("workspace-file-probe-missing-");
  expect(
    await observeWorkspacePath({
      type: "probe-workspace-file",
      nativeMode: getFsSafeNativeConfig().mode,
      rootDir: directory,
      path: "missing.txt",
    }),
  ).toEqual({ type: "probe-workspace-file", stat: undefined });
});

it.each(["win32", "linux"] as const)(
  "skips an expired probe before opening the file on %s",
  async (platform) => {
    const directory = tempDirs.make("workspace-file-probe-expired-");
    fs.writeFileSync(path.join(directory, "readable.txt"), "readable");
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    expect(
      await observeWorkspacePath({
        type: "probe-workspace-file",
        nativeMode: getFsSafeNativeConfig().mode,
        rootDir: directory,
        path: "readable.txt",
        deadline: performance.timeOrigin + performance.now() - 1,
      }),
    ).toEqual({ type: "probe-workspace-file", retryable: true });
  },
);
