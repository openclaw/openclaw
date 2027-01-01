import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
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
