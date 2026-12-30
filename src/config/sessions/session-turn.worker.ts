import { isDeepStrictEqual } from "node:util";
import {
  sqliteSessionIdWriteScope,
  withoutSqliteDatabaseWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import {
  getSqliteReadScopeRevision,
  runSqliteReadOperationSync,
} from "../../infra/sqlite-schema-facts.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import {
  readQualifiedSessionEntryRow,
  readSessionKeyBySessionIdInDatabase,
  type ResolvedSessionEntryRow,
} from "./session-accessor.sqlite-entry-read.js";
import {
  hasSessionPendingInputAppend,
  readSessionPendingInputWorkerReceipt,
  runWithSessionPendingInputWorkerCustody,
} from "./session-accessor.sqlite-pending-inputs.js";
import { prepareSessionEntryReplacementPublication } from "./session-accessor.sqlite-replacement-publication.js";
import { readTranscriptMessageByScopedIdempotencyKey } from "./session-accessor.sqlite-transcript-identity.js";
import { readCommittedTranscriptMessageSequence } from "./session-accessor.sqlite-transcript-sequences.js";
import {
  readTranscriptContextStateInTransaction,
  readTranscriptContextVersionInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import type { ResolvedSessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import { sessionActorWriteKeys } from "./session-actor-command.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import { transferSessionEntryWorkerCandidate } from "./session-entry-patch.worker.js";
import type { SessionEntryWritePostimages } from "./session-entry-write-postimage.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import { readSessionPendingInputAuthorityFacts } from "./session-pending-input-authority.kernel.js";
import { readSessionSourceValidation } from "./session-source-predicate.worker.js";
import {
  createSessionTranscriptTurnKernel,
  sqliteSessionTranscriptTurnRebound,
} from "./session-turn.kernel.js";
import type {
  SessionTurnCommitted,
  SessionTurnGroupCommitted,
  SessionTurnPlan,
} from "./session-turn.types.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import type { SessionEntry } from "./types.js";

let voiceKernel: typeof import("../../talk/client-voice-session-write.kernel.js") | undefined;
export async function prepareVoiceTranscriptCommit() {
  voiceKernel ??= await import("../../talk/client-voice-session-write.kernel.js");
}

function inCustody<T>(
  input: SessionTurnPlan,
  context: AgentWorkerOperationContext,
  run: () => T,
  readEntry?: () => Parameters<typeof readSessionPendingInputAuthorityFacts>[3],
): T {
  return input.custody
    ? runWithSessionPendingInputWorkerCustody(
        input.custody,
        input.relocation,
        () =>
          context.admit("transaction", {
            kind: "session-turn-custody",
            authority: input.custody!.preparedAuthority
              ? readSessionPendingInputAuthorityFacts(
                  context.open(),
                  input.custody!.sessionKey,
                  input.custody!.agentId,
                  readEntry?.(),
                )
              : undefined,
          }),
        run,
      ).value
    : run();
}

export function prepareSessionTurn(
  requested: SessionTurnPlan,
  context: AgentWorkerOperationContext,
  incarnation?: string,
  resident?: SessionActorStoredState,
) {
  let input = requested;
  const database = context.open();
  let runtimeTarget: ResolvedSessionTranscriptRuntimeTarget | undefined;
  const readPreparation = input.custody?.preparedAuthority
    ? runSqliteReadSnapshotSync
    : runSqliteReadOperationSync;
  const prepared = readPreparation(database.db, () => {
    let runtimeSelection: ReturnType<typeof readQualifiedSessionEntryRow>;
    if (input.options.resolveRuntimeTarget) {
      const persistedKey = resident
        ? resident.window?.session_key
        : readSessionKeyBySessionIdInDatabase(database, input.options.expectedSessionId);
      runtimeSelection = resident
        ? resident.entryRows.get(input.sessionKey)
        : readQualifiedSessionEntryRow(database, input.agentId, persistedKey ?? input.sessionKey, {
            allowCanonicalMove: !persistedKey,
          });
      runtimeTarget = {
        agentId: input.agentId,
        sessionId: input.options.expectedSessionId,
        sessionKey: persistedKey ?? runtimeSelection?.row.session_key ?? input.sessionKey,
        storePath: context.options.path,
        selectedSessionId: runtimeSelection?.entry?.sessionId ?? null,
        selectedLifecycleRevision: runtimeSelection?.entry?.lifecycleRevision ?? null,
      };
      input = {
        ...input,
        sessionKey: runtimeTarget.sessionKey,
        options: {
          ...input.options,
          selectedSessionId: runtimeTarget.selectedSessionId,
          selectedLifecycleRevision: runtimeTarget.selectedLifecycleRevision,
          sessionFile: runtimeTarget.sessionKey,
        },
      };
    }
    const scope = {
      agentId: input.agentId,
      path: context.options.path,
      sessionKey: input.sessionKey,
      sessionId: input.options.expectedSessionId,
    };
    const kernel = createSessionTranscriptTurnKernel(scope, input.options);
    const selected = input.options.resolveRuntimeTarget
      ? runtimeSelection?.entry
        ? { entry: runtimeSelection.entry, row: runtimeSelection.row }
        : undefined
      : kernel.readEntry(database);
    const revision = getSqliteReadScopeRevision(database.db);
    const ownerSourceValidation = input.ownerSources?.length
      ? readSessionSourceValidation(
          database,
          input.ownerSources,
          incarnation,
          new Map([[scope.sessionKey, selected?.entry]]),
        )
      : undefined;
    if (ownerSourceValidation?.refusedSource) {
      return { refusedOwnerSource: ownerSourceValidation.refusedSource };
    }
    const result = kernel.resolveExpectedEntry(selected)
      ? undefined
      : sqliteSessionTranscriptTurnRebound(selected, input.options.sessionFile);
    const transcriptState =
      !result && input.options.messages.length
        ? resident
          ? { version: resident.hot.transcript.version, coldArchive: undefined }
          : readTranscriptContextStateInTransaction(database, scope.sessionId)
        : undefined;
    if (input.prepareColdTranscript && transcriptState?.coldArchive) {
      return {
        ownerSourceValidation,
        result: undefined,
        messages: [],
        coldArchive: transcriptState.coldArchive,
        version: undefined,
      };
    }
    const messages = result
      ? []
      : inCustody(
          input,
          context,
          () =>
            input.options.messages.map((append) => {
              const key = readMessageIdempotencyKey(append.message);
              return {
                pending: hasSessionPendingInputAppend(
                  database,
                  scope,
                  append.message,
                  resident?.pendingInputs,
                ),
                existing:
                  key &&
                  append.idempotencyLookup !== "caller-checked" &&
                  (!resident?.transcript.complete ||
                    append.idempotencyLookup === "scan-assistant" ||
                    [...resident.transcript.identities.values()].some(
                      (identity) => identity.message_idempotency_key === key,
                    ))
                    ? readTranscriptMessageByScopedIdempotencyKey(
                        database,
                        scope,
                        key,
                        append.idempotencyLookup,
                      )
                    : undefined,
              };
            }),
          () =>
            selected && revision
              ? { sessionKey: scope.sessionKey, entry: selected.entry, revision }
              : undefined,
        );
    return {
      ownerSourceValidation,
      result,
      messages,
      coldArchive: undefined,
      version: transcriptState?.version,
    };
  });
  return { ...prepared, ...(runtimeTarget ? { runtimeTarget } : {}) };
}

export function commitSessionTurn(input: SessionTurnPlan, context: AgentWorkerOperationContext) {
  return applySessionTurn(input, context, (database, candidate) =>
    transferSessionEntryWorkerCandidate(database, context.admit, candidate),
  );
}

function writeSessionTurn(
  input: SessionTurnPlan,
  context: AgentWorkerOperationContext,
  database: OpenClawAgentDatabase,
  onSelected?: (
    selected: ResolvedSessionEntryRow | undefined,
    scope: { sessionKey: string },
  ) => void,
  incarnation?: string,
) {
  let scope = {
    agentId: input.agentId,
    path: context.options.path,
    sessionKey: input.sessionKey,
    sessionId: input.options.expectedSessionId,
  };
  const transactionVersion = input.options.messages.some((append) => append.preparationVersion)
    ? { ...readTranscriptContextVersionInTransaction(database, scope.sessionId) }
    : undefined;
  const messages = input.options.messages.map((append, index) => ({
    ...append,
    ...(append.preparedMessage
      ? { prepareMessageAfterIdempotencyCheck: () => append.preparedMessage!.message }
      : {}),
    ...(append.freshGuard || append.preparedMessage
      ? {
          beforeFreshMessageCommit: () => {
            if (append.preparedMessage && !append.preparedMessage.prepared) {
              throw new SqliteTranscriptMutationConflictError(scope.sessionId);
            }
            if (
              append.preparationVersion &&
              !isDeepStrictEqual(append.preparationVersion, transactionVersion)
            ) {
              throw new SqliteTranscriptMutationConflictError(scope.sessionId);
            }
            if (append.freshGuard) {
              withoutSqliteDatabaseWriteScope(database.db, () =>
                context.admit("transaction", {
                  kind: "session-turn-fresh",
                  index,
                  sourceValidation: readSessionSourceValidation(
                    database,
                    append.sources,
                    incarnation,
                  ),
                }),
              );
            }
          },
        }
      : {}),
  }));
  const kernel = createSessionTranscriptTurnKernel(scope, {
    ...input.options,
    workerPrepared: true,
    messages,
  });
  let projectionNeedsReconcile = false;
  const committed = kernel.commit(
    database,
    messages,
    {
      scheduleProjectionReconcile: false,
      onProjectionReconcileNeeded: () => {
        projectionNeedsReconcile = true;
      },
    },
    (selected, selectedScope) => {
      scope = { ...scope, sessionKey: selectedScope.sessionKey };
      onSelected?.(selected, scope);
    },
  );
  return { committed, projectionNeedsReconcile, scope };
}

export function commitSessionTurnGroup(
  { turns }: { turns: readonly SessionTurnPlan[] },
  context: AgentWorkerOperationContext,
) {
  return context.writeTransaction(
    "session.transcript.append-turn-group",
    "Session turn group",
    (database) => {
      if (turns.some((turn) => turn.ownerSources?.length)) {
        context.admit("transaction", {
          kind: "session-turn-group-owners",
          sourceValidations: turns.map((turn) =>
            readSessionSourceValidation(database, turn.ownerSources),
          ),
        });
      }
      const previous = new Map<string, SessionEntry>();
      const current = new Map<string, SessionEntry>();
      const postimages: SessionEntryWritePostimages = new Map();
      const membershipInvalidatedKeys: string[] = [];
      const committedTurns = turns.map((turn): SessionTurnGroupCommitted["turns"][number] =>
        withSqliteDatabaseWriteScope(
          database.db,
          [turn.sessionKey, sqliteSessionIdWriteScope(turn.options.expectedSessionId)],
          () => {
            const { committed, projectionNeedsReconcile, scope } = writeSessionTurn(
              turn,
              context,
              database,
            );
            for (const [key, entry] of committed.identity?.previous ?? []) {
              if (!previous.has(key)) {
                previous.set(key, entry);
              }
            }
            for (const [key, entry] of committed.identity?.current ?? []) {
              current.set(key, entry);
            }
            for (const [key, postimage] of committed.postimages ?? []) {
              postimages.set(key, postimage);
            }
            if (committed.membershipChanged) {
              membershipInvalidatedKeys.push(scope.sessionKey);
            }
            return {
              kind: "session-turn",
              result: committed.result,
              projectionNeedsReconcile,
              sequences: committed.result.appendedMessages.map(
                readCommittedTranscriptMessageSequence,
              ),
            };
          },
        ),
      );
      const candidate: SessionTurnGroupCommitted = {
        kind: "session-turn-group",
        turns: committedTurns,
        publication: current.size
          ? prepareSessionEntryReplacementPublication(
              {
                previous,
                current,
                pendingArchiveRecovery: false,
                membershipInvalidatedKeys,
                maintenancePlans: [],
              },
              database,
              { captureFullFacts: true, postimages },
            )
          : undefined,
      };
      return transferSessionEntryWorkerCandidate(database, context.admit, candidate);
    },
    { messages: turns.reduce((count, turn) => count + turn.options.messages.length, 0) },
  );
}

export function applySessionTurn<T>(
  input: SessionTurnPlan,
  context: AgentWorkerOperationContext,
  publish: (
    database: ReturnType<AgentWorkerOperationContext["open"]>,
    candidate: SessionTurnCommitted,
  ) => T,
  incarnation?: string,
) {
  let selectedPostimage: Parameters<typeof readSessionPendingInputAuthorityFacts>[3];
  return inCustody(
    input,
    context,
    () =>
      context.writeTransaction(
        "session.transcript.append-turn",
        "Session turn",
        (database) =>
          withSqliteDatabaseWriteScope(
            database.db,
            [
              input.sessionKey,
              sqliteSessionIdWriteScope(input.options.expectedSessionId),
              ...(input.custody ? [input.custody.sessionKey] : []),
            ],
            () => {
              const { committed, projectionNeedsReconcile, scope } = writeSessionTurn(
                input,
                context,
                database,
                (selected, selectedScope) => {
                  const revision = getSqliteReadScopeRevision(database.db);
                  selectedPostimage =
                    selected && revision
                      ? { sessionKey: selectedScope.sessionKey, entry: selected.entry, revision }
                      : undefined;
                  if (input.ownerSources?.length) {
                    withoutSqliteDatabaseWriteScope(database.db, () =>
                      context.admit("transaction", {
                        kind: "session-turn-owner",
                        sourceValidation: readSessionSourceValidation(
                          database,
                          input.ownerSources,
                          incarnation,
                          new Map([[selectedScope.sessionKey, selected?.entry]]),
                        ),
                      }),
                    );
                  }
                },
                incarnation,
              );
              if (input.options.voiceTranscript && committed.result.appendedMessages.length === 1) {
                if (!voiceKernel) {
                  throw new Error("Voice transcript commit was not prepared");
                }
                committed.result.voiceSession = voiceKernel.mutateVoiceSessionInDatabase(database, {
                  ...input.options.voiceTranscript,
                  kind: "confirm",
                  now: Date.now(),
                });
              }
              const revision = getSqliteReadScopeRevision(database.db);
              const publication = committed.identity
                ? prepareSessionEntryReplacementPublication(
                    {
                      ...committed.identity,
                      pendingArchiveRecovery: false,
                      membershipInvalidatedKeys: committed.membershipChanged
                        ? [scope.sessionKey]
                        : [],
                      maintenancePlans: [],
                    },
                    database,
                    { captureFullFacts: true, postimages: committed.postimages },
                  )
                : undefined;
              const custodyEntry =
                input.custody &&
                revision &&
                getSqliteReadScopeRevision(database.db) === revision &&
                publication?.current.get(input.custody.sessionKey);
              const candidate: SessionTurnCommitted = {
                kind: "session-turn",
                result: committed.result,
                projectionNeedsReconcile,
                sequences: committed.result.appendedMessages.map(
                  readCommittedTranscriptMessageSequence,
                ),
                custody: readSessionPendingInputWorkerReceipt(database),
                authority:
                  input.custody?.preparedAuthority &&
                  input.custody.databasePath ===
                    (readOpenClawAgentDatabaseIdentity(database).canonicalPath || database.path)
                    ? readSessionPendingInputAuthorityFacts(
                        database,
                        input.custody.sessionKey,
                        input.custody.agentId,
                        custodyEntry && revision
                          ? { sessionKey: input.custody.sessionKey, entry: custodyEntry, revision }
                          : undefined,
                      )
                    : undefined,
                publication,
              };
              if (incarnation && candidate.publication?.source) {
                Object.assign(candidate.publication.source, {
                  identity: incarnation,
                  incarnation,
                });
              }
              return withoutSqliteDatabaseWriteScope(database.db, () =>
                publish(database, candidate),
              );
            },
          ),
        { messages: input.options.messages.length },
        false,
        sessionActorWriteKeys(input.sessionKey, input),
      ),
    () => selectedPostimage,
  );
}
