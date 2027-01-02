import { expressionBuilder, sql } from "kysely";
import { jsonPathValue, jsonValid } from "../infra/database-engine/json-values.js";
import { iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import type { PostgresOpenVoiceProjection } from "../state/openclaw-agent-cache-projection.js";
import type {
  OpenClawAgentDatabase,
  OpenClawAgentDatabaseOptions,
} from "../state/openclaw-agent-db-contract.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  parseStoredVoiceSessionRecord,
  voiceSessionRowsQuery,
  type VoiceSessionLookup,
  type VoiceSessionMatch,
} from "./client-voice-session-store.js";

function voiceSessionField(
  db: EngineConnection,
  field: "status" | "agentId" | "sessionKey" | "origin" | "voiceSessionId",
) {
  const eb = expressionBuilder<DB, "cache_entries">();
  const value = eb.ref("value_json");
  if (isPostgresSqlConnection(db)) {
    const member = /* kysely-allow-raw: Fixed voice-session field from the canonical index. */ sql`(${value}::json -> ${sql.lit(field)})`;
    return /* kysely-allow-raw: Match the generated PostgreSQL string extraction. */ sql<
      string | null
    >`CASE WHEN ${value} IS JSON THEN
        CASE WHEN json_typeof(${member}) = 'string' THEN ${member} #>> '{}' END
      END`;
  }
  return eb
    .case()
    .when(jsonValid(db, value))
    .then(jsonPathValue(db, value, sql.lit(`$.${field}`)))
    .end();
}

function lookupOpenVoiceSessions(
  database: Pick<OpenClawAgentDatabase, "db">,
  input: VoiceSessionLookup,
): VoiceSessionMatch[] {
  const postgres = isPostgresSqlConnection(database.db);
  const pg = expressionBuilder<
    { cache_entries: DB["cache_entries"] & PostgresOpenVoiceProjection },
    "cache_entries"
  >();
  const openUpdatedAt = pg.ref("open_voice_updated_at");
  const rows = voiceSessionRowsQuery(database);
  let query = postgres
    ? rows.where(openUpdatedAt, "is not", null)
    : rows.where(voiceSessionField(database.db, "status"), "=", sql.lit("open"));
  if (input.kind === "legacy") {
    query = query
      .where(
        postgres ? pg.ref("open_voice_agent_id") : voiceSessionField(database.db, "agentId"),
        "=",
        input.agentId,
      )
      .where(
        postgres ? pg.ref("open_voice_session_key") : voiceSessionField(database.db, "sessionKey"),
        "=",
        input.sessionKey,
      )
      .where(
        postgres ? pg.ref("open_voice_origin") : voiceSessionField(database.db, "origin"),
        "=",
        "client",
      );
  } else {
    query = query.where(postgres ? openUpdatedAt : "updated_at", "<=", input.updatedBefore);
    if (input.excludeVoiceSessionId !== undefined) {
      query = query.where(
        voiceSessionField(database.db, "voiceSessionId"),
        "!=",
        input.excludeVoiceSessionId,
      );
    }
  }
  const matches: VoiceSessionMatch[] = [];
  for (const row of iterateSqliteQuerySync(database.db, query)) {
    const record = parseStoredVoiceSessionRecord(row.value_json);
    if (record) {
      matches.push({ voiceSessionId: record.voiceSessionId, sessionKey: record.sessionKey });
      if (input.kind === "legacy" && matches.length === 2) {
        break;
      }
    }
  }
  return matches;
}

export function readOpenVoiceSessions(
  options: OpenClawAgentDatabaseOptions,
  input: VoiceSessionLookup,
) {
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => lookupOpenVoiceSessions(database, input),
    options,
  );
  return { kind: "voice-sessions" as const, matches: result.found ? result.value : [] };
}
