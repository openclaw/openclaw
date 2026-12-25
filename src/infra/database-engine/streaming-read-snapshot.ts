import { beginPostgresReadOnlyTransaction } from "../postgres-sync/transaction.js";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { beginEngineStoreReadSnapshot } from "./adapters.js";

export function beginStreamingReadSnapshot(db: EngineConnection): (success: boolean) => void {
  if (isPostgresSqlConnection(db)) {
    return beginPostgresReadOnlyTransaction(db, "stream");
  }
  const snapshot = beginEngineStoreReadSnapshot(db);
  return () => snapshot.close();
}
