import { AsyncLocalStorage } from "node:async_hooks";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import {
  retainSqliteWriteAdmissionService,
  withSqliteWriteAdmissionService,
} from "../../infra/sqlite-transaction.js";

const COMMIT_DECISION_TIMEOUT_MS = 5_000;
const WAITING = 0;
const REJECTED = 2;
const COMMITTING = 3;
const SETTLED = 4;
const REQUESTED = 5;

export class SqliteReclamationRequestRefusedError extends Error {}

export async function withSqliteReclamationAuthorization<T>(
  buffer: SharedArrayBuffer,
  database: EngineConnection | string,
  assertCurrent: () => void,
  run: (authorize: () => void) => Promise<T>,
): Promise<T> {
  const shared = new Int32Array(buffer);
  const inOwnerContext = AsyncLocalStorage.snapshot();
  let consumed = false;
  let failure: { error: unknown } | undefined;
  const authorize = () => {
    if (failure) {
      throw failure.error;
    }
    if (consumed) {
      return;
    }
    consumed = true;
    try {
      inOwnerContext(() => {
        assertCurrent();
        if (Atomics.compareExchange(shared, 0, REQUESTED, COMMITTING) !== REQUESTED) {
          throw new Error("SQLite session reclamation commit checkpoint expired");
        }
        Atomics.notify(shared, 0);
      });
    } catch (error) {
      failure = { error };
      rejectCommit(shared);
      throw error;
    }
  };
  const service = () => {
    if (Atomics.load(shared, 0) === REQUESTED) {
      try {
        authorize();
      } catch {}
    }
  };
  if (typeof database !== "string") {
    return await withSqliteWriteAdmissionService(sqlPublicationAnchor(database), service, () =>
      run(authorize),
    );
  }
  const release = retainSqliteWriteAdmissionService([database], service);
  try {
    return await run(authorize);
  } finally {
    release();
  }
}

function rejectCommit(shared: Int32Array): void {
  Atomics.compareExchange(shared, 0, WAITING, REJECTED);
  Atomics.compareExchange(shared, 0, REQUESTED, REJECTED);
  Atomics.notify(shared, 0);
}

export function revokeSqliteReclamationCommit(buffer: SharedArrayBuffer): void {
  rejectCommit(new Int32Array(buffer));
}

export function waitForSqliteReclamationCommit(
  buffer: SharedArrayBuffer,
  request: () => void,
): void {
  const shared = new Int32Array(buffer);
  if (Atomics.compareExchange(shared, 0, WAITING, REQUESTED) !== WAITING) {
    throw new SqliteReclamationRequestRefusedError("SQLite session reclamation commit was revoked");
  }
  request();
  Atomics.wait(shared, 0, REQUESTED, COMMIT_DECISION_TIMEOUT_MS);
  if (Atomics.load(shared, 0) !== COMMITTING) {
    rejectCommit(shared);
    throw new SqliteReclamationRequestRefusedError(
      "SQLite session reclamation commit was not authorized",
    );
  }
}

export function assertSqliteReclamationAuthority(
  buffer: SharedArrayBuffer,
  assertPendingCurrent?: () => void,
): void {
  const state = Atomics.load(new Int32Array(buffer), 0);
  if (state === COMMITTING) {
    return;
  }
  if (assertPendingCurrent && (state === WAITING || state === REQUESTED)) {
    assertPendingCurrent();
    return;
  }
  throw new SqliteReclamationRequestRefusedError(
    "SQLite reclamation request ended. Retry reclamation.",
  );
}

export function markSqliteReclamationSettled(buffer: SharedArrayBuffer | undefined): void {
  if (buffer) {
    const shared = new Int32Array(buffer);
    Atomics.store(shared, 0, SETTLED);
    Atomics.notify(shared, 0);
  }
}
