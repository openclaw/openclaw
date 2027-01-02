import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  readMainDatabasePosixLocks,
  readSqliteShmPosixLocks,
} from "../../infra/sqlite-posix-locks.test-support.js";
import { readSessionFileDownloadWindow } from "./session-file-download.js";
import { readWorkspaceFile, readWorkspaceFilePrefix, updateWorkspaceFile } from "./workspace-fs.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runs = it.skipIf(process.platform !== "linux" && process.platform !== "darwin");

async function withLiveDatabase(
  run: (live: { directory: string; expectLocksHeld: () => void }) => Promise<void>,
) {
  const directory = tempDirs.make("workspace-fs-sqlite-locks-");
  const databasePath = path.join(directory, "openclaw.sqlite");
  const database = openNodeSqliteDatabase(databasePath);
  try {
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE entry(id); INSERT INTO entry VALUES(1)");
    const mainLocks = readMainDatabasePosixLocks(databasePath);
    const shmLocks = readSqliteShmPosixLocks(`${databasePath}-shm`);
    expect(mainLocks).toHaveLength(1);
    expect(shmLocks).toHaveLength(1);
    await run({
      directory,
      expectLocksHeld: () => {
        expect(readMainDatabasePosixLocks(databasePath)).toEqual(mainLocks);
        expect(readSqliteShmPosixLocks(`${databasePath}-shm`)).toEqual(shmLocks);
      },
    });
  } finally {
    database.close();
  }
}

runs.each(["openclaw.sqlite", "openclaw.sqlite-wal", "openclaw.sqlite-shm"])(
  "keeps live database locks while previewing and downloading %s",
  async (name) => {
    await withLiveDatabase(async ({ directory, expectLocksHeld }) => {
      const { size } = fs.statSync(path.join(directory, name));
      const preview = await readWorkspaceFile(directory, name);
      expectLocksHeld();
      expect(preview).toMatchObject({ canonicalPath: name, stat: { size } });

      const prefix = await readWorkspaceFilePrefix(directory, name, 16);
      expectLocksHeld();
      expect(prefix).toMatchObject({ canonicalPath: name, stat: { size } });

      expect(await readWorkspaceFile(directory, name, { maxBytes: 1 })).toBe("too-large");
      expectLocksHeld();

      expect(await updateWorkspaceFile(directory, name, "text", undefined)).toEqual({
        status: "unsafe",
      });
      expectLocksHeld();

      const session = { root: directory, files: [], path: name, assertCurrent() {} };
      const metadata = await readSessionFileDownloadWindow(session);
      expectLocksHeld();
      assert(metadata.status === "ok");
      const download = await readSessionFileDownloadWindow({
        ...session,
        offset: 0,
        identity: metadata.identity,
      });
      expectLocksHeld();
      assert(download.status === "ok");
      expect(Buffer.from(download.data, "base64")).toHaveLength(size);
    });
  },
);

runs("keeps live database locks when a hardlink to the database is refused", async () => {
  await withLiveDatabase(async ({ directory, expectLocksHeld }) => {
    fs.linkSync(path.join(directory, "openclaw.sqlite"), path.join(directory, "notes.txt"));
    expect(await readWorkspaceFile(directory, "notes.txt")).toBeUndefined();
    expectLocksHeld();
    expect(await readWorkspaceFilePrefix(directory, "notes.txt", 16)).toBeUndefined();
    expectLocksHeld();
  });
});
