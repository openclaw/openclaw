import { withMaintenanceOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly-reuse.js";
import type { EngineConnection } from "./sql-connection.js";
import { openSqliteReadOnlyDatabase } from "./sqlite-snapshot-source.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";

/** Inspect synchronously; the maintenance owner or this helper owns connection cleanup. */
export async function withSqliteReadOnlyInspection<T>(
  pathname: string,
  inspect: (db: EngineConnection) => T,
): Promise<T> {
  const reused = withMaintenanceOpenClawStateDatabaseReadOnly(
    ({ db }) => runSqliteReadSnapshotSync(db, () => inspect(db)),
    pathname,
  );
  if (reused.reused) {
    return reused.value;
  }
  using db = openSqliteReadOnlyDatabase(pathname);
  return runSqliteReadSnapshotSync(db, () => inspect(db));
}
