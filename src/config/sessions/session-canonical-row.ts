import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { SessionCanonicalKeyMigrationRequiredError } from "./session-canonical-key-error.js";
import { parseSqliteSessionEntryRecord } from "./session-entry-json.js";
import { projectCanonicalSessionEntryShape } from "./store-entry-shape.js";
import {
  normalizeStoreSessionKey,
  resolveDeliveryProvenCanonicalSessionKey,
} from "./store-entry.js";
import type { SessionEntry } from "./types.js";

export type CanonicalSessionValidationRow = {
  session_key: string;
  current_session_id: string;
  entry_valid: number;
  entry_json: string;
  parent_session_key: string | null;
  spawned_by: string | null;
  fork_source_session_key: string | null;
  retained_window_id: string | null;
};

export { SessionCanonicalKeyMigrationRequiredError } from "./session-canonical-key-error.js";

export function canonicalSessionKeyMigrationRequiredError(
  detail: string,
): SessionCanonicalKeyMigrationRequiredError {
  return new SessionCanonicalKeyMigrationRequiredError(detail);
}

function isCanonicalSessionKey(sessionKey: string): boolean {
  const trimmed = sessionKey.trim();
  if (!trimmed || sessionKey !== trimmed) {
    return false;
  }
  if (normalizeStoreSessionKey(sessionKey) !== sessionKey) {
    return false;
  }
  const parsed = parseAgentSessionKey(trimmed);
  return (
    trimmed === "global" ||
    trimmed === "unknown" ||
    (parsed !== null && trimmed.startsWith(`agent:${parsed.agentId}:`))
  );
}

export function assertCanonicalSessionKeyWrite(sessionKey: string, expectedAgentId?: string): void {
  const parsed = parseAgentSessionKey(sessionKey);
  if (
    !isCanonicalSessionKey(sessionKey) ||
    (expectedAgentId && parsed && parsed.agentId !== normalizeAgentId(expectedAgentId))
  ) {
    throw canonicalSessionKeyMigrationRequiredError(
      `refusing non-canonical session key write ${sessionKey}`,
    );
  }
}

export function assertCanonicalSessionEntryLineageWrite(entry: SessionEntry): void {
  const sessionKeys = [
    entry.parentSessionKey,
    entry.spawnedBy,
    entry.forkSource?.sessionKey,
  ].filter((sessionKey): sessionKey is string => sessionKey !== undefined);
  for (const sessionKey of sessionKeys) {
    assertCanonicalSessionKeyWrite(sessionKey);
  }
}

/** One validator serves full Doctor scans, pending rows, and canonical writer inputs. */
export function validateCanonicalSessionRow(row: CanonicalSessionValidationRow): void {
  const record =
    row.entry_valid === 1
      ? parseSqliteSessionEntryRecord({
          entry_json: row.entry_json,
          current_session_id: row.current_session_id,
        })
      : null;
  validateCanonicalSessionRowEntry(row, record ? projectCanonicalSessionEntryShape(record) : null);
}

/** Exact readers validate the entry decoded from the same selected row. */
export function validateCanonicalSessionRowEntry(
  row: CanonicalSessionValidationRow,
  entry: SessionEntry | null,
  mode: "admission" | "read" = "admission",
): SessionEntry | undefined {
  if (
    row.entry_json === "{}" &&
    row.entry_valid === -1 &&
    row.retained_window_id === row.current_session_id
  ) {
    return undefined;
  }
  // Uncertified imported rows still validate their selected source bytes on reads.
  if (!entry || (row.entry_valid !== 1 && (mode !== "read" || row.entry_valid !== 0))) {
    throw canonicalSessionKeyMigrationRequiredError(
      `invalid persisted session row requires repair for ${row.session_key}`,
    );
  }
  validateCanonicalSessionEntryFacts(row, entry);
  return entry;
}

/**
 * Validate a decoded entry against its persisted canonical facts without requiring a
 * retained-window probe. Listing readers select these facts per row so one malformed
 * sibling row cannot refuse an otherwise readable inventory.
 */
export function validateCanonicalSessionEntryFacts(
  row: Pick<
    CanonicalSessionValidationRow,
    | "session_key"
    | "current_session_id"
    | "parent_session_key"
    | "spawned_by"
    | "fork_source_session_key"
  >,
  entry: SessionEntry,
): void {
  if (
    (row.parent_session_key ?? undefined) !==
      (entry.parentSessionKey ?? entry.spawnedBy ?? undefined) ||
    (row.spawned_by ?? undefined) !== (entry.spawnedBy ?? undefined) ||
    (row.fork_source_session_key ?? undefined) !== (entry.forkSource?.sessionKey ?? undefined)
  ) {
    throw canonicalSessionKeyMigrationRequiredError(
      `invalid persisted session row requires repair for ${row.session_key}`,
    );
  }
  const deliveryCanonicalKey = resolveDeliveryProvenCanonicalSessionKey(row.session_key, entry);
  if (deliveryCanonicalKey !== row.session_key) {
    throw canonicalSessionKeyMigrationRequiredError(
      `non-canonical persisted row resolves to session key ${deliveryCanonicalKey}`,
    );
  }
  const trimmed = row.session_key.trim();
  const parsed = parseAgentSessionKey(trimmed);
  if (
    row.session_key !== trimmed ||
    normalizeStoreSessionKey(trimmed) !== trimmed ||
    (!parsed && trimmed !== "global" && trimmed !== "unknown")
  ) {
    throw canonicalSessionKeyMigrationRequiredError(
      `non-canonical persisted row resolves to session key ${trimmed || row.session_key}`,
    );
  }
  for (const lineageKey of [row.parent_session_key, row.spawned_by, row.fork_source_session_key]) {
    if (!lineageKey) {
      continue;
    }
    const normalized = normalizeStoreSessionKey(lineageKey);
    const lineageParsed = parseAgentSessionKey(normalized);
    if (
      normalized !== lineageKey ||
      (!lineageParsed && normalized !== "global" && normalized !== "unknown")
    ) {
      throw canonicalSessionKeyMigrationRequiredError(
        `non-canonical persisted row resolves to session key ${normalized || lineageKey}`,
      );
    }
  }
}
