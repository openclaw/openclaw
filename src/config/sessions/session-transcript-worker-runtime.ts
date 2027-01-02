import { WorkerTaskQueueAbortError } from "@openclaw/worker-runtime";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import {
  getSqliteDatabaseAdmissionIdentityForPath,
  hasSqliteDatabaseSchemaAdmissionForPath,
  hasSqliteDatabaseSchemaAdmissionForIdentity,
} from "../../infra/sqlite-database-admission.js";
import { getArtifactPreservingSqliteRead } from "../../infra/sqlite-snapshot-source.js";
import type { DatabaseFileIdentity } from "../../infra/sqlite-worker-identity.js";
import { estimateWorkerInputBytes } from "../../infra/worker-input-bytes.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import type { WorkerTaskOptions, WorkerTaskResponse } from "../../infra/worker-task-pool.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  assertAgentCreationClaimAliases,
  captureAgentCreationClaim,
  reserveAgentCreationClaimAdmission,
} from "../../state/agent-creation-claim.js";
import {
  captureAgentDatabaseAdmission,
  runWithAgentDatabaseReadAdmissionTurn,
} from "../../state/agent-database-admission.js";
import { getAgentDeletionDatabaseCleanup } from "../../state/agent-deletion-cleanup.js";
import { isArtifactPreservingStateRead } from "../../state/artifact-preserving-state-reads.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import { captureOpenClawAgentDatabaseReadValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import type { SessionBranchSummaryReadRequest } from "./session-accessor.sqlite-branches.js";
import { readSessionActorProjectionReceipt } from "./session-actor-replica.js";
import { observeSessionHistoryRead } from "./session-history-read-spans.js";
import { unwrapSessionTranscriptWorkerReply } from "./session-history-worker-errors.js";
import {
  createSessionHistoryWorkerReaders,
  type SessionHistoryWorkerRequestRunner,
} from "./session-transcript-worker-readers.js";
import {
  acquireHistoryDatabaseResource,
  armDatabaseWorkerIdleRetirement,
  clearDatabaseWorkerIdleRetirement,
  historyLane,
  sessionStoreLane,
  pruneHistoryDatabases,
  refreshDatabaseWorkerPressureSubscription,
  rotateDatabaseWorkers,
  runSessionReadWithCapacityWait,
  SESSION_READ_CAPACITY_WAIT_MS,
  settleSessionHistoryWorkerEviction,
  type HistoryDatabaseResource,
  type SessionHistoryDatabaseTarget,
  type SessionHistoryWorkerLane,
} from "./session-transcript-worker-resources.js";
import type {
  SessionHistoryReadTiming,
  SessionHistoryWorkerRequestOptions,
  SessionHistoryWorkerDatabase,
  SessionHistoryWorkerInput,
  SessionHistoryWorkerPreparedInput,
  SessionTranscriptWorkerRequest,
  SessionTranscriptWorkerValues,
} from "./session-transcript-worker.types.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

export type { SessionHistoryWorkerDatabase } from "./session-transcript-worker.types.js";

type ReadAdmission = <T>(
  dispatch: (signal: AbortSignal | undefined, remainingMs: number) => Promise<T>,
) => Promise<T>;

const log = createSubsystemLogger("sessions/history-worker");
const historyPrewarms = new WeakMap<
  HistoryDatabaseResource,
  Map<SessionHistoryWorkerLane, { promise: Promise<void>; pending: boolean }>
>();

function projectionTarget(input: SessionHistoryWorkerPreparedInput) {
  switch (input.kind) {
    case "history-page":
      return input.request.kind === "active-accounting" ? input.target.transcript : undefined;
    case "transcript-hydration":
    case "compaction-preparation":
    case "current-turn-entry":
    case "recent-active-events":
    case "latest-active-message":
      return input.resolvedScope;
    case "transcript-anchors":
      return input.resolved;
    case "session-activity-summary-source":
      return input.scope;
    default:
      return undefined;
  }
}

