import { workerData } from "node:worker_threads";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import { flushSqliteWal } from "./sqlite-wal-checkpoint.js";
import { guardSqliteWalWriteback } from "./sqlite-wal.js";
import {
  assertExistingDatabaseIdentity,
  type DatabasePathIdentity,
} from "./sqlite-worker-identity.js";

const { canonicalPath: databasePath, key, birthtime }: DatabasePathIdentity = workerData;
const database = openNodeSqliteDatabase(resolveExistingSqliteFileUri(databasePath));
try {
  assertExistingDatabaseIdentity(databasePath, key, birthtime);
  const sidecars = guardSqliteWalWriteback(database, {
    databasePath,
    databaseLabel: "openclaw-agent",
  });
  // SQLite locks the database on the first read; until then another close can delete the log.
  readSqliteUserVersion(database);
  flushSqliteWal(database, sidecars.check);
} finally {
  database.close();
}
