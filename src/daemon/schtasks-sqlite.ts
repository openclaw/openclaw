import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { isStateDatabaseMaintenanceContention } from "../infra/gateway-state-owner-record.js";
import { isSqliteLockError, sqliteExtendedResultCode } from "../infra/sqlite-error-diagnostics.js";
import { sleep } from "../utils.js";

export function isScheduledTaskSqliteSharingError(error: unknown): boolean {
  return (
    process.platform === "win32" &&
    (isSqliteLockError(error) || [1546, 4618, 4874].includes(sqliteExtendedResultCode(error) ?? -1))
  );
}

export async function retryScheduledTaskLeaseRead<T>(read: () => T | Promise<T>): Promise<T> {
  for (
    const deadline =
      performance.now() +
      resolveTimeoutMs("daemon.schtasks-sqlite.retry-scheduled-task-lease-read", 15_000);
    ;
  ) {
    try {
      return await read();
    } catch (error) {
      if (
        !(
          isScheduledTaskSqliteSharingError(error) || isStateDatabaseMaintenanceContention(error)
        ) ||
        performance.now() >= deadline
      ) {
        throw error;
      }
      await sleep(Math.min(100, deadline - performance.now()));
    }
  }
}
