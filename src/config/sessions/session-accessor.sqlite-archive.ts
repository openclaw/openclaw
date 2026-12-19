import path from "node:path";
import { performance } from "node:perf_hooks";
import { isMainThread, threadId, type Worker } from "node:worker_threads";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import {
  getDatabaseEngineInput,
  getDatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
import { captureStateDatabaseAccess } from "../../infra/gateway-state-owner.js";
import {
  createPostgresPoolEndpoints,
  postgresPoolTransferList,
} from "../../infra/postgres-sync/pool.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { trackSqliteDatabaseAdmissionWorker } from "../../infra/sqlite-database-admission.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import type { SqliteReadOnlyDatabaseSource } from "../../infra/sqlite-snapshot-source.js";
import { retainSqliteWriteAdmissionService } from "../../infra/sqlite-transaction.js";
import { createSqliteDatabaseAdmissionRelay } from "../../infra/sqlite-worker-operation-admission.js";
import { createCpuTrackedWorker, receiveWorkerMemoryPort } from "../../infra/worker-cpu.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveQuarantineStorePath } from "../../state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { runExclusiveSqliteTranscriptArchiveWorker } from "./session-accessor.sqlite-archive-queue.js";
import {
  runScopedSqliteArchiveOperation,
  runScopedSqliteArchiveMutation,
  withSqliteTranscriptArchiveSession,
  withSqliteTranscriptArchiveInspection,
} from "./session-accessor.sqlite-archive-session.js";
import type {
  MaterializedSessionStateDeletePlan,
  LegacyWorkerPromptRepairSnapshot,
  SqliteArchiveOperation,
  SessionHistoryEvictionArchivePlan,
  SessionStateDeletePlan,
  SqliteArchiveOneShotWorkerData,
  TranscriptArchivePagePlan,
  TranscriptArchivePageResult,
  TranscriptArchivePublishPlan,
  TranscriptArchivePublishResult,
  TranscriptArchiveReadPlan,
  TranscriptArchiveReadResult,
  TranscriptArchiveWorkerPlan,
  TranscriptArchiveWorkerResult,
} from "./session-accessor.sqlite-archive-types.js";
import {
  joinSqliteArchiveWorkerCleanup,
  trackSqliteArchiveWorkerCleanup,
  watchSqliteWorkerSettlement,
  SQLITE_ARCHIVE_TASK_TIMEOUT_MS,
} from "./session-accessor.sqlite-archive-worker-lifetime.js";
import type { SqliteSessionReclamationDiagnostics } from "./session-accessor.sqlite-contract.js";
import { sqliteSessionStateDeleteSnapshotsEqual } from "./session-accessor.sqlite-delete-snapshot.js";
import { withSqliteMutationWorkerCoordination } from "./session-accessor.sqlite-worker-coordination.js";
import {
  runSqliteMutationWorkerRequest,
  type SqliteMutationWorkerValidationOwner,
  type SqliteWorkerWriteAdmission,
} from "./session-accessor.sqlite-worker-request.js";
import { prepareColdArchiveInProcess } from "./session-cold-storage-prepare-process.js";
import type { SessionColdWorkerData } from "./session-cold-storage-worker.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";

export { runExclusiveSqliteTranscriptArchiveWorker };

export function createSqliteTranscriptArchiveWorker(
  workerData: object,
  nativeLocations: readonly string[] = [],
): Worker {
  const workerUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sessionTranscriptArchive);
  let active = true;
  const admission = createSqliteDatabaseAdmissionRelay(() => {
    if (!active) {
      throw new Error("SQLite archive database admission is closed");
    }
  });
  const releaseService = retainSqliteWriteAdmissionService(nativeLocations, () =>
    admission.service(),
  );
  const finish = async () => {
    active = false;
    try {
      await admission.finish();
    } finally {
      releaseService();
    }
  };
  let worker: Worker;
  const postgresPool = createPostgresPoolEndpoints();
  try {
    worker = createCpuTrackedWorker(workerUrl, {
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      workerData: {
        ...workerData,
        postgresPool,
        databaseAdmissionPort: admission.port,
        databaseEngineSelection: getDatabaseEngineSelection(),
      },
      transferList: [admission.port, ...postgresPoolTransferList(postgresPool)],
      execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl),
    });
  } catch (error) {
    active = false;
    try {
      try {
        admission.abortConstruction();
      } finally {
        releaseService();
      }
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "SQLite archive worker construction cleanup failed",
        error,
      );
    }
    throw error;
  }
  trackSqliteArchiveWorkerCleanup(worker, finish);
  trackSqliteDatabaseAdmissionWorker(worker);
  worker.on("message", (message: unknown) => receiveWorkerMemoryPort(worker, message));
  return worker;
}

