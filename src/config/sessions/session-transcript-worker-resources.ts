import { addAbortListener } from "node:events";
import path from "node:path";
import { isWorkerIdleForPressure, joinOwnedWorkerTasks } from "@openclaw/worker-runtime";
import { racePromiseWithAbortSignal } from "../../../packages/retry/src/index.js";
import { encodeAgentDatabaseReaderRequest } from "../../infra/agent-database-readers.js";
import type { UsageCostWorkerDatabase } from "../../infra/session-cost-usage-worker.types.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { SESSION_TRANSCRIPT_FOREGROUND_WORKERS } from "../../infra/worker-pool-sizing.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { getGatewayShutdownCleanupSignal } from "../../process/gateway-work-admission.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { runWithAgentDatabaseReadAdmissionTurn } from "../../state/agent-database-admission.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import {
  assertAgentDatabaseResourceAdmission,
  matchesAgentDatabaseReadCandidatePath,
  registerOpenClawAgentDatabaseAsyncResource,
  registerOpenClawAgentDatabaseReadCandidateResource,
} from "../../state/openclaw-agent-db-resources.js";
import type { captureOpenClawAgentDatabaseReadValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { getPendingOpenClawAgentDatabasePreparation } from "../../state/openclaw-agent-execution.js";
import {
  observeOpenClawDatabaseMaintenanceResource,
  runOutsideOpenClawDatabaseMaintenanceScope,
} from "../../state/openclaw-state-db-async-lifecycle.js";
import { registerOpenClawStateDatabaseAsyncResource } from "../../state/openclaw-state-db-cache.js";
import { createStateWorkerMemoryPressureSubscription } from "../../state/openclaw-state-worker-memory-pressure.js";
import { unwrapSessionTranscriptWorkerReply } from "./session-history-worker-errors.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import {
  captureSessionStoreReadCandidate,
  type SessionStoreReadCandidate,
  type SessionStoreReadCustody,
} from "./session-store-read-candidates.js";
import type { SessionStoreTargetPreparationRequest } from "./session-store-target-inventory.js";
import {
  createSessionHistoryLanePool,
  createSessionTranscriptHistoryPool,
  createUsageCostPool,
  type SessionCostWorkerLane,
  type SessionDatabaseWorkerLane,
  type SessionHistoryWorkerLane,
} from "./session-transcript-read-pools.js";
import {
  createSessionStoreTargetReaders,
  prepareSessionStoreTargetDiscovery,
} from "./session-transcript-worker-readers.js";
import type {
  SessionHistoryWorkerInput,
  SessionTranscriptWorkerValues,
} from "./session-transcript-worker.types.js";

export type { SessionHistoryWorkerLane } from "./session-transcript-read-pools.js";

export type SessionDatabaseCleanup = { run: () => Promise<void> };

/** Physical path for work; callers' lexical paths select the same owner for cleanup. */
export type SessionHistoryDatabaseTarget = OpenClawAgentDatabaseOptions & {
  requestedPaths?: readonly string[];
  readIdentity?: DatabasePathIdentity;
  readSourcePath?: string;
  readCustody?: readonly SessionStoreReadCustody[];
  /** Capture a cold physical source after admission and before the row request. */
  prepareRead?: (
    validation: Awaited<ReturnType<typeof captureOpenClawAgentDatabaseReadValidation>>,
  ) => void | Promise<void>;
};

export type HistoryDatabaseResource = {
  database: { agentId: string; path: string };
  pending: number;
  revoked: boolean;
  nativeLanes: Set<SessionDatabaseWorkerLane>;
  hostEffects: Set<Promise<unknown>>;
  cleanups: Set<SessionDatabaseCleanup>;
  aborters: Set<() => void>;
  closing?: Promise<void>;
  unregister: () => void;
  observeMaintenance: () => void;
  retainAlias: (alias: string) => void;
  retainCandidate: (candidate: SessionStoreReadCandidate) => void;
  matchesPath: (pathname: string) => boolean;
  retire: () => Promise<void>;
};

