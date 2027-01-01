import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import type { WorkerOperationHandlers } from "../state/worker-operation-registry.js";
import { createWorkspaceStateIdentity } from "./workspace-state-identity.js";

export const workspaceStateReadOperations = {
  "workspace.aliases": (_input: undefined, db) => {
    // Cleanup matches lexical registrations to current filesystem entries.
    // A repointed alias can store an older target, so do not filter by target.
    const rows = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "workspace_path_aliases">>(db)
        .selectFrom("workspace_path_aliases")
        .select(["alias_key", "alias_path"])
        .orderBy("alias_key", "asc"),
    ).rows;
    const aliases = rows.map((row) => {
      const identity = createWorkspaceStateIdentity(row.alias_path);
      if (identity.workspaceKey !== row.alias_key) {
        throw new Error("workspace path alias key collision");
      }
      return identity;
    });
    return { type: "workspace.aliases" as const, aliases };
  },
} satisfies WorkerOperationHandlers<EngineConnection>;
