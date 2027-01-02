import type { AgentWorkerOperationContext } from "./openclaw-agent-operation-context.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

type Handlers = WorkerOperationHandlers<AgentWorkerOperationContext>;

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
    { claimMovedSessionUsageSourcesInDatabase, readMovedSessionUsageSourcesInDatabase },
  ] = await Promise.all([
    import("../infra/session-cost-usage-cache.kernel.js"),
    import("../infra/sqlite-database-admission.js"),
    import("../infra/session-cost-usage-quarters.worker.js"),
    import("./openclaw-agent-session-usage-schema.js"),
    import("../infra/session-cost-usage-partitions.worker.js"),
  ]);
  return {
    "usageCache.claimMoved": (
      input: Parameters<typeof claimMovedSessionUsageSourcesInDatabase>[1],
      { writeTransaction, admit, open },
    ) => {
      if (readMovedSessionUsageSourcesInDatabase(open().db, input).length === 0) {
        return false;
      }
      return writeTransaction("session-cost-usage.moved.claim", "Usage cache", ({ db }) => {
        claimMovedSessionUsageSourcesInDatabase(db, input);
        admit("commit");
        return true;
      });
    },
    "usageCache.retireLegacy": (_input: undefined, { writeTransaction, admit }) =>
      writeTransaction("session-cost-usage.legacy.retire", "Usage cache", ({ db }) => {
        retireLegacySessionCostUsageCacheInDatabase(db);
        admit("commit");
      }),
    "usageCache.writeRollup": (
      input: Parameters<typeof writeSessionCostUsageRollupsInDatabase>[1],
      { writeTransaction, admit, open },
    ) => {
      readSessionUsageIndexInputs(open().db);
      return writeTransaction(
        "session-cost-usage.rollup.write",
        "Usage cache",
        ({ db }) => {
          writeSessionCostUsageRollupsInDatabase(db, input);
          admit("commit");
          return true;
        },
        undefined,
        false,
        "resource:usage-cache",
      );
    },
    "usageCache.writeQuarters": (
      input: Parameters<typeof writeSessionCostUsageQuartersInDatabase>[1],
      { writeTransaction, admit, open },
    ) => {
      readSessionUsageIndexInputs(open().db);
      return writeTransaction(
        "session-cost-usage.quarters.write",
        "Usage cache",
        ({ db }) => {
          writeSessionCostUsageQuartersInDatabase(db, input);
          admit("commit");
          return true;
        },
        undefined,
        false,
        "resource:usage-cache",
      );
    },
    "usageCache.prune": (
      input: Parameters<typeof pruneSessionCostUsageRollupsInDatabase>[1],
      { writeTransaction, admit },
    ) =>
      writeTransaction("session-cost-usage.rollup.prune", "Usage cache", ({ db }) => {
        withSqliteDatabaseWriteScope(db, [], () =>
          pruneSessionCostUsageRollupsInDatabase(db, input),
        );
        admit("commit");
      }),
  } satisfies Handlers;
}
