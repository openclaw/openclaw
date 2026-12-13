import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readInheritedThrough } from "../config/sessions/transcript-header.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import type { EngineConnection } from "./sql-connection.js";

type CacheDatabase = Pick<DB, "cache_entries">;

/**
 * Builds before this one charged a forked session again for the history it copied, so stored
 * usage of a live fork can count its source's turns twice. Every refresh that lists all
 * sources recounts each live fork from its transcript until one completes; this row then
 * records that the recount finished for the agent database.
 */
const FORK_RECOUNT_SCOPE = "session-cost-usage-fork-recount";
const FORK_RECOUNT_KEY = "inherited-history-v1";

/** Whether a transcript's first event marks it as a fork of history another source counts. */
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

/** Records the completed recount, after every recounted source committed. */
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
