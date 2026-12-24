import type { Generated } from "kysely";
import { expressionBuilder, sql } from "kysely";
import { engineIndexHint } from "../infra/database-engine/index-hint.js";
import { jsonArrayTextElement } from "../infra/database-engine/json-values.js";
import {
  getNodeSqliteKysely,
  executeSqliteQuerySync,
  sqliteStringSet,
} from "../infra/kysely-sync.js";
import type { SessionUsageRows } from "../infra/session-cost-usage-rows.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { readSqliteSchemaObjects } from "../infra/sqlite-schema-admission.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import type { DB } from "./openclaw-agent-db.generated.js";
import { ensureColumn, tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";

export const SESSION_USAGE_TABLES = [
  "session_usage_sources",
  "session_usage_quarters",
  "session_usage_models",
  "session_usage_tools",
] as const;

export function hasSessionUsageTables(db: EngineConnection): boolean {
  return (
    !isPostgresSqlConnection(db) && SESSION_USAGE_TABLES.every((table) => tableExists(db, table))
  );
}

export const SESSION_NODE_USAGE_RESTRICTED_INDEX = "idx_agent_session_nodes_usage_restricted";

const SESSION_NODE_USAGE_RESTRICTED_KIND_SQL =
  "CASE WHEN json_valid(entry_json) AND json_type(entry_json, '$.incognito') = 'true' THEN 2 WHEN json_valid(entry_json) AND json_extract(entry_json, '$.visibility') = 'draft' THEN 1 END";
const SESSION_NODE_USAGE_RESTRICTED_KIND = sql.raw(SESSION_NODE_USAGE_RESTRICTED_KIND_SQL); // kysely-allow-raw: schema constant

export function hasSessionUsageIndex(db: EngineConnection, name: string): boolean {
  if (isPostgresSqlConnection(db)) {
    return false;
  }
  const admitted = getAdmittedSqliteSchemaFacts(db);
  if (admitted) {
    return admitted.indexes.has(name);
  }
  return readSqliteSchemaObjects(db).some((row) => row.type === "index" && row.name === name);
}

export function sessionNodeUsageRestrictedQuery(
  db: EngineConnection,
  sessionKeys: readonly string[],
) {
  return /* kysely-allow-raw: the partial index predicate and projection are schema constants. */ sql<{
    session_key: string;
    kind: number;
  }>`SELECT session_key, (${SESSION_NODE_USAGE_RESTRICTED_KIND}) AS kind
    FROM session_nodes ${engineIndexHint(db, SESSION_NODE_USAGE_RESTRICTED_INDEX)}
    WHERE session_key IN ${sqliteStringSet(sessionKeys)}
      AND (${SESSION_NODE_USAGE_RESTRICTED_KIND}) IS NOT NULL`;
}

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

const SESSION_NODE_USAGE_FACTS_SQL = `CASE WHEN json_valid(entry_json) AND json_type(entry_json, '$.sessionId') = 'text' AND json_type(entry_json, '$.updatedAt') IN ('integer', 'real') AND entry_json ->> '$.sessionId' = current_session_id AND entry_json ->> '$.updatedAt' = updated_at THEN json_array(${SESSION_NODE_USAGE_FACT_FIELDS.map((field) => `entry_json -> '$.${field}'`).join(", ")}) END`;
const SESSION_NODE_USAGE_FACTS = sql.raw(SESSION_NODE_USAGE_FACTS_SQL); // kysely-allow-raw: schema constant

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

export function sessionNodeUsageFactsQuery(
  db: EngineConnection,
  sessionIds: readonly string[],
  includeHistory = false,
) {
  const sessionId = includeHistory
    ? jsonArrayTextElement(
        db,
        expressionBuilder<{ source: { facts: string } }, "source">().ref("facts"),
        SESSION_NODE_USAGE_FACT_FIELDS.indexOf("sessionId"),
      )
    : sql`current_session_id`;
  const history = includeHistory
    ? sql`json_type(facts, ${`$[${SESSION_NODE_USAGE_FACT_FIELDS.indexOf("usageFamilySessionIds")}]`}) = 'array'`
    : sql`0`;
  const ids = sqliteStringSet(sessionIds);
  const where = includeHistory
    ? sql`history OR session_id IN ${ids}`
    : sql`session_id IN ${ids} AND facts IS NOT NULL`;
  return /* kysely-allow-raw: the indexed facts expression is a schema constant. */ sql<{
    session_key: string;
    session_id: string;
    facts: string;
    history: number;
  }>`SELECT session_key, ${sessionId} AS session_id, facts, ${history} AS history
    FROM (SELECT session_key, ${includeHistory ? sql`` : sql`current_session_id,`} ${SESSION_NODE_USAGE_FACTS} AS facts FROM session_nodes)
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

CREATE INDEX IF NOT EXISTS session_usage_models_by_time ON session_usage_models (
  quarter_time, source_id, provider, model, calls, input, output, cache_read, cache_write,
  total_tokens, total_cost, input_cost, output_cost, cache_read_cost, cache_write_cost,
  missing_cost_entries, cache_unmeasured_input
);

CREATE TABLE IF NOT EXISTS session_usage_tools (
  source_id INTEGER NOT NULL,
  quarter_time INTEGER NOT NULL,
  tool TEXT NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (source_id, quarter_time, tool),
  FOREIGN KEY (source_id, quarter_time)
    REFERENCES session_usage_quarters(source_id, quarter_time) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS session_usage_tools_by_time ON session_usage_tools (
  quarter_time, source_id, tool, calls
);

-- The overview reads every session's usage facts from this index alone, never the entry.
CREATE INDEX IF NOT EXISTS session_nodes_usage_creator ON session_nodes (
  session_key, (${SESSION_NODE_USAGE_FACTS_SQL})
);

-- The overview checks draft/incognito visibility from this partial index alone, never reading entry_json.
CREATE INDEX IF NOT EXISTS ${SESSION_NODE_USAGE_RESTRICTED_INDEX} ON session_nodes (
  session_key,
  (${SESSION_NODE_USAGE_RESTRICTED_KIND_SQL})
) WHERE (${SESSION_NODE_USAGE_RESTRICTED_KIND_SQL}) IS NOT NULL;

-- The overview finds a range's session windows by transcript time from this index alone.
CREATE INDEX IF NOT EXISTS idx_agent_session_windows_transcript_updated_at ON session_windows (
  transcript_updated_at, session_id, session_key
);
`;

const ensureNativeSessionUsageSchema = createSqliteSchemaEnsurer(() => SESSION_USAGE_TABLES_SQL, {
  tables: SESSION_USAGE_TABLES,
  indexes: [
    "session_usage_quarters_by_time",
    "session_usage_models_by_time",
    "session_usage_tools_by_time",
    "session_nodes_usage_creator",
    SESSION_NODE_USAGE_RESTRICTED_INDEX,
    "idx_agent_session_windows_transcript_updated_at",
  ],
});

const warmedStores = new WeakSet<object>();

export function readSessionUsageIndexInputs(db: EngineConnection): void {
  if (isPostgresSqlConnection(db) || warmedStores.has(db)) {
    return;
  }
  warmedStores.add(db);
  const indexes = new Set(
    readSqliteSchemaObjects(db).flatMap((row) => (row.type === "index" ? [row.name] : [])),
  );
  const kysely = getNodeSqliteKysely<Pick<DB, "session_nodes" | "session_windows">>(db);
  if (!indexes.has("session_nodes_usage_creator")) {
    const facts = sql`(SELECT count(${SESSION_NODE_USAGE_FACTS}) FROM session_nodes)`;
    executeSqliteQuerySync(db, kysely.selectFrom(facts.as("q")).selectAll());
  } else if (!indexes.has(SESSION_NODE_USAGE_RESTRICTED_INDEX)) {
    const restricted = sql`(SELECT count(${SESSION_NODE_USAGE_RESTRICTED_KIND}) FROM session_nodes)`;
    executeSqliteQuerySync(db, kysely.selectFrom(restricted.as("q")).selectAll());
  }
  if (!indexes.has("idx_agent_session_windows_transcript_updated_at")) {
    executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("session_windows")
        .select((eb) => eb.fn.count("transcript_updated_at").as("n")),
    );
  }
  const usageKysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  if (!indexes.has("session_usage_models_by_time") && tableExists(db, "session_usage_models")) {
    executeSqliteQuerySync(
      db,
      usageKysely
        .selectFrom("session_usage_models")
        .select((eb) => eb.fn.count("quarter_time").as("n")),
    );
  }
  if (!indexes.has("session_usage_tools_by_time") && tableExists(db, "session_usage_tools")) {
    executeSqliteQuerySync(
      db,
      usageKysely
        .selectFrom("session_usage_tools")
        .select((eb) => eb.fn.count("quarter_time").as("n")),
    );
  }
}

const SESSION_USAGE_SOURCE_FACT_COLUMNS = [
  "facts_updated_at INTEGER",
  "session_id TEXT",
  "checkpoint_mtime_ms INTEGER",
  "checkpoint_generation TEXT",
  "timed INTEGER",
  "scanned_at INTEGER",
  "applied_seq INTEGER",
  "agent_id TEXT",
  "created_actor_type TEXT",
  "created_actor_id TEXT",
  "private INTEGER",
  "family_key TEXT",
] as const;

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

export type SessionUsageSourceFacts = {
  agent_id: string | null;
  created_actor_type: string | null;
  created_actor_id: string | null;
  private: 0 | 1;
  family_key: string;
};

type Owned<T> = T & { source_id: number };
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
