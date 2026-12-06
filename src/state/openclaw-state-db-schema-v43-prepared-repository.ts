import type { DatabaseSync } from "node:sqlite";
import { ensureColumn } from "./openclaw-state-db-schema-helpers.js";

export const statePreparedRepositoryCheckpointMigration = {
  version: 43,
  tables: ["worker_environments"],
  columns: ["worker_environments.prepared_repository_checkpoint_ref"],
  migrate(db: DatabaseSync, previousVersion: number): boolean {
    return (
      previousVersion < 43 &&
      ensureColumn(db, "worker_environments", "prepared_repository_checkpoint_ref TEXT")
    );
  },
  applied: "Preparation-owned initial repository checkpoints (v43)",
};

export function withLegacyPreparedRepositoryCheckpoint(schema: string): string {
  return schema
    .replace("  prepared_repository_checkpoint_ref TEXT,\n", "")
    .replace('  "prepared_repository_checkpoint_ref" text COLLATE "C",\n', "");
}
