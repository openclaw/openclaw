import { workerData } from "node:worker_threads";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import { flushSqliteWal } from "./sqlite-wal-checkpoint.js";
import { guardSqliteWalWriteback } from "./sqlite-wal.js";

const databasePath: string = workerData;
const database = openNodeSqliteDatabase(resolveExistingSqliteFileUri(databasePath));
try {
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
