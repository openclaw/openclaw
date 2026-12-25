import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "./node-sqlite.js";
import { readSqliteUserVersion } from "./sqlite-user-version.js";
import type { WalTick, WalTickResult } from "./sqlite-wal-tick.js";
import { checkpointAgentWalTick, guardSqliteWalWriteback } from "./sqlite-wal.js";
import { assertExistingDatabaseIdentity } from "./sqlite-worker-identity.js";
import { serveWorkerTasks } from "./worker-task-server.js";

serveWorkerTasks<WalTickResult, WalTick>((input) => {
  const { canonicalPath, key, birthtime } = input.identity;
  assertExistingDatabaseIdentity(canonicalPath, key, birthtime);
  const db = openNodeSqliteDatabase(resolveExistingSqliteFileUri(canonicalPath), { timeout: 0 });
  try {
    const sidecars = guardSqliteWalWriteback(db, { databasePath: canonicalPath });
    readSqliteUserVersion(db);
    assertExistingDatabaseIdentity(canonicalPath, key, birthtime);
    return checkpointAgentWalTick(db, input, sidecars.check);
  } finally {
    db.close();
  }
});
