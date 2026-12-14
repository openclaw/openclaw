import type { DatabaseSync } from "node:sqlite";

export function removePreparedWorkerOwnershipColumns(db: DatabaseSync): void {
  for (const column of [
    "preparation_consumed_at_ms",
    "preparation_expires_at_ms",
    "preparation_demand_at_ms",
    "preparation_key",
    "last_activated_at_ms",
  ]) {
    db.exec(`ALTER TABLE worker_environments DROP COLUMN ${column};`);
  }
}
