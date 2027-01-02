import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, vi } from "vitest";
import { getSqliteRuntimeCapabilities } from "../src/infra/bun-sqlite-library.js";
import { isPostgresSqlConnection } from "../src/infra/sql-connection.js";
import type { SqliteWorkerBroker } from "../src/infra/sqlite-worker-broker.js";
import type { StateDatabaseLifecycle } from "../src/state/openclaw-state-db-cache.types.js";
import { sqliteTestAgentResources } from "./sqlite-test-close-diagnostic.js";
import type { TestEnvHandle } from "./test-env.js";

const AGENT_LIFECYCLE = Symbol.for("openclaw.agentDatabaseLifecycle");
const STATE_LIFECYCLE = Symbol.for("openclaw.stateDatabaseLifecycle");
const SQLITE_WORKER_BROKER = Symbol.for("openclaw.sqliteWorkerBroker");
const RUNNER_DRAINS_DATABASES = Symbol.for("openclaw.testRunnerDrainsDatabases");
const KEEPALIVE_URL = new URL("./helpers/sqlite-worker-keepalive.mjs", import.meta.url);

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
  const agentResources = sqliteTestAgentResources();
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
let warmDir: string | undefined;
let warmOpening: Promise<void> | undefined;
let warmStores: { slot: string; store: { close(): Promise<void> } }[] = [];
let warmSeq = 0;
async function warmSqliteWorkers(sharedState: boolean): Promise<void> {
  const s = globalThis as Record<PropertyKey, unknown>;
  const broker = s[SQLITE_WORKER_BROKER] as SqliteWorkerBroker | undefined;
  warmStores = broker ? warmStores.filter(({ store }) => broker.isAvailable(store)) : [];
  const ok = !vi.isFakeTimers() && broker && Object.hasOwn(s, AGENT_LIFECYCLE);
  const cap = getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources;
  if (!ok || !cap) {
    return;
  }
  warmDir ??= fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), "openclaw-sqlite-keepalive-"));
  const slots = sharedState ? ["first", "second", "shared-state"] : ["first", "second"];
  for (const slot of slots) {
    if (warmStores.some((entry) => entry.slot === slot)) {
      continue;
    }
    const databasePath = join(warmDir, `slot-${++warmSeq}.sqlite`);
    fs.writeFileSync(databasePath, "");
    const req = { moduleUrl: KEEPALIVE_URL, databasePath, input: undefined };
    const store = await broker.open(req, undefined, undefined, {
      databaseEngine: "sqlite",
      carrierClass: slot === "shared-state" ? slot : undefined,
    });
    if (store) {
      warmStores.push({ slot, store });
    }
  }
}
export async function releaseSqliteWorkerKeepalive(): Promise<void> {
  await warmOpening?.catch(() => undefined);
  const stores = warmStores;
  const closes = await Promise.allSettled(stores.map(({ store }) => store.close()));
  warmStores = stores.filter((_, index) => closes[index]?.status === "rejected");
  const errors = closes.flatMap((close) => (close.status === "rejected" ? [close.reason] : []));
  if (errors.length > 0) {
    throw new AggregateError(errors, `Warm SQLite workers did not close, kept ${warmDir}`);
  }
  if (warmDir) {
    fs.rmSync(warmDir, { recursive: true, force: true });
    warmDir = undefined;
  }
}
export function keepSqliteWorkersWarm({ sharedState = false } = {}): void {
  const clear = () => void (warmOpening = undefined);
  beforeEach(() => (warmOpening ??= warmSqliteWorkers(sharedState).finally(clear)));
  afterAll(releaseSqliteWorkerKeepalive);
}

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
  const failures: unknown[] = [];
  await releaseSqliteWorkerKeepalive().catch((error: unknown) => failures.push(error));
  await drainOpenTestDatabases(event, onDrained).catch((error: unknown) => failures.push(error));
  if (failures.length > 0) {
    throw failures.length === 1 ? failures[0] : new AggregateError(failures, "Test cleanup failed");
  }
}

async function drainOpenTestDatabases(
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
