// Continuation's recipient authority in migration witnesses, split from
// openclaw-migration-witness.ts to keep that file under its line cap.
import {
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  RECIPIENT_AUTHORITY_TABLE,
} from "./openclaw-agent-recipient-authority-schema.js";

/** Upstream's empty companion tables, then continuation's recipient-authority step (46). */
export function withAdditiveTables(
  upstream: readonly (readonly [string, number])[],
): Map<string, number> {
  return new Map([
    ...upstream,
    [RECIPIENT_AUTHORITY_TABLE, AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION],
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
