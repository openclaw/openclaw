import type { DatabaseSync } from "node:sqlite";
import { ensureColumn, tableExists } from "./openclaw-state-db-schema-helpers.js";

export const statePublicationCreationMigration = {
  version: 43,
  tables: ["github_publication_requests"],
  columns: ["github_publication_requests.created_pr_node_id"],
  migrate(db: DatabaseSync, previousVersion: number): boolean {
    return (
      previousVersion < 43 &&
      tableExists(db, "github_publication_requests") &&
      ensureColumn(db, "github_publication_requests", "created_pr_node_id TEXT")
    );
  },
  applied: "Record GitHub PR creation separately from publication (v43)",
};

export function withLegacyPublicationCreation(schema: string): string {
  return schema
    .replace("  created_pr_node_id TEXT,\n", "")
    .replace('  "created_pr_node_id" text COLLATE "C",\n', "");
}
