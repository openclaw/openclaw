import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { normalizeSqliteNonNegativeInteger } from "./sqlite-busy-timeout.js";
import { assertTransactionUsable } from "./sqlite-transaction.js";
import type {
  SqliteWalCheckpointMode,
  SqliteWalCheckpointSnapshot,
} from "./sqlite-wal-checkpoint.js";
import type { DatabasePathIdentity } from "./sqlite-worker-identity.js";

export type SqliteWalScan = "short" | "full" | "deferred";

export type SqliteWalTickRequest = {
  identity: DatabasePathIdentity;
  checkpoint?: SqliteWalCheckpointSnapshot;
};

export type SqliteWalTickResult = {
  checkpoint: SqliteWalCheckpointSnapshot;
  elapsedMs: number;
};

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
  plannerStatisticsDeferred?: boolean;
};

export type DeferredMaintenance = () => "wait" | "done";

export type SqliteWalWriteAdmission = (operation: DeferredMaintenance) => Promise<void>;

type MaintenanceAdmission = {
  identity?: DatabasePathIdentity;
  admit?: SqliteWalWriteAdmission;
  execute?: (request: SqliteWalPeriodicRequest) => Promise<SqliteWalPeriodicResult | undefined>;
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

export function isSqliteWalWorkerMaintained(database: DatabaseSync): boolean {
  return admissions.get(database)?.execute !== undefined;
}

export function cancelSqliteWalWriteAdmission(database: DatabaseSync): void | Promise<void> {
  return admissions.get(database)?.cancel?.();
}

export function createSqliteWalMaintenanceScheduler(
  database: DatabaseSync,
  operation: (
    request: SqliteWalPeriodicRequest,
    inspected: boolean,
    admission?: Pick<MaintenanceAdmission, "identity" | "admit">,
  ) => SqliteWalPeriodicResult | "wait" | Promise<void>,
  prepare: (maxPages: number) => SqliteWalPeriodicRequest | undefined,
  observe: (snapshot: SqliteWalCheckpointSnapshot) => void,
  onError: (error: unknown) => void,
  inspect: ((scan: SqliteWalScan) => Promise<boolean>) | undefined,
  stopCheckpointTick: () => void,
) {
  const existingAdmission = admissions.get(database);
  admissions.set(database, { ...existingAdmission, stopCheckpointTick });
  let pending: Promise<void> | undefined;
  let requestedPages = 0;
  const run = async () => {
    // A deferred worker must queue before yielding. It checks synchronously
    // when the next write lease flushes the operation.
    const scan = admissions.get(database)?.admit ? undefined : inspect;
    let inspected = false;
    if (scan) {
      const full = requestedPages > 0;
      // A short tick only protects an eligible checkpoint. Full inspection
      // stays periodic even while the worker suspends maintenance.
      if (!full && (isSqliteWalWorkerMaintained(database) || !prepare(0))) {
        return;
      }
      inspected = await scan(full ? "full" : "short");
      // Give a full pass that joined mid-scan its own inspection. The loop
      // below rechecks eligibility after each asynchronous scan.
      if (!full && requestedPages > 0) {
        return;
      }
    }
    let remaining = requestedPages;
    requestedPages = 0;
    let continuation = false;
    while (true) {
      const request = prepare(remaining);
      const admission = admissions.get(database);
      if (!request || (remaining === 0 && admission?.execute)) {
        break;
      }
      request.continuation = continuation;
      let result: SqliteWalPeriodicResult | undefined;
      let copy: Promise<void> | undefined;
      const admitted: DeferredMaintenance = () => {
        if (prepare(remaining)) {
          const attempt = operation(request, inspected && !admission?.admit, admission);
          if (attempt === "wait") {
            return "wait";
          }
          if (attempt instanceof Promise) {
            copy = attempt;
          } else {
            result = attempt;
          }
        }
        return "done";
      };
      if (admission?.execute) {
        result = await admission.execute(request);
        if (result?.checkpoint) {
          observe(result.checkpoint);
        }
      } else if (admission?.admit) {
        await admission.admit(admitted);
      } else {
        admitted();
      }
      if (copy) {
        await copy;
        break;
      }
      const reclaimed = result?.reclaimedPages ?? 0;
      remaining -= reclaimed;
      if (result?.deferred || reclaimed <= 0 || remaining <= 0) {
        break;
      }
      continuation = true;
      await setImmediate();
      if (scan) {
        if (!prepare(remaining)) {
          return;
        }
        inspected = await scan("full");
      }
    }
  };
  const maintain = (maxPages = 0) => {
    // A full pass arriving during a short tick must survive the shared
    // inspection and any continuation of the previous pass.
    requestedPages = Math.max(requestedPages, maxPages);
    if (!pending) {
      pending = (async () => {
        try {
          while (true) {
            await run();
            if (requestedPages === 0) {
              return;
            }
          }
        } catch (error) {
          onError(error);
        } finally {
          pending = undefined;
        }
      })();
    }
    // Keep the periodic clock running while a worker waits for its next lease.
    // Observe on every interval, but only flush can admit the queued write.
    if (maxPages > 0 && inspect && admissions.get(database)?.admit) {
      return inspect("deferred").then(() => undefined);
    }
    return pending;
  };
  return { maintain, drain: () => pending };
}

export function registerDeferredSqliteWalWriteAdmission(
  database: DatabaseSync,
  getIdentity?: () => DatabasePathIdentity,
): (assertCurrent: () => void) => void {
  const existing = admissions.get(database)?.flush;
  if (existing) {
    return existing;
  }
  let pending:
    | { operation: DeferredMaintenance; resolve: () => void; reject: (error: unknown) => void }
    | undefined;
  const flush = (assertCurrent: () => void) => {
    const current = pending;
    pending = undefined;
    if (current) {
      try {
        assertCurrent();
        if (current.operation() === "wait") {
          // No write started. Keep this request and its waiter for the next lease.
          pending = current;
        } else {
          current.resolve();
        }
      } catch (error) {
        current.reject(error);
      }
    }
    if (database.isOpen && database.isTransaction) {
      assertTransactionUsable(database);
    }
  };
  admissions.set(database, {
    stopCheckpointTick: admissions.get(database)?.stopCheckpointTick,
    identity: getIdentity?.(),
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