const historyDatabases = new Map<string, HistoryDatabaseResource>();
// An exact lexical lookup derives from the physical owner; it owns no separate lifecycle.
const historyReadCandidates = new Map<string, HistoryDatabaseResource>();
const historySetTimeout = setTimeout;
const historyClearTimeout = clearTimeout;
const databaseWorkerLanes: SessionDatabaseWorkerLane[] = [];

export function registerSessionTranscriptReaderLane<Pool extends SessionDatabaseWorkerLane["pool"]>(
  name: string,
  createPool: (onRotationComplete: () => void) => Pool,
): SessionDatabaseWorkerLane & { pool: Pool } {
  const lane: SessionDatabaseWorkerLane & { pool: Pool } = {
    name,
    pool: createPool(() => releaseRetiredDatabaseCustody(lane)),
    native: false,
    pending: 0,
  };
  databaseWorkerLanes.push(lane);
  return lane;
}

function createHistoryLane(name: string, maxWorkers?: number) {
  return registerSessionTranscriptReaderLane(name, (closed) =>
    createSessionTranscriptHistoryPool(maxWorkers, closed),
  );
}

export const historyLane = registerSessionTranscriptReaderLane(
  "Session history",
  createSessionHistoryLanePool,
);
// Search readiness can await a host writer; it cannot occupy committed-history workers.
export const transcriptSearchLane = createHistoryLane(
  "Session transcript search",
  SESSION_TRANSCRIPT_FOREGROUND_WORKERS,
);
// Store discovery, projections, and maintenance share readers independently of history and search.
export const sessionStoreLane = createHistoryLane(
  "Session store",
  SESSION_TRANSCRIPT_FOREGROUND_WORKERS,
);
function createCostLane(name: string, kind: "read" | "refresh"): SessionCostWorkerLane {
  const lane: SessionCostWorkerLane = registerSessionTranscriptReaderLane(name, (closed) =>
    createUsageCostPool(kind, closed, (databases) => clearClosedDatabaseCustody(lane, databases)),
  );
  return lane;
}

export const costReadLane = createCostLane("Session usage read", "read");
export const costRefreshLane = createCostLane("Session usage refresh", "refresh");
const historyWorkerLanes = [historyLane, transcriptSearchLane, sessionStoreLane];

export const refreshDatabaseWorkerPressureSubscription =
  createStateWorkerMemoryPressureSubscription(
    () =>
      databaseWorkerLanes.some(
        (lane) => lane.pending > 0 || lane.rotation !== undefined || lane.native,
      ),
    (critical) => retireIdleDatabaseWorkers(true, critical),
  );

registerOpenClawStateDatabaseAsyncResource({
  phase: "after-resources",
  async close(identity) {
    if (identity) {
      return;
    }
    // Per-database closes retain execution; whole-runtime close owns its final retirement.
    await joinOwnedWorkerTasks(
      databaseWorkerLanes.map(async (lane) => {
        clearDatabaseWorkerIdleRetirement(lane);
        await rotateDatabaseWorkers(lane);
      }),
    );
  },
});

function retireIdleDatabaseWorkers(pressure = false, critical = false): void {
  for (const lane of databaseWorkerLanes) {
    if (
      lane.pending > 0 ||
      lane.rotation ||
      !lane.native ||
      (pressure && !isWorkerIdleForPressure(lane.idleSince, critical))
    ) {
      continue;
    }
    clearDatabaseWorkerIdleRetirement(lane);
    void runInDetachedAsyncContext(() => rotateDatabaseWorkers(lane)).catch((error: unknown) => {
      process.emitWarning(`${lane.name} worker retirement failed: ${String(error)}`);
    });
  }
}

export function pruneHistoryDatabases(): void {
  for (const [key, resource] of historyDatabases) {
    if (
      resource.pending === 0 &&
      resource.nativeLanes.size === 0 &&
      resource.hostEffects.size === 0 &&
      resource.cleanups.size === 0 &&
      !resource.closing
    ) {
      resource.unregister();
      historyDatabases.delete(key);
    }
  }
}

