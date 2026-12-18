import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readInheritedThrough } from "../config/sessions/transcript-header.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import type { EngineConnection } from "./sql-connection.js";

type CacheDatabase = Pick<DB, "cache_entries">;

const FORK_RECOUNT_SCOPE = "session-cost-usage-fork-recount";
const FORK_RECOUNT_KEY = "inherited-history-v1";

export function isInheritedHistoryHeader(event: unknown): boolean {
  return isRecord(event) && event.type === "session" && readInheritedThrough(event).length > 0;
}

export function readForkRecountCompleteInDatabase(db: EngineConnection): boolean {
  return (
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<CacheDatabase>(db)
        .selectFrom("cache_entries")
        .select("key")
        .where("scope", "=", FORK_RECOUNT_SCOPE)
        .where("key", "=", FORK_RECOUNT_KEY),
    ).rows.length > 0
  );
}

export function writeForkRecountCompleteInDatabase(db: EngineConnection, completedAt: number) {
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<CacheDatabase>(db)
      .insertInto("cache_entries")
      .values({
        scope: FORK_RECOUNT_SCOPE,
        key: FORK_RECOUNT_KEY,
        value_json: JSON.stringify({ completedAt }),
        blob: null,
        expires_at: null,
        updated_at: completedAt,
      })
      .onConflict((conflict) => conflict.columns(["scope", "key"]).doNothing()),
  );
}
