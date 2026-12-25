import fs from "node:fs";
import { beforeEach, vi } from "vitest";
import { isPostgresSqlConnection } from "../src/infra/sql-connection.js";
import type { StateDatabaseLifecycle } from "../src/state/openclaw-state-db-cache.types.js";

const AGENT_LIFECYCLE = Symbol.for("openclaw.agentDatabaseLifecycle");
const STATE_LIFECYCLE = Symbol.for("openclaw.stateDatabaseLifecycle");

type DatabaseCache = ReadonlyMap<unknown, { db: object; path: string }>;
type StateLifecycle = Pick<StateDatabaseLifecycle, "asyncResources"> & {
  cachedDatabases: DatabaseCache;
  retainedDatabaseHandles: DatabaseCache;
};

const failedPaths = new Set<string>();

function isMissing(pathname: string): boolean {
  try {
    return fs.statSync(pathname, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

function removedPaths(paths: Iterable<string>): string[] {
  return [...new Set(paths)].filter(
    (pathname) => !failedPaths.has(pathname) && isMissing(pathname),
  );
}

function cachedPaths(databases: DatabaseCache | undefined): string[] {
  return [...(databases?.values() ?? [])].flatMap(({ db, path }) =>
    isPostgresSqlConnection(db) ? [] : [path],
  );
}

async function closeRemovedTestDatabases(): Promise<void> {
  const store = globalThis as Record<PropertyKey, unknown>;
  const agents = store[AGENT_LIFECYCLE] as { databases: DatabaseCache } | undefined;
  const state = store[STATE_LIFECYCLE] as StateLifecycle | undefined;
  if (!agents && !state) {
    return;
  }
  const { captureSqliteDatabaseAdmissions } = await vi.importActual<
    typeof import("../src/infra/sqlite-database-admission.js")
  >("../src/infra/sqlite-database-admission.js");
  const removed = removedPaths([
    ...cachedPaths(agents?.databases),
    ...cachedPaths(state?.cachedDatabases),
    ...cachedPaths(state?.retainedDatabaseHandles),
    ...captureSqliteDatabaseAdmissions().flatMap(({ identity, location }) =>
      identity.startsWith("path:") ? [] : [location],
    ),
  ]);
  if (removed.length === 0) {
    return;
  }
  const { closeOpenClawAgentDatabaseByPathAsync } = await vi.importActual<
    typeof import("../src/state/openclaw-agent-db-lifecycle.js")
  >("../src/state/openclaw-agent-db-lifecycle.js");
  const { closeOpenClawStateDatabaseByPathAsync } = await vi.importActual<
    typeof import("../src/state/openclaw-state-db-cache.js")
  >("../src/state/openclaw-state-db-cache.js");
  const isState = (pathname: string) => state?.asyncResources.knownIdentity(pathname) !== undefined;
  const errors: unknown[] = [];
  for (const pathname of removed.toSorted((a, b) => Number(isState(a)) - Number(isState(b)))) {
    try {
      await (isState(pathname)
        ? closeOpenClawStateDatabaseByPathAsync(pathname)
        : closeOpenClawAgentDatabaseByPathAsync(pathname));
    } catch (error) {
      failedPaths.add(pathname);
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      "Test cleanup removed files of a database that was still open",
    );
  }
}

let runningTests = 0;

export function useRemovedDatabaseCleanup(): void {
  beforeEach(({ onTestFinished }) => {
    runningTests += 1;
    onTestFinished(async () => {
      runningTests -= 1;
      if (runningTests === 0) {
        await closeRemovedTestDatabases();
      }
    });
  });
}