export function releaseRetiredDatabaseCustody(lane: SessionDatabaseWorkerLane): void {
  clearDatabaseWorkerIdleRetirement(lane);
  lane.native = false;
  for (const resource of historyDatabases.values()) {
    resource.nativeLanes.delete(lane);
  }
  pruneHistoryDatabases();
  refreshDatabaseWorkerPressureSubscription();
}

export function rotateDatabaseWorkers(lane: SessionDatabaseWorkerLane): Promise<void> {
  const rotation = lane.pool.rotate();
  lane.rotation = rotation;
  refreshDatabaseWorkerPressureSubscription();
  const finished = () => {
    if (lane.rotation === rotation) {
      lane.rotation = undefined;
      refreshDatabaseWorkerPressureSubscription();
    }
  };
  void rotation.then(finished, finished);
  return rotation;
}

export function clearDatabaseWorkerIdleRetirement(lane: SessionDatabaseWorkerLane): void {
  lane.idleSince = undefined;
  lane.idleCleanupListener?.[Symbol.dispose]();
  lane.idleCleanupListener = undefined;
  historyClearTimeout(lane.idleTimer);
  lane.idleTimer = undefined;
}

// Keep interactive readers warm; background lanes span minute-spaced bursts before retiring.
// Only new work cancels the idle deadline, never unrelated database cleanup.
export function armDatabaseWorkerIdleRetirement(lane: SessionDatabaseWorkerLane): void {
  refreshDatabaseWorkerPressureSubscription();
  if (!lane.native || lane.pending > 0) {
    clearDatabaseWorkerIdleRetirement(lane);
    return;
  }
  if (lane.idleTimer) {
    return;
  }
  lane.idleSince = performance.now();
  const cleanupSignal = getGatewayShutdownCleanupSignal();
  // Accepted reads keep their lane until settlement; then shutdown needs no warm retention.
  if (cleanupSignal.aborted) {
    retireIdleDatabaseWorkers();
    return;
  }
  lane.idleCleanupListener = addAbortListener(cleanupSignal, () => retireIdleDatabaseWorkers());
  const idleMs = lane === historyLane || lane === transcriptSearchLane ? 5 * 60_000 : 90_000;
  lane.idleTimer = runInDetachedAsyncContext(() =>
    historySetTimeout(() => {
      clearDatabaseWorkerIdleRetirement(lane);
      void rotateDatabaseWorkers(lane).catch((error: unknown) => {
        process.emitWarning(`${lane.name} worker retirement failed: ${String(error)}`);
      });
    }, idleMs),
  );
  lane.idleTimer.unref();
}

async function closeDatabaseWorkerResource(
  resource: HistoryDatabaseResource,
  lane: SessionDatabaseWorkerLane,
  idle: boolean,
): Promise<void> {
  const pool = historyWorkerLanes.find((candidate) => candidate === lane)?.pool;
  // Active or unqualified readers keep native-exit custody. Proven idle readers
  // release the exact database while retaining this worker's loaded code.
  if (!idle || !pool?.canCloseNativeResources()) {
    await rotateDatabaseWorkers(lane);
    return;
  }
  // Clear this fact before yielding: a later dispatch publishes its own native reader.
  resource.nativeLanes.delete(lane);
  try {
    await pool.closeResources(JSON.stringify([{ path: resource.database.path }]));
  } catch (error) {
    resource.nativeLanes.add(lane);
    throw error;
  }
}

/** Usage replies are accepted before the singleton lane can dispatch its successor. */
function clearClosedDatabaseCustody(
  lane: SessionCostWorkerLane,
  databases: readonly UsageCostWorkerDatabase[],
): void {
  for (const database of databases) {
    historyDatabases.get(JSON.stringify(database))?.nativeLanes.delete(lane);
  }
}

