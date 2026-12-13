import { on, once } from "node:events";
import type { MessagePort } from "node:worker_threads";
import { clearNodeSqliteKyselyCacheForDatabase } from "../../infra/kysely-sync-cache-state.js";
import { sqlPublicationAnchor, type EngineConnection } from "../../infra/sql-connection.js";
import { sqliteReaderDatabasePathKey } from "../../infra/sqlite-reader-lifecycle.js";
import { onSqliteWalCheckpoint } from "../../infra/sqlite-wal-checkpoint.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import { cancelWorkerIdleGc, scheduleWorkerIdleGc } from "../../infra/worker-idle-gc.js";
import { recordOpenClawAgentCanonicalValidation } from "../../state/openclaw-agent-canonical-validation-receipt.js";
import {
  createOpenClawAgentDatabaseClaim,
  readOpenClawAgentDatabaseIdentity,
  type OpenClawAgentDatabaseClaim,
} from "../../state/openclaw-agent-db-identity.js";
import {
  assertOpenClawAgentDatabaseLease,
  type OpenClawAgentDatabaseWorkerLeaseReceipt,
} from "../../state/openclaw-agent-db-lease.js";
import { readOpenClawAgentDatabaseWorkerLeaseReceipt } from "../../state/openclaw-agent-db-lifecycle.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-open.js";
import {
  getOpenClawAgentDatabaseValidation,
  markOpenClawAgentCanonicalValidation,
  type OpenClawAgentDatabaseValidation,
} from "../../state/openclaw-agent-db-validation-cache.js";
import {
  borrowOpenClawAgentDatabase,
  settleOpenClawAgentDatabaseWorkerClose,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { readAgentDatabaseExecutionAuthority } from "../../state/openclaw-agent-execution-authority.js";
import { closeOpenClawStateDatabaseByPath } from "../../state/openclaw-state-db-cache.js";
import type { CanonicalSessionValidationResult } from "./session-accessor.sqlite-contract.js";
import {
  readStagedConversationPublications,
  type ConversationPublication,
} from "./session-accessor.sqlite-conversation-publication.js";
import type { SqliteSessionReclamationPlan } from "./session-accessor.sqlite-lifecycle-types.js";
import {
  assertSqliteReclamationAuthority,
  markSqliteReclamationSettled,
  SqliteReclamationRequestRefusedError,
  waitForSqliteReclamationCommit,
} from "./session-accessor.sqlite-reclamation-commit.js";
import type {
  SqliteCanonicalValidationWorkerRequest,
  SqliteReclamationWorkerRequest,
  SqliteReclamationPrepareRequest,
  SqliteReclamationPreparation,
  SqliteReclamationWorkerCloseRequest,
  SqliteReclamationWorkerMessage,
} from "./session-accessor.sqlite-reclamation-worker.types.js";
import { withWorkerWriteAdmission } from "./session-accessor.sqlite-worker-admission.runtime.js";
import {
  runWithSqliteMutationWorkerCoordination,
  type SqliteMutationWorkerCoordination,
} from "./session-accessor.sqlite-worker-coordination.js";
import type { SqliteMutationWorkerMessage } from "./session-accessor.sqlite-worker-request.js";
import type { ValidatedCanonicalSessionValidationBatch } from "./session-canonical-validation.js";
import type { SessionColdWorkerData } from "./session-cold-storage-worker.js";
import type { SessionColdMutationResult } from "./session-cold-storage.types.js";

async function settleReclamationDatabase(pathname: string): Promise<{
  cleanupWarnings: string[];
  settled: boolean;
}> {
  const outcome = await settleOpenClawAgentDatabaseWorkerClose(pathname);
  return {
    cleanupWarnings: outcome.errors.map((error) => error.message),
    settled: outcome.settled,
  };
}

function throwReclamationFailure(
  error: unknown,
  cleanup: Awaited<ReturnType<typeof settleReclamationDatabase>>,
  commitGate: SharedArrayBuffer | undefined,
): never {
  if (!cleanup.settled) {
    throw new AggregateError(
      [error, ...cleanup.cleanupWarnings.map((warning) => new Error(warning))],
      "SQLite session reclamation failed and Worker cleanup is incomplete; restart OpenClaw before deleting the owning agent",
      { cause: error },
    );
  }
  markSqliteReclamationSettled(commitGate);
  throw error;
}

export async function runColdMutationWorkerPort(
  port: MessagePort,
  data: SessionColdWorkerData,
  operationId: number,
): Promise<void> {
  // SAFETY: the typed parent installs its outcome owner before sending this private request.
  const [request] = (await once(port, "message")) as [
    { type: string; coordination: SqliteMutationWorkerCoordination },
  ];
  if (request.type !== "mutate") {
    throw new Error("SQLite cold mutation Worker received invalid admission");
  }
  const response = await runWithSqliteMutationWorkerCoordination(
    request.coordination,
    data.plan.databaseOptions,
    async (databaseOptions) => {
      const result = await runColdMutationWorker(
        port,
        {
          ...data,
          plan: { ...data.plan, databaseOptions },
        },
        operationId,
      );
      if (result.result.cleanupIncomplete) {
        throw new Error(
          "Cold transcript worker cleanup is incomplete; restart OpenClaw before another maintenance operation",
        );
      }
      // Source readers and the agent lease have settled before closing this task's shared state.
      closeOpenClawStateDatabaseByPath(request.coordination.databasePath);
      return result;
    },
  );
  port.postMessage(response);
  port.postMessage({
    type: "closed",
    settled: true,
    cleanupWarnings: response.result.cleanupWarnings ?? [],
  });
  port.close();
}

async function runColdMutationWorker(
  port: MessagePort,
  data: SessionColdWorkerData,
  operationId: number,
) {
  const {
    mutateSessionColdTranscriptInWorker,
    assertSessionColdSourceCurrent,
    prepareColdBatchCommit,
  } = await import("./session-cold-storage-worker.js");
  const { prepareSessionColdSourceGuard, SessionColdSourceRefusedError } =
    await import("./session-cold-storage-source-guard.worker.js");
  const assertPhysicalSource = () =>
    assertSessionColdSourceCurrent(data.plan.databaseOptions.path, data.source);
  const assertSourceCurrent = () => {
    assertPhysicalSource();
    assertSqliteReclamationAuthority(data.commitGate, () => {
      if (
        data.executionAuthority &&
        !readAgentDatabaseExecutionAuthority(data.executionAuthority)
      ) {
        throw new SqliteReclamationRequestRefusedError("Cold transcript execution owner retired");
      }
    });
  };
  assertSourceCurrent();
  using sourceGuard = prepareSessionColdSourceGuard(
    data.plan.databaseOptions,
    data.plan.kind === "cold-restore" ? data.plan.guard?.sources : undefined,
    data.sourceMatches,
  );
  const commitGate = data.commitGate;
  let result: SessionColdMutationResult;
  let validation: OpenClawAgentDatabaseValidation | undefined;
  let transactionDatabase: EngineConnection | undefined;
  const onCommit: Parameters<typeof mutateSessionColdTranscriptInWorker>[2] = (
    database,
    sourceValidation,
  ) => {
    transactionDatabase = database.db;
    // Native admission can service the grant before its message arrives.
    for (const { index, matches } of data.sourceMatches ?? []) {
      const match = sourceValidation?.conversationMatches.find((value) => value.index === index);
      if (!match) {
        throw new Error("Cold restoration omitted its source alternatives");
      }
      for (const alternative of match.alternatives) {
        Atomics.store(matches, alternative + 1, 1);
      }
      Atomics.store(matches, 0, 1);
    }
    waitForSqliteReclamationCommit(commitGate, () =>
      port.postMessage({ type: "commit-request", operationId }),
    );
    assertPhysicalSource();
    assertSqliteReclamationAuthority(commitGate);
  };
  const admit = (run: () => SessionColdMutationResult) =>
    withWorkerWriteAdmission(
      port,
      operationId,
      data.plan.databaseOptions,
      (openedDatabase) => {
        try {
          return run();
        } finally {
          validation = getOpenClawAgentDatabaseValidation(openedDatabase);
        }
      },
      assertSourceCurrent,
      data.plan.kind === "cold-restore",
    );
  try {
    try {
      if (data.plan.kind === "cold-restore") {
        const { restoreSessionColdTranscriptInWorker } =
          await import("./session-cold-storage-restore.js");
        result = await restoreSessionColdTranscriptInWorker(
          data.plan,
          admit,
          onCommit,
          sourceGuard,
        );
      } else {
        const batch =
          data.plan.kind === "cold-batch"
            ? prepareColdBatchCommit(data.plan, () =>
                assertSqliteReclamationAuthority(commitGate, () => undefined),
              )
            : undefined;
        const preparedDetach =
          data.plan.kind === "cold-detach"
            ? (
                await import("./session-cold-storage-detach.worker.js")
              ).prepareColdDetachmentInWorker(
                { ...data.plan.databaseOptions, path: data.plan.storePath },
                data.plan.candidate,
              )
            : undefined;
        result = await admit(() =>
          mutateSessionColdTranscriptInWorker(
            data.plan,
            undefined,
            onCommit,
            sourceGuard,
            preparedDetach,
            batch,
          ),
        );
      }
    } catch (error) {
      if (!(error instanceof SessionColdSourceRefusedError)) {
        throw error;
      }
      result = {
        archivedTranscripts: 0,
        externalizedTranscripts: 0,
        restored: false,
        refusedSource: error.refusal,
      };
    } finally {
      if (
        transactionDatabase &&
        (!transactionDatabase.isOpen || !transactionDatabase.isTransaction)
      ) {
        markSqliteReclamationSettled(commitGate);
      }
    }
  } catch (error) {
    const cleanup = await settleReclamationDatabase(data.plan.databaseOptions.path);
    throwReclamationFailure(error, cleanup, commitGate);
  }
  const cleanup = await settleReclamationDatabase(data.plan.databaseOptions.path);
  const workerResult = {
    result,
    ...(cleanup.cleanupWarnings.length > 0 ? { cleanupWarnings: cleanup.cleanupWarnings } : {}),
    ...(!cleanup.settled ? { cleanupIncomplete: true } : {}),
  };
  return {
    type: "reclaimed",
    operationId,
    result: workerResult,
    settled: true,
    validation: cleanup.settled ? validation : undefined,
  } satisfies SqliteMutationWorkerMessage<typeof workerResult>;
}

export async function runReclamationWorkerPort(
  port: MessagePort,
  databaseOptions: SqliteSessionReclamationPlan["databaseOptions"],
  pooledTask?: { operationId: number },
): Promise<{ cleanupWarnings: string[]; settled: boolean }> {
  let reclaimSqliteSessionInTransaction: typeof import("./session-accessor.sqlite-reclamation.js").reclaimSqliteSessionInTransaction;
  let claim: OpenClawAgentDatabaseClaim | undefined;
  let retainedDatabase: EngineConnection | undefined;
  let lease: OpenClawAgentDatabaseWorkerLeaseReceipt | undefined;
  let operationId = pooledTask?.operationId ?? 0;
  let failureCleanup: Awaited<ReturnType<typeof settleReclamationDatabase>> | undefined;
  let checkpointResultOwnedByRequest = false;
  const checkpointPath = sqliteReaderDatabasePathKey(databaseOptions.path);
  const stopCheckpointRelay = onSqliteWalCheckpoint(({ databasePath, ...snapshot }) => {
    if (!checkpointResultOwnedByRequest && databasePath === checkpointPath && claim?.isCurrent()) {
      port.postMessage({
        type: "checkpoint",
        operationId,
        snapshot,
      } satisfies SqliteReclamationWorkerMessage);
    }
  });
  const closeDatabase = async () => {
    checkpointResultOwnedByRequest = false;
    const cleanup = await settleReclamationDatabase(databaseOptions.path);
    claim?.release();
    claim = undefined;
    return cleanup;
  };
  const runRequest = async (message: unknown) => {
    // SAFETY: only the typed private parent sends on this port.
    const request = message as
      | SqliteReclamationWorkerRequest
      | SqliteReclamationPrepareRequest
      | SqliteCanonicalValidationWorkerRequest
      | SqliteReclamationWorkerCloseRequest
      | { type: "admission" };
    // Admission replies also reach the iterator; the active request consumes them below.
    if (request.type === "admission") {
      return undefined;
    }
    cancelWorkerIdleGc();
    operationId = request.operationId;
    if (pooledTask) {
      pooledTask.operationId = operationId;
    }
    failureCleanup = undefined;
    const response = await runWithSqliteMutationWorkerCoordination(
      request.coordination,
      databaseOptions,
      async (options) => {
        if (request.type === "close") {
          const cleanup = await closeDatabase();
          if (pooledTask) {
            if (!cleanup.settled) {
              throw new Error("Canonical validation task could not close its agent database");
            }
            // Keep native close under this task's coordinator and parent's writer admission.
            closeOpenClawStateDatabaseByPath(request.coordination.databasePath);
          }
          return {
            type: "closed",
            ...cleanup,
          } satisfies SqliteReclamationWorkerMessage;
        }
        try {
          claim?.assertCurrent();
          if (request.type === "reclaim") {
            // Canonical-only workers do not need the deletion graph; load it before admission.
            ({ reclaimSqliteSessionInTransaction } =
              await import("./session-accessor.sqlite-reclamation.js"));
          }
          // Parsing and validation stay outside foreground write admission. The batch
          // never crosses threads; certification compares the exact captured inputs.
          const canonical =
            request.type === "canonical-validation"
              ? await import("./session-canonical-validation.js")
              : undefined;
          let prepared: ValidatedCanonicalSessionValidationBatch | undefined;
          if (
            canonical &&
            request.type === "canonical-validation" &&
            !request.initializeCanonicalValidation
          ) {
            const prepare = (database: { agentId: string; db: EngineConnection }) => {
              const batch = canonical.readPendingCanonicalSessionValidationBatch(database, request);
              return canonical.validateCanonicalSessionValidationBatch(batch);
            };
            if (retainedDatabase) {
              prepared = prepare({ agentId: options.agentId, db: retainedDatabase });
            } else {
              const opened = withFreshOpenClawAgentDatabaseReadOnly(prepare, options);
              if (!opened.found) {
                throw new Error(`Cannot validate canonical sessions: ${opened.reason}`);
              }
              prepared = opened.value;
            }
          }
          const assertExpectedSource =
            request.type === "prepare"
              ? () =>
                  assertExistingDatabaseIdentity(
                    options.path,
                    request.expectedSource.key,
                    request.expectedSource.birthtime,
                  )
              : undefined;
          let validation: OpenClawAgentDatabaseValidation | undefined;
          const result = await withWorkerWriteAdmission(
            port,
            operationId,
            options,
            (database) => {
              const nativeIdentity = readOpenClawAgentDatabaseIdentity(database);
              const openedForRequest = !claim;
              if (!claim) {
                const borrowed = borrowOpenClawAgentDatabase(options);
                claim = createOpenClawAgentDatabaseClaim(database, borrowed.release);
                retainedDatabase = database.db;
                lease = readOpenClawAgentDatabaseWorkerLeaseReceipt(options.path);
                port.postMessage({
                  type: "lease",
                  receipt: lease,
                } satisfies SqliteReclamationWorkerMessage);
              }
              claim.assertCurrent();
              const currentClaim = claim;
              if (retainedDatabase !== database.db || !lease) {
                throw new Error("SQLite session reclamation database owner is no longer current");
              }
              assertOpenClawAgentDatabaseLease(lease.leaseId, options);
              if (
                request.type === "prepare" &&
                (typeof nativeIdentity.identity !== "string" ||
                  `file:${nativeIdentity.identity}` !== request.expectedSource.key ||
                  (request.expectedSource.birthtime !== undefined &&
                    nativeIdentity.birthtime !== request.expectedSource.birthtime))
              ) {
                throw new Error(
                  "SQLite reclamation native source differs from its opening expectation",
                );
              }
              try {
                if (request.type === "prepare") {
                  if (typeof nativeIdentity.identity !== "string") {
                    throw new Error("SQLite reclamation requires an admitted file source");
                  }
                  return {
                    source: { ...nativeIdentity, identity: nativeIdentity.identity },
                    validation: getOpenClawAgentDatabaseValidation(database),
                  } satisfies SqliteReclamationPreparation;
                }
                // Deferred periodic work outside this synchronous page unit still needs its relay.
                checkpointResultOwnedByRequest =
                  request.type === "reclaim" && request.plan.kind === "maintenance-pages";
                const conversationPublication: ConversationPublication[] = [];
                const reclaimed =
                  request.type === "canonical-validation"
                    ? runOpenClawAgentWriteTransaction(
                        (transactionDatabase) => {
                          currentClaim.assertCurrent();
                          if (!canonical) {
                            throw new Error("Canonical validation lost its prepared batch");
                          }
                          const counts = { validatedRows: 0, certifiedRows: 0, oversizedRows: 0 };
                          if (request.initializeCanonicalValidation) {
                            // The parent may have revoked proof this fresh worker still sees on disk.
                            canonical.seedCanonicalSessionValidation(transactionDatabase);
                          } else {
                            if (!prepared) {
                              throw new Error("Canonical validation lost its prepared batch");
                            }
                            counts.certifiedRows =
                              canonical.compareAndCertifyCanonicalSessionValidationBatch(
                                transactionDatabase,
                                prepared,
                              );
                            counts.validatedRows = prepared.rows.length;
                            counts.oversizedRows = prepared.oversizedRows;
                          }
                          const hasMore =
                            canonical.hasPendingCanonicalSessionValidation(transactionDatabase);
                          if (!hasMore) {
                            recordOpenClawAgentCanonicalValidation(transactionDatabase);
                            if (!markOpenClawAgentCanonicalValidation(transactionDatabase)) {
                              throw new Error("Canonical validation lost its admitted owner");
                            }
                          }
                          return {
                            validatedRows: counts.validatedRows,
                            certifiedRows: counts.certifiedRows,
                            hasMore,
                            oversizedRows: counts.oversizedRows,
                          } satisfies CanonicalSessionValidationResult;
                        },
                        options,
                        { operationLabel: "session.canonical-validation.certify" },
                      )
                    : reclaimSqliteSessionInTransaction(
                        { ...request.plan, databaseOptions: options },
                        {
                          beforeMutation: currentClaim.assertCurrent,
                          onCommit: (committedDatabase) =>
                            conversationPublication.push(
                              ...readStagedConversationPublications(committedDatabase),
                            ),
                        },
                      );
                // Warm results must not revive proof invalidated by the parent between requests.
                if (openedForRequest) {
                  validation = getOpenClawAgentDatabaseValidation(database);
                }
                return conversationPublication.length
                  ? { ...reclaimed, conversationPublication }
                  : reclaimed;
              } finally {
                checkpointResultOwnedByRequest = false;
                clearNodeSqliteKyselyCacheForDatabase(sqlPublicationAnchor(database.db));
              }
            },
            assertExpectedSource,
          );
          return {
            type: "reclaimed",
            operationId,
            result,
            settled: true,
            validation,
          } satisfies SqliteMutationWorkerMessage<typeof result>;
        } catch (error) {
          // Canonical validation retains its scoped native-failure/drain contract.
          if (
            (request.type === "reclaim" || request.type === "prepare") &&
            !pooledTask &&
            error instanceof SqliteReclamationRequestRefusedError &&
            ((!claim && !retainedDatabase) ||
              (claim?.isCurrent() && retainedDatabase?.isOpen && !retainedDatabase.isTransaction))
          ) {
            return {
              type: "refused",
              operationId,
              settled: true,
            } satisfies SqliteReclamationWorkerMessage;
          }
          failureCleanup = await closeDatabase();
          return throwReclamationFailure(error, failureCleanup, undefined);
        }
      },
    );
    if (response.type === "closed") {
      port.postMessage(response);
      port.close();
      return response;
    }
    port.postMessage(response);
    scheduleWorkerIdleGc();
    return undefined;
  };
  try {
    for await (const messages of on(port, "message")) {
      // Completed request and reply data must not survive in the waiting iterator.
      const closed = await runRequest(messages.pop());
      if (closed) {
        return closed;
      }
    }
    throw new Error("SQLite session reclamation parent closed without retiring its worker");
  } catch (error) {
    if (failureCleanup) {
      port.postMessage({
        type: "closed",
        ...failureCleanup,
      } satisfies SqliteReclamationWorkerMessage);
    }
    throw error;
  } finally {
    stopCheckpointRelay();
    claim?.release();
  }
}
