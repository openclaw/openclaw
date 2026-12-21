import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import {
  loadSessionEntry,
  type SessionTranscriptRuntimeTarget,
} from "../config/sessions/session-accessor.js";
import {
  resolveSqliteReadScope,
  resolveSqliteSessionKey,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import {
  captureSessionActorStorageOwner,
  type SessionActorStorageBinding,
} from "../config/sessions/session-actor-storage-binding.js";
import { isNativeSessionEntryRead } from "../config/sessions/session-entry-read-request.js";
import { withSessionEntriesFromStoresInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import { resolveStateDir } from "../config/state-dir.js";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { canShareSqliteDatabaseAdmissions } from "../infra/sqlite-database-admission.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import {
  resolveDatabasePathKey,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../infra/sqlite-worker-operation-settlement.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { runOutsideStoreWriterContext } from "../shared/store-writer-queue.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { AgentDatabaseRequestExecutionSource } from "../state/openclaw-agent-execution-admission-contract.js";
import { toAgentExecutionConstraints } from "../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../state/openclaw-agent-execution.js";
import {
  hasOpenClawAgentExclusiveWriteAdmission,
  runOpenClawAgentWriteAcquisition,
  runOpenClawAgentWorkerWrite,
} from "../state/openclaw-agent-write-admission.js";
import { appendTrajectoryLog, retainTrajectorySession } from "./runtime-log-store.js";
import { trajectoryLogPath, trajectoryLogQueue } from "./runtime-log.js";
import type { TrajectoryRuntimeRetentionPolicy } from "./runtime-retention.contract.js";
import { scheduleSqliteTrajectoryRuntimeRetention } from "./runtime-retention.js";
import { createMemoryTrajectoryRuntimeSink } from "./runtime-store-memory.js";
import type {
  SerializedTrajectoryEvent,
  SqliteTrajectoryRuntimeAppend,
  TrajectoryRuntimeWindowFacts,
} from "./runtime-store.contract.js";
import {
  publishTrajectoryRuntimeWindowFacts,
  takeTrajectoryRuntimeWindowFacts,
  trajectoryWindowOwner,
} from "./runtime-window-facts.js";
import type { TrajectoryEvent } from "./types.js";

type TrajectoryRuntimeSinkParams = {
  env: NodeJS.ProcessEnv;
  maxRuntimeFileBytes: number;
  readRetentionPolicy?: () => TrajectoryRuntimeRetentionPolicy;
  sessionFile?: string;
  sessionId: string;
  sessionKey?: string;
  sessionTarget?: SessionTranscriptRuntimeTarget;
  assertCommitAllowed?: () => void;
  sessionActor?: SessionActorStorageBinding;
};

let warnedSharedArchiveStore = false;

function captureTrajectoryTarget(params: TrajectoryRuntimeSinkParams) {
  return params.sessionTarget
    ? {
        agentId: normalizeOptionalString(params.sessionTarget.agentId),
        sessionId: normalizeOptionalString(params.sessionTarget.sessionId),
        sessionKey: normalizeOptionalString(params.sessionTarget.sessionKey),
        storePath: normalizeOptionalString(params.sessionTarget.storePath),
      }
    : undefined;
}

export async function createSqliteTrajectoryRuntimeSink(input: TrajectoryRuntimeSinkParams) {
  const params = {
    ...input,
    env: { ...input.env, OPENCLAW_STATE_DIR: resolveStateDir(input.env) },
    sessionTarget: input.sessionTarget && { ...input.sessionTarget },
  };
  const target = captureTrajectoryTarget(params);
  const marker = parseSqliteSessionFileMarker(params.sessionFile);
  if (target?.storePath && params.sessionTarget) {
    target.storePath = path.resolve(target.storePath);
    params.sessionTarget = { ...params.sessionTarget, storePath: target.storePath };
  }
  params.sessionFile = marker ? formatSqliteSessionFileMarker(marker) : params.sessionFile;
  const scope =
    target?.agentId && target.sessionId && target.sessionKey && target.storePath
      ? { agentId: target.agentId, sessionKey: target.sessionKey, storePath: target.storePath }
      : target?.sessionKey && marker
        ? { ...marker, sessionKey: target.sessionKey }
        : undefined;
  params.assertCommitAllowed?.();
  const selected = scope ?? marker;
  const memory = captureSessionActorStorageOwner(
    {
      ...selected,
      env: params.env,
      sessionId: params.sessionId,
      sessionKey: scope?.sessionKey ?? params.sessionKey,
      sessionActor: params.sessionActor,
    },
    { assertCurrent: () => params.assertCommitAllowed?.(), authorize() {} },
  );
  if (memory) {
    return createMemoryTrajectoryRuntimeSink(memory, {
      ...params,
      sessionKey: scope?.sessionKey ?? params.sessionKey,
    });
  }
  if (!scope || isNativeSessionEntryRead({ ...scope, env: params.env }, scope.agentId)) {
    return buildSqliteTrajectoryRuntimeSink(params, loadSessionEntry);
  }
  return withSessionEntriesFromStoresInWorker(
    [
      {
        ...scope,
        env: params.env,
        sessionKeys: [resolveSqliteSessionKey(scope.sessionKey, scope.agentId)],
        projection: "exact",
        snapshotFields: [],
      },
    ],
    ([read]) => {
      params.assertCommitAllowed?.();
      read!.assertCurrent();
      return buildSqliteTrajectoryRuntimeSink(params, () => read!.result.entries[0]?.entry, {
        agentId: read!.database.agentId,
        path: read!.database.path,
        env: read!.database.env,
      });
    },
    { ordered: true },
  );
}

function buildSqliteTrajectoryRuntimeSink(
  params: TrajectoryRuntimeSinkParams,
  readEntry: typeof loadSessionEntry,
  preparedDatabase?: OpenClawAgentDatabaseOptions,
) {
  const target = captureTrajectoryTarget(params);
  const legacyMarker = parseSqliteSessionFileMarker(params.sessionFile);
  const completeTarget = Boolean(
    target?.agentId && target.sessionId && target.sessionKey && target.storePath,
  );
  const targetKeyAgentId = parseAgentSessionKey(target?.sessionKey)?.agentId;
  const requestedSessionKey = normalizeOptionalString(params.sessionKey);
  const completeTargetKeyEntry =
    completeTarget && target?.agentId && target.sessionKey && target.storePath
      ? readEntry({
          agentId: target.agentId,
          sessionKey: target.sessionKey,
          storePath: target.storePath,
        })
      : undefined;
  if (
    completeTarget &&
    ((requestedSessionKey && target?.sessionKey !== requestedSessionKey) ||
      (targetKeyAgentId && target?.agentId !== targetKeyAgentId) ||
      (completeTargetKeyEntry && completeTargetKeyEntry.sessionId !== target?.sessionId))
  ) {
    return null;
  }
  const targetKeyEntry =
    target?.sessionKey && legacyMarker && !completeTarget
      ? readEntry({
          agentId: legacyMarker.agentId,
          sessionKey: target.sessionKey,
          storePath: legacyMarker.storePath,
        })
      : undefined;
  if (
    target &&
    !completeTarget &&
    legacyMarker &&
    ((target.agentId && target.agentId !== legacyMarker.agentId) ||
      (target.sessionId && target.sessionId !== legacyMarker.sessionId) ||
      (targetKeyAgentId && targetKeyAgentId !== legacyMarker.agentId) ||
      (target.sessionKey && targetKeyEntry?.sessionId !== legacyMarker.sessionId) ||
      (target.storePath && path.resolve(target.storePath) !== path.resolve(legacyMarker.storePath)))
  ) {
    return null;
  }
  const marker =
    target?.agentId && target.sessionId && target.sessionKey && target.storePath
      ? {
          agentId: target.agentId,
          sessionId: target.sessionId,
          sessionKey: target.sessionKey,
          storePath: target.storePath,
        }
      : legacyMarker;
  if (!marker || marker.sessionId !== params.sessionId) {
    return null;
  }
  const env = { ...params.env };
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const databaseOptions =
    preparedDatabase ?? toDatabaseOptions(resolveSqliteReadScope({ ...marker, env }));
  const postgres = getDatabaseEngineSelection()?.effectiveEngines.agent === "postgres";
  if (!postgres && !preparedDatabase) {
    databaseOptions.path = resolveDatabasePathKey(resolveOpenClawAgentSqlitePath(databaseOptions));
  }
  const sharedStore = resolveUnsuffixedSqliteTargetFromSessionStorePath(marker.storePath).shared;
  const readRetentionPolicy = (): TrajectoryRuntimeRetentionPolicy => {
    const policy = params.readRetentionPolicy?.() ?? {};
    if ((!sharedStore && !postgres) || !policy.trajectoryArchiveGuard) {
      return policy;
    }
    if (sharedStore && !postgres && !warnedSharedArchiveStore) {
      warnedSharedArchiveStore = true;
      createSubsystemLogger("trajectory").warn(
        "Trajectory archive guard requires per-agent SQLite stores. The shared store keeps ordinary trajectory retention.",
      );
    }
    return { maxGlobalRuntimeBytes: policy.maxGlobalRuntimeBytes, trajectoryArchiveGuard: false };
  };
  let pendingEvents = new Map<SerializedTrajectoryEvent, number>();
  let queuedBytes = 0;
  let discardPrevious = false;
  const reserved: {
    cutoff: number;
    events: typeof pendingEvents;
    bytes: number;
    discardPrevious: boolean;
  }[] = [];
  let sequence = 0;
  let reservedBytes = 0;
  const backlogBytes = 2 * params.maxRuntimeFileBytes;
  let flushAfterCapacity = false;
  const canReserve = () =>
    reservedBytes + queuedBytes <= backlogBytes ||
    (pendingEvents.size === 1 && (reservedBytes <= backlogBytes || reserved.length === 1));
  let activeFlushes = 0;
  let unsettledAppend: SqliteWorkerError | undefined;
  const trimPending = () => {
    const limit = Math.min(params.maxRuntimeFileBytes, Math.max(0, backlogBytes - reservedBytes));
    if (
      !discardPrevious &&
      queuedBytes > limit &&
      pendingEvents.size > 1 &&
      readRetentionPolicy().trajectoryArchiveGuard
    ) {
      createSubsystemLogger("trajectory").warn(
        `Trajectory archive capture queue exceeded its byte limit; uncommitted events will be discarded (queuedBytes=${queuedBytes}, maxBytes=${limit}).`,
      );
    }
    while (queuedBytes > limit && pendingEvents.size > 1) {
      const [oldest, bytes] = pendingEvents.entries().next().value!;
      pendingEvents.delete(oldest);
      queuedBytes -= bytes;
      discardPrevious = true;
    }
  };
  const runWrite = (run: TrajectoryWrite) =>
    postgres
      ? runPostgresTrajectoryWrite(
          databaseOptions,
          marker,
          params.assertCommitAllowed,
          run,
          reserved,
        )
      : trajectoryLogQueue.enqueue(
          trajectoryLogPath(resolveOpenClawAgentSqlitePath(databaseOptions), marker.sessionId),
          () =>
            run(async (input, settle) => {
              const execution = await captureOpenClawAgentDatabaseExecutionAsync(databaseOptions);
              try {
                using session = retainTrajectorySession(execution.path, input.sessionId, () => {
                  execution.assertCurrent();
                  params.assertCommitAllowed?.();
                });
                session.assertCurrent();
                const native = execution.fileIdentity;
                const identity = trajectoryWindowOwner(
                  native,
                  native
                    ? undefined
                    : toAgentExecutionConstraints(execution.capturedIdentity).expectedIdentity,
                );
                const windowFacts = identity
                  ? takeTrajectoryRuntimeWindowFacts(identity, input.sessionId)
                  : undefined;
                const committed = await appendTrajectoryLog(
                  databaseOptions,
                  { ...input, windowFacts },
                  readRetentionPolicy,
                  session.assertCurrent,
                );
                settle("committed");
                if (identity) {
                  publishTrajectoryRuntimeWindowFacts(identity, input.sessionId, committed);
                  void scheduleSqliteTrajectoryRuntimeRetention({
                    identity,
                    options: databaseOptions,
                    sessionId: input.sessionId,
                    readRetentionPolicy,
                    assertCurrent: params.assertCommitAllowed,
                  });
                }
              } finally {
                await execution.release();
              }
            }),
        );
  const flushPending = async () => {
    if (unsettledAppend) {
      throw unsettledAppend;
    }
    if (pendingEvents.size) {
      flushAfterCapacity = false;
      reserved.push({
        cutoff: ++sequence,
        events: pendingEvents,
        bytes: queuedBytes,
        discardPrevious,
      });
      reservedBytes += queuedBytes;
      pendingEvents = new Map();
      queuedBytes = 0;
      discardPrevious = false;
    }
    if (!reserved.length) {
      return;
    }
    const cutoff = sequence;
    activeFlushes++;
    try {
      await runWrite(async (append) => {
        if (unsettledAppend) {
          throw unsettledAppend;
        }
        const batches = reserved.filter((batch) => batch.cutoff <= cutoff);
        for (const batch of batches) {
          await append(
            {
              events: [...batch.events.keys()],
              discardPrevious: batch.discardPrevious,
              maxRuntimeBytes: params.maxRuntimeFileBytes,
              sessionId: marker.sessionId,
            },
            (outcome) => {
              if (outcome === "committed") {
                const index = reserved.indexOf(batch);
                if (index >= 0) {
                  reserved.splice(index, 1);
                  reservedBytes -= batch.bytes;
                }
              } else {
                unsettledAppend = new SqliteWorkerError(
                  "Trajectory append outcome is unknown; pending events cannot be replayed",
                  "outcome-unknown",
                );
              }
            },
          );
        }
      });
    } finally {
      if (--activeFlushes === 0 && reserved.length && !unsettledAppend) {
        if (!discardPrevious) {
          const restored = new Map<SerializedTrajectoryEvent, number>();
          const discardAt = reserved.findLastIndex((batch) => batch.discardPrevious);
          for (const batch of reserved.slice(Math.max(0, discardAt))) {
            for (const [event, bytes] of batch.events) {
              restored.set(event, bytes);
            }
            queuedBytes += batch.bytes;
          }
          for (const [event, bytes] of pendingEvents) {
            restored.set(event, bytes);
          }
          pendingEvents = restored;
          discardPrevious = discardAt >= 0;
        }
        reserved.length = 0;
        reservedBytes = 0;
        trimPending();
      }
    }
  };
  let fileFlush: Promise<void> | undefined;
  let backgroundFlush: Promise<void> | undefined;
  const flush = () => {
    if (!unsettledAppend && pendingEvents.size && !canReserve()) {
      flushAfterCapacity = true;
      return Promise.reject(
        new Error("Trajectory flush backlog is full; retry after the pending append settles"),
      );
    }
    if (!postgres && fileFlush && fileFlush !== backgroundFlush && !pendingEvents.size) {
      return fileFlush;
    }
    const task = flushPending();
    if (!postgres) {
      fileFlush = task;
      const clear = () => {
        if (fileFlush === task) {
          fileFlush = undefined;
        }
      };
      void task.then(clear, clear);
    }
    return task;
  };
  let backgroundFailed = false;
  const scheduleFlush = () => {
    if (
      backgroundFlush ||
      backgroundFailed ||
      unsettledAppend ||
      !pendingEvents.size ||
      !canReserve() ||
      (pendingEvents.size < 32 && !discardPrevious && !flushAfterCapacity)
    ) {
      return;
    }
    backgroundFlush = runOutsideStoreWriterContext(flush);
    void backgroundFlush
      .catch(() => {
        backgroundFailed = true;
      })
      .finally(() => {
        backgroundFlush = undefined;
        scheduleFlush();
      });
  };
  return {
    describeFlushState: () =>
      pendingEvents.size > 0 || reserved.length
        ? `pendingRows=${reserved.reduce((rows, batch) => rows + batch.events.size, pendingEvents.size)} queuedBytes=${queuedBytes + reservedBytes} activeOperation=${postgres ? "sqlite-append" : "log-append"}`
        : undefined,
    flush: async () => {
      await flush();
      backgroundFailed = false;
      scheduleFlush();
    },
    write: (event: TrajectoryEvent, line: string, lineBytes = Buffer.byteLength(line, "utf8")) => {
      const bytes = lineBytes + 1;
      pendingEvents.set({ runId: event.runId, ts: event.ts, type: event.type, line }, bytes);
      queuedBytes += bytes;
      trimPending();
      scheduleFlush();
    },
  };
}

type TrajectoryWrite = (
  append: (
    input: SqliteTrajectoryRuntimeAppend & { maxRuntimeBytes: number },
    settle: (outcome: "committed" | "unknown") => void,
  ) => Promise<void>,
) => Promise<void>;

async function runPostgresTrajectoryWrite(
  options: OpenClawAgentDatabaseOptions,
  target: { sessionId: string; sessionKey?: string },
  assertCommitAllowed: (() => void) | undefined,
  run: TrajectoryWrite,
  batchOwner: object,
): Promise<void> {
  let execution: Awaited<ReturnType<typeof captureOpenClawAgentDatabaseExecutionAsync>> | undefined;
  const assertCurrent = () => {
    if (!execution) {
      throw new Error("Trajectory append has no captured execution");
    }
    execution.assertCurrent();
    source.sessionWrite?.lane?.assertCurrent();
    assertCommitAllowed?.();
  };
  let transaction:
    | { admission: SqliteWorkerOperationAdmission; retained: RetainedWorkerTransactionAdmission }
    | undefined;
  const source: AgentDatabaseRequestExecutionSource = {
    assertCurrent,
    createAdmission(binding) {
      return (retained) => {
        const admission = createSqliteWorkerOperationAdmission((request, grant) => {
          binding.authorize(request);
          if (request.stage === "transaction" || request.stage === "commit") {
            transaction = { admission, retained };
          }
          assertCurrent();
          if (!grant()) {
            throw new Error("Trajectory append authority expired");
          }
        }, binding.attachment);
        return { nativeLocations: binding.nativeLocations, admission };
      };
    },
  };
  const key = target.sessionKey;
  const prepare =
    key &&
    canShareSqliteDatabaseAdmissions() &&
    getDatabaseEngineSelection()?.effectiveEngines.agent === "postgres" &&
    parseAgentSessionKey(key)?.agentId === options.agentId &&
    resolveSqliteSessionKey(key, options.agentId) === key
      ? async () => {
          assertCommitAllowed?.();
          execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
          assertCommitAllowed?.();
          const file = execution.fileIdentity;
          if (file && !hasOpenClawAgentExclusiveWriteAdmission(file.nativeLocation)) {
            const lane = execution.reserveSessionLane?.();
            if (lane) {
              source.sessionWrite = {
                kind: "trajectory-append",
                sessionKey: key,
                sessionId: target.sessionId,
                lane,
              };
            }
          }
          return execution.capturedIdentity;
        }
      : undefined;
  const reserve = (identity?: DatabasePathIdentity) =>
    runOpenClawAgentWorkerWrite(
      options,
      async () => {
        const owned = (execution ??= await captureOpenClawAgentDatabaseExecutionAsync(options));
        if (source.sessionWrite?.lane && !source.sessionWrite.lane.canUsePeer) {
          const generation = owned.captureGenerationClaim();
          generation.assertCurrent();
          await owned.prepare({
            ...createSessionWorkerExecutionSource(
              assertCurrent,
              "Trajectory writer preparation expired",
            ),
            sessionWrite: source.sessionWrite,
          });
          generation.assertCurrent();
        }
        return run(async (input, settle) => {
          if (input.sessionId !== target.sessionId) {
            throw new Error("Trajectory append changed its admitted session");
          }
          transaction = undefined;
          const written = await owned.runExisting(source, async (worker) => {
            const fileIdentity = owned.fileIdentity;
            const windowFacts = fileIdentity
              ? takeTrajectoryRuntimeWindowFacts(fileIdentity, input.sessionId)
              : undefined;
            let completed = false;
            let committedWindow: TrajectoryRuntimeWindowFacts;
            try {
              committedWindow = await worker.execute({
                type: "trajectory.events.append",
                input: {
                  ...input,
                  windowFacts,
                  postgresSessionAppend: source.sessionWrite?.lane ? true : undefined,
                },
              });
              completed = true;
            } finally {
              if (transaction) {
                const outcome = await transaction.retained.settled;
                const receipt = transaction.admission.committed?.facts;
                if (
                  completed ||
                  (isRecord(receipt) && receipt.kind === "trajectory-runtime-append")
                ) {
                  settle("committed");
                } else if (outcome.kind === "unknown") {
                  settle("unknown");
                }
              }
            }
            if (fileIdentity) {
              publishTrajectoryRuntimeWindowFacts(fileIdentity, input.sessionId, committedWindow);
            }
            return true;
          });
          if (!written) {
            throw new Error("Trajectory database disappeared before append");
          }
        });
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      source.sessionWrite,
      identity,
      batchOwner,
    );
  try {
    if (prepare) {
      await runOpenClawAgentWriteAcquisition(undefined, prepare, reserve);
    } else {
      await reserve();
    }
  } finally {
    source.sessionWrite?.lane?.release();
    await execution?.release();
  }
}
