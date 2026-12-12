import type { DatabaseSync } from "node:sqlite";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { ensureColumn } from "./openclaw-state-db-schema-helpers.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const sourceTables = [
  "worktree_sources",
  "worktree_source_exposures",
  "worktree_source_migrations",
] as const;

export const stateWorktreeSourcesMigration = {
  version: 43,
  tables: ["worktrees", ...sourceTables],
  columns: ["worktrees.source_id"],
  migrate(db: DatabaseSync, previousVersion: number): boolean {
    if (previousVersion >= 43) {
      return false;
    }
    for (const table of sourceTables) {
      // sqlite-allow-raw -- Canonical DDL in the versioned shared-state schema transaction.
      db.exec(extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, table));
    }
    ensureColumn(db, "worktrees", "source_id TEXT REFERENCES worktree_sources(id)");
    return true;
  },
  applied: "Separated managed worktree identity from captured Git source ownership (v43)",
};

export function withLegacyWorktreeSources(schema: string): string {
  return schema
    .replace(/CREATE TABLE IF NOT EXISTS worktrees \([\s\S]*?\n\) STRICT;/u, (table) =>
      table.replace(",\n  source_id TEXT REFERENCES worktree_sources(id)", ""),
    )
    .replace(/CREATE TABLE "worktrees" \([\s\S]*?\n\);/u, (table) =>
      table.replace('  "source_id" text COLLATE "C",\n', ""),
    )
    .replace(
      /CREATE TABLE(?: IF NOT EXISTS)? "?worktree_source(?:s|_exposures|_migrations)"? \([\s\S]*?\n\)(?: STRICT)?;\n\n?/gu,
      "",
    )
    .replace(
      /ALTER TABLE "worktree(?:s|_source_migrations)" ADD FOREIGN KEY \("source_id"\) REFERENCES "worktree_sources" \("id"\)[^;]*;\n\n?/gu,
      "",
    )
    .replace(/\n{2}$/u, "\n");
}
