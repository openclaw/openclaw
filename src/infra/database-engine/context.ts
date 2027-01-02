import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { listDatabaseEngineStores } from "./registry.js";
import type {
  DatabaseEngineFamily,
  DatabaseEngineInput,
  DatabaseEngineSelection,
} from "./types.js";
export type { DatabaseEngineSelection } from "./types.js";

const state = resolveGlobalSingleton(
  Symbol.for("openclaw.databaseEngineSelection"),
  (): { selection?: DatabaseEngineSelection } => ({}),
);
const maintenance = resolveGlobalSingleton(
  Symbol.for("openclaw.databaseEngineMaintenanceSelection"),
  () => new AsyncLocalStorage<DatabaseEngineSelection>(),
);

export function getDatabaseEngineSelection() {
  return maintenance.getStore() ?? state.selection;
}

export function getScopedDatabaseEngineSelection() {
  return maintenance.getStore();
}

export function withDatabaseEngineSelection<T>(
  selection: DatabaseEngineSelection,
  run: () => T,
): T {
  return maintenance.run(selection, run);
}

export function getDatabaseEngineInput(family: DatabaseEngineFamily): DatabaseEngineInput {
  const selection = getDatabaseEngineSelection();
  return selection?.effectiveEngines[family] === "postgres" ? selection.postgres : undefined;
}

export function installDatabaseEngineSelection(selection: DatabaseEngineSelection): void {
  if (state.selection) {
    assertSameDatabaseEngineSelection(state.selection, selection);
    return;
  }
  Object.freeze(selection.effectiveEngines);
  if (selection.postgres) {
    Object.freeze(selection.postgres.reader);
    Object.freeze(selection.postgres);
  }
  state.selection = Object.freeze(selection);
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
