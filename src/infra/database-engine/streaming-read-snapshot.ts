import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { beginEngineStoreReadSnapshot } from "./adapters.js";

export function beginStreamingReadSnapshot(db: EngineConnection): (success: boolean) => void {
  const snapshot = beginEngineStoreReadSnapshot(db);
  return (success) => {
    try {
      if (success && isPostgresSqlConnection(db) && db.isTransaction) {
        // sqlite-allow-raw: Complete the PostgreSQL stream before the adapter releases any open snapshot.
        db.exec("COMMIT");
      }
    } finally {
      snapshot.close();
    }
  };
}
