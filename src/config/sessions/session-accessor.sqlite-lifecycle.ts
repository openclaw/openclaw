import { isMainThread } from "node:worker_threads";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { removeSpillFiles } from "../../agents/sessions/tools/private-temp-file.js";
import { getSqliteDatabaseAdmissionSourceForPath } from "../../infra/sqlite-database-admission.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  isAgentHarnessSessionKey,
  isValidAgentHarnessSessionStoreEntry,
  MODEL_SELECTION_LOCK_REMOVAL_MESSAGE,
  resolveAgentHarnessSessionStoreEntryError,
} from "../../sessions/agent-harness-session-key.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.cleanup-context.js";
import { collectSessionControllerTargets } from "../../sessions/session-controller.lifecycle.js";
import { emitSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import { retainAgentDatabase } from "../../state/openclaw-agent-db-borrower.js";
import {
  createOpenClawAgentDatabaseClaim,
  readOpenClawAgentDatabaseIdentity,
} from "../../state/openclaw-agent-db-identity.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import {
  deferOpenClawAgentPostCommitPublication,
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseExecutionFileIdentity } from "../../state/openclaw-agent-execution-contract.js";
import {
  captureOpenClawAgentDatabaseExecution,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import { trajectoryLogQueue } from "../../trajectory/runtime-log.js";
import type { ResetSessionEntryLifecycleMutation } from "./session-accessor.lifecycle-types.js";
import {
  deleteMemorySessionEntryLifecycle,
  resetMemorySessionEntryLifecycle,
} from "./session-accessor.memory-lifecycle.js";
import { withSqliteTranscriptArchiveSession } from "./session-accessor.sqlite-archive-session.js";
import { publishSessionStateArchives } from "./session-accessor.sqlite-archive-store.js";
import { materializeSessionStateDeletePlans } from "./session-accessor.sqlite-archive.js";
import type {
  SessionLifecycleArchivedTranscript,
  DeleteSessionEntryLifecycleParams,
  DeleteSessionEntryLifecycleResult,
  ResetSessionEntryLifecycleParams,
  ResetSessionEntryLifecycleResult,
  SqliteSessionReclamationDiagnostics,
} from "./session-accessor.sqlite-contract.js";
import {
  runSqliteSessionDeletionTransaction as runOpenClawAgentWriteTransaction,
  withSqliteSessionDeletions,
} from "./session-accessor.sqlite-deletion.js";
import {
  normalizeLifecycleTarget,
  readLifecycleTargetSnapshot,
} from "./session-accessor.sqlite-entry-store.js";
import { emitArchivedTranscriptUpdates } from "./session-accessor.sqlite-events.js";
import { publishCommittedSessionEntryRemoval } from "./session-accessor.sqlite-identity.js";
import type { SqliteSessionReclamationPlan } from "./session-accessor.sqlite-lifecycle-types.js";
import {
  runSessionDeletionPlanning,
  runSqliteSessionReclamation,
} from "./session-accessor.sqlite-reclamation-run.js";
import {
  expectedEntryMismatchResult,
  prepareHistoricalGenerationDeletions,
  prepareReclamationDeleteParams,
  runExclusiveSqliteSessionReclamation,
  resolveSessionReclamationDatabaseOptions,
} from "./session-accessor.sqlite-reclamation.js";
import {
  captureLifecycleDatabaseScope,
  withPreparedSqliteScope,
  resolveSqliteAgentId,
  resolveSqliteSessionKey,
  resolveSqliteStoreScope,
  resolveSqliteTranscriptArchiveDirectory,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
  type ResolvedSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import { finishDeletedSessionState } from "./session-deleted-state.js";
import { exceedsInlineSessionStateDeletion } from "./session-deleted-state.kernel.js";
import { deleteSessionEntryInWorker } from "./session-entry-deletion.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { kickSessionHistoryDiskBudgetMaintenance } from "./session-history-eviction.js";
import { prepareMessageCutLocalWorkspace } from "./session-message-cut-local-workspace.js";
import { resetSessionEntryInWorker } from "./session-reset.js";
import { applySessionResetInDatabase } from "./session-reset.kernel.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

function collectControllerIdentities(storePath: string): string[] {
  return [...(collectSessionControllerTargets(undefined, storePath).get(storePath) ?? [])];
}

type DetachedSessionStates = {
  databaseOptions: OpenClawAgentDatabaseOptions;
  sessionIds: Set<string>;
  background?: boolean;
  failed?: true;
};

async function finishDetachedSessionStates(detached: DetachedSessionStates): Promise<void> {
  for (const sessionId of detached.sessionIds) {
    await finishDeletedSessionState(detached.databaseOptions, { sessionId }).catch(
      (error: unknown) => {
        detached.failed = true;
        createSubsystemLogger("session-sqlite").warn(
          `deleted session cleanup stopped early; it finishes after the next restart: ${String(error)}`,
        );
      },
    );
  }
}

async function withCommittedHistoryMaintenance<T>(
  { agentId, env, storePath }: { agentId?: string; env?: NodeJS.ProcessEnv; storePath: string },
  run: (
    recordCommit: (database: OpenClawAgentDatabase) => void,
    markCommitted: () => void,
  ) => Promise<T>,
  options: { scheduleNext?: boolean; detached?: DetachedSessionStates } = {},
): Promise<T> {
  let committed = false;
  try {
    return await run(
      (database) => {
        deferOpenClawAgentPostCommitPublication(database, () => {
          committed = true;
        });
      },
      () => {
        committed = true;
      },
    );
  } finally {
    const finish = async () => {
      if (options.detached) {
        await finishDetachedSessionStates(options.detached);
      }
      if (committed && options.scheduleNext !== false) {
        kickSessionHistoryDiskBudgetMaintenance({ agentId, env, storePath, force: true });
      }
    };
    if (options.detached?.background && options.detached.sessionIds.size > 0) {
      void runWithSessionControllerCleanup(finish).catch((error: unknown) =>
        createSubsystemLogger("session-sqlite").warn(
          `background history cleanup failed: ${String(error)}`,
        ),
      );
    } else {
      await finish();
    }
  }
}

export async function resetSessionEntryLifecycle(
  params: ResetSessionEntryLifecycleParams,
): Promise<ResetSessionEntryLifecycleResult> {
  const agentId = params.agentId ?? parseAgentSessionKey(params.target.canonicalKey)?.agentId;
  const scope = { agentId, sessionKey: params.target.canonicalKey, storePath: params.storePath };
  const current = await readSessionEntryReadOnlyInWorker(scope, () => params.commitGuard?.());
  if (current?.localWorkspaceHandoff) {
    if (!agentId) {
      throw new Error("Local workspace handoff requires its original agent before reset");
    }
    await prepareMessageCutLocalWorkspace({ ...scope, agentId }, current, () =>
      params.commitGuard?.(),
    );
  }
  const memory = resetMemorySessionEntryLifecycle(params);
  if (memory) {
    return memory;
  }
  return withPreparedSqliteScope(
    { agentId, sessionKey: "", storePath: params.storePath },
    (prepared) => {
      const resolved = captureLifecycleDatabaseScope(prepared);
      const databaseOptions = { ...toDatabaseOptions(resolved), path: resolved.path };
      if (isMainThread && supportsOpenClawAgentDatabaseExecution(databaseOptions)) {
        return withCommittedHistoryMaintenance(
          { agentId: resolved.agentId, env: resolved.env, storePath: params.storePath },
          (_recordCommit, markCommitted) =>
            resetSessionEntryInWorker(params, databaseOptions, resolved.agentId, markCommitted),
        );
      }
      return resetSessionEntryLifecycleForMaintenance(params, resolved);
    },
  );
}

async function resetSessionEntryLifecycleForMaintenance(
  params: ResetSessionEntryLifecycleParams,
  resolved: ResolvedSqliteScope,
): Promise<ResetSessionEntryLifecycleResult> {
  if (params.resetBoundary) {
    params.commitGuard?.();
    const source = withOpenClawAgentDatabaseReadOnly(
      (database) => readLifecycleTargetSnapshot(database, params.target)[0]?.entry.sessionId,
      toDatabaseOptions(resolved),
    );
    if (source.found && source.value) {
      const { restoreSessionColdTranscript } = await import("./session-cold-storage.js");
      await restoreSessionColdTranscript({
        agentId: resolved.agentId,
        env: resolved.env,
        storePath: params.storePath,
        sessionId: source.value,
      });
    }
  }
  return await withCommittedHistoryMaintenance(
    { agentId: resolved.agentId, storePath: params.storePath },
    async (recordCommit) =>
      runExclusiveSqliteSessionWrite(
        resolved,
        async () => {
          params.commitGuard?.();
          const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
          const targetSnapshot = readLifecycleTargetSnapshot(database, params.target);
          const current = targetSnapshot[0];
          const nextEntry = await params.buildNextEntry({
            currentEntry: current ? structuredClone(current.entry) : undefined,
            primaryKey: params.target.canonicalKey,
          });
          const mutation: ResetSessionEntryLifecycleMutation = {
            nextEntry: structuredClone(nextEntry),
            ...(current ? { previousEntry: structuredClone(current.entry) } : {}),
            ...(current?.entry.sessionId ? { previousSessionId: current.entry.sessionId } : {}),
          };
          const databaseIdentity = runOpenClawAgentWriteTransaction(
            (transactionDb) => {
              params.commitGuard?.();
              const { nextEntry: committedEntry } = applySessionResetInDatabase(transactionDb, {
                agentId: resolved.agentId,
                target: params.target,
                prepared: targetSnapshot,
                nextEntry,
                creationOperation: params.creationOperation,
                resetBoundary: params.resetBoundary,
              });
              mutation.nextEntry = structuredClone(committedEntry);
              recordCommit(transactionDb);
              return readOpenClawAgentDatabaseIdentity(transactionDb).identity;
            },
            toDatabaseOptions(resolved),
            { operationLabel: "session.lifecycle.reset" },
          );
          emitSessionIdentityMutation({
            agentId: resolved.agentId,
            databaseIdentity,
            kind: current ? "reset" : "create",
            previous: current
              ? {
                  ...(current.entry.sessionId ? { sessionId: current.entry.sessionId } : {}),
                  sessionKeys: targetSnapshot.map((row) => row.sessionKey),
                }
              : { sessionKeys: [] },
            current: {
              ...(nextEntry.sessionId ? { sessionId: nextEntry.sessionId } : {}),
              sessionKeys: [params.target.canonicalKey],
            },
          });
          const identity = readOpenClawAgentDatabaseIdentity(database);
          const claim = createOpenClawAgentDatabaseClaim(
            database,
            retainAgentDatabase(database.db),
          );
          try {
            await params.afterEntryMutation?.(mutation, {
              env: Object.freeze({ ...resolved.env }),
              source: { agentId: resolved.agentId, path: database.path },
              assertCurrent() {
                claim.assertCurrent();
                if (typeof identity.identity === "string") {
                  assertExistingDatabaseIdentity(
                    database.path,
                    `file:${identity.identity}`,
                    identity.birthtime,
                  );
                }
              },
            });
          } finally {
            claim.release();
          }
          return {
            ...mutation,
            archivedTranscripts: [],
          };
        },
        "session.lifecycle.reset",
      ),
  );
}

async function deleteSqliteSessionEntryLifecycleInternal(
  params: DeleteSessionEntryLifecycleParams,
  allowLockedEntryRemoval: boolean,
  expectedPluginOwnerId?: string,
): Promise<DeleteSessionEntryLifecycleResult> {
  const agentId = params.agentId ?? parseAgentSessionKey(params.target.canonicalKey)?.agentId;
  const target = { agentId, env: params.env, sessionKey: "", storePath: params.storePath };
  return withPreparedSqliteScope(target, async (prepared) => {
    const resolved = captureLifecycleDatabaseScope(prepared);
    const detached: DetachedSessionStates = {
      databaseOptions: toDatabaseOptions(resolved),
      sessionIds: new Set(),
      background: params.finishHistoryInBackground,
    };
    const result = await withCommittedHistoryMaintenance(
      { ...params, env: resolved.env },
      (recordCommit, markCommitted) => {
        const remove = () =>
          deleteSqliteSessionEntryLifecycleLocked(
            resolved,
            params,
            allowLockedEntryRemoval,
            expectedPluginOwnerId,
            recordCommit,
            markCommitted,
            detached.sessionIds,
          );
        if (!params.archiveTranscript) {
          return remove();
        }
        const source = getSqliteDatabaseAdmissionSourceForPath(resolved.path);
        return trajectoryLogQueue.enqueue(source?.canonicalPath ?? resolved.path, remove);
      },
      { detached },
    );
    return detached.failed ? { ...result, historyPending: true as const } : result;
  });
}

const DELETE_EXPECTED_ENTRY_MISMATCH = Symbol("delete-expected-entry-mismatch");

async function deleteSqliteSessionEntryLifecycleLocked(
  requestedScope: ReturnType<typeof resolveSqliteStoreScope>,
  input: DeleteSessionEntryLifecycleParams,
  allowLockedEntryRemoval: boolean,
  expectedPluginOwnerId: string | undefined,
  recordCommit: (database: OpenClawAgentDatabase) => void,
  markCommitted: () => void,
  detachedSessionIds: Set<string>,
): Promise<DeleteSessionEntryLifecycleResult> {
  // Lookup, reference checks and removal must agree on the exact key. Qualify
  // a lone request only after choosing the store. Explicit aliases stay distinct.
  const target = normalizeLifecycleTarget(input.target);
  if (target.storeKeys.length === 1) {
    target.canonicalKey = resolveSqliteSessionKey(target.canonicalKey, requestedScope.agentId);
    target.storeKeys[0] = target.canonicalKey;
  }
  const params = { ...input, target };
  const requestedDatabaseOptions = toDatabaseOptions(requestedScope);
  const useWorker =
    isMainThread &&
    params.expectedDatabaseIdentity === undefined &&
    supportsOpenClawAgentDatabaseExecution(requestedDatabaseOptions);
  const opened = useWorker ? getOpenClawAgentDatabaseIfOpen(requestedDatabaseOptions) : undefined;
  const openedIdentity = opened ? readOpenClawAgentDatabaseIdentity(opened) : undefined;
  const expectedIdentity: AgentDatabaseExecutionFileIdentity | undefined =
    openedIdentity && typeof openedIdentity.identity === "string"
      ? {
          kind: "file",
          physicalIdentity: openedIdentity.identity,
          birthtime: openedIdentity.birthtime,
          nativeLocation: openedIdentity.filename,
        }
      : undefined;
  const preparedScope = expectedIdentity
    ? { ...requestedScope, path: expectedIdentity.nativeLocation }
    : requestedScope;
  const preparedDatabaseOptions = toDatabaseOptions(preparedScope);
  const reclamationOptions = useWorker
    ? resolveSessionReclamationDatabaseOptions(preparedDatabaseOptions)
    : undefined;
  const execution = reclamationOptions
    ? captureOpenClawAgentDatabaseExecution(
        reclamationOptions,
        expectedIdentity ? { expectedIdentity } : {},
      )
    : undefined;
  const assertSourceCurrent = (operation?: RetainedWorkerTransactionAdmission) => {
    execution?.assertCurrent();
    params.commitGuard?.(operation);
  };
  const metadataTarget =
    execution &&
    !params.archiveTranscript &&
    !params.deleteTranscriptWithoutArchive &&
    !params.reclaimColdWithoutArchive &&
    !allowLockedEntryRemoval &&
    !expectedPluginOwnerId &&
    params.expectedEntry &&
    params.expectedEntry.modelSelectionLocked !== true &&
    target.storeKeys.length === 1
      ? [{ sessionKey: target.canonicalKey, entry: params.expectedEntry }]
      : undefined;
  try {
    const {
      commitGuard: _commitGuard,
      env: _env,
      expectedDatabaseIdentity: _expectedDatabaseIdentity,
      ...deleteParams
    } = params;
    const preparation = metadataTarget
      ? {
          operation: "entry" as const,
          value: {
            kind: "ready" as const,
            value: {
              archiveDirectory: resolveSqliteTranscriptArchiveDirectory(preparedScope),
              current: metadataTarget[0]!,
              entryPlans: [],
              historicalGenerationIds: [],
              admissionSessionIds: [],
              targetSnapshot: metadataTarget,
            },
          },
        }
      : await runSessionDeletionPlanning(
          preparedScope,
          params,
          {
            operation: "entry",
            input: {
              deleteParams,
              archiveDirectory: resolveSqliteTranscriptArchiveDirectory(preparedScope),
              admissionIdentities: collectControllerIdentities(params.storePath),
              allowLockedEntryRemoval,
              expectedPluginOwnerId,
            },
          },
          assertSourceCurrent,
        );
    if (preparation.value.kind === "missing") {
      await publishSessionStateArchives(preparedScope, []);
      return { archivedTranscripts: [], deleted: false };
    }
    if (preparation.value.kind === "expected-entry-mismatch") {
      await publishSessionStateArchives(preparedScope, []);
      return expectedEntryMismatchResult([]);
    }
    const prepared = preparation.value.value;
    let resolved = preparedScope;
    if (execution && !metadataTarget) {
      const native = execution.fileIdentity;
      if (!native) {
        throw new Error("Session deletion planning lost its admitted database identity");
      }
      resolved = { ...preparedScope, path: native.nativeLocation };
    }
    const databaseOptions = toDatabaseOptions(resolved);
    return await withSqliteTranscriptArchiveSession(databaseOptions, async () => {
      return await withSqliteSessionDeletions(
        resolved,
        prepared.targetSnapshot,
        async (assertCurrent, _capture, settleReceipts) => {
          const assertDeletionCurrent = (operation?: RetainedWorkerTransactionAdmission) => {
            assertSourceCurrent(operation);
            assertCurrent();
          };
          const validation = {
            deleteParams: params,
            preparedTargetSnapshot: prepared.targetSnapshot,
          };
          const historicalArchivedTranscripts: SessionLifecycleArchivedTranscript[] = [];
          for (const generation of prepareHistoricalGenerationDeletions({
            ...validation,
            sessionIds: prepared.historicalGenerationIds,
          })) {
            const { sessionId } = generation;
            const {
              commitGuard: _generationGuard,
              env: _generationEnv,
              expectedDatabaseIdentity: _generationIdentity,
              ...generationParams
            } = generation.deleteParams;
            const generationValidation = {
              deleteParams: generationParams,
              preparedTargetSnapshot: prepared.targetSnapshot,
              scope: generation.scope,
            };
            const planning = await runSessionDeletionPlanning(
              resolved,
              params,
              {
                operation: "history",
                input: {
                  validation: generationValidation,
                  sessionId,
                  archiveDirectory: prepared.archiveDirectory,
                  archiveTranscript: params.archiveTranscript,
                  admissionIdentities: collectControllerIdentities(params.storePath),
                },
              },
              assertDeletionCurrent,
            );
            if (planning.value.kind === "expected-entry-mismatch") {
              return expectedEntryMismatchResult(historicalArchivedTranscripts);
            }
            if (planning.value.kind === "skip") {
              continue;
            }
            const plan = planning.value.plan;
            const archivedGeneration = await runExclusiveSqliteSessionReclamation(async () => {
              const materializedGeneration = await materializeSessionStateDeletePlans([plan]);
              const diagnostics: SqliteSessionReclamationDiagnostics = {};
              const checked = await runSessionDeletionPlanning(
                resolved,
                params,
                {
                  operation: "check",
                  input: {
                    validation: generationValidation,
                    sessionId,
                    admissionIdentities: collectControllerIdentities(params.storePath),
                  },
                },
                assertDeletionCurrent,
                diagnostics,
              );
              if (checked.value.kind === "expected-entry-mismatch") {
                return DELETE_EXPECTED_ENTRY_MISMATCH;
              }
              const reclamationPlan: SqliteSessionReclamationPlan = {
                databaseOptions: resolveSessionReclamationDatabaseOptions(databaseOptions),
                deleteParams: prepareReclamationDeleteParams(generation.deleteParams),
                kind: "historical-generation",
                materializedPlans: materializedGeneration,
                preparedTargetSnapshot: prepared.targetSnapshot,
                protectedSessionIds: [...new Set(checked.value.protectedSessionIds)],
                sessionId,
              };
              const reclaimed = await runSqliteSessionReclamation({
                diagnostics,
                assertCommitAllowed: assertDeletionCurrent,
                onInProcessCommit: recordCommit,
                plan: reclamationPlan,
              });
              return reclaimed.value;
            });
            if (archivedGeneration === DELETE_EXPECTED_ENTRY_MISMATCH) {
              return expectedEntryMismatchResult(historicalArchivedTranscripts);
            }
            if (archivedGeneration.expectedEntryMismatch) {
              return expectedEntryMismatchResult(historicalArchivedTranscripts);
            }
            if (archivedGeneration.deleted) {
              markCommitted();
              if (exceedsInlineSessionStateDeletion(plan.snapshot)) {
                detachedSessionIds.add(sessionId);
              }
            }
            const publishedGeneration = await publishSessionStateArchives(
              resolved,
              archivedGeneration.archivedTranscripts,
            );
            emitArchivedTranscriptUpdates(publishedGeneration);
            historicalArchivedTranscripts.push(...publishedGeneration);
          }

          let committedDatabaseIdentity: string | symbol | undefined;
          const result = await runExclusiveSqliteSessionReclamation(async () => {
            const materializedPlans = await materializeSessionStateDeletePlans(prepared.entryPlans);
            const diagnostics: SqliteSessionReclamationDiagnostics = {};
            const reclamationPlan: SqliteSessionReclamationPlan = {
              databaseOptions: resolveSessionReclamationDatabaseOptions(databaseOptions),
              deleteParams: prepareReclamationDeleteParams(params),
              kind: "entry",
              materializedPlans,
              preparedTargetSnapshot: prepared.targetSnapshot,
              ...("purgeOwnedGenerationIds" in prepared && {
                purgeOwnedGenerationIds: prepared.purgeOwnedGenerationIds,
              }),
            };
            const onWorkerResult = (_result: unknown, databaseIdentity: string | symbol) => {
              committedDatabaseIdentity = databaseIdentity;
            };
            const reclaimed =
              execution &&
              !params.reclaimColdWithoutArchive &&
              materializedPlans.every(
                ({ snapshot }) =>
                  snapshot.lastSeq === null &&
                  snapshot.trajectoryLastSeq === null &&
                  snapshot.trajectoryLogRevision === undefined &&
                  snapshot.acpParentStreamEventCount === 0,
              )
                ? await deleteSessionEntryInWorker(
                    reclamationPlan,
                    execution,
                    assertDeletionCurrent,
                    onWorkerResult,
                  )
                : await runSqliteSessionReclamation({
                    diagnostics,
                    assertCommitAllowed: assertDeletionCurrent,
                    onInProcessCommit: (database) => {
                      committedDatabaseIdentity =
                        readOpenClawAgentDatabaseIdentity(database).identity;
                      recordCommit(database);
                    },
                    onWorkerResult,
                    plan: reclamationPlan,
                  });
            return reclaimed.value;
          });
          if (result.deleted) {
            markCommitted();
            for (const plan of prepared.entryPlans) {
              if (exceedsInlineSessionStateDeletion(plan.snapshot)) {
                detachedSessionIds.add(plan.sessionId);
              }
            }
            if (committedDatabaseIdentity === undefined) {
              throw new Error("Committed session deletion omitted its database identity");
            }
            publishCommittedSessionEntryRemoval(
              resolved.agentId,
              committedDatabaseIdentity,
              prepared.current.entry.sessionId,
              prepared.targetSnapshot.map((row) => row.sessionKey),
            );
            await settleReceipts(execution ? () => execution.assertCurrent() : undefined);
          }
          result.archivedTranscripts = await publishSessionStateArchives(
            resolved,
            result.archivedTranscripts,
          );
          emitArchivedTranscriptUpdates(result.archivedTranscripts);
          result.archivedTranscripts.push(...historicalArchivedTranscripts);
          return result;
        },
        {
          additionalIdentities: prepared.admissionSessionIds,
          receiptsOnCommit: {
            // Lookup rejects multiple live rows. Every alias names the same generation.
            generations: target.storeKeys.map((sessionKey) => ({
              agentId: resolved.agentId,
              sessionKey,
              sessionId: prepared.current.entry.sessionId,
              lifecycleRevision: prepared.current.entry.lifecycleRevision ?? null,
            })),
          },
        },
      );
    });
  } finally {
    await execution?.release();
  }
}

export async function finishInterruptedSessionPurges(
  target: { agentId: string; storePath: string },
  assertCurrent: () => void,
): Promise<void> {
  await withPreparedSqliteScope({ ...target, sessionKey: "" }, (prepared) =>
    finishDeletedSessionState(toDatabaseOptions(captureLifecycleDatabaseScope(prepared)), {
      assertCurrent,
    }),
  );
}

export async function recoverSessionDeletionArchives(
  target: { agentId: string; storePath: string; canonicalKey: string; storeKeys: string[] },
  assertCurrent: () => void,
): Promise<SessionLifecycleArchivedTranscript[]> {
  return withPreparedSqliteScope({ ...target, sessionKey: "" }, (prepared) =>
    publishSessionStateArchives(captureLifecycleDatabaseScope(prepared), [], assertCurrent, [
      ...new Set([target.canonicalKey, ...target.storeKeys]),
    ]),
  );
}

export async function deleteSessionEntryLifecycle(
  params: DeleteSessionEntryLifecycleParams,
): Promise<DeleteSessionEntryLifecycleResult> {
  return await removeDeletedSessionSpillFiles(
    params,
    await (deleteMemorySessionEntryLifecycle(params) ??
      deleteSqliteSessionEntryLifecycleInternal(params, false)),
  );
}

async function removeDeletedSessionSpillFiles(
  params: DeleteSessionEntryLifecycleParams,
  result: DeleteSessionEntryLifecycleResult,
): Promise<DeleteSessionEntryLifecycleResult> {
  const agentId = parseAgentSessionKey(params.target.canonicalKey)?.agentId ?? params.agentId;
  if (!result.deleted || !agentId) {
    return result;
  }
  for (const sessionId of new Set(
    result.archivedTranscripts.map((archived) => archived.sessionId),
  )) {
    await removeSpillFiles({ agentId, sessionId }).catch((error: unknown) =>
      createSubsystemLogger("session-sqlite").warn(
        `tool output cleanup failed for a deleted session: ${String(error)}`,
      ),
    );
  }
  return result;
}

export async function deleteDiskBudgetSessionEntryLifecycle(
  params: DeleteSessionEntryLifecycleParams,
  resolved: ResolvedSqliteScope,
): Promise<DeleteSessionEntryLifecycleResult> {
  const targetScope = captureLifecycleDatabaseScope({
    ...resolved,
    agentId: resolveSqliteAgentId({
      scopedAgentId: params.agentId ?? parseAgentSessionKey(params.target.canonicalKey)?.agentId,
      storeAgentId: resolved.databaseAgentId ?? resolved.agentId,
      storeShared: resolved.databaseAgentId !== undefined,
    }),
  });
  const detached: DetachedSessionStates = {
    databaseOptions: toDatabaseOptions(targetScope),
    sessionIds: new Set(),
  };
  const result = await removeDeletedSessionSpillFiles(
    params,
    await withCommittedHistoryMaintenance(
      { ...params, env: targetScope.env },
      (recordCommit, markCommitted) =>
        deleteSqliteSessionEntryLifecycleLocked(
          targetScope,
          params,
          false,
          undefined,
          recordCommit,
          markCommitted,
          detached.sessionIds,
        ),
      { scheduleNext: false, detached },
    ),
  );
  return detached.failed ? { ...result, historyPending: true } : result;
}

export async function rollbackAgentHarnessSessionEntryLifecycle(
  params: DeleteSessionEntryLifecycleParams & { expectedEntry: SessionEntry },
): Promise<DeleteSessionEntryLifecycleResult> {
  const hasExactTarget =
    params.target.storeKeys.length === 1 &&
    params.target.storeKeys[0] === params.target.canonicalKey;
  const expectedEntryError = resolveAgentHarnessSessionStoreEntryError(
    params.target.canonicalKey,
    params.expectedEntry,
  );
  if (
    !hasExactTarget ||
    expectedEntryError ||
    !isValidAgentHarnessSessionStoreEntry(params.target.canonicalKey, params.expectedEntry)
  ) {
    throw new Error(expectedEntryError ?? MODEL_SELECTION_LOCK_REMOVAL_MESSAGE);
  }
  return (
    deleteMemorySessionEntryLifecycle(params, true) ??
    deleteSqliteSessionEntryLifecycleInternal(params, true)
  );
}

export async function rollbackPluginOwnedSessionEntryLifecycle(
  params: DeleteSessionEntryLifecycleParams & {
    expectedEntry: SessionEntry;
    expectedPluginOwnerId: string;
  },
): Promise<DeleteSessionEntryLifecycleResult> {
  const expectedEntry = params.expectedEntry;
  const validPluginOwner = normalizeOptionalString(expectedEntry.pluginOwnerId);
  const expectedPluginOwner = normalizeOptionalString(params.expectedPluginOwnerId);
  if (
    isAgentHarnessSessionKey(params.target.canonicalKey) ||
    expectedEntry.agentHarnessId !== undefined ||
    expectedEntry.modelSelectionLocked !== true ||
    !validPluginOwner ||
    validPluginOwner !== expectedPluginOwner
  ) {
    throw new Error(MODEL_SELECTION_LOCK_REMOVAL_MESSAGE);
  }
  return (
    deleteMemorySessionEntryLifecycle(params, true) ??
    deleteSqliteSessionEntryLifecycleInternal(params, true, expectedPluginOwner)
  );
}
