import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readTableColumns, tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { safeRealpathSync } from "./boundary-path.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import {
  resolveUpdateCandidateStateIdentity,
  type StateDatabaseDiscovery,
} from "./update-candidate-paths.js";

/** Rebind restored parent routing only to databases admitted into this private snapshot. */
export function rebaseUpdateCandidateSubagentParents(
  db: DatabaseSync,
  params: {
    files: ReadonlyMap<string, StateDatabaseDiscovery>;
    admittedDatabases: ReadonlySet<string>;
    sourceRoot: string;
    targetPath: (source: string) => string;
  },
): void {
  if (!tableExists(db, "subagent_runs")) {
    return;
  }
  const queries = getNodeSqliteKysely<Pick<DB, "subagent_runs">>(db);
  const populated =
    executeSqliteQuerySync(db, queries.selectFrom("subagent_runs").select("run_id").limit(1)).rows
      .length > 0;
  if (!populated) {
    return;
  }
  const columns = readTableColumns(db, "subagent_runs");
  if (!columns.has("requester_store_path") || !columns.has("controller_store_path")) {
    throw new Error("Update rehearsal cannot isolate legacy subagent parent stores");
  }
  const physicalStores = new Map<string, string>();
  for (const [identity, discovery] of params.files) {
    if (!params.admittedDatabases.has(identity)) {
      continue;
    }
    const source = discovery.spellings[0];
    const physical = safeRealpathSync(source);
    if (physical) {
      physicalStores.set(physical, params.targetPath(source));
    }
  }
  const projectParentStore = (stored: string | null) => {
    if (stored === null) {
      return null;
    }
    const identity = resolveUpdateCandidateStateIdentity(params.sourceRoot, stored);
    const discovery = params.files.get(identity);
    if (path.isAbsolute(stored)) {
      if (discovery && params.admittedDatabases.has(identity)) {
        return params.targetPath(discovery.spellings[0]);
      }
      const physical = safeRealpathSync(stored);
      const projected = physical && physicalStores.get(physical);
      if (projected) {
        return projected;
      }
    }
    throw new Error("Update rehearsal subagent parent store was not snapshot-admitted");
  };
  const parents = executeSqliteQuerySync(
    db,
    queries
      .selectFrom("subagent_runs")
      .select(["run_id", "requester_store_path", "controller_store_path"]),
  ).rows;
  const projectedParents = parents.map((parent) => ({
    runId: parent.run_id,
    requester_store_path: projectParentStore(parent.requester_store_path),
    controller_store_path: projectParentStore(parent.controller_store_path),
  }));
  runSqliteImmediateTransactionSync(db, () => {
    for (const { runId, ...stores } of projectedParents) {
      // Indexed selectors own runtime routing; payload copies remain historical data.
      executeSqliteQuerySync(
        db,
        queries.updateTable("subagent_runs").set(stores).where("run_id", "=", runId),
      );
    }
  });
}
