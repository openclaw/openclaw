import type { EngineConnection } from "../infra/sql-connection.js";
import type { AgentWorkerOperationContext } from "./openclaw-agent-operation-context.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

type Handlers = WorkerOperationHandlers<AgentWorkerOperationContext>;

function committedUsageWrite<Input, Result>(
  label: string,
  write: (db: EngineConnection, input: Input) => Result,
  beforeTransaction?: (db: EngineConnection) => void,
) {
  return (input: Input, { writeTransaction, admit, open }: AgentWorkerOperationContext) => {
    beforeTransaction?.(open().db);
    return writeTransaction(label, "Usage cache", ({ db }) => {
      const result = write(db, input);
      admit("commit");
      return result;
    });
  };
}

export async function loadUsageCacheOperations() {
  const [
    {
      pruneSessionCostUsageRollupsInDatabase,
      retireLegacySessionCostUsageCacheInDatabase,
      writeSessionCostUsageRollupsInDatabase,
    },
    { withSqliteDatabaseWriteScope },
    { writeSessionCostUsageQuartersInDatabase },
    { readSessionUsageIndexInputs },
  ] = await Promise.all([
    import("../infra/session-cost-usage-cache.kernel.js"),
    import("../infra/sqlite-database-admission.js"),
    import("../infra/session-cost-usage-quarters.worker.js"),
    import("./openclaw-agent-session-usage-schema.js"),
  ]);
  return {
    "usageCache.retireLegacy": committedUsageWrite(
      "session-cost-usage.legacy.retire",
      (db, _input: undefined) => retireLegacySessionCostUsageCacheInDatabase(db),
    ),
    "usageCache.writeRollup": committedUsageWrite(
      "session-cost-usage.rollup.write",
      (db, input: Parameters<typeof writeSessionCostUsageRollupsInDatabase>[1]) => {
        writeSessionCostUsageRollupsInDatabase(db, input);
        return true;
      },
      readSessionUsageIndexInputs,
    ),
    "usageCache.writeQuarters": committedUsageWrite(
      "session-cost-usage.quarters.write",
      (db, input: Parameters<typeof writeSessionCostUsageQuartersInDatabase>[1]) => {
        writeSessionCostUsageQuartersInDatabase(db, input);
        return true;
      },
      readSessionUsageIndexInputs,
    ),
    "usageCache.prune": committedUsageWrite(
      "session-cost-usage.rollup.prune",
      (db, input: Parameters<typeof pruneSessionCostUsageRollupsInDatabase>[1]) =>
        withSqliteDatabaseWriteScope(db, [], () =>
          pruneSessionCostUsageRollupsInDatabase(db, input),
        ),
    ),
  } satisfies Handlers;
}
