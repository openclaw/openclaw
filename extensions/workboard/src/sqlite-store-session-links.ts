import { normalizeSessionKeyForComparison } from "openclaw/plugin-sdk/session-key-runtime";
import {
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { WorkboardCardReadScope } from "./persistence-types.js";
import { sessionKeyLookup } from "./session-key-lookup.js";
import { requiredString, stringValue, type WorkboardCardDatabase } from "./sqlite-store-records.js";
import type { WorkboardSqlConnection } from "./sqlite-store-schema.js";

export function readSessionLinkedCardIds(
  db: WorkboardSqlConnection,
  scope: Extract<WorkboardCardReadScope, { kind: "session-links" }>,
): string[] {
  const query = getNodeSqliteKysely<WorkboardCardDatabase>(db);
  const key = normalizeSessionKeyForComparison(scope.sessionKey);
  const lookup = sessionKeyLookup(scope.sessionKey);
  if (lookup === null) {
    return [];
  }
  const selected = new Set<string>();
  let cards = query
    .selectFrom("workboard_cards")
    .select(["id", "session_key", "execution_id", "execution_session_key"])
    .where((eb) =>
      eb.or([
        eb("session_key_lookup", "=", lookup),
        eb("execution_session_key_lookup", "=", lookup),
      ]),
    );
  if (scope.boardId !== undefined) {
    cards = cards.where("board_id", "=", scope.boardId);
  }
  for (const row of iterateSqliteQuerySync(db, cards)) {
    const direct = stringValue(row, "session_key");
    const execution = stringValue(row, "execution_id")
      ? stringValue(row, "execution_session_key")
      : undefined;
    if (
      [direct, execution].some(
        (candidate) => candidate && normalizeSessionKeyForComparison(candidate) === key,
      )
    ) {
      selected.add(requiredString(row, "id"));
    }
  }
  for (const table of ["workboard_card_attempts", "workboard_card_events"] as const) {
    let links = query
      .selectFrom(table)
      .select(["card_id", "session_key"])
      .where("session_key_lookup", "=", lookup);
    if (scope.boardId !== undefined) {
      links = links.where(
        "card_id",
        "in",
        query.selectFrom("workboard_cards").select("id").where("board_id", "=", scope.boardId),
      );
    }
    for (const row of iterateSqliteQuerySync(db, links)) {
      const candidate = stringValue(row, "session_key");
      if (candidate && normalizeSessionKeyForComparison(candidate) === key) {
        selected.add(requiredString(row, "card_id"));
      }
    }
  }
  return [...selected];
}