/** One worker's eviction requests pool-wide cleanup before releasing database custody. */
export async function settleSessionHistoryWorkerEviction(
  lane: SessionHistoryWorkerLane,
  database: SessionHistoryDatabaseTarget,
): Promise<void> {
  const resource = historyDatabases.get(JSON.stringify(database));
  if (resource) {
    // Preparing tasks can own input before a worker exists to receive a native close.
    await closeDatabaseWorkerResource(resource, lane, lane.pool.getSnapshot().activeTasks === 0);
  }
}

/** Finish admitted usage cleanup while deletion still permits its retained writers to settle. */
export async function retireSessionHistoryWorkerDatabases(options: {
  agentId: string;
  paths: readonly string[];
}): Promise<void> {
  const agentId = normalizeAgentId(options.agentId);
  const paths = [...new Set(options.paths.map((pathname) => path.resolve(pathname)))];
  const selected = [...historyDatabases.values()].filter(
    (resource) =>
      resource.database.agentId === agentId &&
      paths.some((pathname) => resource.matchesPath(pathname)),
  );
  const results = await Promise.allSettled(selected.map((resource) => resource.retire()));
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length > 0) {
    throw new AggregateError(errors, "Session database work is still draining");
  }
}

export function acquireHistoryDatabaseResource(
  options: SessionHistoryDatabaseTarget,
): HistoryDatabaseResource {
  const database = {
    agentId: normalizeAgentId(options.agentId),
    path: resolveOpenClawAgentSqlitePath(options),
  };
  const key = JSON.stringify(database);
  let resource = historyDatabases.get(key);
  const created = !resource;
  if (resource?.revoked) {
    // Failed retirement keeps cleanup custody until the existing close/prune owner settles it.
    assertAgentDatabaseResourceAdmission(resource.database);
    throw new WorkerTaskError("Session database work is still draining", "unavailable");
  }
  if (!resource) {
    const aliases = new Map<
      string,
      { candidate: SessionStoreReadCandidate; unregister: () => void }
    >();
    const owned: HistoryDatabaseResource = {
      database,
      pending: 0,
      revoked: false,
      nativeLanes: new Set(),
      hostEffects: new Set(),
      cleanups: new Set(),
      aborters: new Set(),
      unregister: () => {},
      observeMaintenance: () => observeOpenClawDatabaseMaintenanceResource(unregister),
      matchesPath: (pathname) =>
        pathname === database.path ||
        [...aliases.values()].some(({ candidate }) =>
          matchesAgentDatabaseReadCandidatePath(candidate, pathname),
        ),
      retire() {
        revoke();
        return close();
      },
      retainAlias(alias) {
        const aliasKey = JSON.stringify([alias]);
        if (!aliases.has(aliasKey)) {
          aliases.set(aliasKey, {
            candidate: { path: alias, physicalPath: alias },
            unregister: runOutsideOpenClawDatabaseMaintenanceScope(() =>
              registerOpenClawAgentDatabaseAsyncResource({
                ...database,
                path: alias,
                revoke,
                close,
              }),
            ),
          });
        }
      },
      retainCandidate(candidate) {
        // The physical registration owns maintenance; aliases only select its cleanup.
        for (const pathname of new Set([candidate.path, candidate.physicalPath])) {
          const aliasKey = JSON.stringify([pathname, candidate.scope]);
          if (!aliases.has(aliasKey)) {
            aliases.set(aliasKey, {
              candidate: { ...candidate, path: pathname },
              unregister: runOutsideOpenClawDatabaseMaintenanceScope(() =>
                registerOpenClawAgentDatabaseReadCandidateResource({
                  path: pathname,
                  scope: candidate.scope,
                  revoke,
                  close,
                }),
              ),
            });
          }
        }
      },
    };
    const close = () => {
      if (!owned.closing) {
        const idle = owned.pending === 0;
        owned.closing = (async () => {
          await Promise.all(
            [...owned.nativeLanes].map((lane) => closeDatabaseWorkerResource(owned, lane, idle)),
          );
          await Promise.allSettled(owned.hostEffects);
          for (const cleanup of owned.cleanups) {
            await cleanup.run();
          }
          if (owned.revoked) {
            owned.unregister();
          }
        })().finally(() => {
          owned.closing = undefined;
          pruneHistoryDatabases();
          for (const lane of databaseWorkerLanes) {
            armDatabaseWorkerIdleRetirement(lane);
          }
        });
        void owned.closing.catch(() => {});
      }
      return owned.closing;
    };
    const revoke = () => {
      owned.revoked = true;
      for (const abort of owned.aborters) {
        abort();
      }
      void close();
    };
    let unregister: (() => void) | undefined = registerOpenClawAgentDatabaseAsyncResource({
      ...database,
      revoke,
      close,
    });
    // A revoked close and a later prune can both retire this owner; release custody once.
    owned.unregister = () => {
      unregister?.();
      unregister = undefined;
      for (const [pathname, retained] of historyReadCandidates) {
        if (retained === owned) {
          historyReadCandidates.delete(pathname);
        }
      }
      for (const alias of aliases.values()) {
        alias.unregister();
      }
      aliases.clear();
    };
    resource = owned;
  }
  try {
    resource.observeMaintenance();
    for (const requestedPath of options.requestedPaths ?? []) {
      const alias = resolveOpenClawAgentSqlitePath({ ...options, path: requestedPath });
      if (alias !== database.path) {
        resource.retainAlias(alias);
      }
    }
  } catch (error) {
    if (created) {
      resource.unregister();
    }
    throw error;
  }
  if (created) {
    historyDatabases.set(key, resource);
  }
  return resource;
}

