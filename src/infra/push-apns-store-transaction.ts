import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";

type ApnsRegistrationDatabase = Pick<
  OpenClawStateKyselyDatabase,
  "apns_registrations" | "apns_registration_tombstones"
>;

export function nextApnsRegistrationVersion(
  nodeId: string,
  previousVersions: readonly number[],
  nowMs = Date.now(),
): number {
  let latest = -1;
  for (const version of previousVersions) {
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new Error(`invalid APNs registration version for node ${nodeId}`);
    }
    latest = Math.max(latest, version);
  }
  if (latest === Number.MAX_SAFE_INTEGER) {
    throw new Error(`APNs registration version exhausted for node ${nodeId}`);
  }
  return Math.max(nowMs, latest + 1);
}

export function readApnsRegistrationVersions(db: OpenClawStateDatabase["db"], nodeId: string) {
  const stateDb = getNodeSqliteKysely<ApnsRegistrationDatabase>(db);
  const currentRow = executeSqliteQueryTakeFirstSync(
    db,
    stateDb.selectFrom("apns_registrations").select("updated_at_ms").where("node_id", "=", nodeId),
  );
  const tombstone = executeSqliteQueryTakeFirstSync(
    db,
    stateDb
      .selectFrom("apns_registration_tombstones")
      .select("deleted_at_ms")
      .where("node_id", "=", nodeId),
  );
  return [currentRow?.updated_at_ms, tombstone?.deleted_at_ms].filter(
    (version): version is number => version !== undefined,
  );
}

export function clearApnsRegistrationFromDatabase(
  db: OpenClawStateDatabase["db"],
  nodeId: string,
  nowMs = Date.now(),
): boolean {
  const normalizedNodeId = nodeId.trim();
  if (!normalizedNodeId) {
    return false;
  }
  const stateDb = getNodeSqliteKysely<ApnsRegistrationDatabase>(db);
  const deleted = executeSqliteQueryTakeFirstSync(
    db,
    stateDb
      .deleteFrom("apns_registrations")
      .where("node_id", "=", normalizedNodeId)
      .returning("updated_at_ms"),
  );
  const tombstone = executeSqliteQueryTakeFirstSync(
    db,
    stateDb
      .selectFrom("apns_registration_tombstones")
      .select("deleted_at_ms")
      .where("node_id", "=", normalizedNodeId),
  );
  const previousVersions = [deleted?.updated_at_ms, tombstone?.deleted_at_ms].filter(
    (version): version is number => version !== undefined,
  );
  const deletedAtMs = nextApnsRegistrationVersion(normalizedNodeId, previousVersions, nowMs);
  executeSqliteQuerySync(
    db,
    stateDb
      .insertInto("apns_registration_tombstones")
      .values({ node_id: normalizedNodeId, deleted_at_ms: deletedAtMs })
      .onConflict((conflict) =>
        conflict.column("node_id").doUpdateSet({ deleted_at_ms: deletedAtMs }),
      ),
  );
  return deleted !== undefined;
}
