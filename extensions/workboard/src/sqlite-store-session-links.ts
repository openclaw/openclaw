import { normalizeSessionKeyForComparison } from "openclaw/plugin-sdk/session-key-runtime";
import {
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { WorkboardCardReadScope } from "./persistence-types.js";
import { requiredString, stringValue, type WorkboardCardDatabase } from "./sqlite-store-records.js";
import type { WorkboardSqlConnection } from "./sqlite-store-schema.js";

const ASCII_KEY_CHARACTERS = Array.from({ length: 94 }, (_, index) =>
  String.fromCharCode(33 + index),
).join("");

function isPostgresConnection(db: WorkboardSqlConnection): boolean {
  return typeof (db as { query?: unknown }).query === "function";
}

export function readSessionLinkedCardIds(
  db: WorkboardSqlConnection,
  scope: Extract<WorkboardCardReadScope, { kind: "session-links" }>,
): string[] {
  const query = getNodeSqliteKysely<WorkboardCardDatabase>(db);
  const key = normalizeSessionKeyForComparison(scope.sessionKey);
  const folded = key.toLowerCase();
  const postgres = isPostgresConnection(db);
  // Avoid sending ordinary historical links to JavaScript. SQLite only folds ASCII,
  // so retain non-ASCII and whitespace candidates for exact shared comparison.
  const ascii = /^[\x20-\x7e]*$/.test(key);
  const selected = new Set<string>();
  let cards = query
    .selectFrom("workboard_cards")
    .select(["id", "session_key", "execution_id", "execution_session_key"]);
  if (ascii) {
    cards = cards.where((eb) =>
      eb.or(
        (["session_key", "execution_session_key"] as const).flatMap((column) => [
          eb(eb.fn<string>("lower", [eb.fn<string>("trim", [column])]), "=", folded),
          postgres
            ? eb(eb.fn<string>("trim", [eb.ref(column), eb.val(ASCII_KEY_CHARACTERS)]), "!=", "")
            : eb(eb.fn<number>("glob", [eb.val("*[^!-~]*"), eb.ref(column)]), "=", 1),
        ]),
      ),
    );
  }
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
  let wakeCards = query
    .selectFrom("workboard_cards")
    .select(["id", "automation_json"])
    .where("automation_json", "is not", null)
    .where((eb) => eb(eb.fn<string>("lower", ["automation_json"]), "like", "%wakesessionkey%"));
  if (scope.boardId !== undefined) {
    wakeCards = wakeCards.where("board_id", "=", scope.boardId);
  }
  for (const row of iterateSqliteQuerySync(db, wakeCards)) {
    let automation: unknown;
    try {
      automation = JSON.parse(stringValue(row, "automation_json") ?? "");
    } catch {
      continue;
    }
    if (
      isRecord(automation) &&
      typeof automation.wakeSessionKey === "string" &&
      normalizeSessionKeyForComparison(automation.wakeSessionKey) === key
    ) {
      selected.add(requiredString(row, "id"));
    }
  }
  for (const table of ["workboard_card_attempts", "workboard_card_events"] as const) {
    let links = query.selectFrom(table).select(["card_id", "session_key"]);
    if (ascii) {
      links = links.where((eb) =>
        eb.or([
          eb(eb.fn<string>("lower", [eb.fn<string>("trim", ["session_key"])]), "=", folded),
          postgres
            ? eb(
                eb.fn<string>("trim", [eb.ref("session_key"), eb.val(ASCII_KEY_CHARACTERS)]),
                "!=",
                "",
              )
            : eb(eb.fn<number>("glob", [eb.val("*[^!-~]*"), eb.ref("session_key")]), "=", 1),
        ]),
      );
    }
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
