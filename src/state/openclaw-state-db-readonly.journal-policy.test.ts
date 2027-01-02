import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { recordBackupRunOutcome } from "./backup-run-records.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

it.skipIf(process.platform === "win32")(
  "keeps concurrent cold POSIX WAL reads from blocking rollback journal admission",
  { timeout: 30_000 },
  async ({ signal }) => {
    const root = tempDirs.make("state-read-journal-policy-");
    const env = { OPENCLAW_STATE_DIR: root, OPENCLAW_TEST_FAST: "1" };
    const options = { env };
    openOpenClawStateDatabase(options);
    await recordBackupRunOutcome({
      env,
      kind: "archive",
      archivePath: "/backups/retained.tar.gz",
      status: "ok",
      createdAt: 1,
    });
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    const pathname = resolveOpenClawStateSqlitePath(env);
    const seed = new DatabaseSync(pathname);
    try {
      seed.exec("PRAGMA journal_mode=WAL");
    } finally {
      seed.close();
    }
    const identity = fs.statSync(pathname, { bigint: true });
    expect([...fs.readFileSync(pathname).subarray(18, 20)]).toEqual([2, 2]);

    const preload = path.join(root, "rollback-filesystem.cjs");
    fs.writeFileSync(
      preload,
      `const fs = require("node:fs");
const original = fs.statfsSync;
fs.statfsSync = function(pathname, ...args) {
  const result = original.call(this, pathname, ...args);
  if (String(pathname).startsWith(${JSON.stringify(root)})) result.type = 0x01021997;
  return result;
};
require("node:module").syncBuiltinESMExports();
`,
    );
    const statfs = fs.statfsSync;
    vi.spyOn(fs, "statfsSync").mockImplementation((...args) => {
      const result = statfs(...args);
      if (String(args[0]).startsWith(root)) {
        result.type = 0x01021997;
      }
      return result;
    });
    for (const [name, value] of Object.entries(sqliteWorkerPreloadEnv(preload))) {
      vi.stubEnv(name, value);
    }

    const reads = await Promise.all(
      Array.from({ length: 3 }, () =>
        executeExistingOpenClawStateRead(options, { type: "backup.runs" }, { signal }),
      ),
    );
    for (const read of reads) {
      expect(read).toMatchObject({
        ok: true,
        runs: [{ archivePath: "/backups/retained.tar.gz", status: "ok" }],
      });
    }
    const writer = new DatabaseSync(pathname);
    try {
      expect(writer.prepare("PRAGMA journal_mode=DELETE").get()).toEqual({
        journal_mode: "delete",
      });
    } finally {
      writer.close();
    }
    const current = fs.statSync(pathname, { bigint: true });
    expect([current.dev, current.ino]).toEqual([identity.dev, identity.ino]);
  },
);
