import type { DatabaseSync } from "node:sqlite";
import { ensureColumn, tableExists, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";

const publicationDraftTables = [
  "github_publication_requests",
  "github_personal_publication_requests",
  "github_repository_publication_requests",
];

export function needsPublicationDraftMigration(db: DatabaseSync): boolean {
  return publicationDraftTables.some(
    (table) => tableExists(db, table) && !tableHasColumn(db, table, "draft"),
  );
}

export const statePublicationDraftMigration = {
  version: 28,
  tables: publicationDraftTables,
  columns: publicationDraftTables.map((table) => `${table}.draft`),
  migrate: (db: DatabaseSync): boolean => {
    let changed = false;
    for (const table of publicationDraftTables) {
      changed = ensureColumn(db, table, "draft INTEGER") || changed;
    }
    return changed;
  },
  applied: "Retained the requested GitHub PR draft choice (v28)",
};

export function withLegacyPublicationDraft(schema: string): string {
  return schema.replace(
    /(CREATE TABLE(?: IF NOT EXISTS)? "?github_(?:personal_|repository_)?publication_requests"? \([\s\S]*?)\n {2}(?:"draft" bigint|draft INTEGER),/gu,
    "$1",
  );
}