export function runSessionBranchSummaryWorkerRequest(
  request: SessionBranchSummaryReadRequest,
  signal?: AbortSignal,
) {
  const { database, ...read } = request;
  const queued = new AbortController();
  const stop = signal && new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const abort = () => {
    if (stop) {
      Atomics.store(stop, 0, 1);
    }
    queued.abort(
      new WorkerTaskQueueAbortError("branch list request ended", { cause: signal?.reason }),
    );
  };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  return withSessionHistoryWorkerDatabase(
    database,
    (owner) =>
      owner.readBranchSummaries(
        { request: { ...read, stop } },
        getDatabaseEngineInput("agent") ? signal : queued.signal,
      ),
    sessionStoreLane,
  ).finally(() => signal?.removeEventListener("abort", abort));
}

export async function prewarmSessionHistoryWorker(
  options: OpenClawAgentDatabaseOptions,
  lane: SessionHistoryWorkerLane = historyLane,
): Promise<void> {
  try {
    const resource = acquireHistoryDatabaseResource(options);
    let prewarms = historyPrewarms.get(resource);
    if (!prewarms) {
      prewarms = new Map();
      historyPrewarms.set(resource, prewarms);
    }
    const existing = prewarms.get(lane);
    if (existing && (existing.pending || resource.nativeLanes.has(lane))) {
      return await existing.promise;
    }
    const prewarm: { promise: Promise<void>; pending: boolean } = {
      promise: withSessionHistoryWorkerDatabase(
        options,
        (owner) =>
          owner.prewarm({
            env: captureSessionTranscriptStorageEnvironment(options.env ?? process.env),
          }),
        lane,
      ).then(
        () => {
          prewarm.pending = false;
        },
        (error: unknown) => {
          prewarms.delete(lane);
          log.debug(`Session history worker prewarm failed: ${String(error)}`);
        },
      ),
      pending: true,
    };
    prewarms.set(lane, prewarm);
    await prewarm.promise;
  } catch (error) {
    log.debug(`Session history worker prewarm failed: ${String(error)}`);
  }
}

