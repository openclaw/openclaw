import type { DatabaseSync } from "node:sqlite";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import { ensureColumn } from "./openclaw-state-db-schema-helpers.js";

export { AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";

const BEGIN_MARKER = "-- BEGIN CONTINUATION LINEAGE AGENT\n";
const END_MARKER = "-- END CONTINUATION LINEAGE AGENT";

export const AGENT_CONTINUATION_LINEAGE_TABLES = [
  "session_transition_journal",
  "agent_delivery_leases",
  "agent_staged_delivery_inputs",
  "agent_fenced_turns",
  "agent_delivery_adoptions",
  "agent_turn_effect_inventory",
  "agent_pending_blocked_actions",
  "agent_effect_operations",
  "agent_effect_risk_decisions",
  "agent_effect_operation_entries",
  "agent_interrupted_obligations",
  "agent_interrupted_obligation_dimensions",
] as const;

export function agentContinuationLineageSchemaSql(
  schema: string = OPENCLAW_AGENT_SCHEMA_SQL,
): string {
  const start = schema.indexOf(BEGIN_MARKER);
  const end = schema.indexOf(END_MARKER, start >= 0 ? start : 0);
  if (start < 0 || end < 0) {
    throw new Error("Canonical agent schema markers are missing for continuation lineage agent");
  }
  return schema.slice(start + BEGIN_MARKER.length, end).trim();
}

export function planContinuationLineageStep(
  crossesVersion: (version: number) => boolean,
  schemaSql: string,
): { required: boolean; stepSchemaSql: string } {
  const required = crossesVersion(AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);
  return {
    required,
    stepSchemaSql: required ? withoutAgentContinuationLineageSchema(schemaSql) : schemaSql,
  };
}

export function withoutAgentContinuationLineageSchema(schema: string): string {
  let out = schema;
  const start = out.indexOf(`\n${BEGIN_MARKER}`);
  const end = out.indexOf(END_MARKER, start >= 0 ? start : 0);
  if (start >= 0 && end >= 0) {
    const afterEnd = end + END_MARKER.length;
    out = out.slice(0, start) + out.slice(out.startsWith("\n", afterEnd) ? afterEnd + 1 : afterEnd);
  }
  out = out
    .replace(/,\n  owner_lineage_id TEXT\n\) STRICT;/g, "\n) STRICT;")
    .replace(
      "  navigation_valid INTEGER NOT NULL DEFAULT 1,\n  owner_lineage_id TEXT,\n  PRIMARY KEY (session_id, seq),",
      "  navigation_valid INTEGER NOT NULL DEFAULT 1,\n  PRIMARY KEY (session_id, seq),",
    );
  return out;
}

export function migrateAgentContinuationLineageInTransaction(db: DatabaseSync): void {
  ensureColumn(db, "session_nodes", "owner_lineage_id TEXT");
  ensureColumn(db, "transcript_events", "owner_lineage_id TEXT");
  db.exec(agentContinuationLineageSchemaSql());
}

const AGENT_CONTINUATION_LINEAGE_INDEXES = [
  "idx_session_transition_journal_pending",
  "idx_agent_staged_delivery_inputs_turn",
  "idx_agent_delivery_adoptions_state",
  "idx_agent_delivery_adoptions_root",
  "idx_agent_effect_risk_decisions_op",
  "idx_agent_effect_risk_decisions_consumed_by",
  "idx_agent_effect_op_entries_root",
] as const;

export function agentContinuationLineagePostgresSql(postgres: string): string {
  const statements: string[] = [];
  for (const table of AGENT_CONTINUATION_LINEAGE_TABLES) {
    const match = new RegExp(`CREATE TABLE "${table}" \\([\\s\\S]*?\\n\\);\\n`).exec(postgres);
    if (!match) {
      throw new Error(`Generated PostgreSQL agent schema lacks ${table}`);
    }
    statements.push(match[0]);
  }
  for (const index of AGENT_CONTINUATION_LINEAGE_INDEXES) {
    const match = new RegExp(`CREATE (?:UNIQUE )?INDEX "${index}"[^;]*;\\n`).exec(postgres);
    if (match) {
      statements.push(match[0]);
    }
  }
  return statements.join("\n");
}

export function withoutAgentContinuationLineagePostgresSchema(postgres: string): string {
  let out = postgres;
  for (const table of AGENT_CONTINUATION_LINEAGE_TABLES) {
    out = out.replace(new RegExp(`CREATE TABLE "${table}" \\([\\s\\S]*?\\n\\);\\n\\n?`), "");
  }
  for (const index of AGENT_CONTINUATION_LINEAGE_INDEXES) {
    out = out.replace(new RegExp(`CREATE (?:UNIQUE )?INDEX "${index}"[^;]*;\\n\\n?`), "");
  }
  return out
    .replace(
      '  "archive_undo_marker" text COLLATE "C",\n  "owner_lineage_id" text COLLATE "C"\n);',
      '  "archive_undo_marker" text COLLATE "C"\n);',
    )
    .replace(
      '  "navigation_valid" bigint NOT NULL DEFAULT 1,\n  "owner_lineage_id" text COLLATE "C",\n  PRIMARY KEY ("session_id", "seq"),',
      '  "navigation_valid" bigint NOT NULL DEFAULT 1,\n  PRIMARY KEY ("session_id", "seq"),',
    );
}
