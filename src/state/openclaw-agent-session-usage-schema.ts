import type { Generated } from "kysely";
import { sql } from "kysely";
import {
  getNodeSqliteKysely,
  executeSqliteQuerySync,
  sqliteStringSet,
} from "../infra/kysely-sync.js";
import type { SessionUsageRows } from "../infra/session-cost-usage-rows.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { readSqliteSchemaObjects } from "../infra/sqlite-schema-admission.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import type { DB } from "./openclaw-agent-db.generated.js";
import { ensureColumn, tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";

/**
 * Report usage per transcript source in quarter-hour rows, written with its rollup. The usage
 * writer creates these SQLite tables on first use; they are not part of the numeric agent schema.
 * PostgreSQL stores keep reading the packed quarter rows instead.
 */
export const SESSION_USAGE_TABLES = [
  "session_usage_sources",
  "session_usage_quarters",
  "session_usage_models",
  "session_usage_tools",
] as const;

/** Whether this store holds report usage rows yet (SQLite, after the first usage write). */
export function hasSessionUsageTables(db: EngineConnection): boolean {
  return (
    !isPostgresSqlConnection(db) && SESSION_USAGE_TABLES.every((table) => tableExists(db, table))
  );
}

/** Session entry fields the usage overview reads, in the order of the indexed facts array. */
export const SESSION_NODE_USAGE_FACT_FIELDS = [
  "sessionId",
  "updatedAt",
  "createdActor",
  "delivery",
  "modelProvider",
  "providerOverride",
  "model",
  "usageFamilySessionIds",
] as const;

/**
 * The overview's fields of one `session_nodes` row as a JSON array, or NULL when the row's
 * identity is unreadable (as `parseSqliteSessionEntryRecord` refuses it). The index below
 * stores it, so the overview reads it without the entry; a reader must use this exact text.
 */
const SESSION_NODE_USAGE_FACTS_SQL = `CASE WHEN json_valid(entry_json) AND json_type(entry_json, '$.sessionId') = 'text' AND json_type(entry_json, '$.updatedAt') IN ('integer', 'real') AND entry_json ->> '$.sessionId' = current_session_id AND entry_json ->> '$.updatedAt' = updated_at THEN json_array(${SESSION_NODE_USAGE_FACT_FIELDS.map((field) => `entry_json -> '$.${field}'`).join(", ")}) END`;
const SESSION_NODE_USAGE_FACTS = sql.raw(SESSION_NODE_USAGE_FACTS_SQL); // kysely-allow-raw: schema constant

/** The entry record of one `SESSION_NODE_USAGE_FACTS_SQL` value, before canonical admission. */
export function decodeSessionNodeUsageFacts(
  value: string,
): Record<string, unknown> & { sessionId: string; updatedAt: number } {
  const values: unknown[] = JSON.parse(value);
  const record: Record<string, unknown> = {};
  for (const [index, field] of SESSION_NODE_USAGE_FACT_FIELDS.entries()) {
    if (values[index] !== null) {
      record[field] = values[index];
    }
  }
  // SAFETY: SESSION_NODE_USAGE_FACTS_SQL is NULL unless sessionId is text and updatedAt a number.
  return record as Record<string, unknown> & { sessionId: string; updatedAt: number };
}

/**
 * Session rows' usage facts from `session_nodes_usage_creator` alone: the rows recording
 * history (`"history"`), or the rows whose current session is one of `sessionIds`.
 */
export function sessionNodeUsageFactsQuery(sessionIds: "history" | readonly string[]) {
  const where =
    sessionIds === "history"
      ? sql`json_type(facts, ${`$[${SESSION_NODE_USAGE_FACT_FIELDS.indexOf("usageFamilySessionIds")}]`}) = 'array'`
      : sql`facts ->> ${`$[${SESSION_NODE_USAGE_FACT_FIELDS.indexOf("sessionId")}]`} IN ${sqliteStringSet(sessionIds)}`;
  return /* kysely-allow-raw: the indexed facts expression is a schema constant. */ sql<{
    session_key: string;
    facts: string;
  }>`SELECT session_key, facts
    FROM (SELECT session_key, ${SESSION_NODE_USAGE_FACTS} AS facts FROM session_nodes)
    WHERE ${where}`;
}

const SESSION_USAGE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS session_usage_sources (
  source_id INTEGER PRIMARY KEY,
  rollup_key TEXT NOT NULL UNIQUE,
  pricing_fingerprint TEXT NOT NULL,
  rollup_updated_at INTEGER NOT NULL,
  rollup_facts TEXT,
  facts_updated_at INTEGER,
  session_id TEXT,
  checkpoint_mtime_ms INTEGER,
  checkpoint_generation TEXT,
  timed INTEGER,
  scanned_at INTEGER,
  applied_seq INTEGER,
  agent_id TEXT,
  created_actor_type TEXT,
  created_actor_id TEXT,
  private INTEGER,
  family_key TEXT
) STRICT;

-- quarter_time -1 holds usage without timestamps.
CREATE TABLE IF NOT EXISTS session_usage_quarters (
  source_id INTEGER NOT NULL,
  quarter_time INTEGER NOT NULL,
  first_offset_ms INTEGER NOT NULL,
  last_offset_ms INTEGER NOT NULL,
  input REAL NOT NULL,
  output REAL NOT NULL,
  cache_read REAL NOT NULL,
  cache_write REAL NOT NULL,
  total_tokens REAL NOT NULL,
  total_cost REAL NOT NULL,
  input_cost REAL NOT NULL,
  output_cost REAL NOT NULL,
  cache_read_cost REAL NOT NULL,
  cache_write_cost REAL NOT NULL,
  missing_cost_entries INTEGER NOT NULL,
  cache_unmeasured_input REAL NOT NULL,
  messages_total INTEGER NOT NULL,
  messages_user INTEGER NOT NULL,
  messages_assistant INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  tool_results INTEGER NOT NULL,
  errors INTEGER NOT NULL,
  latency_count INTEGER NOT NULL,
  latency_sum REAL NOT NULL,
  latency_min REAL NOT NULL,
  latency_max REAL NOT NULL,
  latency_p95 REAL NOT NULL,
  timed_ms REAL NOT NULL,
  timed_tokens REAL NOT NULL,
  timed_cost REAL NOT NULL,
  PRIMARY KEY (source_id, quarter_time),
  FOREIGN KEY (source_id) REFERENCES session_usage_sources(source_id) ON DELETE CASCADE
) STRICT;

-- Range totals read this index alone: a report sums a time range without visiting the table.
CREATE INDEX IF NOT EXISTS session_usage_quarters_by_time ON session_usage_quarters (
  quarter_time, source_id, input, output, cache_read, cache_write, total_tokens, total_cost,
  input_cost, output_cost, cache_read_cost, cache_write_cost, missing_cost_entries,
  cache_unmeasured_input
);

-- Empty strings stand for a missing provider or model.
CREATE TABLE IF NOT EXISTS session_usage_models (
  source_id INTEGER NOT NULL,
  quarter_time INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  calls INTEGER NOT NULL,
  input REAL NOT NULL,
  output REAL NOT NULL,
  cache_read REAL NOT NULL,
  cache_write REAL NOT NULL,
  total_tokens REAL NOT NULL,
  total_cost REAL NOT NULL,
  input_cost REAL NOT NULL,
  output_cost REAL NOT NULL,
  cache_read_cost REAL NOT NULL,
  cache_write_cost REAL NOT NULL,
  missing_cost_entries INTEGER NOT NULL,
  cache_unmeasured_input REAL NOT NULL,
  PRIMARY KEY (source_id, quarter_time, provider, model),
  FOREIGN KEY (source_id, quarter_time)
    REFERENCES session_usage_quarters(source_id, quarter_time) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS session_usage_tools (
  source_id INTEGER NOT NULL,
  quarter_time INTEGER NOT NULL,
  tool TEXT NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (source_id, quarter_time, tool),
  FOREIGN KEY (source_id, quarter_time)
    REFERENCES session_usage_quarters(source_id, quarter_time) ON DELETE CASCADE
) STRICT;

-- The overview reads every session's usage facts from this index alone, never the entry.
CREATE INDEX IF NOT EXISTS session_nodes_usage_creator ON session_nodes (
  session_key, (${SESSION_NODE_USAGE_FACTS_SQL})
);
`;

const ensureNativeSessionUsageSchema = createSqliteSchemaEnsurer(() => SESSION_USAGE_TABLES_SQL, {
  tables: SESSION_USAGE_TABLES,
  indexes: ["session_usage_quarters_by_time", "session_nodes_usage_creator"],
});

const warmedStores = new WeakSet<object>();

/**
 * Run before a write transaction that may install the tables: on a store without the facts
 * index, read every entry its build reads, holding no lock, so the build under the write lock
 * reads cached pages. Appends wait for that lock only up to the busy timeout.
 */
export function readSessionUsageIndexInputs(db: EngineConnection): void {
  if (isPostgresSqlConnection(db) || warmedStores.has(db)) {
    return;
  }
  warmedStores.add(db);
  if (
    readSqliteSchemaObjects(db).some(
      (row) => row.type === "index" && row.name === "session_nodes_usage_creator",
    )
  ) {
    return;
  }
  const kysely = getNodeSqliteKysely<DB>(db);
  const facts = sql`(SELECT count(${SESSION_NODE_USAGE_FACTS}) FROM session_nodes)`;
  executeSqliteQuerySync(db, kysely.selectFrom(facts.as("q")).selectAll());
}

/**
 * Facts promoted to source columns. The rollup facts (checkpoint, `applied_seq`) count only
 * while `facts_updated_at` equals `rollup_updated_at`: a build that upserts the source without
 * them leaves an older stamp behind. The session facts (agent, creator, private, family) are
 * owned by the session entry writer and keep their last value when the session goes away.
 */
const SESSION_USAGE_SOURCE_FACT_COLUMNS = [
  "facts_updated_at INTEGER",
  "session_id TEXT",
  "checkpoint_mtime_ms INTEGER",
  "checkpoint_generation TEXT",
  "timed INTEGER",
  "scanned_at INTEGER",
  // Highest transcript `seq` the source's rows include, within `checkpoint_generation`.
  "applied_seq INTEGER",
  "agent_id TEXT",
  "created_actor_type TEXT",
  "created_actor_id TEXT",
  "private INTEGER",
  "family_key TEXT",
] as const;

/**
 * Whether this store keeps report usage rows. Installs the SQLite tables in the caller's
 * write transaction on first use, and the columns added since on tables created before
 * them; all follow that transaction's commit or rollback. PostgreSQL stores have none.
 * Returns whether this call added the fact columns, so the caller fills them once.
 */
export function ensureSessionUsageTables(db: EngineConnection): { factsAdded: boolean } | false {
  if (isPostgresSqlConnection(db)) {
    return false;
  }
  ensureNativeSessionUsageSchema(db);
  ensureColumn(db, "session_usage_sources", "rollup_facts TEXT");
  let factsAdded = false;
  for (const column of SESSION_USAGE_SOURCE_FACT_COLUMNS) {
    factsAdded = ensureColumn(db, "session_usage_sources", column) || factsAdded;
  }
  return { factsAdded };
}

/** Session facts a usage source keeps (`bindSessionUsageSourceFacts`). */
export type SessionUsageSourceFacts = {
  agent_id: string | null;
  created_actor_type: string | null;
  created_actor_id: string | null;
  private: 0 | 1;
  family_key: string;
};

type Owned<T> = T & { source_id: number };
/** First-use SQLite tables outside the generated agent schema (`ensureSessionUsageTables`). */
export type UsageTablesDatabase = Pick<DB, "cache_entries"> & {
  session_usage_sources: {
    source_id: Generated<number>;
    rollup_key: string;
    pricing_fingerprint: string;
    rollup_updated_at: number;
    rollup_facts: string | null;
  } & SourceFactColumns;
  session_usage_quarters: Owned<SessionUsageRows["quarters"][number]>;
  session_usage_models: Owned<SessionUsageRows["models"][number]>;
  session_usage_tools: Owned<SessionUsageRows["tools"][number]>;
};
/** Fact columns (`ensureSessionUsageTables`). This build's writer sets the rollup facts with
 * every row write and the session facts once, from the session's entry. */
type SourceFactColumns = {
  facts_updated_at: number | null;
  session_id: string | null;
  checkpoint_mtime_ms: number | null;
  checkpoint_generation: string | null;
  applied_seq: number | null;
  timed: number | null;
  scanned_at: number | null;
} & { [Column in keyof SessionUsageSourceFacts]: SessionUsageSourceFacts[Column] | null };

type SourceFactsDatabase = Pick<DB, "session_windows"> & {
  session_usage_sources: Partial<SessionUsageSourceFacts> & { session_id: string | null };
};

/**
 * Set the session facts on every usage source of a session key's windows, in the caller's
 * write transaction. Stores without usage rows (or without these columns yet) are left
 * alone: the usage writer fills the facts when it adds them.
 */
export function writeSessionUsageSourceFacts(
  db: EngineConnection,
  sessionKey: string,
  facts: SessionUsageSourceFacts,
): void {
  if (isPostgresSqlConnection(db) || !tableHasColumn(db, "session_usage_sources", "family_key")) {
    return;
  }
  const kysely = getNodeSqliteKysely<SourceFactsDatabase>(db);
  executeSqliteQuerySync(
    db,
    kysely
      .updateTable("session_usage_sources")
      .set(facts)
      .where("session_id", "in", (eb) =>
        eb.selectFrom("session_windows").select("session_id").where("session_key", "=", sessionKey),
      ),
  );
}