type TranscriptArchiveWorkerOperation<Result> = {
  assertCurrent?: () => void;
  signal?: AbortSignal;
} & (
  | {
      expectedMessageType: "done" | "published" | "sized";
      workerData: object;
      nativeLocations?: readonly string[];
    }
  | {
      expectedMessageType: "reclaimed";
      workerData: SessionColdWorkerData;
      diagnostics?: SqliteSessionReclamationDiagnostics;
      onCommitRequest: () => void;
      withWriteAdmission: SqliteWorkerWriteAdmission<Result>;
      validationOwner?: SqliteMutationWorkerValidationOwner;
    }
);

function spawnSqliteTranscriptArchiveWorkerOperation<Result>(
  params: Exclude<TranscriptArchiveWorkerOperation<Result>, { expectedMessageType: "reclaimed" }>,
): Promise<Result[]> {
  let worker: Worker;
  try {
    worker = createSqliteTranscriptArchiveWorker(params.workerData, params.nativeLocations);
  } catch (error) {
    return Promise.reject(toStringifiedError(error));
  }

  return new Promise((resolve, reject) => {
    let results: Result[] | undefined;
    let workerError: Error | undefined;
    const deadline = setTimeout(() => {
      workerError ??= new WorkerTaskError(
        "Session archiving took longer than 3 minutes. Wait for it to stop, then retry; if it remains stuck, restart the Gateway.",
        "timeout",
      );
      createSubsystemLogger("session-sqlite").warn(workerError.message);
      watchSqliteWorkerSettlement(
        new Promise<void>((done) => {
          worker.once("exit", () => done());
        }),
      );
      void worker.terminate().catch(() => {});
    }, SQLITE_ARCHIVE_TASK_TIMEOUT_MS);
    worker.on("message", (message: { results: Result[]; type: string }) => {
      if (message.type === params.expectedMessageType) {
        (results ??= []).push(...message.results);
      }
    });
    worker.once("error", (error) => {
      workerError ??= toStringifiedError(error);
    });
    worker.once("exit", (code) => {
      clearTimeout(deadline);
      worker.removeAllListeners();
      void Promise.resolve(joinSqliteArchiveWorkerCleanup(worker)).then(
        () => {
          if (workerError) {
            reject(workerError);
            return;
          }
          if (code !== 0) {
            reject(new Error(`SQLite transcript archive worker exited with code ${code}`));
            return;
          }
          if (!results) {
            reject(new Error("SQLite transcript archive worker exited without results"));
            return;
          }
          resolve(results);
        },
        (error: unknown) => reject(toStringifiedError(error)),
      );
    });
  });
}

