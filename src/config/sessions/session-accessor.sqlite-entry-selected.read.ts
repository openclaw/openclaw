import { expressionBuilder } from "kysely";
import {
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { isInternalSessionEffectsKey } from "./internal-session-key.js";
import type { SessionEntrySummary } from "./session-accessor.sqlite-contract.js";
import { SESSION_ID_TRIM_CHARACTERS } from "./session-accessor.sqlite-entry-read.js";
import { parseSessionEntryJson, selectSessionEntryRows } from "./session-accessor.sqlite-status.js";
import {
  admitCanonicalSqliteSessionRead,
  canonicalSessionInvalidSiblingError,
  canonicalSessionKeyMigrationRequiredError,
  hasCanonicalSessionValidationProjection,
  readWithCanonicalSessionReaderContinuation,
  type CanonicalSessionReaderContinuation,
} from "./session-canonical-key.js";
import { validateCanonicalSessionEntryFacts } from "./session-canonical-row.js";

export function readSelectedSessionEntriesInDatabase(
  database: OpenClawAgentReadOnlyDatabase,
  sessionKeys: readonly string[],
  options: {
    continuation?: CanonicalSessionReaderContinuation;
    fullEntryKeys?: readonly string[];
    label?: string;
    sessionIdOrKey?: string;
    transcriptSessionIds?: readonly string[];
    onInvalidSessionKeys?: (keys: readonly string[]) => void;
  } = {},
): SessionEntrySummary[] {
  return readWithCanonicalSessionReaderContinuation(database, options.continuation, () => {
    const keys = new Set(sessionKeys);
    const hasSelector =
      sessionKeys.length > 0 ||
      options.label !== undefined ||
      options.sessionIdOrKey !== undefined ||
      options.transcriptSessionIds !== undefined;
    const admission = hasSelector ? admitCanonicalSqliteSessionRead(database) : undefined;
    options.onInvalidSessionKeys?.(admission?.invalidSessionKeys ?? []);
    const invalidSessionKeys = admission ? new Set(admission.invalidSessionKeys) : undefined;
    const requestedKeys =
      sessionKeys.length > 0
        ? sessionKeys
        : options.sessionIdOrKey !== undefined
          ? [options.sessionIdOrKey]
          : [];
    const siblingError = admission
      ? canonicalSessionInvalidSiblingError(
          admission.invalidSessionKeys,
          requestedKeys,
          admission.invalidSessionErrors,
        )
      : undefined;
    if (siblingError) {
      throw siblingError;
    }
    const fullEntryKeys = new Set(options.fullEntryKeys);
    const query = selectSessionEntryRows(database, "list", options.fullEntryKeys)
      .select([
        "current_session_id",
        "updated_at",
        "parent_session_key",
        "spawned_by",
        "fork_source_session_key",
      ])
      .orderBy("session_key");
    const db = getNodeSqliteKysely<DB>(database.db);
    const pending = db.selectFrom("session_canonical_validation_pending").select("session_key");
    let selected = db
      .selectFrom("session_nodes")
      .select("session_key")
      .where("session_key", "in", sqliteStringSet(sessionKeys));
    if (options.label !== undefined) {
      selected = selected.union(
        db
          .selectFrom("session_nodes")
          .select("session_key")
          .where("label", "=", options.label.trim()),
      );
    }
    if (options.sessionIdOrKey !== undefined) {
      selected = selected
        .union(
          db
            .selectFrom("session_nodes")
            .select("session_key")
            .where("session_key", "=", options.sessionIdOrKey),
        )
        .union(
          db
            .selectFrom("session_nodes")
            .select("session_key")
            .where("current_session_id", "=", options.sessionIdOrKey),
        );
    }
    if (options.transcriptSessionIds !== undefined) {
      const ids = options.transcriptSessionIds;
      const trimmedIds = ids.map((id) => id.trim()).filter(Boolean);
      const eb = expressionBuilder<DB, "session_nodes">();
      const trimmed = eb.fn<string>("trim", [
        "current_session_id",
        eb.val(SESSION_ID_TRIM_CHARACTERS),
      ]);
      const seedIds = db
        .selectFrom("session_nodes")
        .select(trimmed.as("session_id"))
        .where("session_key", "in", sqliteStringSet(sessionKeys))
        .where(trimmed, "!=", "");
      selected = selected.union(
        db
          .selectFrom("session_nodes")
          .select("session_key")
          .where(
            eb.or([
              eb("current_session_id", "in", sqliteStringSet(ids)),
              eb(trimmed, "in", sqliteStringSet(trimmedIds)),
              eb(trimmed, "in", seedIds),
            ]),
          ),
      );
    }
    const selectedQuery = query
      .select((eb) =>
        options.transcriptSessionIds === undefined
          ? eb.val(0).as("transcript_selected")
          : eb("session_key", "in", selected).as("transcript_selected"),
      )
      .select((eb) => eb("session_key", "in", selected).as("selection_selected"));
    const rows = iterateSqliteQuerySync(
      database.db,
      hasCanonicalSessionValidationProjection(database)
        ? selectedQuery.where("session_key", "in", pending.union(selected))
        : selectedQuery,
    );
    const entries: SessionEntrySummary[] = [];
    for (const row of rows) {
      if (isInternalSessionEffectsKey(row.session_key)) {
        continue;
      }
      // The SQL selector decides membership before JSON decoding: a quarantined row that
      // this request selected must report repair, while unrelated rows stay omitted.
      const selectedBySql =
        keys.has(row.session_key) || row.transcript_selected !== 0 || row.selection_selected !== 0;
      if (invalidSessionKeys?.has(row.session_key)) {
        if (!selectedBySql) {
          continue;
        }
        throw (
          admission?.invalidSessionErrors?.get(row.session_key) ??
          canonicalSessionKeyMigrationRequiredError(
            `invalid persisted session row requires repair for ${row.session_key}`,
          )
        );
      }
      const entry = parseSessionEntryJson(
        row,
        fullEntryKeys.has(row.session_key) ? "full" : "list",
      );
      // Retained headers stay placeholders here; exact reads report their own repair
      // refusal for the selected key.
      if (!entry) {
        continue;
      }
      const matchesSelection =
        selectedBySql ||
        (options.label !== undefined && entry.label === options.label) ||
        (options.sessionIdOrKey !== undefined &&
          (row.session_key === options.sessionIdOrKey ||
            entry.sessionId === options.sessionIdOrKey));
      try {
        validateCanonicalSessionEntryFacts(row, entry);
      } catch (error) {
        // Requested rows surface their own repair refusal; sibling pending rows are quarantined.
        if (matchesSelection) {
          throw error;
        }
        continue;
      }
      if (matchesSelection) {
        entries.push({ sessionKey: row.session_key, entry });
      }
    }
    return entries;
  });
}
