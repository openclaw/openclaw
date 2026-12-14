import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "./kysely-sync.js";

export function hasManagedHandoffSchemaObject(db: DatabaseSync): boolean {
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<{ sqlite_schema: { name: string } }>(db)
        .selectFrom("sqlite_schema")
        .select("name")
        .where((eb) => eb(eb.fn<string>("lower", ["name"]), "=", "managed_update_handoffs")),
    ),
  );
}

export function isManagedHandoffSchemaEmpty(db: DatabaseSync): boolean {
  return !executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<{ sqlite_schema: { name: string } }>(db)
      .selectFrom("sqlite_schema")
      .select("name")
      .limit(1),
  );
}
