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
import { resolveStateDir } from "../config/state-dir.js";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import {
  prepareSqliteDatabaseScopedWriteRevisionForPath,
  sqliteSessionIdWriteScope,
} from "../infra/sqlite-database-admission.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../infra/sqlite-worker-operation-settlement.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { AgentDatabaseRequestExecutionSource } from "../state/openclaw-agent-execution-admission-contract.js";
import { toAgentExecutionConstraints } from "../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../state/openclaw-agent-execution.js";
import {
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
} from "../state/openclaw-agent-write-admission.js";
import { appendTrajectoryLog } from "./runtime-log-store.js";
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
  let inFlight:
    | { events: typeof pendingEvents; bytes: number; discardPrevious: boolean }
    | undefined;
  let unsettledAppend: SqliteWorkerError | undefined;
  const trimPending = () => {
    if (
      !discardPrevious &&
      queuedBytes > params.maxRuntimeFileBytes &&
      pendingEvents.size > 1 &&
      readRetentionPolicy().trajectoryArchiveGuard
    ) {
      createSubsystemLogger("trajectory").warn(
        `Trajectory archive capture queue exceeded its byte limit; uncommitted events will be discarded (queuedBytes=${queuedBytes}, maxBytes=${params.maxRuntimeFileBytes}).`,
      );
    }
    while (queuedBytes > params.maxRuntimeFileBytes && pendingEvents.size > 1) {
      const [oldest, oldestBytes] = pendingEvents.entries().next().value!;
      pendingEvents.delete(oldest);
      queuedBytes -= oldestBytes;
      discardPrevious = true;
    }
  };
  const serialize = (task: () => Promise<void>) =>
    postgres
      ? runOpenClawAgentWriteAdmission(databaseOptions, task, true)
      : trajectoryLogQueue.enqueue(
          trajectoryLogPath(resolveOpenClawAgentSqlitePath(databaseOptions), marker.sessionId),
          task,
        );
  const flushPending = async () => {
    if (unsettledAppend) {
      throw unsettledAppend;
    }
    if (pendingEvents.size === 0 && !inFlight) {
      return;
    }
    await serialize(async () => {
      if (unsettledAppend) {
        throw unsettledAppend;
      }
      if (pendingEvents.size === 0) {
        return;
      }
      const batch = { events: pendingEvents, bytes: queuedBytes, discardPrevious };
      inFlight = batch;
      pendingEvents = new Map();
      queuedBytes = 0;
      discardPrevious = false;
      const events = [...batch.events.keys()];
      try {
        const input = {
          events,
          discardPrevious: batch.discardPrevious,
          maxRuntimeBytes: params.maxRuntimeFileBytes,
          sessionId: marker.sessionId,
        };
        if (!postgres) {
          const execution = await captureOpenClawAgentDatabaseExecutionAsync(databaseOptions);
          const session = prepareSqliteDatabaseScopedWriteRevisionForPath(execution.path, [
            sqliteSessionIdWriteScope(input.sessionId),
          ]);
          try {
            const assertCurrent = () => {
              execution.assertCurrent();
              if (session?.retired()) {
                throw new Error("Trajectory session deleted before publication");
              }
              params.assertCommitAllowed?.();
            };
            assertCurrent();

            const identity =
              execution.fileIdentity ??
              toAgentExecutionConstraints(execution.capturedIdentity).expectedIdentity;
            const windowFacts = identity
              ? takeTrajectoryRuntimeWindowFacts(identity, input.sessionId)
              : undefined;
            const committed = await appendTrajectoryLog(
              databaseOptions,
              { ...input, windowFacts },
              readRetentionPolicy,
              assertCurrent,
            );
            inFlight = undefined;
            if (identity) {
              publishTrajectoryRuntimeWindowFacts(identity, input.sessionId, committed);
              void scheduleSqliteTrajectoryRuntimeRetention({
                identity,
                options: databaseOptions,
                sessionId: input.sessionId,
                readRetentionPolicy,
                assertCurrent: params.assertCommitAllowed,
                logs: true,
              });
            }
          } finally {
            session?.release();
            await execution.release();
          }
          return;
        }
        await appendSqliteTrajectoryRuntimeEventsInWorker(
          databaseOptions,
          input,
          readRetentionPolicy,
          params.assertCommitAllowed,
          (outcome) => {
            if (outcome === "committed") {
              inFlight = undefined;
            } else {
              unsettledAppend = new SqliteWorkerError(
                "Trajectory append outcome is unknown; pending events cannot be replayed",
                "outcome-unknown",
              );
            }
          },
        );
      } finally {
        if (inFlight === batch && !unsettledAppend) {
          inFlight = undefined;
          if (!discardPrevious) {
            for (const [event, bytes] of pendingEvents) {
              batch.events.set(event, bytes);
            }
            pendingEvents = batch.events;
            queuedBytes += batch.bytes;
            discardPrevious = batch.discardPrevious;
            trimPending();
          }
        }
      }
    });
  };
  let backgroundFlush: Promise<void> | undefined;
  let backgroundFailed = false;
  const scheduleFlush = () => {
    if (
      backgroundFlush ||
      backgroundFailed ||
      unsettledAppend ||
      (pendingEvents.size < 32 && !discardPrevious)
    ) {
      return;
    }
    backgroundFlush = flushPending()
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
      pendingEvents.size > 0 || inFlight
        ? `pendingRows=${pendingEvents.size + (inFlight?.events.size ?? 0)} queuedBytes=${queuedBytes + (inFlight?.bytes ?? 0)} activeOperation=${postgres ? "sqlite-append" : "log-append"}`
        : undefined,
    flush: async () => {
      await backgroundFlush;
      backgroundFailed = false;
      await flushPending();
    },
    write: (event: TrajectoryEvent, line: string) => {
      const bytes = Buffer.byteLength(line, "utf8") + 1;
      pendingEvents.set({ runId: event.runId, ts: event.ts, type: event.type, line }, bytes);
      queuedBytes += bytes;
      trimPending();
      scheduleFlush();
    },
  };
}

