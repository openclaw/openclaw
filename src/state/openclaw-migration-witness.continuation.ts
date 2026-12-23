// Continuation's own agent schema steps in migration witnesses, split from
// openclaw-migration-witness.ts to keep that file under its line cap.
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_CONTINUATION_LINEAGE_TABLES,
} from "./openclaw-agent-continuation-lineage-schema.js";
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  RECIPIENT_AUTHORITY_TABLE,
} from "./openclaw-agent-recipient-authority-schema.js";

/** Columns continuation's steps add to a retained table. */
export const CONTINUATION_SESSION_NODE_COLUMNS = ["owner_lineage_id"] as const;

/** Upstream's empty companion tables, then recipient authority (49) and continuation lineage (50). */
export function withAdditiveTables(
  upstream: readonly (readonly [string, number])[],
): Map<string, number> {
  return new Map([
    ...upstream,
    [RECIPIENT_AUTHORITY_TABLE, AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION],
    ...AGENT_CONTINUATION_LINEAGE_TABLES.map(
      (table) => [table, AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION] as const,
    ),
  ]);
}

/**
 * An agent object the witness schema hash omits: an additive companion table at or past its step,
 * or recipient authority, which is compared by content (its continuation step adds the table).
 */
export function skipsAdditive(
  tables: ReadonlyMap<string, number>,
  object: { tbl_name: string },
  schemaVersion: number,
): boolean {
  const introducedAt = tables.get(object.tbl_name);
  return (
    object.tbl_name === RECIPIENT_AUTHORITY_TABLE ||
    (introducedAt !== undefined && schemaVersion >= introducedAt)
  );
}