export function acquireSessionTranscriptReadResource(storePath: string): HistoryDatabaseResource {
  const retained = historyReadCandidates.get(storePath);
  if (retained) {
    if (retained.revoked) {
      assertAgentDatabaseResourceAdmission(retained.database);
      throw new WorkerTaskError("Session database work is still draining", "unavailable");
    }
    retained.observeMaintenance();
    return retained;
  }
  const target = resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath);
  const candidate = captureSessionStoreReadCandidate(
    target.path,
    target.agentId || target.shared ? undefined : "sibling-family",
  );
  const resource = acquireHistoryDatabaseResource({
    agentId: target.agentId || "main",
    path: candidate.physicalPath,
  });
  resource.retainCandidate(candidate);
  historyReadCandidates.set(storePath, resource);
  return resource;
}

/**
 * Foreground session reads ride out a transient admission refusal instead of failing their
 * caller. A saturated pool reports `overloaded` with a `capacityAvailable` drain notification,
 * so wait for that notification (bounded) and submit again once a slot frees. The cap itself
 * never moves: a burst longer than the wait still refuses the request with its retry hint.
 */
export const SESSION_READ_CAPACITY_WAIT_MS = 2_000;

export async function runSessionReadWithCapacityWait<T>(
  run: () => Promise<T>,
  waitMs = SESSION_READ_CAPACITY_WAIT_MS,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = performance.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (
        !(error instanceof WorkerTaskError) ||
        error.code !== "overloaded" ||
        !error.capacityAvailable ||
        getGatewayShutdownCleanupSignal().aborted
      ) {
        throw error;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw error;
      }
      await waitForCapacityOrDeadline(error.capacityAvailable, remaining, signal);
    }
  }
}

function waitForCapacityOrDeadline(
  available: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  };
  const abort = () => {
    finish();
    const reason = signal?.reason;
    reject(
      reason instanceof Error ? reason : new WorkerTaskError("session read aborted", "unavailable"),
    );
  };
  const timer = setTimeout(() => {
    finish();
    resolve();
  }, timeoutMs);
  timer.unref?.();
  if (signal?.aborted) {
    abort();
    return promise;
  }
  signal?.addEventListener("abort", abort, { once: true });
  void available.then(
    () => {
      finish();
      resolve();
    },
    (error: unknown) => {
      finish();
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the drain notification's rejection identity.
      reject(error);
    },
  );
  return promise;
}

