import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { resolveDatabasePathKey } from "../infra/sqlite-worker-identity.js";

export function resolveTrajectoryArchiveDatabase(store: string | undefined, agentId: string) {
  const storePath = resolveSessionStorePathCore(store, { agentId });
  const scope = resolveSqliteReadScope({ agentId, storePath });
  if (scope.databaseAgentId !== undefined || scope.agentId !== agentId) {
    throw new Error(
      "Trajectory archives require a dedicated SQLite database for the selected agent.",
    );
  }
  const options = toDatabaseOptions(scope);
  if (options.path) {
    options.path = resolveDatabasePathKey(options.path);
  }
  return options;
}