export function retainSessionHistoryWorkerDatabase(
  options: SessionHistoryDatabaseTarget,
  lane: SessionHistoryWorkerLane = historyLane,
) {
  const owned = acquireHistoryDatabaseResource(options);
  const { database } = owned;
  const assertAgentAdmitted = captureAgentDatabaseAdmission(database.agentId, {
    env: options.env,
    access: "read",
  });
  let knownSource = false;
  const assertCurrent = () => {
    if (owned.revoked) {
      throw new WorkerTaskError("Session history database read was revoked", "unavailable");
    }
  };
  clearDatabaseWorkerIdleRetirement(lane);
  lane.pending++;
  owned.pending++;
  refreshDatabaseWorkerPressureSubscription();
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    owned.pending--;
    lane.pending--;
    armDatabaseWorkerIdleRetirement(lane);
    pruneHistoryDatabases();
  };
  try {
    const runRequest: SessionHistoryWorkerRequestRunner = async (
      prepare,
      inputBytes,
      receive,
      signal,
      onRequest,
      {
        timeoutMs = 60_000,
        pointRead,
        diagnosticOperation,
        onReadTiming,
      }: SessionHistoryWorkerRequestOptions = {},
    ) => {
      let retirement: Promise<void> | undefined;
      const preserveSourceArtifacts = isArtifactPreservingStateRead("agent", database.path);
      let inspectionIdentity: DatabaseFileIdentity | undefined;
      const hostEffects = new Set<Promise<WorkerTaskResponse>>();
      const readAdmissionOptions = {
        ...options,
        ...database,
        lane,
        // Once the schema is known, an identity would only queue other reads behind this one.
        readIdentities:
          options.readIdentity && !hasSqliteDatabaseSchemaAdmissionForIdentity(options.readIdentity)
            ? new Map([[database.path, options.readIdentity]])
            : undefined,
      };
      const readRequest = {
        knownSource,
        timeoutMs,
        signal,
        aborters: owned.aborters,
      };
      const { lane: requestedLane, ...readOptions } = readAdmissionOptions;
      assertAgentCreationClaimAliases(readOptions);
      const creationClaim = captureAgentCreationClaim(readOptions);
      if (creationClaim) {
        reserveAgentCreationClaimAdmission(database, readOptions, () => owned.retire());
      }
      const deadline = performance.now() + readRequest.timeoutMs;
      const remainingTime = () => {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new WorkerTaskError("worker task timed out", "timeout");
        }
        return remaining;
      };
      let additionalLane: SessionHistoryWorkerLane | undefined;
      const observation =
        diagnosticOperation && diagnosticOperation !== "history-page"
          ? observeSessionHistoryRead(diagnosticOperation)
          : undefined;
      let readTiming: SessionHistoryReadTiming | undefined;
      let readOutcome: "ok" | "error" = "error";
      const tracing = observation?.postgresTrace && {
        timed: true as const,
        postgresTrace: observation.postgresTrace,
      };
      try {
        const cold =
          !readRequest.knownSource &&
          !(options.readIdentity
            ? hasSqliteDatabaseSchemaAdmissionForIdentity(options.readIdentity)
            : hasSqliteDatabaseSchemaAdmissionForPath(readOptions.path));
        const requestLane = cold ? sessionStoreLane : requestedLane;
        if (requestLane !== requestedLane) {
          clearDatabaseWorkerIdleRetirement(requestLane);
          requestLane.pending++;
          additionalLane = requestLane;
          refreshDatabaseWorkerPressureSubscription();
        }
        const admit: ReadAdmission = async (dispatch) => {
          const start = (admissionSignal: AbortSignal | undefined) => {
            return dispatch(admissionSignal, remainingTime());
          };
          const dispatchCold = async () => {
            const controller = new AbortController();
            const admissionSignal = readRequest.signal
              ? AbortSignal.any([readRequest.signal, controller.signal])
              : controller.signal;
            const abort = () =>
              controller.abort(
                new WorkerTaskError("Session history database read was revoked", "unavailable"),
              );
            readRequest.aborters.add(abort);
            const timer = setTimeout(
              () => controller.abort(new WorkerTaskError("worker task timed out", "timeout")),
              Math.max(1, deadline - performance.now()),
            );
            timer.unref?.();
            try {
              return await runWithAgentDatabaseReadAdmissionTurn(
                [readOptions.path],
                () => {
                  clearTimeout(timer);
                  return start(admissionSignal);
                },
                [],
                admissionSignal,
                readAdmissionOptions,
              );
            } finally {
              clearTimeout(timer);
              readRequest.aborters.delete(abort);
            }
          };
          return cold ? dispatchCold() : start(readRequest.signal);
        };
        try {
          const reply = await admit((requestSignal, remaining) => {
            return runWithAgentDatabaseReadAdmissionTurn(
              [database.path],
              async () => {
                const validation = preserveSourceArtifacts
                  ? undefined
                  : await captureOpenClawAgentDatabaseReadValidation(
                      database,
                      owned.nativeLanes.has(requestLane) ? "retained" : "admission",
                    );
                await options.prepareRead?.(validation);
                return runSessionReadWithCapacityWait(
                  () => {
                    const attemptRemaining = remainingTime();
                    return requestLane.pool.runDatabaseRead(
                      () => {
                        assertCurrent();
                        assertAgentCreationClaimAliases(readOptions);
                        creationClaim?.assertCurrent();
                        const cleanup = getAgentDeletionDatabaseCleanup(readOptions);
                        if (cleanup) {
                          cleanup.assertCurrentHost();
                        } else if (!preserveSourceArtifacts) {
                          assertAgentAdmitted();
                        }
                        const input = prepare();
                        if (preserveSourceArtifacts && input.kind === "session-exact-entries") {
                          inspectionIdentity =
                            options.readIdentity ??
                            getSqliteDatabaseAdmissionIdentityForPath(database.path);
                          if (
                            inspectionIdentity &&
                            input.expectedIdentity &&
                            (input.expectedIdentity.key !== inspectionIdentity.key ||
                              input.expectedIdentity.birthtime !== inspectionIdentity.birthtime)
                          ) {
                            throw new Error(
                              "Session authority inspection source changed before dispatch",
                            );
                          }
                          input.preserveSourceArtifacts = true;
                          input.inspectionSnapshot = getArtifactPreservingSqliteRead(database.path);
                          input.inspectionSourcePath = options.readSourcePath;
                          inspectionIdentity ??= input.expectedIdentity;
                          if (inspectionIdentity) {
                            input.expectedIdentity = {
                              ...inspectionIdentity,
                              canonicalPath: database.path,
                            };
                          }
                        }
                        const projection = projectionTarget(input);
                        const projectionReceipt = projection?.sessionId
                          ? readSessionActorProjectionReceipt({
                              path: database.path,
                              sessionKey: projection.sessionKey,
                              sessionId: projection.sessionId,
                            })
                          : undefined;
                        requestLane.native = true;
                        owned.nativeLanes.add(requestLane);
                        return {
                          ...input,
                          ...tracing,
                          database,
                          creationClaim: creationClaim?.witness,
                          validation: validation?.validation,
                          readCustody: options.readCustody,
                          projectionReceipt:
                            projectionReceipt &&
                            (input.kind === "history-page"
                              ? {
                                  ...projectionReceipt,
                                  entrySessionKey: undefined,
                                  facts: undefined,
                                  contextOnly: true,
                                }
                              : projectionReceipt),
                        } satisfies SessionTranscriptWorkerRequest;
                      },
                      {
                        inputBytes:
                          inputBytes +
                          (tracing ? estimateWorkerInputBytes(tracing) : 0) +
                          (validation?.inputBytes ?? 0) +
                          (options.readCustody ? estimateWorkerInputBytes(options.readCustody) : 0),
                        timeoutMs: attemptRemaining,
                        signal: requestSignal,
                        pointRead,
                        diagnosticOperation,
                        onRequest: onRequest
                          ? (value, context) => {
                              const effect = (async () => {
                                context.signal.throwIfAborted();
                                const response = await onRequest(value, context.signal);
                                context.signal.throwIfAborted();
                                return response ?? { input: null, timeoutMs };
                              })();
                              hostEffects.add(effect);
                              owned.hostEffects.add(effect);
                              const releaseEffect = () => {
                                hostEffects.delete(effect);
                                owned.hostEffects.delete(effect);
                              };
                              void effect.then(releaseEffect, releaseEffect);
                              return effect;
                            }
                          : undefined,
                        onExecutionSettled: ({ retired }) => {
                          if (retired) {
                            retirement = rotateDatabaseWorkers(requestLane);
                          }
                        },
                      },
                    );
                  },
                  Math.min(SESSION_READ_CAPACITY_WAIT_MS, remaining),
                  requestSignal,
                );
              },
              [],
              requestSignal,
              readAdmissionOptions,
            );
          });
          if (reply.readAt) {
            readTiming = reply.readAt;
            onReadTiming?.(reply.readAt);
          }
          await retirement;
          creationClaim?.assertCurrent();
          const received =
            unwrapSessionTranscriptWorkerReply<SessionHistoryWorkerInput["kind"]>(reply);
          if (
            typeof received !== "boolean" &&
            !Array.isArray(received) &&
            (received.kind === "session-entry-read" ||
              received.kind === "session-entry-list" ||
              received.kind === "session-cleanup" ||
              received.kind === "session-exact-entries" ||
              received.kind === "session-entry-current" ||
              received.kind === "session-runtime-target") &&
            received.source
          ) {
            knownSource = true;
          }
          if (
            typeof received === "object" &&
            received !== null &&
            !Array.isArray(received) &&
            received.kind === "session-exact-entries" &&
            received.snapshotSource
          ) {
            const source = received.snapshotSource;
            assertCurrent();
            const currentIdentity = getSqliteDatabaseAdmissionIdentityForPath(database.path);
            if (
              source.agentId !== database.agentId ||
              source.path !== database.path ||
              [inspectionIdentity, currentIdentity].some(
                (identity) =>
                  identity &&
                  (`file:${source.databaseIdentity}` !== identity.key ||
                    source.databaseBirthtime !== identity.birthtime),
              )
            ) {
              throw new Error("Session authority snapshot lost its admitted original source");
            }
          }
          // SAFETY: The pool pairs this reply with the exact prepared request above.
          const paired = received as SessionTranscriptWorkerValues[ReturnType<
            typeof prepare
          >["kind"]];
          const value = receive(paired);
          if (reply.ok && reply.closedHistoryDatabase) {
            await settleSessionHistoryWorkerEviction(requestLane, reply.closedHistoryDatabase);
          }
          readOutcome = "ok";
          return value;
        } finally {
          await Promise.allSettled(hostEffects);
        }
      } finally {
        observation?.finish(readOutcome, readTiming, true);
        if (additionalLane) {
          additionalLane.pending--;
          armDatabaseWorkerIdleRetirement(additionalLane);
        }
      }
    };
    const owner: SessionHistoryWorkerDatabase = Object.assign(
      createSessionHistoryWorkerReaders(runRequest),
      { assertCurrent },
    );
    return { owner, release };
  } catch (error) {
    release();
    throw error;
  }
}