/** Qualification has no database open or content read and precedes physical FIFO admission. */
export async function prepareSessionStoreCandidatesInWorker(
  request: SessionStoreTargetPreparationRequest,
  pointRead?: true,
) {
  const { request: prepared, inputBytes } = prepareSessionStoreTargetDiscovery(request);
  const lane = sessionStoreLane;
  clearDatabaseWorkerIdleRetirement(lane);
  lane.pending++;
  try {
    const reply = await runSessionReadWithCapacityWait(() =>
      lane.pool.run(
        () => {
          lane.native = true;
          return { kind: "session-target-prepare", request: prepared };
        },
        {
          diagnosticOperation: "session-target-prepare",
          pointRead,
          inputBytes,
          timeoutMs: 60_000,
        },
      ),
    );
    const result = unwrapSessionTranscriptWorkerReply(reply);
    if (
      !result ||
      typeof result !== "object" ||
      !("kind" in result) ||
      result.kind !== "session-target-prepare"
    ) {
      throw new Error("Session discovery worker returned an unexpected result kind");
    }
    return result;
  } finally {
    lane.pending--;
    armDatabaseWorkerIdleRetirement(lane);
  }
}

export class SessionTargetDiscoveryRevokedError extends WorkerTaskError {
  constructor() {
    super("Session target discovery was revoked", "unavailable");
    this.name = "SessionTargetDiscoveryRevokedError";
  }
}