async function appendSqliteTrajectoryRuntimeEventsInWorker(
  options: OpenClawAgentDatabaseOptions,
  input: SqliteTrajectoryRuntimeAppend,
  readRetentionPolicy: () => TrajectoryRuntimeRetentionPolicy,
  assertCommitAllowed: (() => void) | undefined,
  settle: (outcome: "committed" | "unknown") => void,
): Promise<void> {
  const execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
  let archiveGuard: boolean | undefined;
  const assertCurrent = () => {
    execution.assertCurrent();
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
          if (
            archiveGuard !== undefined &&
            Boolean(readRetentionPolicy().trajectoryArchiveGuard) !== archiveGuard
          ) {
            throw new Error(
              "Trajectory archive policy changed during append; retry with current policy",
            );
          }
          if (!grant()) {
            throw new Error("Trajectory append authority expired");
          }
        }, binding.attachment);
        return { nativeLocations: binding.nativeLocations, admission };
      };
    },
  };
  try {
    await runOpenClawAgentWorkerWrite(options, async () => {
      const written = await execution.runExisting(source, async (worker) => {
        const fileIdentity = execution.fileIdentity;
        const windowFacts = fileIdentity
          ? takeTrajectoryRuntimeWindowFacts(fileIdentity, input.sessionId)
          : undefined;
        let completed = false;
        let committedWindow: TrajectoryRuntimeWindowFacts;
        try {
          archiveGuard = readRetentionPolicy().trajectoryArchiveGuard === true;
          committedWindow = await worker.execute({
            type: "trajectory.events.append",
            input: { ...input, windowFacts, trajectoryArchiveGuard: archiveGuard },
          });
          completed = true;
        } finally {
          if (transaction) {
            const outcome = await transaction.retained.settled;
            const receipt = transaction.admission.committed?.facts;
            if (completed || (isRecord(receipt) && receipt.kind === "trajectory-runtime-append")) {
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
    const identity = execution.fileIdentity;
    if (identity) {
      void scheduleSqliteTrajectoryRuntimeRetention({
        identity,
        options,
        sessionId: input.sessionId,
        readRetentionPolicy,
        assertCurrent: assertCommitAllowed,
      });
    }
  } finally {
    await execution.release();
  }
}
