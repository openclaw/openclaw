import fs from "node:fs";
import { afterAll, beforeEach, vi } from "vitest";
import { isPostgresSqlConnection } from "../src/infra/sql-connection.js";
import type { StateDatabaseLifecycle } from "../src/state/openclaw-state-db-cache.types.js";
import type { TestEnvHandle } from "./test-env.js";

const AGENT_LIFECYCLE = Symbol.for("openclaw.agentDatabaseLifecycle");
const STATE_LIFECYCLE = Symbol.for("openclaw.stateDatabaseLifecycle");
const SQLITE_WORKER_BROKER = Symbol.for("openclaw.sqliteWorkerBroker");
const RUNNER_DRAINS_DATABASES = Symbol.for("openclaw.testRunnerDrainsDatabases");

type DatabaseCache = ReadonlyMap<unknown, { db: object; path: string }>;
type AgentLifecycle = Pick<
  (typeof import("../src/state/openclaw-agent-db-lifecycle.js"))["agentDatabaseLifecycle"],
  "databases" | "activePending" | "retainedCloses"
>;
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
  const agents = store[AGENT_LIFECYCLE] as AgentLifecycle | undefined;
  const state = store[STATE_LIFECYCLE] as StateLifecycle | undefined;
  if (!agents && !state) {
    return;
  }
  const { captureSqliteDatabaseAdmissions } = await vi.importActual<
    typeof import("../src/infra/sqlite-database-admission.js")
  >("../src/infra/sqlite-database-admission.js");
  const isState = (pathname: string) => state?.asyncResources.knownIdentity(pathname) !== undefined;
  const agentPaths = new Set(
    [
      ...(agents?.databases.values() ?? []),
      ...(agents?.activePending ?? []),
      ...(agents?.retainedCloses ?? []),
    ].map((owner) => owner.path),
  );
  const candidates = removedPaths([
    ...cachedPaths(agents?.databases),
    ...cachedPaths(state?.cachedDatabases),
    ...cachedPaths(state?.retainedDatabaseHandles),
    ...captureSqliteDatabaseAdmissions().flatMap(({ identity, location }) =>
      identity.startsWith("path:") ? [] : [location],
    ),
  ]);
  const removed = candidates.filter((pathname) => isState(pathname) || agentPaths.has(pathname));
  const agentResources = store[Symbol.for("openclaw.agentDatabaseAsyncResources")] as
    | { active: ReadonlySet<unknown>; closing: ReadonlyMap<unknown, unknown> }
    | undefined;
  if (
    removed.length < candidates.length &&
    (agentResources?.active.size || agentResources?.closing.size)
  ) {
    const { hasOpenClawAgentDatabaseAsyncResources } = await vi.importActual<
      typeof import("../src/state/openclaw-agent-db-resources.js")
    >("../src/state/openclaw-agent-db-resources.js");
    removed.push(
      ...candidates.filter(
        (pathname) =>
          !removed.includes(pathname) && hasOpenClawAgentDatabaseAsyncResources({ path: pathname }),
      ),
    );
  }
  if (removed.length === 0) {
    return;
  }
  const { closeOpenClawAgentDatabaseByPathAsync } = await vi.importActual<
    typeof import("../src/state/openclaw-agent-db-lifecycle.js")
  >("../src/state/openclaw-agent-db-lifecycle.js");
  const { closeOpenClawStateDatabaseByPathAsync } = await vi.importActual<
    typeof import("../src/state/openclaw-state-db-cache.js")
  >("../src/state/openclaw-state-db-cache.js");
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

export function markTestRunnerDrainsDatabases(): void {
  Reflect.set(globalThis, RUNNER_DRAINS_DATABASES, true);
}

export async function drainTestDatabases(
  event: "close" | "shared-state",
  onDrained?: () => void,
): Promise<void> {
  const { drainAgentDatabaseResources } = await vi.importActual<
    typeof import("../src/state/openclaw-agent-db-resources.js")
  >("../src/state/openclaw-agent-db-resources.js");
  await drainAgentDatabaseResources({}, async () => {
    const { closeOpenClawAgentDatabasesAsync } = await vi.importActual<
      typeof import("../src/state/openclaw-agent-db-lifecycle.js")
    >("../src/state/openclaw-agent-db-lifecycle.js");
    await closeOpenClawAgentDatabasesAsync();
    const { drainGlobalSingletonLifecycleState } = await vi.importActual<
      typeof import("../src/shared/global-singleton.js")
    >("../src/shared/global-singleton.js");
    await drainGlobalSingletonLifecycleState(event);
    onDrained?.();
  });
}

export function useTestDatabaseDrain(testEnv: Pick<TestEnvHandle, "cleanup">): void {
  afterAll(async () => {
    const databaseOwners = [AGENT_LIFECYCLE, STATE_LIFECYCLE, SQLITE_WORKER_BROKER];
    if (
      Object.hasOwn(globalThis, RUNNER_DRAINS_DATABASES) ||
      !databaseOwners.some((key) => Object.hasOwn(globalThis, key))
    ) {
      return;
    }
    vi.useRealTimers();
    try {
      await drainTestDatabases("shared-state");
    } catch (error) {
      testEnv.cleanup({ preserveHome: true });
      throw error;
    }
  });
}
