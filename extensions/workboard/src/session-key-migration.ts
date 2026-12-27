import type { EngineConnection } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { sessionKeyLookup } from "./session-key-lookup.js";
import { requiredString } from "./sqlite-store-records.js";

export const sessionLookupColumns = {
  workboard_cards: ["session_key_lookup", "execution_session_key_lookup"],
  workboard_card_attempts: ["session_key_lookup"],
  workboard_card_events: ["session_key_lookup"],
};

export function migrateSessionLookups(db: EngineConnection) {
  const postgres = "query" in db;
  for (const [table, columns] of Object.entries(sessionLookupColumns)) {
    const existing = postgres
      ? undefined
      : new Set(
          db
            .prepare(`SELECT * FROM ${table} LIMIT 0`)
            .columns()
            .map((row) => row.name),
        );
    for (const column of columns) {
      if (!existing?.has(column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT${postgres ? ' COLLATE "C"' : ""}`);
      }
    }
    const keys = columns.map((column) => column.slice(0, -"_lookup".length));
    const linked = keys.map((key) => `${key} IS NOT NULL`).join(" OR ");
    const select = `SELECT id, ${keys.join(", ")} FROM ${table} WHERE (${linked})`;
    const page = db.prepare(select + " AND id > ? ORDER BY id LIMIT 256");
    let rows = db.prepare(select + " ORDER BY id LIMIT 256").all();
    while (rows.length) {
      const values = rows.flatMap((row) => [
        requiredString(row, "id"),
        ...keys.map((key) => {
          const raw = row[key];
          return typeof raw === "string" ? sessionKeyLookup(raw) : null;
        }),
      ]);
      const tuple = `(?, ${columns.map(() => "?").join(", ")})`;
      db.prepare(`WITH links(id, ${columns.join(", ")}) AS (VALUES ${rows.map(() => tuple).join(", ")})
        UPDATE ${table} SET ${columns.map((column) => `${column} = links.${column}`).join(", ")}
        FROM links WHERE ${table}.id = links.id`).run(...values);
      if (rows.length < 256) {
        break;
      }
      rows = page.all(requiredString(rows.at(-1)!, "id"));
    }
  }
}
