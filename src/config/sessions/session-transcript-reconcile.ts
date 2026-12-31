import { randomUUID } from "node:crypto";
import { setImmediate as yieldToGateway, setTimeout as delay } from "node:timers/promises";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { computeBackoffSchedule } from "../../../packages/retry/src/index.js";
import { createAbortError, racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { isGatewayExternallySupervised } from "../../infra/gateway-supervision.js";
import { isPathInside } from "../../infra/path-guards.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { recordWorkerMessage } from "../../infra/worker-message-metrics.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  AgentDatabaseExecutionAdmissionClosedError,
  AgentDatabaseExecutionCaptureRetiredError,
} from "../../state/agent-database-admission-error.js";
import { TRANSCRIPT_PLANNER_LEASE_PREFIX } from "../../state/openclaw-agent-db-contract.js";
import {
  borrowOpenClawAgentDatabase,
  deferOpenClawAgentPostCommitPublication,
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import {
  captureOpenClawAgentDatabaseExecution,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import {
  openOpenClawAgentSqliteWorkerStore,
  type OpenClawAgentSqliteWorkerStore,
} from "../../state/openclaw-agent-worker-store.js";
import { resolveStateDir } from "../paths.js";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import {
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readFinalSessionTranscriptProjection } from "./session-transcript-authority.js";
import { drainTranscriptIndexStatus } from "./session-transcript-index-maintenance.js";
import {
  deleteOrphanedTranscriptIndexRowsInTransaction,
  listSessionsNeedingTranscriptIndexReconcile,
  markSessionTranscriptIndexDirtyInTransaction,
  reconcileSessionTranscriptIndexInTransaction,
} from "./session-transcript-index.js";
import type {
  ProjectionPublisher,
  TranscriptProjectionPublicationOperations,
} from "./session-transcript-projection-publication.worker.js";
import {
  appendPreparedProjectionChunk,
  claimPreparedSessionTranscriptProjection,
  finalizePreparedProjection,
  readTranscriptIndexBacklog,
  runProjectionWrite,
  type ActivePreparedProjection,
  type ReconcileDatabaseOptions,
} from "./session-transcript-projection-writer.js";
import {
  finishSessionTranscriptReconcileTask,
  isSessionTranscriptReconcileWorkerPoolClosing,
  runSessionTranscriptReconcileOperation,
  type SessionTranscriptReconcileOperation,
} from "./session-transcript-reconcile-pool.js";
import {
  prepareReconcileParams,
  readSessionTranscriptProjectionStatus,
  type PreparedReconcileParams,
  type SessionTranscriptReconcileParams,
} from "./session-transcript-reconcile-readiness.js";
import type {
  SessionTranscriptReconcileWorkerInput,
  SessionTranscriptReconcileWorkerMessage,
} from "./session-transcript-reconcile.worker.js";

const log = createSubsystemLogger("sessions/transcript-index");
const RECONCILE_RETRY_BACKOFF_MS: readonly number[] = [0, 50, 200, 500, 1_000];
type RunningReconcile = {
  assertCurrent?: () => void;
  pending: boolean;
  projectionWaiters: Map<string, Set<() => void>>;
  signal?: AbortSignal;
  preferredSessionIds: Set<string>;
  promise?: Promise<SessionTranscriptReconcileResult>;
};

const runningReconciles = new Map<string, RunningReconcile>();

function publishProjectionReady(running: RunningReconcile | undefined, sessionId: string): void {
  const waiters = running?.projectionWaiters.get(sessionId);
  if (!waiters) {
    return;
  }
  running?.projectionWaiters.delete(sessionId);
  for (const resolve of waiters) {
    resolve();
  }
}

export type SessionTranscriptReconcileResult = {
  reconciledSessions: number;
};

type PreparedReconcileResult = SessionTranscriptReconcileResult & { pending: boolean };
type ReconcilePassResult = PreparedReconcileResult & { yielded: boolean };
type ReconcilePassWork =
  | { sessionId: string }
  | {
      sessionId?: undefined;
      order: (sessionIds: readonly string[]) => string[];
      hasPreferred: () => boolean;
    };

export function reconcileRewrittenTranscriptIndex(
  database: OpenClawAgentDatabase,
  sessionId: string,
  rebuildSynchronously: boolean,
  onProjectionReconcileNeeded?: () => void,
): void {
  markSessionTranscriptIndexDirtyInTransaction(database.db, sessionId);
  if (rebuildSynchronously) {
    reconcileSessionTranscriptIndexInTransaction(database.db, sessionId);
  } else if (onProjectionReconcileNeeded) {
    onProjectionReconcileNeeded();
  } else {
    scheduleTranscriptProjectionReconcile(database, sessionId, true, {});
  }
}

export function scheduleTranscriptProjectionReconcile(
  database: OpenClawAgentDatabase,
  sessionId: string,
  projectionNeedsRebuild: boolean,
  options: { scheduleProjectionReconcile?: boolean },
): void {
  if (!projectionNeedsRebuild || options.scheduleProjectionReconcile === false) {
    return;
  }
  deferOpenClawAgentPostCommitPublication(database, (databaseOptions) =>
    startSessionTranscriptIndexReconcile({
      ...databaseOptions,
      preferredSessionId: sessionId,
    }),
  );
}

export async function reconcileSessionTranscriptIndexes(
  params: SessionTranscriptReconcileParams,
): Promise<SessionTranscriptReconcileResult> {
  if (
    captureSessionActorStorageOwner(
      { ...params, storePath: params.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    return { reconciledSessions: 0 };
  }
  const prepared = prepareReconcileParams(params);
  const execution = supportsOpenClawAgentDatabaseExecution(prepared)
    ? captureOpenClawAgentDatabaseExecution(prepared)
    : undefined;
  try {
    const result = await runSessionTranscriptReconcileOperation(
      (operation) =>
        reconcilePreparedTranscriptIndexes(
          prepared,
          operation,
          preferredSessions(prepared),
          execution,
        ),
      { agentId: prepared.agentId, path: resolveOpenClawAgentSqlitePath(prepared) },
      prepared.signal,
    );
    if (result.pending) {
      try {
        prepared.signal?.throwIfAborted();
        prepared.assertCurrent?.();
        execution?.assertCurrent();
        startPreparedSessionTranscriptIndexReconcile(prepared);
      } catch {}
    }
    return { reconciledSessions: result.reconciledSessions };
  } finally {
    await execution?.release();
  }
}

function preferredSessions(params: PreparedReconcileParams): Set<string> {
  return new Set(params.preferredSessionId ? [params.preferredSessionId] : []);
}

async function preferredSessionNeedsReconcile(
  params: PreparedReconcileParams,
  sessionId: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return await readSessionTranscriptProjectionStatus(params, sessionId, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof WorkerTaskError) {
      return false;
    }
    throw error;
  }
}

async function reconcilePreparedTranscriptIndexes(
  params: PreparedReconcileParams,
  operation: SessionTranscriptReconcileOperation,
  preferred: Set<string>,
  execution?: OpenClawAgentDatabaseExecution,
): Promise<PreparedReconcileResult> {
  const served = new Set<string>();
  const failed = new Set<string>();
  const rank = (sessionId: string) => (failed.has(sessionId) ? 2 : served.has(sessionId) ? 0 : 1);
  const backlog: ReconcilePassWork = {
    order: (sessionIds) =>
      sessionIds
        .filter((sessionId) => !preferred.has(sessionId))
        .toSorted((left, right) => rank(left) - rank(right)),
    hasPreferred: () => [...preferred].some((sessionId) => !served.has(sessionId)),
  };
  let reconciledSessions = 0;
  while (true) {
    for (const sessionId of preferred) {
      if (served.has(sessionId)) {
        continue;
      }
      served.add(sessionId);
      preferred.delete(sessionId);
      if (await preferredSessionNeedsReconcile(params, sessionId, operation.signal)) {
        try {
          const result = await reconcilePreparedTranscriptIndexesPass(
            params,
            operation,
            { sessionId },
            execution,
          );
          reconciledSessions += result.reconciledSessions;
        } catch (error) {
          operation.signal.throwIfAborted();
          failed.add(sessionId);
          log.warn(
            `opened session transcript rebuild failed agent=${params.agentId} session=${sessionId} error=${toStringifiedError(error).message}`,
          );
        }
      }
    }
    operation.signal.throwIfAborted();
    const result = await reconcilePreparedTranscriptIndexesPass(
      params,
      operation,
      backlog,
      execution,
    );
    reconciledSessions += result.reconciledSessions;
    if (!result.yielded) {
      return { reconciledSessions, pending: result.pending };
    }
  }
}

async function reconcilePreparedTranscriptIndexesPass(
  params: PreparedReconcileParams,
  operation: SessionTranscriptReconcileOperation,
  work: ReconcilePassWork,
  execution?: OpenClawAgentDatabaseExecution,
): Promise<ReconcilePassResult> {
  operation.signal.throwIfAborted();
  params.assertCurrent?.();
  const databasePath = resolveOpenClawAgentSqlitePath(params);
  const databaseOptions: ReconcileDatabaseOptions = {
    agentId: params.agentId,
    env: params.env,
    path: databasePath,
    assertCurrent: () => {
      operation.signal.throwIfAborted();
      params.assertCurrent?.();
    },
  };
  const assertCurrent = () => {
    databaseOptions.assertCurrent?.();
    execution?.assertCurrent();
  };
  let publicationClient:
    | OpenClawAgentSqliteWorkerStore<TranscriptProjectionPublicationOperations>
    | undefined;
  let publication: ProjectionPublisher | undefined;
  let releaseDatabase: (() => void) | undefined;
  let sessionIds: string[];
  let pending = false;
  try {
    if (execution) {
      execution.assertCurrent();
      operation.signal.throwIfAborted();
      const client =
        await openOpenClawAgentSqliteWorkerStore<TranscriptProjectionPublicationOperations>(
          databaseOptions,
          { execution },
          {
            moduleUrl: resolveRuntimeWorkerUrl(
              runtimeProcessEntrypoints.sessionTranscriptProjectionPublication,
            ),
            input: undefined,
          },
        );
      publicationClient = client;
      publication = {
        execute: (command) => client.execute(command, assertCurrent, { signal: operation.signal }),
      };
      if (work.sessionId !== undefined) {
        sessionIds = [work.sessionId];
      } else {
        const status = await readTranscriptIndexBacklog(
          databaseOptions,
          client,
          assertCurrent,
          operation.signal,
        );
        sessionIds = status.sessionIds;
        pending = status.hasMore;
      }
    } else {
      operation.signal.throwIfAborted();
      sessionIds = await runProjectionWrite(
        databaseOptions,
        "sessions.transcript-index.preflight",
        (database) => {
          let candidates: string[];
          if (work.sessionId !== undefined) {
            candidates = [work.sessionId];
          } else {
            deleteOrphanedTranscriptIndexRowsInTransaction(database.db);
            candidates = listSessionsNeedingTranscriptIndexReconcile(database.db);
          }
          if (candidates.length > 0) {
            releaseDatabase = borrowOpenClawAgentDatabase(databaseOptions).release;
          }
          return candidates;
        },
      );
    }
    if (work.sessionId === undefined) {
      if (work.hasPreferred()) {
        return { reconciledSessions: 0, pending, yielded: true };
      }
      sessionIds = work.order(sessionIds);
    }
    if (sessionIds.length === 0) {
      return { reconciledSessions: 0, pending, yielded: false };
    }
    const input: SessionTranscriptReconcileWorkerInput = {
      mode: "disk",
      sessionIds,
      leaseId: `${TRANSCRIPT_PLANNER_LEASE_PREFIX}${randomUUID()}`,
      agentId: params.agentId,
      path: databasePath,
      stateDir: resolveStateDir(params.env),
      externallySupervised: isGatewayExternallySupervised(params.env),
    };
    const task = await operation.startTask(input);
    const worker = task.port;
    let handlingMessage: Promise<void> | undefined;
    let terminalReceived = false;
    let outcome: Result<ReconcilePassResult, unknown>;
    try {
      const value = await new Promise<ReconcilePassResult>((resolve, reject) => {
        let active: ActivePreparedProjection | undefined;
        let reconciledSessions = 0;
        let settled = false;
        const settle = (finish: () => void) => {
          if (settled) {
            return;
          }
          settled = true;
          finish();
        };
        const handleMessage = async (
          message: Exclude<
            SessionTranscriptReconcileWorkerMessage,
            { type: "lease-released" | "lease-release-failed" }
          >,
        ) => {
          if (message.type === "failed") {
            terminalReceived = true;
            settle(() => reject(new Error(message.error)));
            return;
          }
          if (message.type === "done") {
            terminalReceived = true;
            if (active) {
              settle(() => reject(new Error("session transcript reconcile worker ended mid-plan")));
              return;
            }
            if (work.sessionId !== undefined || message.yielded || work.hasPreferred()) {
              const yielded = work.sessionId === undefined;
              settle(() => resolve({ reconciledSessions, pending, yielded }));
              return;
            }
            try {
              if (publicationClient) {
                if (!operation.signal.aborted) {
                  const status = await drainTranscriptIndexStatus(() =>
                    publicationClient!.execute({ type: "sweep", input: undefined }, assertCurrent, {
                      signal: operation.signal,
                    }),
                  );
                  pending ||= status.hasMore || status.sessionIds.length > 0;
                }
              } else {
                await runProjectionWrite(
                  databaseOptions,
                  "sessions.transcript-index.orphan-sweep",
                  (database) => deleteOrphanedTranscriptIndexRowsInTransaction(database.db),
                );
              }
            } catch (error) {
              if (
                !operation.signal.aborted ||
                error instanceof AggregateError ||
                (error !== operation.signal.reason &&
                  !(error instanceof AgentDatabaseExecutionAdmissionClosedError))
              ) {
                settle(() => reject(toStringifiedError(error)));
                return;
              }
            }
            settle(() => resolve({ reconciledSessions, pending, yielded: message.yielded }));
            return;
          }
          try {
            if (message.type === "plan-start") {
              if (active) {
                throw new Error("session transcript reconcile worker started overlapping plans");
              }
              active = await claimPreparedSessionTranscriptProjection(
                databaseOptions,
                message.plan,
                publication,
                task.noteProgress,
              );
              worker.postMessage({ accepted: active !== undefined, type: "continue" }, []);
              recordWorkerMessage("admission", "to_worker");
              return;
            }
            if (!active || active.plan.sessionId !== message.sessionId) {
              throw new Error(
                "session transcript reconcile worker sent a chunk for no active plan",
              );
            }
            if (message.type === "plan-finish") {
              const finalized = await finalizePreparedProjection(
                databaseOptions,
                active,
                publication,
              );
              active = undefined;
              if (finalized) {
                reconciledSessions += 1;
                publishProjectionReady(runningReconciles.get(databasePath), message.sessionId);
              }
              worker.postMessage(
                {
                  accepted: finalized,
                  type: "continue",
                  ...(work.sessionId === undefined &&
                  (operation.shouldYield() || work.hasPreferred())
                    ? { yield: true }
                    : {}),
                },
                [],
              );
              recordWorkerMessage("admission", "to_worker");
              return;
            }
            await appendPreparedProjectionChunk(
              databaseOptions,
              active,
              message.type === "active-chunk"
                ? { activeRows: message.rows }
                : { ftsChunk: message.chunk },
              publication,
            );
            worker.postMessage({ accepted: true, type: "continue" }, []);
            recordWorkerMessage("admission", "to_worker");
          } catch (error) {
            settle(() => reject(toStringifiedError(error)));
          }
        };
        worker.on("message", (message: SessionTranscriptReconcileWorkerMessage) => {
          if (
            settled ||
            message.type === "lease-released" ||
            message.type === "lease-release-failed"
          ) {
            return;
          }
          handlingMessage = handleMessage(message);
        });
        worker.once("messageerror", (error) => {
          settle(() => reject(toStringifiedError(error)));
        });
        void task.completion.then(
          async () => {
            await task.closed;
            if (!terminalReceived) {
              settle(() =>
                reject(new Error("session transcript worker task ended without a result")),
              );
            }
          },
          (error: unknown) => settle(() => reject(toStringifiedError(error))),
        );
      });
      outcome = ok(value);
    } catch (error) {
      outcome = err(error);
    }
    return await finishSessionTranscriptReconcileTask({
      operation,
      task,
      input,
      handlingMessage,
      terminalReceived,
      outcome,
    });
  } finally {
    releaseDatabase?.();
    await publicationClient?.close();
  }
}

export function startSessionTranscriptIndexReconcile(
  input: SessionTranscriptReconcileParams,
): void {
  if (
    captureSessionActorStorageOwner(
      { ...input, storePath: input.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    return;
  }
  startPreparedSessionTranscriptIndexReconcile(prepareReconcileParams(input));
}

function startPreparedSessionTranscriptIndexReconcile(params: PreparedReconcileParams): void {
  if (isSessionTranscriptReconcileWorkerPoolClosing()) {
    return;
  }
  const key = resolveOpenClawAgentSqlitePath(params);
  const running = runningReconciles.get(key);
  if (running) {
    running.pending = true;
    if (params.preferredSessionId) {
      running.preferredSessionIds.add(params.preferredSessionId);
    }
    return;
  }
  const state: RunningReconcile = {
    pending: false,
    projectionWaiters: new Map(),
    preferredSessionIds: preferredSessions(params),
  };
  state.assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  const accepted = runSessionTranscriptReconcileOperation(
    async (operation) => {
      const execution = supportsOpenClawAgentDatabaseExecution(params)
        ? captureOpenClawAgentDatabaseExecution(params)
        : undefined;
      state.signal = operation.signal;
      try {
        await yieldToGateway();
        let reconciledSessions = 0;
        let retryCount = 0;
        do {
          operation.signal.throwIfAborted();
          state.assertCurrent?.();
          state.pending = false;
          const result = await reconcilePreparedTranscriptIndexes(
            params,
            operation,
            state.preferredSessionIds,
            execution,
          );
          reconciledSessions += result.reconciledSessions;
          state.pending ||= result.pending;
          if (state.pending) {
            await delay(computeBackoffSchedule(RECONCILE_RETRY_BACKOFF_MS, ++retryCount));
          }
        } while (state.pending);
        runningReconciles.delete(key);
        return { reconciledSessions };
      } finally {
        await execution?.release();
      }
    },
    { agentId: params.agentId, path: key },
    params.signal,
  );
  const stopProjection = sessionChanges.subscribeFacts((change) => {
    if ("all" in change || change.storePath !== key || state.signal?.aborted) {
      return;
    }
    const projection = readFinalSessionTranscriptProjection(change);
    if (projection) {
      publishProjectionReady(state, projection.sessionId);
    }
  });
  const pending = accepted
    .catch((error: unknown) => {
      log.warn(
        `session transcript reconcile failed agent=${params.agentId} error=${error instanceof Error ? error.message : String(error)}`,
      );
      return { reconciledSessions: 0 };
    })
    .finally(() => {
      stopProjection();
      for (const sessionId of state.projectionWaiters.keys()) {
        publishProjectionReady(state, sessionId);
      }
      if (runningReconciles.get(key) === state) {
        runningReconciles.delete(key);
      }
    });
  state.promise = pending;
  runningReconciles.set(key, state);
}

export function isSessionTranscriptIndexReconcileRunning(
  params: OpenClawAgentDatabaseOptions,
): boolean {
  if (
    captureSessionActorStorageOwner(
      { ...params, storePath: params.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    return false;
  }
  return runningReconciles.has(resolveOpenClawAgentSqlitePath(params));
}

export async function waitForSessionTranscriptIndexReconcile(
  params: OpenClawAgentDatabaseOptions,
): Promise<void> {
  if (
    captureSessionActorStorageOwner(
      { ...params, storePath: params.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    return;
  }
  await runningReconciles.get(resolveOpenClawAgentSqlitePath(params))?.promise;
}

export async function waitForSessionTranscriptIndexReconcilesInStateDir(
  stateDir: string,
): Promise<void> {
  while (true) {
    const owners = [...runningReconciles]
      .filter(([databasePath]) => isPathInside(stateDir, databasePath))
      .flatMap(([, owner]) => (owner.promise ? [owner.promise] : []));
    if (owners.length === 0) {
      return;
    }
    await Promise.all(owners);
  }
}

export async function waitForSessionTranscriptProjection(
  scope: SessionTranscriptReadScope,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (captureSessionActorStorageOwner(scope, { assertCurrent() {}, authorize() {} })) {
    abortSignal?.throwIfAborted();
    return;
  }
  const resolved = resolveSqliteTranscriptReadScope(scope);
  if (runningReconciles.size === 0) {
    return;
  }
  const databaseOptions = prepareReconcileParams(toDatabaseOptions(resolved));
  return waitForPreparedSessionTranscriptProjection(
    resolved.sessionId,
    databaseOptions,
    abortSignal,
  );
}

export async function catchUpSessionTranscriptIndexes(
  input: OpenClawAgentDatabaseOptions,
  sessionIds: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  const params = prepareReconcileParams(input);
  for (const sessionId of sessionIds) {
    startSessionTranscriptIndexReconcile({ ...params, preferredSessionId: sessionId });
    await waitForPreparedSessionTranscriptProjection(sessionId, params, signal);
  }
}

export async function waitForPreparedSessionTranscriptProjection(
  sessionId: string,
  databaseOptions: PreparedReconcileParams,
  abortSignal?: AbortSignal,
): Promise<void> {
  const key = resolveOpenClawAgentSqlitePath(databaseOptions);
  const running = runningReconciles.get(key);
  if (!running) {
    return;
  }
  let waiters = running.projectionWaiters.get(sessionId);
  if (!waiters) {
    waiters = new Set();
    running.projectionWaiters.set(sessionId, waiters);
  }
  const { promise, resolve } = createDeferredCore();
  waiters.add(resolve);
  try {
    abortSignal?.throwIfAborted();
    if (!running.signal?.aborted) {
      running.assertCurrent?.();
      try {
        if (
          !(await readSessionTranscriptProjectionStatus(databaseOptions, sessionId, abortSignal))
        ) {
          return;
        }
      } catch (error) {
        // Closing the database can revoke this pass during the async identity check.
        // Join its existing waiter without opening a successor or losing caller cancellation.
        if (
          !running.signal?.aborted ||
          !(error instanceof AgentDatabaseExecutionCaptureRetiredError)
        ) {
          throw error;
        }
      }
    }
    await racePromiseWithAbortSignal(promise, abortSignal);
  } catch (error) {
    if (abortSignal?.aborted && error === abortSignal.reason) {
      throw createAbortError("Operation aborted", { cause: error });
    }
    throw error;
  } finally {
    waiters.delete(resolve);
    if (waiters.size === 0 && running.projectionWaiters.get(sessionId) === waiters) {
      running.projectionWaiters.delete(sessionId);
    }
  }
}
