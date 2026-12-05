import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import {
  readSqliteDatabasePendingScopedWriteToken,
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
  withoutSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../../infra/sqlite-post-commit.js";
import { readSqliteNativeMutationRevision } from "../../infra/sqlite-schema-facts.js";
import {
  assertTransactionUsable,
  runSqliteImmediateTransactionSync,
} from "../../infra/sqlite-transaction.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  type SqliteWorkerCommand,
} from "../../infra/sqlite-worker-contract.js";
import {
  captureSessionRowChanges,
  type SessionRowChange,
} from "../../sessions/session-row-changes.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import { readStagedConversationPublications } from "./session-accessor.sqlite-conversation-publication.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import { captureSessionEntrySnapshot } from "./session-accessor.sqlite-entry-snapshot.js";
import { projectSessionActorAuthority } from "./session-actor-command.js";
import { initializeSessionActorContextStats } from "./session-actor-context-stats.worker.js";
import type {
  SessionActorAuthorityFacts,
  SessionActorOperations,
  SessionActorOutcome,
  SessionActorPhase,
  SessionActorTarget,
} from "./session-actor-contract.js";
import { observeSessionActorCommand } from "./session-actor-diagnostics.js";
import {
  registerSessionActorEntryPatchOwner,
  registerSessionActorParticipantOwner,
} from "./session-actor-entry-publication.worker.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import {
  hydrateSessionActorState,
  projectSessionActorHotState,
} from "./session-actor-hydration.worker.js";
import { replaceSessionActorParticipants } from "./session-actor-participants.js";
import { transcriptPayloadBytes } from "./session-actor-payload-bytes.js";
import {
  applySessionActorPhase,
  applyPreparedSessionActorAdoption,
  deferSessionActorOutcome,
  SessionActorStaleStateError,
} from "./session-actor-phase.worker.js";
import {
  createSessionActorCommittedOutcome,
  projectSessionActorCommittedOutcome,
} from "./session-actor-receipt.js";
import { createSessionActorResidency } from "./session-actor-residency.worker.js";
import {
  forkSessionActorStoredState,
  readSessionActorTransactionState,
  replaceSessionActorStoredEntry,
  withSessionActorTransactionState,
} from "./session-actor-transaction.js";
import { registerSessionActorTranscriptRewriteOwner } from "./session-actor-transcript-publication.worker.js";
import { captureSessionEntryMetadataReceipts } from "./session-entry-metadata-receipt.js";
import { readSessionEntryPatchPredicate } from "./session-entry-patch-guard.js";
import type { SessionEntryWritePostimages } from "./session-entry-write-postimage.js";
import { sessionMemberAccessFacts } from "./session-member-access-facts.js";
import type { SessionParticipantRecord } from "./session-membership-facts.types.js";
import { readStagedSessionTranscriptAuthority } from "./session-transcript-authority.js";
import { prepareSessionTurnRoutingDependencies } from "./session-turn-predicate.js";
import type { SessionTurnPlan } from "./session-turn.types.js";
import { prepareSessionTurn, prepareVoiceTranscriptCommit } from "./session-turn.worker.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";

type Command = SqliteWorkerCommand<SessionActorOperations>;

function errorFacts(error: unknown) {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: "Error", message: "Session actor command failed" };
}

/**
 * Write receipts are process-local, so a transcript row committed by another process (for
 * example `openclaw message send` mirroring a direct Slack delivery into the running turn's
 * thread) leaves a resident's token current while its rawSeq is behind storage. The resident
 * then allocates a seq that is already taken. Resident reuse stays read-free; only the
 * resulting collision pays for re-hydration.
 */
function isTranscriptSeqCollision(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes(
      "UNIQUE constraint failed: transcript_events.session_id, transcript_events.seq",
    )
  );
}