function runSqliteColdMutation<Result>(
  input: Extract<TranscriptArchiveWorkerOperation<Result>, { expectedMessageType: "reclaimed" }>,
): Promise<Result[]> {
  const params = {
    ...input,
    stateContext: captureOpenClawStateWorkerContext({
      env: input.workerData.plan.databaseOptions.env,
    }),
  };
  return withSqliteTranscriptArchiveSession(params.workerData.plan.databaseOptions, () =>
    runExclusiveSqliteTranscriptArchiveWorker(async () => {
      params.assertCurrent?.();
      const stateAccess = await captureStateDatabaseAccess(
        params.stateContext.admission.databasePath,
      );
      params.stateContext.admission.assertCurrent();
      params.assertCurrent?.();
      return runScopedSqliteArchiveMutation(
        params.workerData,
        createSqliteTranscriptArchiveWorker,
        (transport) => {
          const startedAt = performance.now();
          const workerThreadId = transport.threadId;
          let exitCode: number | undefined;
          if (params.diagnostics) {
            params.diagnostics.workerThreadId = workerThreadId;
          }
          const operation = withSqliteMutationWorkerCoordination(
            params.stateContext,
            transport,
            transport.initialOperationId,
            (coordination) =>
              runSqliteMutationWorkerRequest<Result>({
                transport,
                operationId: transport.initialOperationId,
                completion: "exit",
                databaseAuthority: {
                  stateAccess,
                  maintenanceScope: params.stateContext.maintenanceScope,
                  creationPaths: [
                    params.workerData.plan.databaseOptions.path,
                    params.stateContext.admission.databasePath,
                    resolveQuarantineStorePath(params.stateContext.environment),
                  ],
                  assertCurrent() {
                    params.stateContext.admission.assertCurrent();
                    params.assertCurrent?.();
                  },
                },
                onCommitRequest: params.onCommitRequest,
                withWriteAdmission: params.withWriteAdmission,
                validationOwner: params.validationOwner,
                onExit: (code) => {
                  exitCode = code;
                },
                dispatch: () =>
                  transport.channel.postMessage(
                    { type: "mutate", coordination },
                    coordination.databaseAdmission ? [coordination.databaseAdmission] : [],
                  ),
              }),
            () => {
              params.stateContext.admission.assertCurrent();
              params.assertCurrent?.();
            },
            [
              params.workerData.plan.databaseOptions.path,
              params.stateContext.admission.databasePath,
            ],
          ).then((result) => [result]);
          const observe = (outcome: "resolved" | "rejected") => {
            const elapsedMs = Math.round(performance.now() - startedAt);
            if (elapsedMs >= 1_000) {
              createSubsystemLogger("session-sqlite").warn(
                "slow SQLite reclamation Worker operation",
                {
                  pid: process.pid,
                  threadId,
                  isMainThread,
                  workerThreadId,
                  reclamationKind: params.diagnostics?.kind ?? params.workerData.plan.kind,
                  elapsedMs,
                  outcome,
                  exitCode,
                },
              );
            }
          };
          void operation
            .then(
              () => observe("resolved"),
              () => observe("rejected"),
            )
            .catch(() => {});
          return operation;
        },
      );
    }, params.signal),
  );
}

export function runSqliteTranscriptArchiveWorkerOperation<Result>(
  params: TranscriptArchiveWorkerOperation<Result>,
): Promise<Result[]> {
  if (params.expectedMessageType === "reclaimed") {
    return runSqliteColdMutation(params);
  }
  return runExclusiveSqliteTranscriptArchiveWorker(() => {
    params.assertCurrent?.();
    return spawnSqliteTranscriptArchiveWorkerOperation<Result>(params);
  }, params.signal);
}

export async function readLegacyWorkerPromptRepairSnapshots(params: {
  source: SqliteReadOnlyDatabaseSource;
  sourceStorePath: string;
  sessionIds: readonly string[];
  signal?: AbortSignal;
}): Promise<Map<string, LegacyWorkerPromptRepairSnapshot>> {
  const { source, sourceStorePath, sessionIds, signal } = params;
  signal?.throwIfAborted();
  const snapshots = new Map<string, LegacyWorkerPromptRepairSnapshot>();
  const nativeLocations = [source.admission.canonicalPath];
  const createWorker = (data: object) => createSqliteTranscriptArchiveWorker(data, nativeLocations);
  const enqueue = <T>(run: () => Promise<T>) =>
    runExclusiveSqliteTranscriptArchiveWorker(run, signal);
  await withSqliteTranscriptArchiveInspection(source, sourceStorePath, async () => {
    for (const sessionId of sessionIds) {
      signal?.throwIfAborted();
      source.assertCurrent();
      const response = await runScopedSqliteArchiveOperation(
        { operation: "legacy-worker-prompt-snapshot", sessionId },
        createWorker,
        enqueue,
      );
      signal?.throwIfAborted();
      source.assertCurrent();
      if (
        !response ||
        response.type !== "legacy-prompt-snapshot" ||
        response.sessionId !== sessionId ||
        snapshots.has(sessionId)
      ) {
        throw new Error("Transcript inspection returned an unexpected snapshot");
      }
      snapshots.set(sessionId, response.result);
    }
    signal?.throwIfAborted();
    source.assertCurrent();
  });
  signal?.throwIfAborted();
  source.assertCurrent();
  return snapshots;
}

