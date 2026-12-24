import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { readInheritedThrough } from "../config/sessions/transcript-header.js";
import { getTranscriptKysely } from "../config/sessions/transcript-v2-reads.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { executeSqliteQuerySync } from "./kysely-sync.js";
import type { EngineConnection } from "./sql-connection.js";

type CacheDatabase = Pick<DB, "cache_entries">;

const FORK_RECOUNT_SCOPE = "session-cost-usage-fork-recount";
const FORK_RECOUNT_KEY = "inherited-history-v1";

export function isInheritedHistoryHeader(event: unknown): boolean {
  return isRecord(event) && event.type === "session" && readInheritedThrough(event).length > 0;
}

export function liveForkHeadersQuery(db: EngineConnection) {
  return (
    getSessionKysely(db)
      .selectFrom("session_windows as window")
      .leftJoin("session_transcript_cold_archives as cold", "cold.session_id", "window.session_id")
      // Keep windows outermost so SQLite seeks (session_id, seq) even without planner statistics.
      .crossJoin("transcript_events as header")
      .whereRef("header.session_id", "=", "window.session_id")
      .where("header.seq", "=", 0)
      .select(["window.session_id", "header.event_json"])
      .where("cold.session_id", "is", null)
      .where("header.event_json", "like", '%"inheritedThrough"%')
  );
}

export function readForkRecountCompleteInDatabase(db: EngineConnection): boolean {
  return (
    executeSqliteQuerySync(
      db,
      getTranscriptKysely<CacheDatabase>(db)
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
    getTranscriptKysely<CacheDatabase>(db)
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
