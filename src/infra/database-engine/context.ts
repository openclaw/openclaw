import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { listDatabaseEngineStores } from "./registry.js";
import type {
  DatabaseEngineFamily,
  DatabaseEngineInput,
  DatabaseEngineSelection,
  PostgresOwnerLock,
} from "./types.js";
import { withPostgresWriter, isPostgresWriterOperation } from "./writer-operation.js";
export type { DatabaseEngineSelection } from "./types.js";

const state = resolveGlobalSingleton(
  Symbol.for("openclaw.databaseEngineSelection"),
  (): { selection?: DatabaseEngineSelection } => ({}),
);
const maintenance = resolveGlobalSingleton(
  Symbol.for("openclaw.databaseEngineMaintenanceSelection"),
  () => new AsyncLocalStorage<DatabaseEngineSelection>(),
);

const ownedSelections = resolveGlobalSingleton(
  Symbol.for("openclaw.databaseEngineOwnerLock"),
  () => new WeakMap<DatabaseEngineSelection, DatabaseEngineSelection>(),
);

export function bindDatabasePostgresOwnerLock(
  input: NonNullable<DatabaseEngineInput>,
  ownerLock: PostgresOwnerLock,
): () => void {
  const selection = maintenance.getStore() ?? state.selection;
  if (!selection || selection.postgres !== input || ownedSelections.has(selection)) {
    throw new Error("PostgreSQL owner lock does not belong to the current database selection");
  }
  const owned = Object.freeze({
    ...selection,
    postgres: Object.freeze({ ...input, ownerLock: Object.freeze(ownerLock) }),
  });
  ownedSelections.set(selection, owned);
  return () => {
    if (ownedSelections.get(selection) === owned) {
      ownedSelections.delete(selection);
    }
  };
}

function withOwnerLock(selection: DatabaseEngineSelection | undefined) {
  return selection && (ownedSelections.get(selection) ?? selection);
}

export function getDatabaseEngineSelection() {
  return withOwnerLock(maintenance.getStore() ?? state.selection);
}

export function captureDatabaseEngineSelection() {
  const selection = getDatabaseEngineSelection();
  return selection?.postgres?.reader && isPostgresWriterOperation() && !selection.writerOperation
    ? { ...selection, writerOperation: true as const }
    : selection;
}

export function getScopedDatabaseEngineSelection() {
  return withOwnerLock(maintenance.getStore());
}

export function selectUpgradeDatabaseEngine(
  resolved: DatabaseEngineSelection,
): DatabaseEngineSelection {
  const current = maintenance.getStore() ?? state.selection;
  if (!current?.postgres?.reader || !withOwnerLock(current)?.postgres?.ownerLock) {
    return resolved;
  }
  assertSameDatabaseEngineSelection(current, resolved);
  return current;
}

export function postgresWriterAdmission(input: NonNullable<DatabaseEngineInput>) {
  if (!input.reader || input.readOnly) {
    return {};
  }
  if (input.ownership === "installation" && !input.ownerLock) {
    throw new Error("PostgreSQL writer requires the installation owner lock");
  }
  return { requireWritable: true, ownerLock: input.ownerLock };
}

export function withDatabaseEngineSelection<T>(
  selection: DatabaseEngineSelection,
  run: () => T,
): T {
  return selection.writerOperation
    ? withPostgresWriter(() => maintenance.run(selection, run))
    : maintenance.run(selection, run);
}

export function getDatabaseEngineInput(family: DatabaseEngineFamily): DatabaseEngineInput {
  const selection = getDatabaseEngineSelection();
  return selection?.effectiveEngines[family] === "postgres" ? selection.postgres : undefined;
}

function sameOwnerLock(previous?: PostgresOwnerLock, next?: PostgresOwnerLock): boolean {
  return (
    previous?.key === next?.key &&
    previous?.database === next?.database &&
    previous?.pid === next?.pid &&
    previous?.backendStartMicros === next?.backendStartMicros
  );
}

export function installDatabaseEngineSelection(selection: DatabaseEngineSelection): void {
  if (state.selection) {
    assertSameDatabaseEngineSelection(state.selection, selection);
    const local = ownedSelections.get(state.selection);
    const next = selection.postgres?.ownerLock;
    if (local) {
      if (next && !sameOwnerLock(local.postgres?.ownerLock, next)) {
        throw new Error("PostgreSQL owner lock conflicts with the local installation owner");
      }
      return;
    }
    if (sameOwnerLock(state.selection.postgres?.ownerLock, next)) {
      return;
    }
  }
  Object.freeze(selection.effectiveEngines);
  if (selection.postgres) {
    Object.freeze(selection.postgres.ownerLock);
    Object.freeze(selection.postgres.reader);
    Object.freeze(selection.postgres);
  }
  state.selection = Object.freeze(
    selection.writerOperation
      ? { effectiveEngines: selection.effectiveEngines, postgres: selection.postgres }
      : selection,
  );
}

function assertSameDatabaseEngineSelection(
  previous: DatabaseEngineSelection,
  next: DatabaseEngineSelection,
): void {
  if (
    previous.postgres?.connection !== next.postgres?.connection ||
    previous.postgres?.schemaPrefix !== next.postgres?.schemaPrefix ||
    previous.postgres?.connectionEnvKey !== next.postgres?.connectionEnvKey ||
    previous.postgres?.reader?.connection !== next.postgres?.reader?.connection ||
    previous.postgres?.reader?.connectionEnvKey !== next.postgres?.reader?.connectionEnvKey ||
    previous.postgres?.reader?.maxLagMs !== next.postgres?.reader?.maxLagMs ||
    previous.postgres?.reader?.timeoutMs !== next.postgres?.reader?.timeoutMs ||
    previous.postgres?.readOnly !== next.postgres?.readOnly ||
    previous.postgres?.ownership !== next.postgres?.ownership ||
    listDatabaseEngineStores().some(
      ({ id }) => previous.effectiveEngines[id] !== next.effectiveEngines[id],
    )
  ) {
    throw new Error(
      "Database engine selection conflicts with the installed process selection; restart the process to change it",
    );
  }
}