export function prepareSqliteColdArchiveBatch(
  input: Extract<SqliteArchiveOperation, { operation: "cold-prepare" }>["input"],
  assertCurrent: () => void,
  signal: AbortSignal,
  commitGate: SharedArrayBuffer,
) {
  if (!getDatabaseEngineInput("agent")) {
    return runExclusiveSqliteTranscriptArchiveWorker(async () => {
      assertCurrent();
      return prepareColdArchiveInProcess(input, signal);
    }, signal);
  }
  return withSqliteTranscriptArchiveSession(input.databaseOptions, async () => {
    const result = await runScopedSqliteArchiveOperation(
      { operation: "cold-prepare", input, commitGate },
      createSqliteTranscriptArchiveWorker,
      (run) =>
        runExclusiveSqliteTranscriptArchiveWorker(() => {
          assertCurrent();
          return run();
        }, signal),
    );
    return result!.results;
  });
}

function runSqliteTranscriptArchiveWorker(
  plans: readonly TranscriptArchiveWorkerPlan[],
): Promise<TranscriptArchiveWorkerResult[]> {
  const scoped = runScopedSqliteArchiveOperation(
    { operation: "materialize", plans },
    createSqliteTranscriptArchiveWorker,
    runExclusiveSqliteTranscriptArchiveWorker,
  );
  if (scoped) {
    return scoped.then((result) => result.results);
  }
  return runSqliteTranscriptArchiveWorkerOperation<TranscriptArchiveWorkerResult>({
    expectedMessageType: "done",
    workerData: {
      operation: "materialize",
      type: "sqlite-transcript-archive-v2",
      plans,
    } satisfies SqliteArchiveOneShotWorkerData,
  });
}

export function runSqliteTranscriptArchivePublishWorker(
  plans: readonly TranscriptArchivePublishPlan[],
  signal?: AbortSignal,
): Promise<TranscriptArchivePublishResult[]> {
  const scoped = runScopedSqliteArchiveOperation(
    { operation: "publish", plans },
    createSqliteTranscriptArchiveWorker,
    (run) => runExclusiveSqliteTranscriptArchiveWorker(run, signal),
  );
  if (scoped) {
    return scoped.then((result) => result.results);
  }
  return runSqliteTranscriptArchiveWorkerOperation<TranscriptArchivePublishResult>({
    signal,
    expectedMessageType: "published",
    workerData: {
      operation: "publish",
      type: "sqlite-transcript-archive-v2",
      plans,
    } satisfies SqliteArchiveOneShotWorkerData,
  });
}

export async function readPendingSqliteTranscriptArchivesInWorker(
  plan: {
    agentId: string;
    databasePath: string;
    env: NodeJS.ProcessEnv;
  },
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  return withSessionHistoryWorkerDatabase(
    { agentId: plan.agentId, path: plan.databasePath, env: plan.env },
    (reader) => reader.readPendingArchives({ env: plan.env }, signal),
  );
}

export async function runSqliteTranscriptArchiveReadWorker(
  plans: readonly TranscriptArchiveReadPlan[],
): Promise<TranscriptArchiveReadResult[]> {
  const scoped = runScopedSqliteArchiveOperation(
    { operation: "read-final", plans },
    createSqliteTranscriptArchiveWorker,
    runExclusiveSqliteTranscriptArchiveWorker,
  );
  if (!scoped) {
    throw new Error("SQLite archive reads require their captured database scope");
  }
  const result = await scoped;
  return result.results;
}

