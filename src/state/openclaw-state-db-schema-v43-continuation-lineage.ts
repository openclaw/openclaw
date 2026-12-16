import type { DatabaseSync } from "node:sqlite";
import { ensureColumn, tableExists } from "./openclaw-state-db-schema-helpers.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const BEGIN_MARKER = "-- BEGIN CONTINUATION LINEAGE STATE\n";
const END_MARKER = "-- END CONTINUATION LINEAGE STATE";

export function extractStateContinuationLineageSchemaSql(
  schema: string = OPENCLAW_STATE_SCHEMA_SQL,
): string {
  const start = schema.indexOf(BEGIN_MARKER);
  const end = schema.indexOf(END_MARKER, start >= 0 ? start : 0);
  if (start < 0 || end < 0) {
    throw new Error("Canonical state schema markers are missing for continuation lineage state");
  }
  return schema.slice(start + BEGIN_MARKER.length, end).trim();
}

export const STATE_CONTINUATION_LINEAGE_TABLES = [
  "session_owner_heads",
  "session_owner_lineage_members",
  "session_owner_transition_intents",
  "session_owner_lineage_edges",
  "delivery_adoption_receipts",
  "continuation_payload_transfers",
] as const;

export const stateContinuationLineageMigration = {
  version: 43,
  tables: [
    "delivery_queue_entries",
    "subagent_runs",
    "continuation_records",
    ...STATE_CONTINUATION_LINEAGE_TABLES,
  ],
  columns: [
    "delivery_queue_entries.owner_lineage_id",
    "subagent_runs.owner_lineage_id",
    "continuation_records.owner_lineage_id",
    "continuation_records.obligation_state",
  ],
  migrate(db: DatabaseSync, previousVersion: number): boolean {
    if (previousVersion >= 43) {
      return false;
    }
    let changed = false;
    if (tableExists(db, "delivery_queue_entries")) {
      changed = ensureColumn(db, "delivery_queue_entries", "owner_lineage_id TEXT") || changed;
    }
    if (tableExists(db, "subagent_runs")) {
      changed = ensureColumn(db, "subagent_runs", "owner_lineage_id TEXT") || changed;
    }
    if (tableExists(db, "continuation_records")) {
      changed = ensureColumn(db, "continuation_records", "owner_lineage_id TEXT") || changed;
      changed = ensureColumn(db, "continuation_records", "obligation_state TEXT") || changed;
      db.exec(`
        UPDATE continuation_records
        SET
          obligation_state = CASE
            WHEN phase = 'Held after session reset: payload released' THEN 'held_reset_released'
            WHEN phase = 'Held: interrupted notice refused (requester replaced)' THEN 'held_unproved'
            WHEN terminal_notice_pending IS NOT NULL THEN 'owed'
            ELSE obligation_state
          END,
          terminal_notice_pending = CASE
            WHEN phase = 'Held after session reset: payload released' THEN NULL
            ELSE terminal_notice_pending
          END
        WHERE obligation_state IS NULL;
      `);
      changed = true;
    }
    db.exec(extractStateContinuationLineageSchemaSql());
    return true;
  },
  applied: "Continuation same-owner lineage and atomic settlement state tables (v43)",
};

const STATE_CONTINUATION_LINEAGE_INDEXES = [
  "idx_session_owner_lineage_members_owner",
  "idx_delivery_adoption_receipts_owner",
] as const;

export function stateContinuationLineagePostgresSql(postgres: string): string {
  const statements: string[] = [];
  for (const table of STATE_CONTINUATION_LINEAGE_TABLES) {
    const match = new RegExp(`CREATE TABLE "${table}" \\([\\s\\S]*?\\n\\);\\n`).exec(postgres);
    if (!match) {
      throw new Error(`Generated PostgreSQL state schema lacks ${table}`);
    }
    statements.push(match[0]);
  }
  for (const index of STATE_CONTINUATION_LINEAGE_INDEXES) {
    const match = new RegExp(`CREATE (?:UNIQUE )?INDEX "${index}"[^;]*;\\n`).exec(postgres);
    if (match) {
      statements.push(match[0]);
    }
  }
  return statements.join("\n");
}

export function withLegacyContinuationLineage(schema: string): string {
  let out = schema;
  // SQLite reverse transform
  const start = out.indexOf(`\n${BEGIN_MARKER}`);
  const end = out.indexOf(END_MARKER, start >= 0 ? start : 0);
  if (start >= 0 && end >= 0) {
    const afterEnd = end + END_MARKER.length;
    out = out.slice(0, start) + out.slice(out.startsWith("\n", afterEnd) ? afterEnd + 1 : afterEnd);
  }
  out = out
    .replace(
      "  failed_at INTEGER,\n  owner_lineage_id TEXT,\n  PRIMARY KEY (queue_name, id)",
      "  failed_at INTEGER,\n  PRIMARY KEY (queue_name, id)",
    )
    .replace(
      "  payload_json TEXT NOT NULL DEFAULT '{}',\n  owner_lineage_id TEXT\n) STRICT;",
      "  payload_json TEXT NOT NULL DEFAULT '{}'\n) STRICT;",
    )
    .replace(
      "  owner_lineage_id TEXT,\n  obligation_state TEXT,\n  CHECK ((status IN ('succeeded', 'failed', 'cancelled')) = (ended_at IS NOT NULL)),",
      "  CHECK ((status IN ('succeeded', 'failed', 'cancelled')) = (ended_at IS NOT NULL)),",
    );

  // PostgreSQL reverse transform
  for (const table of STATE_CONTINUATION_LINEAGE_TABLES) {
    out = out.replace(new RegExp(`CREATE TABLE "${table}" \\([\\s\\S]*?\\n\\);\\n\\n?`), "");
  }
  for (const index of STATE_CONTINUATION_LINEAGE_INDEXES) {
    out = out.replace(new RegExp(`CREATE (?:UNIQUE )?INDEX "${index}"[^;]*;\\n\\n?`), "");
  }
  out = out
    .replace(
      '  "failed_at" bigint,\n  "owner_lineage_id" text COLLATE "C",\n  PRIMARY KEY ("queue_name", "id")',
      '  "failed_at" bigint,\n  PRIMARY KEY ("queue_name", "id")',
    )
    .replace(
      '  "payload_json" text COLLATE "C" NOT NULL DEFAULT \'{}\',\n  "owner_lineage_id" text COLLATE "C"\n);',
      '  "payload_json" text COLLATE "C" NOT NULL DEFAULT \'{}\'\n);',
    )
    .replace(
      '  "owner_lineage_id" text COLLATE "C",\n  "obligation_state" text COLLATE "C",\n  CHECK (("status" IN (\'succeeded\', \'failed\', \'cancelled\')) = ("ended_at" IS NOT NULL)),',
      "  CHECK ((\"status\" IN ('succeeded', 'failed', 'cancelled')) = (\"ended_at\" IS NOT NULL)),",
    );
  return out;
}
