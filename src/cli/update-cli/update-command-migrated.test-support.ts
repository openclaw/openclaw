import { DatabaseSync } from "node:sqlite";

export function readMigratedUpdateRunRow(databasePath: string, runId: string) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return database.prepare("SELECT * FROM update_runs WHERE run_id = ?").get(runId);
  } finally {
    database.close();
  }
}
