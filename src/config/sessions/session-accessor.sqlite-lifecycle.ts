import { isMainThread } from "node:worker_threads";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { removeSpillFiles } from "../../agents/sessions/tools/private-temp-file.js";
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
} from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseExecutionFileIdentity } from "../../state/openclaw-agent-execution-contract.js";
import {
  captureOpenClawAgentDatabaseExecution,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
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
import { hasOnlyEmptyCurrentGeneration } from "./session-accessor.sqlite-deletion-plan.js";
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
import { deleteSessionEntryInWorker } from "./session-entry-deletion.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { assertCapturedSessionEntryReadSource } from "./session-entry-read-source.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import { kickSessionHistoryDiskBudgetMaintenance } from "./session-history-eviction.js";
import { prepareMessageCutLocalWorkspace } from "./session-message-cut-local-workspace.js";
import { resetSessionEntryInWorker } from "./session-reset.js";
import { applySessionResetInDatabase } from "./session-reset.kernel.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

// Single-target lifecycle owner: reset, guarded delete, and trusted rollback.

/** Refuse unsafe provisioning rollback before it can cancel native work. */
export function inspectSessionEntryEmptyHistory(params: {
  source: CapturedSessionEntryReadSource;
  expectedLifecycleRevision: string;
  expectedSessionId: string;
  expectedUpdatedAt: number;
  target: DeleteSessionEntryLifecycleParams["target"];
}): boolean {
  const { source } = params;
  const inspected = withOpenClawAgentDatabaseReadOnly(
    (database) => {
      assertCapturedSessionEntryReadSource(source, database);
      const entry = readLifecycleTargetSnapshot(database, params.target)[0]?.entry;
      return (
        entry?.sessionId === params.expectedSessionId &&
        entry.lifecycleRevision === params.expectedLifecycleRevision &&
        entry.updatedAt === params.expectedUpdatedAt &&
        hasOnlyEmptyCurrentGeneration(database, entry, params.target)
      );
    },
    { agentId: source.agentId, path: source.path },
    { snapshot: true },
  );
  return inspected.found && inspected.value;
}

function collectControllerIdentities(storePath: string): string[] {
  return [...(collectSessionControllerTargets(undefined, storePath).get(storePath) ?? [])];
}

async function withCommittedHistoryMaintenance<T>(
  { agentId, env, storePath }: { agentId?: string; env?: NodeJS.ProcessEnv; storePath: string },
  run: (
    recordCommit: (database: OpenClawAgentDatabase) => void,
    markCommitted: () => void,
  ) => Promise<T>,
  options: { scheduleNext?: boolean } = {},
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
    // A partial commit still needs maintenance, but only after archive publication and
    // lifecycle-owner cleanup finish. Rejected preparation or rollback creates no pressure.
    if (committed && options.scheduleNext !== false) {
      kickSessionHistoryDiskBudgetMaintenance({ agentId, env, storePath, force: true });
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
    // Reset must not erase the only durable receipt of an interrupted history cut.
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
              // Reset only advances the live entry and route. Historical rows stay searchable;
              // disk-budget cleanup owns durable extraction before reclaiming them.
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
  return withPreparedSqliteScope(target, (prepared) => {
    const resolved = captureLifecycleDatabaseScope(prepared);
    return withCommittedHistoryMaintenance(
      { ...params, env: resolved.env },
      async (recordCommit, markCommitted) =>
        deleteSqliteSessionEntryLifecycleLocked(
          resolved,
          params,
          allowLockedEntryRemoval,
          expectedPluginOwnerId,
          recordCommit,
          markCommitted,
        ),
    );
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
  // An opened alias already selected its native owner; later retargeting cannot redirect this deletion.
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
  // Exact metadata removals already carry their expected row. The deletion
  // transaction compares it once; transcript reclamation still needs planning.
  const metadataTarget =
    execution &&
    !params.archiveTranscript &&
    !params.deleteTranscriptWithoutArchive &&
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
      // Planning already admitted this owner; archive requests must share its physical spelling.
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
            }
            // Publish each committed generation immediately: a later archive or
            // transaction failure aborts the deletion, and observers must still see
            // the removals that already happened (retry completes the remainder).
            const publishedGeneration = await publishSessionStateArchives(
              resolved,
              archivedGeneration.archivedTranscripts,
            );
            emitArchivedTranscriptUpdates(publishedGeneration);
            historicalArchivedTranscripts.push(...publishedGeneration);
          }

          // Archive materialization is the expensive phase. It must run between short
          // writer-lane sections so unrelated writes to this store can keep progressing.
          let committedDatabaseIdentity: string | symbol | undefined;
          const result = await runExclusiveSqliteSessionReclamation(async () => {
            const materializedPlans = await materializeSessionStateDeletePlans(prepared.entryPlans);
            const diagnostics: SqliteSessionReclamationDiagnostics = {};
            // The reclamation transaction rereads the exact target immediately before mutation.
            const reclamationPlan: SqliteSessionReclamationPlan = {
              databaseOptions: resolveSessionReclamationDatabaseOptions(databaseOptions),
              deleteParams: prepareReclamationDeleteParams(params),
              kind: "entry",
              materializedPlans,
              preparedTargetSnapshot: prepared.targetSnapshot,
            };
            const onWorkerResult = (_result: unknown, databaseIdentity: string | symbol) => {
              committedDatabaseIdentity = databaseIdentity;
            };
            // Empty state needs no reclamation connection; the writer still validates its snapshots.
            const reclaimed =
              execution &&
              materializedPlans.every(
                ({ snapshot }) =>
                  snapshot.lastSeq === null &&
                  snapshot.trajectoryLastSeq === null &&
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
            if (committedDatabaseIdentity === undefined) {
              throw new Error("Committed session deletion omitted its database identity");
            }
            // The deletion is committed; observers must invalidate even if receipt cleanup fails.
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
          // Historical generations were emitted per commit above; merge them into
          // the result after the final emit so callers still see every archive.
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

/** Finish only committed deletion archive exports; this cannot remove a live entry. */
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

/**
 * Full tool outputs belong to a transcript: each transcript this deletion archived (removed),
 * current or historical, takes its folder with it. A transcript another row still references
 * (a cron continuation shares its session id with the stable row) is not archived, so its files
 * stay. Deletions that remove a transcript without archiving it leave the files to the OS temp
 * cleanup.
 */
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

/** Disk-budget owner: delete one exact archived row without recursively scheduling another pass. */
export async function deleteDiskBudgetSessionEntryLifecycle(
  params: DeleteSessionEntryLifecycleParams,
  resolved: ResolvedSqliteScope,
): Promise<DeleteSessionEntryLifecycleResult> {
  // A shared store lends its physical owner, not the victim's logical identity.
  // Validate against captured ownership so a custom selector cannot retarget cleanup.
  const targetScope = captureLifecycleDatabaseScope({
    ...resolved,
    agentId: resolveSqliteAgentId({
      scopedAgentId: params.agentId ?? parseAgentSessionKey(params.target.canonicalKey)?.agentId,
      storeAgentId: resolved.databaseAgentId ?? resolved.agentId,
      storeShared: resolved.databaseAgentId !== undefined,
    }),
  });
  return await removeDeletedSessionSpillFiles(
    params,
    await withCommittedHistoryMaintenance(
      { ...params, env: targetScope.env },
      async (recordCommit, markCommitted) =>
        await deleteSqliteSessionEntryLifecycleLocked(
          targetScope,
          params,
          false,
          undefined,
          recordCommit,
          markCommitted,
        ),
      { scheduleNext: false },
    ),
  );
}

/** Rolls back one exact locked row created by failed trusted harness initialization. */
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

/** Rolls back one exact locked CLI row created by a failed plugin initializer. */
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
