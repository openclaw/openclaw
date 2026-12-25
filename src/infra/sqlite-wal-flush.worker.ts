import { workerData } from "node:worker_threads";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { flushSqliteWal } from "./sqlite-wal-checkpoint.js";
import { guardSqliteWalWriteback } from "./sqlite-wal.js";

const databasePath: string = workerData;
const database = openNodeSqliteDatabase(resolveExistingSqliteFileUri(databasePath));
try {
  const sidecars = guardSqliteWalWriteback(database, {
    databasePath,
    databaseLabel: "openclaw-agent",
  });
  // sqlite-allow-raw -- The first read takes the shared lock that keeps other closes from removing the log.
  database.prepare("PRAGMA schema_version;").get();
  flushSqliteWal(database, sidecars.check);
} finally {
  database.close();
}
