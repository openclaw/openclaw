import { formatErrorMessage } from "../infra/errors.js";
import { isSqliteCorruptionError } from "../infra/sqlite-error-diagnostics.js";
import { formatStateDatabaseCorruptionRecovery } from "../infra/state-repair-message.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

export async function inspectUpdateSharedState<T>(
  stage: "shared state ownership check" | "deferred plugin migration check",
  env: NodeJS.ProcessEnv,
  inspect: (databasePath: string) => Promise<T>,
): Promise<T> {
  const databasePath = resolveOpenClawStateSqlitePath(env);
  try {
    return await inspect(databasePath);
  } catch (cause) {
    if (!isSqliteCorruptionError(cause)) {
      throw cause;
    }
    throw new Error(
      `Update stopped at the ${stage} for ${databasePath}: ${formatErrorMessage(cause)}. This read-only check did not change the database. ${formatStateDatabaseCorruptionRecovery()}`,
      { cause },
    );
  }
}