/** One instance belongs to the already serialized physical agent execution worker. */
export function createSessionActorWorker(
  context: AgentWorkerOperationContext,
  physicalIdentity: () => SessionActorTarget["database"],
) {
  const residents = createSessionActorResidency();
  const pendingStates = new Map<string, SessionActorStoredState>();
  let closed = false;
  const scopes = (target: SessionActorTarget, sessionIds: readonly string[] = []) => [
    ...collectSessionEntryLookupKeys(target.sessionKey),
    ...sessionIds.map(sqliteSessionIdWriteScope),
  ];
  const token = (
    database: Pick<OpenClawAgentDatabase, "db">,
    target: SessionActorTarget,
    sessionIds?: readonly string[],
  ) => readSqliteDatabaseScopedWriteToken(database.db, scopes(target, sessionIds));
  const retainedState = (database: Pick<OpenClawAgentDatabase, "db">, sessionKey: string) => {
    if (closed) {
      return undefined;
    }
    const pending = database.db.isTransaction ? pendingStates.get(sessionKey) : undefined;
    if (pending) {
      return pending.hot.writeToken ===
        readSqliteDatabasePendingScopedWriteToken(
          database.db,
          scopes(pending.hot.target, pending.hot.dependencySessionIds),
        )
        ? pending
        : undefined;
    }
    const resident = residents.get(sessionKey);
    return resident &&
      resident.hot.writeToken ===
        readSqliteDatabasePendingScopedWriteToken(
          database.db,
          scopes(resident.hot.target, resident.hot.dependencySessionIds),
        )
      ? resident
      : undefined;
  };
  const stageResidentState = (
    database: Pick<OpenClawAgentDatabase, "db">,
    working: SessionActorStoredState,
  ) => {
    const sessionKey = working.hot.target.sessionKey;
    const previousPending = pendingStates.get(sessionKey);
    return stageSqliteTransactionState(sqlPublicationAnchor(database.db), {
      stage: () => pendingStates.set(sessionKey, working),
      rollback() {
        if (previousPending) {
          pendingStates.set(sessionKey, previousPending);
        } else {
          pendingStates.delete(sessionKey);
        }
      },
      commit() {
        residents.remember(working);
        pendingStates.delete(sessionKey);
      },
      invalidate() {
        pendingStates.delete(sessionKey);
        residents.drop(sessionKey);
      },
    });
  };
  const prepareParticipantUpdate = (
    database: Pick<OpenClawAgentDatabase, "db">,
    sessionKey: string,
    singleStatement = false,
  ) => {
    const transaction = readSessionActorTransactionState(database, { sessionKey });
    if (transaction?.hot.target.sessionKey === sessionKey) {
      return {
        version: transaction.hot.version,
        publish: (participants: SessionParticipantRecord[]) => {
          replaceSessionActorParticipants(transaction, participants);
        },
      };
    }
    const before = retainedState(database, sessionKey);
    if (!before) {
      return undefined;
    }
    const version = { ...before.hot.version, sequence: before.hot.version.sequence + 1 };
    return {
      version,
      publish: (participants: SessionParticipantRecord[]) => {
        const working = forkSessionActorStoredState(before);
        replaceSessionActorParticipants(working, participants);
        working.hot.version = version;
        if (singleStatement) {
          stageSqliteTransactionState(sqlPublicationAnchor(database.db), {
            commit() {
              const committedToken = token(
                database,
                working.hot.target,
                working.hot.dependencySessionIds,
              );
              if (committedToken === undefined) {
                throw new Error("Session actor lost its committed participant revision");
              }
              working.hot.writeToken = committedToken;
              residents.remember(working);
            },
            invalidate: () => residents.drop(sessionKey),
          });
          return;
        }
        const pendingToken = readSqliteDatabasePendingScopedWriteToken(
          database.db,
          scopes(working.hot.target, working.hot.dependencySessionIds),
        );
        if (pendingToken === undefined) {
          return;
        }
        working.hot.writeToken = pendingToken;
        stageResidentState(database, working);
      },
    };
  };
  const registerParticipantOwner = (database: OpenClawAgentDatabase) =>
    registerSessionActorParticipantOwner(database, {
      read: (opened, sessionKey) => retainedState(opened, sessionKey)?.hot.participants,
      prepare: prepareParticipantUpdate,
    });
  const prepareEntryPatch = (database: OpenClawAgentDatabase, sessionKey: string) => {
    const before = retainedState(database, sessionKey);
    const selected = before?.entryRows.get(sessionKey);
    if (!before?.hot.entry || !selected) {
      return undefined;
    }
    const previousEntry = before.hot.entry;
    const publish = (
      postimages: SessionEntryWritePostimages,
      publication: SessionEntryReplacementPublication,
    ) => {
      const postimage = postimages.get(sessionKey);
      if (
        !postimage ||
        postimage.entry.sessionId !== previousEntry.sessionId ||
        postimage.entry.lifecycleRevision !== previousEntry.lifecycleRevision
      ) {
        return;
      }
      const working = forkSessionActorStoredState(before);
      replaceSessionActorStoredEntry(working, sessionKey, {
        entry: postimage.entry,
        row: {
          ...postimage.row,
          member_ids_json: postimage.sideTables.memberIdsJson,
          member_access_json: postimage.sideTables.memberAccessJson,
          board_present: postimage.sideTables.hasBoard ? 1 : 0,
        },
        window: postimage.window,
      });
      working.hasBoard = working.hot.hasBoard = postimage.sideTables.hasBoard;
      working.hot.version = { ...before.hot.version, sequence: before.hot.version.sequence + 1 };
      const pendingToken = readSqliteDatabasePendingScopedWriteToken(
        database.db,
        scopes(working.hot.target, working.hot.dependencySessionIds),
      );
      if (pendingToken === undefined) {
        return;
      }
      working.hot.writeToken = pendingToken;
      if (stageResidentState(database, working)) {
        // The synchronous transfer shares the publication's canonical entry, including snapshots.
        publication.actorPostimages = new Map([
          [sessionKey, { ...working.hot, entry: postimage.entry }],
        ]);
      }
    };
    return {
      snapshot: () =>
        captureSessionEntrySnapshot({
          entry: structuredClone(previousEntry),
          row: {
            ...selected.row,
            window: before.window ? structuredClone(before.window) : null,
            member_ids_json: JSON.stringify(before.hot.members.map((member) => member.identityId)),
            member_access_json: JSON.stringify(sessionMemberAccessFacts(before.hot.members)),
            board_present: before.hasBoard ? 1 : 0,
            transcriptWatermark: {
              sessionId: previousEntry.sessionId,
              ...before.hot.transcript.watermark,
            },
          },
        }),
      readPredicate: (predicate: Parameters<typeof readSessionEntryPatchPredicate>[2]) =>
        withSessionActorTransactionState(database, before, () =>
          readSessionEntryPatchPredicate(database, sessionKey, predicate, {
            sessionId: previousEntry.sessionId,
            watermark: before.hot.transcript.watermark,
          }),
        ),
      publish,
    };
  };
  const registerTranscriptRewriteOwner = (database: OpenClawAgentDatabase) =>
    registerSessionActorTranscriptRewriteOwner(database, {
      read(opened, scope) {
        // Active actor mutations consume their working facts through the transaction kernels.
        if (readSessionActorTransactionState(opened)) {
          return undefined;
        }
        return retainedState(opened, scope.sessionKey);
      },
      rewrite(opened, rewrite, run) {
        const before = residents.get(rewrite.sessionKey);
        if (
          closed ||
          readSessionActorTransactionState(opened) ||
          before?.hot.entry?.sessionId !== rewrite.sessionId ||
          before.hot.writeToken !==
            readSqliteDatabasePendingScopedWriteToken(
              opened.db,
              scopes(before.hot.target, before.hot.dependencySessionIds),
            )
        ) {
          return run();
        }
        const working = forkSessionActorStoredState(before);
        working.hot.version = { ...before.hot.version, sequence: before.hot.version.sequence + 1 };
        return withSessionActorTransactionState(opened, working, run, (authority) => {
          initializeSessionActorContextStats(opened, working);
          working.hot = projectSessionActorHotState(working);
          const pendingToken = readSqliteDatabasePendingScopedWriteToken(
            opened.db,
            scopes(working.hot.target, working.hot.dependencySessionIds),
          );
          if (pendingToken === undefined) {
            return authority;
          }
          working.hot.writeToken = pendingToken;
          const mutationRevision = readSqliteNativeMutationRevision(opened.db);
          if (
            !stageSqliteTransactionState(sqlPublicationAnchor(opened.db), {
              commit() {
                // A later nested writer must not install this intermediate transcript.
                if (readSqliteNativeMutationRevision(opened.db) === mutationRevision) {
                  residents.remember(working);
                } else {
                  residents.drop(rewrite.sessionKey);
                }
              },
              invalidate: () => residents.drop(rewrite.sessionKey),
            })
          ) {
            return authority;
          }
          return {
            ...authority,
            actorRewrite: structuredClone({
              before: before.hot.transcript.version,
              postimage: working.hot,
              rows: rewrite.rows,
            }),
          };
        });
      },
    });
  const requireTarget = (target: SessionActorTarget) => {
    const current = physicalIdentity();
    const requested = target.database;
    const matches =
      current.kind === "file" &&
      requested.kind === "file" &&
      current.physicalIdentity === requested.physicalIdentity &&
      current.birthtime === requested.birthtime &&
      current.nativeLocation === requested.nativeLocation;
    if (closed || !matches) {
      throw new Error("Session actor lost its physical database owner");
    }
  };
  const read = (
    database: OpenClawAgentDatabase,
    target: SessionActorTarget,
  ): SessionActorStoredState => {
    const resident = residents.get(target.sessionKey);
    const currentToken = token(database, target, resident?.hot.dependencySessionIds);
    if (!currentToken) {
      // The shared fence can belong to another session; retain this preimage privately.
      throw new Error("Session actor has an unsettled database writer");
    }
    if (resident?.hot.writeToken === currentToken) {
      residents.touch(target.sessionKey);
      return resident;
    }
    residents.drop(target.sessionKey);
    const hydrated = hydrateSessionActorState(
      database,
      target,
      { epoch: randomUUID(), sequence: 0 },
      currentToken,
      resident,
    );
    const hydratedToken = token(database, target, hydrated.hot.dependencySessionIds);
    // Hydration is synchronous in the serialized execution owner.
    hydrated.hot.writeToken = hydratedToken!;
    residents.remember(hydrated);
    return hydrated;
  };
  return {
    prepareTurn(input: SessionTurnPlan) {
      const database = context.open();
      const resident = retainedState(database, input.sessionKey);
      // Only the exact current window proves runtime selection. Moved, cold, or
      // evicted sessions retain canonical preparation, without hydrating an actor.
      const reusable =
        input.options.resolveRuntimeTarget &&
        !input.options.sessionTurnMutation &&
        resident?.hot.entry?.sessionId === input.options.expectedSessionId &&
        resident.window?.session_id === input.options.expectedSessionId &&
        resident.window.session_key === input.sessionKey &&
        resident.entryRows.get(input.sessionKey) &&
        !resident.transcript.coldArchive;
      return prepareSessionTurn(input, context, undefined, reusable ? resident : undefined);
    },
    async prepare(command: Command) {
      if (command.type === "session.actor.read") {
        return;
      }
      if ("turn" in command.input && command.input.turn) {
        await prepareSessionTurnRoutingDependencies(
          command.input.turn.options.sessionTurnMutation?.routingPredicate,
        );
        if (command.input.turn.options.voiceTranscript) {
          await prepareVoiceTranscriptCommit();
        }
      }
    },
    execute(command: Command): SessionActorOperations[keyof SessionActorOperations]["output"] {
      // SAFETY: Every command in the closed operations union uses this prefix and a phase or read suffix.
      const phase = command.type.slice("session.actor.".length) as SessionActorPhase | "read";
      const observed = observeSessionActorCommand(phase);
      const target = command.input.target;
      let database: OpenClawAgentDatabase | undefined;
      let committed = false;
      let stale: Extract<SessionActorOutcome<never>, { kind: "stale-version" }> | undefined;
      try {
        requireTarget(target);
        if (command.type === "session.actor.read") {
          database = context.open();
          registerSessionActorEntryPatchOwner(database, prepareEntryPatch);
          registerParticipantOwner(database);
          registerTranscriptRewriteOwner(database);
          const before = read(database, target);
          context.admit("transaction", {
            kind: "session-actor-admission",
            snapshot: { target: before.hot.target, entry: before.hot.entry },
          });
          observed.settled("read");
          return structuredClone(before.hot);
        }
        const payloadBytes = transcriptPayloadBytes(command);
        const diagnosticContext: Record<string, number | boolean | undefined> = { payloadBytes };
        const apply = (opened: OpenClawAgentDatabase): { kind: "committed" } => {
          database = opened;
          registerSessionActorEntryPatchOwner(opened, prepareEntryPatch);
          registerParticipantOwner(opened);
          registerTranscriptRewriteOwner(opened);
          if (
            !opened.db.isTransaction &&
            (!retainedState(opened, target.sessionKey) ||
              !residents.get(target.sessionKey)?.transcript.contextStats)
          ) {
            return runSqliteImmediateTransactionSync(opened.db, () => apply(opened));
          }
          const admit: AgentWorkerOperationContext["admit"] = (
            stage,
            publication,
            transferList,
          ) => {
            withoutSqliteDatabaseWriteScope(opened.db, () =>
              context.admit(stage, publication, transferList),
            );
          };
          // The writer owns both hydration and version validation. A replica miss
          // never requires a separate read command before this transaction.
          let phaseStarted = performance.now();
          const recordPhase = (label: string) => {
            const now = performance.now();
            diagnosticContext[label] = Math.round(now - phaseStarted);
            phaseStarted = now;
          };
          const resident = residents.get(target.sessionKey);
          const before = read(opened, target);
          const preimage = before.hot;
          const { target: preimageTarget, entry, writeToken } = preimage;
          const projectAuthority = (state: SessionActorAuthorityFacts) =>
            projectSessionActorAuthority(state, preimage);
          recordPhase("actorReadMs");
          diagnosticContext.actorResident = before === resident;
          diagnosticContext.actorTranscriptEvents = before.transcript.identities.size;
          diagnosticContext.actorActiveEvents = before.transcript.active.size;
          admit("transaction", {
            kind: "session-actor-admission",
            // Reuse the admitted preimage at settlement even after replica eviction.
            snapshot:
              command.input.entryReference === writeToken &&
              isDeepStrictEqual(target, preimageTarget)
                ? true
                : { target: preimageTarget, entry, writeToken },
          });
          if (
            command.input.expected !== undefined &&
            !isDeepStrictEqual(before.hot.version, command.input.expected)
          ) {
            const error = new Error("Session actor version changed before command admission");
            error.name = "SessionActorStaleVersionError";
            stale = {
              kind: "stale-version",
              expected: command.input.expected,
              postimage: structuredClone(before.hot),
              error: errorFacts(error),
            };
            throw error;
          }
          const working = forkSessionActorStoredState(before);
          let commitFacts: unknown;
          const borrowed: AgentWorkerOperationContext = {
            ...context,
            open: () => opened,
            writeTransaction(_label, _owner, operation) {
              if (!opened.db.isTransaction) {
                throw new Error("Session actor kernel escaped its transaction");
              }
              return operation(opened);
            },
            admit(stage, publication, transferList) {
              if (stage === "commit") {
                commitFacts = publication;
                // An append shares this transaction and message owner. Its final
                // custody check joins the actor's grant immediately before COMMIT.
                if (isRecord(publication) && publication.kind === "session-message") {
                  return;
                }
              }
              admit(
                stage,
                {
                  kind: "session-actor-admission",
                  snapshot: projectAuthority(working.hot),
                  publication,
                },
                transferList,
              );
            },
          };
          const finish = (
            state: SessionActorStoredState,
            changes: {
              result: ReturnType<typeof applySessionActorPhase>;
              changes: readonly SessionRowChange[];
            },
            requiresTransaction?: Error,
          ): { kind: "committed" } => {
            const applied = changes.result;
            const { value } = applied;
            state.hot.version = {
              epoch: before.hot.version.epoch,
              sequence: before.hot.version.sequence + 1,
            };
            initializeSessionActorContextStats(opened, state);
            state.hot = projectSessionActorHotState(state);
            recordPhase("actorProjectionMs");
            const pendingToken = readSqliteDatabasePendingScopedWriteToken(
              opened.db,
              scopes(target, state.hot.dependencySessionIds),
            );
            if (pendingToken === undefined) {
              throw new Error("Session actor lost its native writer revision");
            }
            state.hot.writeToken = pendingToken;
            const accepted = createSessionActorCommittedOutcome({
              // SAFETY: The read command returned before entering this write transaction.
              phase: phase as SessionActorPhase,
              command: command.input,
              before: before.hot,
              after: state.hot,
              payloads: state.transcript.payloads,
              transcriptAuthority: readStagedSessionTranscriptAuthority(opened),
              conversationPublication: readStagedConversationPublications(opened),
              entryMetadata: captureSessionEntryMetadataReceipts(changes.changes),
              applied,
            });
            if (
              !stageSqliteTransactionState(sqlPublicationAnchor(opened.db), {
                commit() {
                  committed = true;
                  residents.remember(state);
                },
                invalidate() {
                  residents.drop(target.sessionKey);
                },
              })
            ) {
              throw new Error("Session actor requires managed transaction settlement");
            }
            const turn =
              value && "kind" in value && value.kind === "session-turn"
                ? value
                : value && "turn" in value
                  ? value.turn
                  : undefined;
            deferSessionActorOutcome({
              database: opened,
              outcome: projectSessionActorCommittedOutcome(
                accepted,
                preimage,
                command.input.reusePreparedAppendMessage,
              ),
              state,
              projectAuthority,
              publication: turn ? { kind: turn.kind, authority: turn.authority } : commitFacts,
              admit,
              diagnosticContext,
              recordReceipt: () => recordPhase("actorReceiptMs"),
              requiresTransaction,
            });
            return { kind: "committed" as const };
          };
          if (opened.db.isTransaction) {
            return withSessionActorTransactionState(opened, working, () => {
              phaseStarted = performance.now();
              const changes = captureSessionRowChanges(opened.db, () =>
                applySessionActorPhase(command, working, borrowed),
              );
              recordPhase("actorApplyMs");
              return finish(working, changes);
            });
          }
          return applyPreparedSessionActorAdoption({
            database: opened,
            before,
            working,
            command,
            context: borrowed,
            writeScopes: scopes(target, working.hot.dependencySessionIds),
            recordApplied: () => recordPhase("actorApplyMs"),
            finish,
          });
        };
        const outcome = context.writeTransaction(
          `session.actor.${phase}`,
          "Session actor",
          apply,
          diagnosticContext,
          command.type === "session.actor.adoptRun" && !command.input.turn,
        );
        observed.settled(outcome.kind);
        return outcome;
      } catch (error) {
        if (command.type === "session.actor.read") {
          observed.settled("rejected");
          throw error;
        }
        if (committed) {
          observed.settled("committed");
          return { kind: "committed", failure: errorFacts(error) };
        }
        let unsettled = hasSqliteWorkerOutcomeUnknown(error);
        if (database) {
          try {
            // The transaction owner retires the handle if rollback cannot establish settlement.
            assertTransactionUsable(database.db);
            unsettled ||= database.db.isTransaction || !database.db.isOpen;
          } catch {
            unsettled = true;
          }
        }
        if (unsettled) {
          residents.drop(target.sessionKey);
          observed.settled("unknown");
          return {
            kind: "unknown",
            target,
            commandId: command.input.commandId,
            error: errorFacts(error),
          };
        }
        if (database && isTranscriptSeqCollision(error)) {
          // Nothing committed. Re-hydrate from storage and refuse the version so the caller's
          // single stale-version retry allocates past the foreign row.
          residents.drop(target.sessionKey);
          try {
            const current = read(database, target);
            observed.settled("stale-version");
            return {
              kind: "stale-version",
              expected: command.input.expected ?? current.hot.version,
              postimage: structuredClone(current.hot),
              error: errorFacts(error),
            };
          } catch {
            residents.drop(target.sessionKey);
          }
        }
        const retained = residents.get(target.sessionKey);
        if (retained && database) {
          const currentToken = token(database, target, retained.hot.dependencySessionIds);
          if (currentToken !== undefined && currentToken !== retained.hot.writeToken) {
            residents.drop(target.sessionKey);
          }
        }
        if (stale) {
          observed.settled("stale-version");
          return stale;
        }
        observed.settled("rolled-back");
        return {
          kind: "rolled-back",
          error: errorFacts(error),
          ...(error instanceof SessionActorStaleStateError
            ? { reason: "stale-state" as const }
            : {}),
        };
      }
    },
    close() {
      // Commands are synchronous. The execution owner drains accepted requests before close;
      // staged reducers remain with retained host phases and must settle before their release.
      closed = true;
      residents.clear();
      pendingStates.clear();
    },
  };
}
