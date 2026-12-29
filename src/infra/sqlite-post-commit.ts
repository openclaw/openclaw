import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { EngineConnection } from "./sql-connection.js";
import { sqlPublicationAnchor } from "./sql-connection.js";
import { createSqliteLifecycleAggregateError } from "./sqlite-lifecycle-errors.js";

type PendingTransactionState = {
  prepareCommit?: () => void;
  commit: () => void;
  prepareObservers?: () => void;
  invalidate?: (error: unknown) => void;
  rollback?: (error: unknown) => void;
};

const log = createSubsystemLogger("sqlite/publication");

export type SqliteCommittedPublication = {
  installFacts: () => void;
  installProjection?: () => void;
  invalidate: (error: unknown) => void;
  notify: () => void;
};

function committedPublicationState(
  publication: SqliteCommittedPublication,
): PendingTransactionState {
  return {
    commit: publication.installFacts,
    prepareObservers: publication.installProjection,
    invalidate: publication.invalidate,
  };
}

function installCommittedState(
  states: readonly PendingTransactionState[],
  publications: readonly (() => void)[],
): void {
  const failures = new Map<PendingTransactionState, unknown>();
  const install = (state: PendingTransactionState, operation: (() => void) | undefined) => {
    try {
      operation?.();
    } catch (error) {
      failures.set(state, error);
    }
  };
  for (const state of states) {
    install(state, state.commit);
  }
  const invalidate = () => {
    let fenced = true;
    for (const [state, error] of failures) {
      try {
        if (state.invalidate) {
          state.invalidate(error);
        } else {
          fenced = false;
        }
      } catch {
        fenced = false;
      }
    }
    return fenced;
  };
  invalidate();
  for (const state of states) {
    if (!failures.has(state)) {
      install(state, state.prepareObservers);
    }
  }
  const fenced = invalidate();
  if (failures.size > 0) {
    try {
      log.error("Committed SQLite facts could not be installed", { count: failures.size, fenced });
    } catch {}
  }
  if (!fenced) {
    return;
  }
  for (const publish of publications) {
    try {
      publish();
    } catch {
      try {
        log.error("SQLite post-commit notification failed");
      } catch {}
    }
  }
}

export function publishSqliteCommittedState(
  publication: SqliteCommittedPublication | readonly SqliteCommittedPublication[],
): void {
  const publications = "installFacts" in publication ? [publication] : publication;
  installCommittedState(
    publications.map(committedPublicationState),
    publications.map((entry) => entry.notify),
  );
}

export function stageSqliteCommittedPublication(
  db: EngineConnection,
  publication: SqliteCommittedPublication,
): boolean {
  if (!stageSqliteTransactionState(db, committedPublicationState(publication))) {
    return false;
  }
  deferSqlitePostCommitPublication(db, publication.notify);
  return true;
}

const pendingPublications = resolveGlobalSingleton(
  Symbol.for("openclaw.sqlitePostCommitPublications"),
  () => new WeakMap<DatabaseSync, Array<() => void>>(),
);
const pendingTransactionState = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteTransactionState"),
  () => new WeakMap<DatabaseSync, PendingTransactionState[]>(),
);

export function hasSqlitePostCommitScope(db: EngineConnection): boolean {
  return pendingPublications.has(sqlPublicationAnchor(db));
}

export function deferSqlitePostCommitPublication(
  db: EngineConnection,
  publish: () => void,
): boolean {
  const pending = pendingPublications.get(sqlPublicationAnchor(db));
  if (!pending) {
    return false;
  }
  pending.push(publish);
  return true;
}

export function stageSqliteTransactionState(
  db: EngineConnection,
  state: PendingTransactionState & { stage?: () => void },
): boolean {
  const pending = pendingTransactionState.get(sqlPublicationAnchor(db));
  if (!pending) {
    return false;
  }
  state.stage?.();
  pending.push({
    prepareCommit: state.prepareCommit,
    commit: state.commit,
    prepareObservers: state.prepareObservers,
    invalidate: state.invalidate,
    rollback: state.rollback,
  });
  return true;
}

export function prepareSqliteTransactionCommit(db: EngineConnection): void {
  for (const state of pendingTransactionState.get(sqlPublicationAnchor(db)) ?? []) {
    state.prepareCommit?.();
  }
}

function rollbackTransactionState(
  states: PendingTransactionState[],
  error: unknown,
  outcome: "rolled-back" | "unknown" = "rolled-back",
): void {
  const failures: unknown[] = [];
  for (const state of states.toReversed()) {
    try {
      if (outcome === "unknown" && state.invalidate) {
        state.invalidate(error);
      } else {
        state.rollback?.(error);
      }
    } catch (failure) {
      failures.push(failure);
    }
  }
  if (failures.length > 0) {
    throw createSqliteLifecycleAggregateError(
      [error, ...failures],
      "SQLite transaction and rollback observers failed",
      error,
    );
  }
}

export function discardSqliteTransactionState(
  database: EngineConnection,
  error: unknown,
  outcome: "rolled-back" | "unknown" = "unknown",
): void {
  const db = sqlPublicationAnchor(database);
  pendingPublications.get(db)?.splice(0);
  const rolledBackState = pendingTransactionState.get(db)?.splice(0) ?? [];
  pendingPublications.delete(db);
  pendingTransactionState.delete(db);
  rollbackTransactionState(rolledBackState, error, outcome);
}

export function withSqlitePostCommitPublications<T>(
  database: EngineConnection,
  transaction: () => T,
): T {
  const db = sqlPublicationAnchor(database);
  const nested = database.isTransaction || pendingPublications.has(db);
  const publications = nested ? pendingPublications.get(db) : [];
  const transactionState = nested ? pendingTransactionState.get(db) : [];
  const publicationStart = publications?.length ?? 0;
  const stateStart = transactionState?.length ?? 0;
  if (!nested && publications && transactionState) {
    pendingPublications.set(db, publications);
    pendingTransactionState.set(db, transactionState);
  }
  let result: T;
  try {
    result = transaction();
  } catch (error) {
    publications?.splice(publicationStart);
    const rolledBackState = transactionState?.splice(stateStart) ?? [];
    rollbackTransactionState(rolledBackState, error);
    throw error;
  } finally {
    if (!nested) {
      pendingPublications.delete(db);
      pendingTransactionState.delete(db);
    }
  }
  if (!nested) {
    installCommittedState(transactionState ?? [], publications ?? []);
  }
  return result;
}