export async function runSqliteTranscriptArchivePageWorker(
  plans: readonly TranscriptArchivePagePlan[],
): Promise<Array<TranscriptArchivePageResult | undefined>> {
  const scoped = runScopedSqliteArchiveOperation(
    { operation: "read-page", plans },
    createSqliteTranscriptArchiveWorker,
    runExclusiveSqliteTranscriptArchiveWorker,
  );
  if (!scoped) {
    throw new Error("SQLite archive reads require their captured database scope");
  }
  const result = await scoped;
  return result.results;
}

export async function materializeSessionStateDeletePlans(
  plans: readonly SessionStateDeletePlan[],
): Promise<MaterializedSessionStateDeletePlan[]> {
  const deduped = dedupeSqliteSessionStateDeletePlans(plans);
  const workerPlans = deduped.filter(
    (plan) => plan.archiveTranscript && plan.snapshot.lastSeq !== null,
  );
  const workerResults =
    workerPlans.length > 0 ? await runSqliteTranscriptArchiveWorker(workerPlans) : [];
  const resultBySessionId = new Map(workerResults.map((result) => [result.sessionId, result]));

  return deduped.map((plan) => {
    if (!plan.archiveTranscript || plan.snapshot.lastSeq === null) {
      return Object.assign({}, plan, { archive: null, archivedTranscript: null });
    }
    const result = resultBySessionId.get(plan.sessionId);
    if (!result) {
      throw new Error(`SQLite transcript archive worker omitted ${plan.sessionId}`);
    }
    return materializedSessionStateDeletePlan(plan, result);
  });
}

export async function materializeSessionHistoryEvictionPlan(
  input: SessionHistoryEvictionArchivePlan,
): Promise<MaterializedSessionStateDeletePlan | null> {
  const [result] = await runSqliteTranscriptArchiveWorker([input]);
  if (!result || result.sessionId !== input.sessionId || result.preparedPlan === undefined) {
    throw new Error(
      `SQLite transcript archive worker omitted history planning for ${input.sessionId}`,
    );
  }
  return result.preparedPlan
    ? materializedSessionStateDeletePlan(result.preparedPlan, result)
    : null;
}

function materializedSessionStateDeletePlan(
  plan: SessionStateDeletePlan,
  result: TranscriptArchiveWorkerResult,
): MaterializedSessionStateDeletePlan {
  const generation = plan.snapshot.generation;
  if (result.archive && !generation) {
    throw new Error(`Cannot archive SQLite transcript without a generation for ${plan.sessionId}`);
  }
  const archivedTranscript =
    result.archive && generation
      ? {
          generation,
          sessionId: plan.sessionId,
          archivedPath: path.join(plan.archiveDirectory, result.archive.archiveName),
          sourcePath: path.join(plan.archiveDirectory, `${plan.sessionId}.jsonl`),
        }
      : null;
  return Object.assign({}, plan, { archive: result.archive, archivedTranscript });
}

function dedupeSqliteSessionStateDeletePlans(
  plans: readonly SessionStateDeletePlan[],
): SessionStateDeletePlan[] {
  const deduped = new Map<string, SessionStateDeletePlan>();
  for (const plan of plans) {
    const existing = deduped.get(plan.sessionId);
    if (!existing) {
      deduped.set(plan.sessionId, plan);
      continue;
    }
    if (
      existing.agentId !== plan.agentId ||
      existing.archiveDirectory !== plan.archiveDirectory ||
      existing.databasePath !== plan.databasePath ||
      existing.reason !== plan.reason ||
      !sqliteSessionStateDeleteSnapshotsEqual(existing.snapshot, plan.snapshot)
    ) {
      throw new Error(`Conflicting SQLite transcript archive plans for ${plan.sessionId}`);
    }
    if (!existing.archiveTranscript && plan.archiveTranscript) {
      deduped.set(plan.sessionId, { ...existing, archiveTranscript: true });
    }
  }
  return [...deduped.values()];
}
