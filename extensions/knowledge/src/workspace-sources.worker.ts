import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { StorageTables } from "./storage-tables.js";

type Row = StorageTables["workspace_quote_sources_v1"];

export function recordWorkspaceSource(db: DatabaseSync, row: Row): void {
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<StorageTables>(db)
      .insertInto("workspace_quote_sources_v1")
      .values(row)
      .onConflict((oc) => oc.doNothing()),
  );
}

export function savedQuoteSource(db: DatabaseSync, scope: string, artifact: string) {
  return executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<StorageTables>(db)
      .selectFrom("workspace_quote_sources_v1")
      .select(["workspace", "path", "start_line", "end_line"])
      .where("scope", "=", scope)
      .where("artifact", "=", artifact)
      .where("start_line", ">", 0),
  );
}

export function matchesSavedQuote(db: DatabaseSync, source: Row): boolean | undefined {
  const row = savedQuoteSource(db, source.scope, source.artifact);
  return (
    row &&
    row.workspace === source.workspace &&
    row.path === source.path &&
    row.start_line === source.start_line &&
    row.end_line === source.end_line
  );
}

export function workspaceSourceRows(
  db: DatabaseSync,
  scope: string,
  workspace: string,
  artifacts: readonly string[],
): Omit<Row, "scope" | "workspace">[] {
  return artifacts.length
    ? executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<StorageTables>(db)
          .selectFrom("workspace_quote_sources_v1")
          .select(["artifact", "path", "start_line", "end_line"])
          .where("scope", "=", scope)
          .where("workspace", "=", workspace)
          .where("artifact", "in", [...artifacts]),
      ).rows
    : [];
}