export async function withSessionHistoryWorkerDatabases<T>(
  options: readonly SessionHistoryDatabaseTarget[],
  operation: (owners: readonly SessionHistoryWorkerDatabase[]) => Promise<T>,
  lane: SessionHistoryWorkerLane = historyLane,
): Promise<T> {
  const retained: ReturnType<typeof retainSessionHistoryWorkerDatabase>[] = [];
  try {
    for (const target of options) {
      retained.push(retainSessionHistoryWorkerDatabase(target, lane));
    }
    return await operation(retained.map(({ owner }) => owner));
  } finally {
    for (const retainedRead of retained.toReversed()) {
      retainedRead.release();
    }
  }
}

export async function withSessionHistoryWorkerDatabase<T>(
  options: SessionHistoryDatabaseTarget,
  operation: (owner: SessionHistoryWorkerDatabase) => Promise<T>,
  lane: SessionHistoryWorkerLane = historyLane,
): Promise<T> {
  const retained = retainSessionHistoryWorkerDatabase(options, lane);
  try {
    return await operation(retained.owner);
  } finally {
    retained.release();
  }
}

export async function runProcessHeldHistoryTask(
  request: import("./session-history-types.js").ChatHistoryDisplayRequest,
  onRequest: NonNullable<WorkerTaskOptions<SessionHistoryWorkerInput>["onRequest"]>,
  signal?: AbortSignal,
) {
  historyLane.pending++;
  clearDatabaseWorkerIdleRetirement(historyLane);
  refreshDatabaseWorkerPressureSubscription();
  let retirement: Promise<void> | undefined;
  try {
    await historyLane.rotation;
    const value = unwrapSessionTranscriptWorkerReply<SessionHistoryWorkerInput["kind"]>(
      await historyLane.pool.run(
        () => {
          historyLane.native = true;
          return { kind: "cli-process-history", request };
        },
        {
          diagnosticOperation: "cli-process-history",
          timeoutMs: 60_000,
          onRequest,
          signal,
          onExecutionSettled: ({ retired }) => {
            if (retired) {
              retirement = rotateDatabaseWorkers(historyLane);
            }
          },
        },
      ),
    );
    await retirement;
    if (
      typeof value === "boolean" ||
      Array.isArray(value) ||
      (value.kind !== "rpc" && value.kind !== "rpc-message")
    ) {
      throw new Error("Unexpected process-held history reply");
    }
    return value;
  } finally {
    historyLane.pending--;
    armDatabaseWorkerIdleRetirement(historyLane);
  }
}