/** Keep captured discovery aliases until the existing history worker retires its readers. */
export async function withSessionHistoryWorkerReadCandidates<T>(
  candidates: readonly SessionStoreReadCandidate[],
  operation: (
    scope: ReturnType<typeof createSessionStoreTargetReaders> & { assertCurrent: () => void },
  ) => Promise<T>,
  lane: SessionHistoryWorkerLane = historyLane,
  signal?: AbortSignal,
  pointRead?: true,
): Promise<T> {
  const capturedCandidates = candidates.map(
    ({ path: requestedPath, physicalPath, scope, identity }) => ({
      path: requestedPath,
      physicalPath,
      scope,
      identity,
    }),
  );
  const selected = capturedCandidates.map(({ physicalPath, scope }) => ({
    path: physicalPath,
    ...(scope ? { scope } : {}),
  }));
  const admissionPaths = capturedCandidates
    .filter((candidate) => !candidate.scope)
    .map((candidate) => candidate.physicalPath);
  const admissionFamilies = capturedCandidates
    .filter((candidate) => candidate.scope === "sibling-family")
    .map((candidate) => path.dirname(candidate.physicalPath));
  clearDatabaseWorkerIdleRetirement(lane);
  lane.pending++;
  refreshDatabaseWorkerPressureSubscription();
  try {
    let revoked = false;
    let dispatched = false;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (revoked) {
        throw new SessionTargetDiscoveryRevokedError();
      }
    };
    const releases: Array<() => void> = [];
    const release = () => {
      for (const unregister of releases.splice(0).toReversed()) {
        unregister();
      }
    };
    const settleCandidates = async () => {
      if (!dispatched) {
        return;
      }
      dispatched = false;
      if (!lane.pool.canCloseNativeResources()) {
        await rotateDatabaseWorkers(lane);
        return;
      }
      const retained = new Set<string>();
      const revokedResources: HistoryDatabaseResource[] = [];
      for (const resource of historyDatabases.values()) {
        if (!resource.nativeLanes.has(lane)) {
          continue;
        }
        for (const candidate of capturedCandidates) {
          if (
            candidate.scope
              ? !matchesAgentDatabaseReadCandidatePath(
                  { path: candidate.physicalPath, scope: candidate.scope },
                  resource.database.path,
                )
              : candidate.physicalPath !== resource.database.path
          ) {
            continue;
          }
          if (resource.revoked) {
            revokedResources.push(resource);
            break;
          }
          const alias = candidate.scope
            ? path.join(path.dirname(candidate.path), path.basename(resource.database.path))
            : candidate.path;
          if (alias !== resource.database.path) {
            resource.retainAlias(alias);
          }
          retained.add(resource.database.path);
        }
      }
      const closing = revokedResources.filter((resource) => !retained.has(resource.database.path));
      for (const resource of closing) {
        resource.nativeLanes.delete(lane);
      }
      // Exact retained paths have nothing to close; families may include unowned siblings.
      const unretained = selected.filter(
        (candidate) => candidate.scope || !retained.has(candidate.path),
      );
      if (!unretained.length) {
        pruneHistoryDatabases();
        return;
      }
      // Discovery uses its captured paths; changing aliases mid-read is best effort.
      try {
        await lane.pool.closeResources(
          encodeAgentDatabaseReaderRequest({
            kind: "close",
            candidates: unretained,
            retainedPaths: [...retained],
            deleted: false,
          }),
        );
      } catch (error) {
        for (const resource of closing) {
          resource.nativeLanes.add(lane);
        }
        throw error;
      }
      pruneHistoryDatabases();
    };
    const close = async () => {
      await rotateDatabaseWorkers(lane);
      release();
    };
    const retained = new Set<string>();
    try {
      for (const candidate of capturedCandidates) {
        for (const pathname of [candidate.path, candidate.physicalPath]) {
          const key = JSON.stringify([pathname, candidate.scope]);
          if (retained.has(key)) {
            continue;
          }
          retained.add(key);
          releases.push(
            registerOpenClawAgentDatabaseReadCandidateResource({
              path: pathname,
              scope: candidate.scope,
              revoke: () => {
                revoked = true;
              },
              close,
            }),
          );
        }
      }
      const runRead = async <
        Input extends Extract<
          SessionHistoryWorkerInput,
          { kind: "session-store-target" | "session-target-inventory" | "combined-store-topology" }
        >,
      >(
        input: Input,
        inputBytes: number,
      ): Promise<SessionTranscriptWorkerValues[Input["kind"]]> => {
        // An admitted empty catalog can still belong to the agent's first schema birth.
        for (const physicalPath of admissionPaths) {
          const preparation = getPendingOpenClawAgentDatabasePreparation(physicalPath, "read");
          if (preparation) {
            await racePromiseWithAbortSignal(preparation, signal, (aborted) => aborted.reason);
          }
        }
        const reply = await runWithAgentDatabaseReadAdmissionTurn(
          admissionPaths,
          () =>
            runSessionReadWithCapacityWait(
              () =>
                lane.pool.run(
                  () => {
                    assertCurrent();
                    dispatched = true;
                    lane.native = true;
                    return input;
                  },
                  {
                    timeoutMs: 60_000,
                    signal,
                    pointRead,
                    inputBytes,
                    diagnosticOperation: input.kind,
                  },
                ),
              SESSION_READ_CAPACITY_WAIT_MS,
              signal,
            ),
          admissionFamilies,
          signal,
          {
            readIdentities: new Map(
              capturedCandidates.flatMap((candidate) =>
                candidate.identity ? [[candidate.physicalPath, candidate.identity] as const] : [],
              ),
            ),
            physicalFamilies:
              capturedCandidates.every((candidate) => candidate.scope || candidate.identity) ||
              undefined,
            env:
              input.kind === "combined-store-topology"
                ? input.request.options.discovery.env
                : input.request.env,
          },
        );
        const result = unwrapSessionTranscriptWorkerReply(reply);
        // SAFETY: The pool pairs this reply with the exact request dispatched above.
        return result as SessionTranscriptWorkerValues[Input["kind"]];
      };
      return await operation({
        assertCurrent,
        ...createSessionStoreTargetReaders(capturedCandidates, runRead, settleCandidates),
      });
    } finally {
      try {
        await settleCandidates();
      } finally {
        release();
      }
    }
  } finally {
    lane.pending--;
    armDatabaseWorkerIdleRetirement(lane);
  }
}
