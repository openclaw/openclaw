import type { DatabaseSync } from "node:sqlite";

export function configureSqliteMaintenanceCache(database: DatabaseSync): void {
  database.exec("PRAGMA cache_size = -65536;"); // sqlite-allow-raw -- Disposable maintenance connection cache policy.
}
