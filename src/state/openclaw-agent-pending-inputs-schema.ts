import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { parseSqliteTableDefinition } from "../infra/sqlite-schema-contract-assembly.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import {
  getAdmittedSqliteSchemaFacts,
  type SqliteSchemaFacts,
} from "../infra/sqlite-schema-facts.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { ensureColumn, tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";

export const SESSION_PENDING_INPUTS_TABLE = "session_pending_inputs";
export const SESSION_INPUT_COMPLETIONS_TABLE = "session_input_completions";

export function interruptHistoricalPendingInputs(
  db: EngineConnection,
  previousVersion: number,
): void {
  if (
    previousVersion === 24 &&
    tableHasColumn(db, SESSION_PENDING_INPUTS_TABLE, "recovery_intent_json")
  ) {
    // sqlite-allow-raw -- Offline agent schema transaction retains input identity and payload.
    db.exec("UPDATE session_pending_inputs SET state = 'interrupted' WHERE state = 'queued'");
  }
}

const ensurePendingTable = createSqliteSchemaEnsurer(
  () =>
    extractSqliteTableSchema(OPENCLAW_AGENT_SCHEMA_SQL, SESSION_PENDING_INPUTS_TABLE, {
      endMarker: "ON session_pending_inputs(session_key, session_id, seq DESC);",
      errorMessage: "OpenClaw pending-input schema marker is missing.",
    }),
  {
    tables: [SESSION_PENDING_INPUTS_TABLE],
    indexes: ["idx_agent_session_pending_inputs_session"],
  },
);

export function hasSessionPendingInputsSchema(db: EngineConnection): boolean {
  return tableExists(db, SESSION_PENDING_INPUTS_TABLE);
}

export function ensureSessionPendingInputsSchema(db: EngineConnection): void {
  if (isPostgresSqlConnection(db)) {
    return;
  }
  ensurePendingTable(db);
  if (!hasPendingInputConsumptionColumn(db)) {
    runSqliteImmediateTransactionSync(db, () => {
      ensurePendingInputConsumptionColumn(db);
    });
  }
}

const ensureInputCompletionsTable = createSqliteSchemaEnsurer(
  () =>
    extractSqliteTableSchema(OPENCLAW_AGENT_SCHEMA_SQL, SESSION_INPUT_COMPLETIONS_TABLE, {
      endMarker: "ON session_input_completions(session_key);",
      errorMessage: "OpenClaw input-completion schema marker is missing.",
    }),
  {
    tables: [SESSION_INPUT_COMPLETIONS_TABLE],
    indexes: ["idx_agent_session_input_completions_session_key"],
  },
);

export function ensureSessionInputCompletionsSchema(db: EngineConnection): void {
  if (!isPostgresSqlConnection(db)) {
    ensureInputCompletionsTable(db);
  }
}

function ensurePendingInputConsumptionColumn(db: EngineConnection): void {
  ensureColumn(db, SESSION_PENDING_INPUTS_TABLE, "consumed_event_id TEXT");
}

const consumptionColumns = new WeakMap<SqliteSchemaFacts, boolean>();

export function hasPendingInputConsumptionColumn(db: EngineConnection): boolean {
  const schema = getAdmittedSqliteSchemaFacts(db);
  return schema
    ? admittedSchemaHasPendingInputConsumptionColumn(schema)
    : tableHasColumn(db, SESSION_PENDING_INPUTS_TABLE, "consumed_event_id");
}

export function admittedSchemaHasPendingInputConsumptionColumn(schema: SqliteSchemaFacts): boolean {
  const retained = consumptionColumns.get(schema);
  if (retained !== undefined) {
    return retained;
  }
  const sql = schema.tableSql.get(SESSION_PENDING_INPUTS_TABLE);
  const present =
    sql !== undefined &&
    sql !== null &&
    parseSqliteTableDefinition(sql, SESSION_PENDING_INPUTS_TABLE).columns.has("consumed_event_id");
  consumptionColumns.set(schema, present);
  return present;
}
