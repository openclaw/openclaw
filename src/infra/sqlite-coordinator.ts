import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { isSqliteLockError, withSqliteNativeOpen } from "./sqlite-error-diagnostics.js";
import { beginSqliteCoordinatorReservation } from "./sqlite-transaction.js";

export type SqliteCoordinatorLease = {
  readonly closed: boolean;
  release: () => void;
};

/**
 * Hold a contentless exclusive SQLite lock across filesystem and metadata work.
 * This is a lock primitive, not a state-store connection: it never commits data.
 * The caller supplies a dedicated coordinator path in its private directory.
 */
export function tryAcquireExclusiveSqliteCoordinator(
  location: string,
  options: { busyTimeoutMs?: number } = {},
): SqliteCoordinatorLease | null {
  const busyTimeoutMs = options.busyTimeoutMs ?? 0;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError("SQLite coordinator busy timeout must be a nonnegative safe integer");
  }
  const database = withSqliteNativeOpen(() => openNodeSqliteDatabase(location));
  let rollback: () => void;
  try {
    rollback = beginSqliteCoordinatorReservation(database, location, busyTimeoutMs);
  } catch (error) {
    const acquisitionErrors: unknown[] = [error];
    try {
      database.close();
    } catch (closeError) {
      acquisitionErrors.push(closeError);
    }
    if (acquisitionErrors.length > 1) {
      throw new AggregateError(
        acquisitionErrors,
        "SQLite coordinator acquisition and close failed",
        {
          cause: error,
        },
      );
    }
    if (isSqliteLockError(error)) {
      return null;
    }
    throw error;
  }
  return {
    get closed() {
      return !database.isOpen;
    },
    release() {
      if (!database.isOpen) {
        return;
      }
      const errors: unknown[] = [];
      if (database.isTransaction) {
        try {
          rollback();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        database.close();
      } catch (error) {
        errors.push(error);
      }
      // A failed native close can be retried; a physically closed lease is terminal.
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "SQLite coordinator rollback and close failed", {
          cause: errors[0],
        });
      }
    },
  };
}
