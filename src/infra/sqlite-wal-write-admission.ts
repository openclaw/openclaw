import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { normalizeSqliteNonNegativeInteger } from "./sqlite-busy-timeout.js";
import { assertTransactionUsable } from "./sqlite-transaction.js";
import type {
  SqliteWalCheckpointMode,
  SqliteWalCheckpointSnapshot,
} from "./sqlite-wal-checkpoint.js";

export type SqliteWalPeriodicRequest = {
  maxPages: number;
  continuation?: boolean;
  scheduled?: boolean;
  emergency?: boolean;
  checkpointMode: SqliteWalCheckpointMode;
  checkpoint?: SqliteWalCheckpointSnapshot;
};

export type SqliteWalPeriodicResult = {
  reclaimedPages: number;
  checkpoint?: SqliteWalCheckpointSnapshot;
  deferred?: boolean;
};

type MaintenanceAdmission = {
  admit?: (operation: () => void) => Promise<void>;
  execute?: (request: SqliteWalPeriodicRequest) => Promise<SqliteWalPeriodicResult | undefined>;
  /** Runs checkpoint-only requests off this thread; undefined means the tick was missed. */
  checkpoint?: (request: SqliteWalPeriodicRequest) => Promise<SqliteWalPeriodicResult | undefined>;
  flush?: (assertCurrent: () => void) => void;
  cancel?: () => void | Promise<void>;
  stopCheckpointTick?: () => void;
};

const admissions = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteWalWriteAdmissions"),
  () => new WeakMap<DatabaseSync, MaintenanceAdmission>(),
);

export const DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES = 16_384;

export function setSqliteWalAutoCheckpoint(
  database: DatabaseSync,
  pages = DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES,
): void {
  const limit = normalizeSqliteNonNegativeInteger(pages, "autoCheckpointPages");
  // sqlite-allow-raw -- Checkpoint policy belongs to the WAL owner.
  database.exec(`PRAGMA wal_autocheckpoint = ${limit};`);
}

export function registerSqliteWalWorkerMaintenance(
  database: DatabaseSync,
  execute: NonNullable<MaintenanceAdmission["execute"]>,
  cancel?: MaintenanceAdmission["cancel"],
): void {
  setSqliteWalAutoCheckpoint(database, 0);
  const stopCheckpointTick = admissions.get(database)?.stopCheckpointTick;
  admissions.set(database, { execute, cancel });
  stopCheckpointTick?.();
}

export function registerSqliteWalCheckpointDelegate(
  database: DatabaseSync,
  checkpoint: NonNullable<MaintenanceAdmission["checkpoint"]>,
): void {
  admissions.set(database, { ...admissions.get(database), checkpoint });
}

export function isSqliteWalWorkerMaintained(database: DatabaseSync): boolean {
  return admissions.get(database)?.execute !== undefined;
}

export function cancelSqliteWalWriteAdmission(database: DatabaseSync): void | Promise<void> {
  return admissions.get(database)?.cancel?.();
}

export function createSqliteWalMaintenanceScheduler(
  database: DatabaseSync,
  operation: (request: SqliteWalPeriodicRequest) => SqliteWalPeriodicResult,
  prepare: (maxPages: number) => SqliteWalPeriodicRequest | undefined,
  observe: (snapshot: SqliteWalCheckpointSnapshot) => void,
  onError: (error: unknown) => void,
  pageBudget: () => number,
  stopCheckpointTick: () => void,
): () => Promise<void> {
  const existingAdmission = admissions.get(database);
  admissions.set(database, { ...existingAdmission, stopCheckpointTick });
  let pending: Promise<void> | undefined;
  return () => {
    if (!pending) {
      const run = async () => {
        let remaining = pageBudget();
        let continuation = false;
        while (true) {
          const request = prepare(remaining);
          if (!request || (remaining === 0 && admissions.get(database)?.execute)) {
            return;
          }
          request.continuation = continuation;
          let result: SqliteWalPeriodicResult | undefined;
          const admitted = () => {
            if (prepare(remaining)) {
              result = operation(request);
            }
          };
          const admission = admissions.get(database);
          if (admission?.checkpoint && request.maxPages === 0) {
            // Checkpoint-only work belongs to the checkpointer thread; a missed tick is retried there.
            result = await admission.checkpoint(request);
            if (result?.checkpoint) {
              observe(result.checkpoint);
            }
          } else if (admission?.execute) {
            result = await admission.execute(request);
            if (result?.checkpoint) {
              observe(result.checkpoint);
            }
          } else if (admission?.admit) {
            await admission.admit(admitted);
          } else {
            admitted();
          }
          const reclaimed = result?.reclaimedPages ?? 0;
          remaining -= reclaimed;
          if (result?.deferred || reclaimed <= 0 || remaining <= 0) {
            return;
          }
          continuation = true;
          await setImmediate();
        }
      };
      pending = run()
        .catch(onError)
        .finally(() => {
          pending = undefined;
        });
    }
    return pending;
  };
}

export function registerDeferredSqliteWalWriteAdmission(
  database: DatabaseSync,
): (assertCurrent: () => void) => void {
  const existing = admissions.get(database)?.flush;
  if (existing) {
    return existing;
  }
  let pending:
    | { operation: () => void; resolve: () => void; reject: (error: unknown) => void }
    | undefined;
  const flush = (assertCurrent: () => void) => {
    const current = pending;
    pending = undefined;
    if (current) {
      try {
        assertCurrent();
        current.operation();
        current.resolve();
      } catch (error) {
        current.reject(error);
      }
    }
    if (database.isOpen && database.isTransaction) {
      assertTransactionUsable(database);
    }
  };
  const { stopCheckpointTick, checkpoint } = admissions.get(database) ?? {};
  admissions.set(database, {
    stopCheckpointTick,
    checkpoint,
    admit: (operation) =>
      new Promise<void>((resolve, reject) => {
        pending = { operation, resolve, reject };
      }),
    flush,
    cancel: () => {
      pending?.resolve();
      pending = undefined;
    },
  });
  return flush;
}
