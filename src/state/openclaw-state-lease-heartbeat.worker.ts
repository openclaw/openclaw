import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { coerceErrorMessage, toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { installDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { assertStateDatabaseAccessAllowed } from "../infra/gateway-state-owner.js";
import { bindPostgresPool } from "../infra/postgres-sync/pool-state.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { runWithSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { withSqliteDatabaseAdmissionExchange } from "../infra/sqlite-database-admission.js";
import {
  isSqliteLockError,
  sqliteErrorCode,
  sqliteExtendedResultCode,
} from "../infra/sqlite-error-diagnostics.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { guardSqliteWalWriteback } from "../infra/sqlite-wal.js";
import { exchangeSqliteDatabaseAdmissions } from "../infra/sqlite-worker-database-admission-relay.js";
import { assertExistingDatabaseIdentity } from "../infra/sqlite-worker-identity.js";
import { serveWorkerMemorySamples } from "../infra/worker-memory.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import { stateEngineInput } from "./openclaw-state-db-engine-input.js";
import {
  openTrackedStateDatabase,
  closeTrackedStateDatabase,
  readTrackedStateDatabaseIdentity,
} from "./openclaw-state-db-handle.js";
import {
  createOpenClawStateLeaseLostError,
  OpenClawStateLeaseError,
} from "./openclaw-state-lease-error.js";
import {
  leaseHeartbeatState as state,
  leaseHeartbeatStartupPhase as startupPhase,
  LEASE_HEARTBEAT_START_TIMEOUT_MS,
  LEASE_CONTENTION_RETRY_MS,
  type LeaseHeartbeatLoss,
  type LeaseHeartbeatRenewalFailure,
  type LeaseHeartbeatReply,
  type LeaseHeartbeatParentMessage,
  type LeaseHeartbeatWorkerData,
} from "./openclaw-state-lease-heartbeat-shared.js";
import {
  createStateLeaseRenewalScheduler,
  type StateLeaseRenewal,
  type StateLeaseRenewalOutcome,
} from "./openclaw-state-lease-renewal.worker.js";
import {
  readOpenClawStateLeaseExpiry,
  readOpenClawStateLeaseLoss,
  renewOpenClawStateLeaseInTransaction,
} from "./openclaw-state-lease-store.js";
import { encodeOpenClawStateWorkerError } from "./openclaw-state-worker-error.js";

type HeartbeatRegistration = { registration: LeaseHeartbeatWorkerData; port: MessagePort };
type HeartbeatDatabase = {
  database: EngineConnection;
  close: () => void;
  renewals: ReturnType<typeof createStateLeaseRenewalScheduler>;
  references: number;
};
const databases = new Map<string, HeartbeatDatabase>();
let openExistingStatePostgresConnection:
  | typeof import("./openclaw-state-db-engine.js").openExistingStatePostgresConnection
  | undefined;

async function startHeartbeat(
  params: LeaseHeartbeatWorkerData,
  port: MessagePort,
  primary = false,
): Promise<void> {
  const startupDeadline = Date.now() + LEASE_HEARTBEAT_START_TIMEOUT_MS;
  let retainedDatabase: HeartbeatDatabase | undefined;
  const databaseKey = JSON.stringify([params.path, params.expectedIdentity]);
  const admissionFailure = (cause: unknown) =>
    new OpenClawStateLeaseError("state lease heartbeat database admission failed", {
      code: "OPENCLAW_STATE_LEASE_STORAGE_FAILED",
      loss: { reason: "admission-failed" },
      cause,
    });
  const operationLoss = (error: unknown) =>
    error instanceof OpenClawStateLeaseError && error.loss
      ? error.loss
      : { reason: "storage-failed" as const };
  function withDatabaseAdmission<T>(operation: () => T): T {
    return withSqliteDatabaseAdmissionExchange((admissions, location, create, observedLocation) => {
      try {
        return exchangeSqliteDatabaseAdmissions(
          params.databaseAdmissionPort,
          admissions,
          location,
          create,
          observedLocation,
        );
      } catch (error) {
        throw admissionFailure(error);
      }
    }, operation);
  }
  const shared = new BigInt64Array(params.shared);
  const renewalProgress = new BigInt64Array(params.renewalProgress);
  Atomics.store(shared, state.startupPhase, startupPhase["body-entry"]);
  function observeDurableExpiry(expiresAt: number | undefined) {
    Atomics.store(shared, state.expiresAt, BigInt(expiresAt ?? 0));
    return expiresAt;
  }
  function openHeartbeatDatabaseOnce() {
    const postgres = openExistingStatePostgresConnection?.(params.path, params.expectedIdentity);
    if (postgres) {
      return {
        database: postgres.database.db,
        close: () => {
          postgres.close();
        },
      };
    }
    const database = openTrackedStateDatabase(params.path, {
      existingOnly: true,
      expectedIdentity: params.expectedIdentity,
    });
    try {
      // This can be the last writer after Gateway drains the managed state handles.
      guardSqliteWalWriteback(database, {
        databasePath: params.path,
        databaseLabel: "openclaw-state",
      });
    } catch (error) {
      closeTrackedStateDatabase(database);
      throw error;
    }
    return { database, close: () => closeTrackedStateDatabase(database) };
  }
  function openHeartbeatDatabase() {
    // The parent's bound is a retry deadline, not ownership. Renewal below still
    // checks the exact current persisted owner/expiry before changing the row.
    const remaining = () =>
      Math.min(startupDeadline, Number(Atomics.load(shared, state.expiresAt))) - Date.now();
    while (remaining() > 0 && Atomics.load(shared, state.status) === state.starting) {
      try {
        return openHeartbeatDatabaseOnce();
      } catch (error) {
        if (!isSqliteLockError(error)) {
          throw error;
        }
      }
      Atomics.wait(
        shared,
        state.status,
        state.starting,
        Math.max(1, Math.min(LEASE_CONTENTION_RETRY_MS, remaining())),
      );
    }
    throw new Error("state lease heartbeat startup deadline expired or owner stopped");
  }
  let db: EngineConnection;
  function assertDatabaseAccess(): void {
    try {
      assertStateDatabaseAccessAllowed(params.path);
      const identity = readTrackedStateDatabaseIdentity(db);
      if (!identity) {
        throw new Error("State lease heartbeat database has no admitted physical identity");
      }
      assertExistingDatabaseIdentity(params.path, params.expectedIdentity, identity.birthtime);
    } catch (error) {
      throw admissionFailure(error);
    }
  }
  function withHeartbeatDatabase<T>(operation: () => T): T {
    const database = retainedDatabase;
    if (!database) {
      throw new Error("State lease heartbeat database is closed");
    }
    db = database.database;
    assertDatabaseAccess();
    try {
      return operation();
    } catch (error) {
      if (!isPostgresSqlConnection(db) || db.isOpen) {
        throw error;
      }
      // Only heartbeat reads and conditional renewals are repeated. Each renewal
      // still requires the same persisted owner and an unexpired lease, even if
      // the interrupted write committed. A second failure keeps the loss path.
      database.close();
      Object.assign(database, openHeartbeatDatabaseOnce());
      db = database.database;
      assertDatabaseAccess();
      return operation();
    }
  }
  let processOwner = params.processOwner;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let fenced = false;
  const scheduledRenewal: StateLeaseRenewal = {
    identity: params.identity,
    leaseMs: params.leaseMs,
    intervalMs: params.heartbeatMs,
    execute: (operation) => withRenewalProgress(() => withHeartbeatDatabase(operation)),
    complete: (outcome) =>
      runAutomatic(() => renewInWorker(false, "automatic-renewal", outcome), "automatic-renewal"),
  };
  const close = () => {
    if (closed) {
      return;
    }
    clearTimeout(heartbeat);
    retainedDatabase?.renewals.cancel(scheduledRenewal);
    try {
      if (retainedDatabase) {
        if (retainedDatabase.references === 1) {
          retainedDatabase.close();
          databases.delete(databaseKey);
        } else {
          retainedDatabase.references--;
        }
        retainedDatabase = undefined;
      }
    } catch (error) {
      port.postMessage({ closeError: coerceErrorMessage(error) }, []);
      return;
    }
    closed = true;
    params.databaseAdmissionPort.close();
    params.lossPort.close();
    port.off("message", receiveMessage);
    if (primary) {
      port.postMessage({ closed: true }, []);
    } else {
      port.close();
    }
  };
  let attempt = 0;
  let firstLoss: LeaseHeartbeatLoss | undefined;
  const observeLoss = () => {
    try {
      return withDatabaseAdmission(() =>
        readOpenClawStateLeaseLoss(retainedDatabase?.database ?? db, params.identity),
      );
    } catch (error) {
      return operationLoss(error);
    }
  };
  const recordLoss = (loss: LeaseHeartbeatLoss) => {
    if (firstLoss || Atomics.load(shared, state.status) === state.closed) {
      return;
    }
    firstLoss = loss;
    params.lossPort.postMessage(loss, []);
  };
  const lose = (loss: LeaseHeartbeatLoss) => {
    // Queue the cause before making loss observable to a synchronous parent.
    recordLoss(loss);
    Atomics.compareExchange(shared, state.status, state.starting, state.lost);
    Atomics.compareExchange(shared, state.status, state.ready, state.lost);
    close();
  };
  const renewInWorker = (
    explicit: boolean,
    path: LeaseHeartbeatLoss["path"],
    outcome?: StateLeaseRenewalOutcome,
  ): number | undefined => {
    if (Atomics.load(shared, state.status) >= state.closed) {
      return undefined;
    }
    let expiresAt: number | undefined;
    let contentionError: unknown;
    attempt += 1;
    try {
      if (outcome && "error" in outcome) {
        throw outcome.error;
      }
      // Native lookup can be slow; keep it outside write admission and startup readiness.
      if (
        processOwner?.identity.startedAt === null &&
        Atomics.load(shared, state.status) === state.ready
      ) {
        processOwner.identity.startedAt = getFileLockProcessStartTime(
          processOwner.identity.pid,
          processOwner.env,
        );
      }
      const renew = () =>
        runSqliteImmediateTransactionSync(
          db,
          () => {
            assertDatabaseAccess();
            if (Atomics.load(shared, state.status) >= state.closed) {
              return undefined;
            }
            return renewOpenClawStateLeaseInTransaction(
              db,
              params.identity,
              params.leaseMs,
              processOwner?.identity,
            );
          },
          { operationLabel: "state.lease.renew", logger: { warn() {} } },
        );
      expiresAt = outcome
        ? outcome.expiresAt
        : withHeartbeatDatabase(() =>
            isPostgresSqlConnection(db)
              ? renew()
              : runWithSqliteBusyTimeout(db, 0, renew, { lockFailureReporting: "suppress" }),
          );
      if (expiresAt !== undefined) {
        Atomics.store(shared, state.lastRenewedAt, BigInt(expiresAt - params.leaseMs));
      }
      if (expiresAt !== undefined && processOwner?.identity.startedAt != null) {
        processOwner = undefined;
      }
    } catch (error) {
      if (!isSqliteLockError(error)) {
        port.postMessage(
          {
            name: error instanceof Error ? error.name : "Error",
            message: coerceErrorMessage(error),
            code: sqliteErrorCode(error),
            errcode: sqliteExtendedResultCode(error),
            attempt,
            elapsedMs: Date.now() - params.acquiredAt,
          } satisfies LeaseHeartbeatRenewalFailure,
          [],
        );
        if (explicit) {
          throw error;
        }
        lose({ path, outcome: "operation-error", leaseLoss: operationLoss(error) });
        return undefined;
      }
      contentionError = error;
      if (!isPostgresSqlConnection(db) && Atomics.load(shared, state.ownerFence) === 1n) {
        // The owner holds this file's only writer. Its committed expiry cannot
        // establish loss until that transaction settles. Resume renewal afterward.
        clearTimeout(heartbeat);
        retainedDatabase?.renewals.cancel(scheduledRenewal);
        if (!fenced) {
          fenced = true;
          void Promise.resolve(Atomics.waitAsync(shared, state.ownerFence, 1n).value).then(() => {
            fenced = false;
            runAutomatic(renew, "automatic-renewal");
          });
        }
        if (explicit) {
          throw error;
        }
        return Number(Atomics.load(shared, state.expiresAt));
      }
      assertDatabaseAccess();
      expiresAt = readOpenClawStateLeaseExpiry(db, params.identity);
    }
    observeDurableExpiry(expiresAt);
    if (expiresAt === undefined) {
      if (!explicit) {
        lose({ path, outcome: "no-current-owned-unexpired-row", leaseLoss: observeLoss() });
      }
      return undefined;
    }
    // Contention may delay renewal, but must never delay expiry detection by a
    // full heartbeat interval or authorize renewal after the persisted deadline.
    clearTimeout(heartbeat);
    retainedDatabase?.renewals.cancel(scheduledRenewal);
    if (
      contentionError === undefined &&
      processOwner === undefined &&
      (!params.deferActivation || Atomics.load(shared, state.status) === state.ready)
    ) {
      retainedDatabase?.renewals.schedule(scheduledRenewal, expiresAt);
      return expiresAt;
    }
    heartbeat = setTimeout(
      () => {
        if (params.deferActivation && Atomics.load(shared, state.status) === state.starting) {
          runAutomatic(activateHeartbeat, "activation");
        } else {
          runAutomatic(renew, "automatic-renewal");
        }
      },
      Math.max(
        1,
        Math.min(
          contentionError === undefined ? params.heartbeatMs : LEASE_CONTENTION_RETRY_MS,
          expiresAt - Date.now(),
        ),
      ),
    );
    heartbeat.unref();
    // A still-valid old expiry permits automatic retry, not renewal success.
    if (explicit && contentionError !== undefined) {
      throw toErrorObject(contentionError, "state lease heartbeat renewal was delayed");
    }
    return expiresAt;
  };

  // The carrier joins native renewal settlement before terminating this worker.
  function withRenewalProgress<T>(operation: () => T): T {
    Atomics.add(renewalProgress, 0, 1n);
    try {
      return withDatabaseAdmission(operation);
    } finally {
      Atomics.add(renewalProgress, 0, 1n);
      Atomics.notify(renewalProgress, 0);
    }
  }
  const renew = (
    explicit = false,
    path: LeaseHeartbeatLoss["path"] = "automatic-renewal",
  ): number | undefined => withRenewalProgress(() => renewInWorker(explicit, path));

  function activateHeartbeat(): void {
    let expiresAt: number | undefined;
    try {
      Atomics.store(shared, state.startupPhase, startupPhase["initial-renew-start"]);
      expiresAt = renew(params.deferActivation === true, "activation");
      Atomics.store(shared, state.startupPhase, startupPhase["initial-renew-returned"]);
    } catch (error) {
      if (params.deferActivation && isSqliteLockError(error)) {
        clearTimeout(heartbeat);
        heartbeat = setTimeout(
          () => runAutomatic(activateHeartbeat, "activation"),
          Math.max(
            1,
            Math.min(
              LEASE_CONTENTION_RETRY_MS,
              Number(Atomics.load(shared, state.expiresAt)) - Date.now(),
            ),
          ),
        );
        return;
      }
      lose({ path: "activation", outcome: "operation-error", leaseLoss: operationLoss(error) });
      return;
    }
    if (expiresAt === undefined) {
      lose({
        path: "activation",
        outcome: "no-current-owned-unexpired-row",
        leaseLoss: observeLoss(),
      });
      return;
    }
    if (
      Atomics.compareExchange(shared, state.status, state.starting, state.ready) === state.starting
    ) {
      port.postMessage(null, []);
    }
  }
  const receive = (
    request: LeaseHeartbeatParentMessage | { close: true } | HeartbeatRegistration,
  ) => {
    if ("registration" in request) {
      return;
    }
    if ("close" in request) {
      Atomics.store(shared, state.status, state.closed);
      close();
      return;
    }
    if ("startup" in request) {
      if (params.deferActivation && Atomics.load(shared, state.status) === state.starting) {
        activateHeartbeat();
      }
      return;
    }
    if (Atomics.load(shared, state.status) !== state.ready) {
      return;
    }
    let reply: LeaseHeartbeatReply;
    let lost = false;
    let outcome: LeaseHeartbeatLoss["outcome"] = "operation-error";
    let leaseLoss: LeaseHeartbeatLoss["leaseLoss"];
    const path = request.operation === "renew" ? "explicit-renew" : "explicit-verify";
    try {
      const expiresAt =
        request.operation === "renew"
          ? renew(true, path)
          : withDatabaseAdmission(() =>
              withHeartbeatDatabase(() =>
                observeDurableExpiry(readOpenClawStateLeaseExpiry(db, params.identity)),
              ),
            );
      if (expiresAt === undefined) {
        outcome = "no-current-owned-unexpired-row";
        throw createOpenClawStateLeaseLostError(params.identity, undefined, observeLoss());
      }
      reply = { id: request.id, ok: true, expiresAt };
    } catch (cause) {
      lost = !isSqliteLockError(cause);
      const error =
        cause instanceof OpenClawStateLeaseError
          ? cause
          : new OpenClawStateLeaseError(`failed to ${request.operation} state lease heartbeat`, {
              code: "OPENCLAW_STATE_LEASE_STORAGE_FAILED",
              loss: operationLoss(cause),
              cause,
            });
      leaseLoss = operationLoss(error);
      reply = {
        id: request.id,
        ok: false,
        message: error.message,
        payload: encodeOpenClawStateWorkerError(error),
      };
    }
    if (lost) {
      // Preserve the first loss before the existing request rejection can escape.
      recordLoss({ path, outcome, leaseLoss });
    }
    port.postMessage(reply, []);
    if (lost) {
      lose({ path, outcome, leaseLoss });
    }
  };
  function runAutomatic(run: () => unknown, path: LeaseHeartbeatLoss["path"]): void {
    try {
      run();
    } catch (error) {
      lose({ path, outcome: "operation-error", leaseLoss: operationLoss(error) });
    }
  }
  function receiveMessage(
    request: LeaseHeartbeatParentMessage | { close: true } | HeartbeatRegistration,
  ): void {
    runAutomatic(() => receive(request), "automatic-renewal");
  }
  try {
    if (params.postgresPool) {
      bindPostgresPool(params.postgresPool);
    }
    if (params.databaseEngineSelection) {
      installDatabaseEngineSelection(params.databaseEngineSelection);
    }
    if (stateEngineInput() && !openExistingStatePostgresConnection) {
      openExistingStatePostgresConnection = (await import("./openclaw-state-db-engine.js"))
        .openExistingStatePostgresConnection;
      if (
        Atomics.load(shared, state.status) !== state.starting ||
        Math.min(startupDeadline, Number(Atomics.load(shared, state.expiresAt))) <= Date.now()
      ) {
        throw new Error("state lease heartbeat startup deadline expired or owner stopped");
      }
    }
    const existingDatabase = databases.get(databaseKey);
    if (existingDatabase) {
      retainedDatabase = existingDatabase;
      retainedDatabase.references++;
    } else {
      // Only the first registration opens SQLite; later leases cannot stall active renewals.
      const opened = withDatabaseAdmission(openHeartbeatDatabase);
      const database: HeartbeatDatabase = {
        ...opened,
        renewals: createStateLeaseRenewalScheduler(() => database.database),
        references: 1,
      };
      retainedDatabase = database;
      databases.set(databaseKey, database);
    }
    db = retainedDatabase.database;
    Atomics.store(shared, state.startupPhase, startupPhase["open-complete"]);
    port.on("message", receiveMessage);
    if (params.deferActivation) {
      port.postMessage({ startup: "prepared" } satisfies LeaseHeartbeatReply, []);
    } else {
      runAutomatic(activateHeartbeat, "activation");
    }
  } catch (error) {
    port.postMessage({ startupError: coerceErrorMessage(error) }, []);
    close();
  }
}

// SAFETY: The host owns this private carrier and transfers one typed port per lease.
if (!parentPort) {
  throw new Error("State lease heartbeat requires its parent port");
}
serveWorkerMemorySamples(parentPort);
let registrationStart = Promise.resolve();
parentPort.on(
  "message",
  (message: LeaseHeartbeatParentMessage | { close: true } | HeartbeatRegistration) => {
    if ("registration" in message) {
      registrationStart = registrationStart.then(() =>
        startHeartbeat(message.registration, message.port),
      );
    }
  },
);
// SAFETY: The host alone starts this private carrier with the typed initial lease payload.
registrationStart = startHeartbeat(workerData as LeaseHeartbeatWorkerData, parentPort, true);
