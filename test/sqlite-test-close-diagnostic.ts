import { readGlobalSingleton } from "../src/shared/global-singleton.js";

declare module "vitest" {
  export interface TaskMeta {
    reportSqliteCloseWait?: boolean;
  }
}

export function sqliteTestAgentResources() {
  return readGlobalSingleton(Symbol.for("openclaw.agentDatabaseAsyncResources")) as
    | {
        active: ReadonlySet<unknown>;
        closing: ReadonlyMap<unknown, Promise<void> | undefined>;
        selections: ReadonlyMap<unknown, Promise<unknown> | undefined>;
      }
    | undefined;
}

export function describeSqliteTestCloses(): string {
  const resources = sqliteTestAgentResources();
  // Failed closes retain custody with an undefined value, not a pending operation.
  const pending = (operations?: ReadonlyMap<unknown, Promise<unknown> | undefined>) =>
    operations ? [...operations.values()].filter(Boolean).length : 0;
  return `pendingResourceCloses=${pending(resources?.closing)} pendingCloseSelections=${pending(resources?.selections)}`;
}
