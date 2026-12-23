import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { readSessionOwnerColumnSupport } from "./session-accessor.sqlite-owner-projection.js";

/** Only empty owner columns prove absence: the projection also drops a partial or unknown owner. */
export function isSqliteSessionOwnerProvenAbsent(
  database: EngineConnection,
  sessionKey: string,
): boolean {
  const support = readSessionOwnerColumnSupport(database);
  if (support !== "complete") {
    // A store without any owner column can't hold an owner; an incomplete group can hide one.
    return support === "none";
  }
  const row = executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database)
      .selectFrom("session_nodes")
      .select(["owner_actor_type", "owner_actor_id"])
      .where("session_key", "=", sessionKey)
      .limit(1),
  ).rows[0];
  return row !== undefined && row.owner_actor_type === null && row.owner_actor_id === null;
}
