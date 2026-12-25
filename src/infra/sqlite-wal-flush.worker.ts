import { workerData } from "node:worker_threads";
import { openPrivateNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { flushSqliteWal } from "./sqlite-wal-checkpoint.js";

const databasePath: string = workerData;
const database = openPrivateNodeSqliteDatabase(resolveExistingSqliteFileUri(databasePath));
try {
  flushSqliteWal(database);
} finally {
  database.close();
}
