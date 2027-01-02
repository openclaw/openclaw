import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { SqliteWorkerBackend } from "../../infra/sqlite-worker-contract.js";
import {
  readSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { prepareModelPromptProjection } from "../../sessions/user-turn-transcript.message.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptWriteScope,
  TranscriptEvent,
  TranscriptEventAppendOptions,
} from "./session-accessor.sqlite-contract.js";
import { readSessionEntryRow } from "./session-accessor.sqlite-entry-store.js";
import {
  readSessionPendingInputWorkerReceipt,
  resolveSessionPendingInputAppend,
  runWithSessionPendingInputWorkerCustody,
  type SessionPendingInputWorkerFacts,
  type SessionPendingInputWorkerReceipt,
} from "./session-accessor.sqlite-pending-inputs.js";
import {
  findTranscriptEventInDatabase,
  readTranscriptIdentityByEventId,
  extendSqliteTranscriptDigest,
  isSqliteTranscriptDigestUnchanged,
  type SqliteTranscriptSnapshotDigest,
  type SqliteTranscriptSnapshotState,
} from "./session-accessor.sqlite-read.js";
import {
  getSessionKysely,
  transcriptWriteScopeIsCurrent,
  type ResolvedTranscriptScope,
} from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchorInTransaction } from "./session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptMessageByScopedIdempotencyKey } from "./session-accessor.sqlite-transcript-identity.js";
import { appendTranscriptMessageInTransaction } from "./session-accessor.sqlite-transcript-message-append.js";
import { readTranscriptMirrorFacts } from "./session-accessor.sqlite-transcript-mirror.js";
import { resolveTranscriptEventAppendParent } from "./session-accessor.sqlite-transcript-parent.js";
import {
  readCommittedTranscriptMessageSequence,
  rememberCommittedTranscriptMessageSequencesInTransaction,
} from "./session-accessor.sqlite-transcript-sequences.js";
import {
  readTranscriptGenerationInTransaction,
  readTranscriptContextVersionInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import {
  appendTranscriptEventInTransaction,
  replaceSqliteTranscriptEventsInTransaction,
  rewriteSqliteTranscriptEventRowsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import {
  assertLockedTranscriptWriteAllowed,
  assertNonMessageTranscriptEvent,
} from "./session-accessor.sqlite-transcript-write-guard.js";
import type {
  LockedTranscriptMessageAppendOptions,
  TranscriptMessageAppendResult,
} from "./session-accessor.types.js";
import {
  readSessionActorTransactionState,
  writableSessionActorMap,
} from "./session-actor-transaction.js";
import {
  readSessionActorRewriteFacts,
  type SessionActorRewriteFacts,
} from "./session-actor-transcript-publication.worker.js";
import { readSessionColdMetadataInDatabase } from "./session-cold-storage-inventory.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import {
  bindSessionWorkerBackend,
  transferSessionEntryWorkerCandidate,
  type SessionWorkerDatabaseBinding,
} from "./session-entry-patch.worker.js";
import {
  compactManualTranscript,
  type ManualCompactInput,
} from "./session-manual-compact.worker.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import type { SessionPendingInputAuthorityFacts } from "./session-pending-input-authority.js";
import { readSessionPendingInputAuthorityFacts } from "./session-pending-input-authority.kernel.js";
import type { SessionSourcePredicate } from "./session-source-authority.js";
import { readSessionSourceValidation } from "./session-source-predicate.worker.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import { createSessionTranscriptActiveFactsInserter } from "./session-transcript-active-facts.js";
import type { SessionColdMetadataWorkerResult } from "./session-transcript-inventory.types.js";
import type {
  SessionMessageRewriteSelection,
  SessionMessageRewriteSnapshot,
  SessionMessageRewriteCommitted,
  SessionTranscriptEventCommitted,
  SessionTranscriptCorrectionCommitted,
  SessionTranscriptCorrectionInput,
} from "./session-transcript-mutation.types.js";
import { SessionTranscriptWriterClaimReboundError } from "./session-transcript-writer-claim-error.js";
import { sameExactTranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import {
  transcriptEventJsonSql,
  transcriptSerializedBytes,
  type TranscriptPayloadRecord,
} from "./transcript-payload.js";

export type SessionMessageRewriteOperations = {
  "session.transcript.lock.cold": {
    input: { scope: ResolvedTranscriptScope; readCustody?: readonly SessionStoreReadCustody[] };
    output: SessionColdMetadataWorkerResult;
  };
  "session.transcript.lock.prepare": {
    input: LockedTranscriptTarget & { options: LockedMessageOptions };
    output: ReturnType<typeof prepareLockedTranscriptAppend>;
  };
  "session.transcript.lock.facts": {
    input: LockedTranscriptTarget & Parameters<typeof readTranscriptMirrorFacts>[2];
    output: ReturnType<typeof readTranscriptMirrorFacts>;
  };
  "session.transcript.lock.commit": {
    input: LockedTranscriptMutation;
    output: ReturnType<typeof commitLockedTranscript>;
  };
  "session.transcript.manualCompact": {
    input: ManualCompactInput;
    output: ReturnType<typeof compactManualTranscript>;
  };
  "session.transcript.event.append": {
    input: {
      scope: ResolvedTranscriptScope;
      eventJson: string;
      appendIntent?: TranscriptEventAppendOptions["appendIntent"];
      fence?: SessionTranscriptWriteScope;
    };
    output: ReturnType<typeof commitSessionTranscriptEvent>;
  };
  "session.transcript.correct": {
    input: SessionTranscriptCorrectionInput;
    output: ReturnType<typeof commitSessionTranscriptCorrection>;
  };
  "session.messageRewrite.prepare": {
    input: SessionMessageRewriteSelection;
    output: SessionMessageRewriteSnapshot | null;
  };
  "session.messageRewrite.commit": {
    input: Parameters<typeof commitSessionMessageRewrite>[0];
    output: ReturnType<typeof commitSessionMessageRewrite>;
  };
  "session.messageRewrite.modelPrompt": {
    input: SessionMessageRewriteSelection & { modelPromptProjection: string };
    output: ReturnType<typeof commitSessionMessageRewrite>;
  };
};

export function bindSqliteWorkerBackend(
  input: { agentId: string },
  bound: SessionWorkerDatabaseBinding,
): SqliteWorkerBackend<SessionMessageRewriteOperations> {
  return bindSessionWorkerBackend<SessionMessageRewriteOperations>(
    input,
    bound,
    "Transcript rewrite",
    (context, database) => (command) => {
      switch (command.type) {
        case "session.transcript.lock.cold":
          return readSessionColdMetadataInDatabase(
            database,
            command.input.scope.sessionId,
            command.input.readCustody,
          );
        case "session.transcript.lock.prepare":
          return withLockedCustody(command.input, context, () =>
            prepareLockedTranscriptAppend(command.input, database),
          );
        case "session.transcript.lock.facts":
          return readTranscriptMirrorFacts(database, command.input.scope, command.input);
        case "session.transcript.lock.commit":
          return commitLockedTranscript(command.input, context);
        case "session.transcript.manualCompact":
          return compactManualTranscript(command.input, context);
        case "session.transcript.event.append":
          return commitSessionTranscriptEvent(command.input, context);
        case "session.transcript.correct":
          return commitSessionTranscriptCorrection(command.input, context);
        case "session.messageRewrite.prepare":
          return prepareSessionMessageRewrite(command.input, context);
        case "session.messageRewrite.commit":
        case "session.messageRewrite.modelPrompt":
          return commitSessionMessageRewrite(command.input, context);
      }
      throw new Error("Unknown transcript rewrite domain operation");
    },
  );
}

type LockedTranscriptTarget = {
  scope: ResolvedTranscriptScope;
  fence: SessionTranscriptWriteScope;
  custody?: SessionPendingInputWorkerFacts;
  relocation?: string;
};
type LockedMessageOptions = Omit<
  LockedTranscriptMessageAppendOptions<unknown>,
  | "config"
  | "message"
  | "beforeFreshMessageCommit"
  | "prepareMessageAfterIdempotencyCheck"
  | "prepareMessageAfterIdempotencyCheckAsync"
  | "preparation"
> & {
  message: { role?: "user"; idempotencyKey?: string } | null | undefined;
};
export type LockedTranscriptCommitted = {
  kind: "session-transcript-locked";
  result?: TranscriptMessageAppendResult<unknown>;
  messageSeq?: number;
  lifecycleRevision?: string;
  custody?: SessionPendingInputWorkerReceipt;
  authority?: SessionPendingInputAuthorityFacts;
  projectionNeedsReconcile: boolean;
  snapshot?: SqliteTranscriptSnapshotState;
};
type LockedTranscriptMutation = LockedTranscriptTarget & {
  sources: SessionSourcePredicate[];
  snapshot?: SqliteTranscriptSnapshotState;
} & (
    | { kind: "replace"; events: readonly TranscriptEvent[] }
    | {
        kind: "message";
        options: LockedMessageOptions;
        freshSources: SessionSourcePredicate[];
        freshAuthorityPrepared: boolean;
        sequenced: boolean;
        preparedMessageJson: string | undefined;
        preparation?: {
          prepared: boolean;
          version: SessionTranscriptContextVersion;
        };
      }
  );

function withLockedCustody<T>(
  input: LockedTranscriptTarget,
  context: AgentWorkerOperationContext,
  run: () => T,
): T {
  return input.custody
    ? runWithSessionPendingInputWorkerCustody(
        input.custody,
        input.relocation,
        () =>
          context.admit("transaction", {
            kind: "session-transcript-lock-custody",
            authority: input.custody!.preparedAuthority
              ? readSessionPendingInputAuthorityFacts(
                  context.open(),
                  input.custody!.sessionKey,
                  input.custody!.agentId,
                )
              : undefined,
          }),
        run,
      ).value
    : run();
}

function prepareLockedTranscriptAppend(
  input: LockedTranscriptTarget & { options: LockedMessageOptions },
  database: OpenClawAgentDatabase,
) {
  assertLockedTranscriptWriteAllowed(database, input.scope, input.fence);
  const key = readMessageIdempotencyKey(input.options.message);
  return {
    version: readTranscriptContextVersionInTransaction(database, input.scope.sessionId),
    pending: Boolean(
      resolveSessionPendingInputAppend(database, input.scope, input.options.message),
    ),
    existing:
      key && input.options.idempotencyLookup !== "caller-checked"
        ? readTranscriptMessageByScopedIdempotencyKey(
            database,
            input.scope,
            key,
            input.options.idempotencyLookup,
          )
        : undefined,
  };
}

function commitLockedTranscript(
  input: LockedTranscriptMutation,
  context: AgentWorkerOperationContext,
) {
  return withLockedCustody(input, context, () =>
    context.writeTransaction("session.transcript.locked-write", "Locked transcript", (database) => {
      const assertSources = (fresh: boolean, sources: SessionSourcePredicate[]) =>
        context.admit("transaction", {
          kind: "session-transcript-lock-source",
          fresh,
          sourceValidation: readSessionSourceValidation(database, sources),
        });
      assertSources(false, input.sources);
      const entry = assertLockedTranscriptWriteAllowed(database, input.scope, input.fence);
      let projectionNeedsReconcile = false;
      const projection = {
        scheduleProjectionReconcile: false,
        onProjectionReconcileNeeded: () => {
          projectionNeedsReconcile = true;
        },
      };
      const snapshotDigest = input.snapshot?.kind === "current" ? input.snapshot.digest : undefined;
      const snapshotCurrent =
        snapshotDigest !== undefined &&
        isSqliteTranscriptDigestUnchanged(database, input.scope.sessionId, snapshotDigest);
      let result: TranscriptMessageAppendResult<unknown> | undefined;
      let messageSeq: number | undefined;
      let replacementDigest: SqliteTranscriptSnapshotDigest | undefined;
      if (input.kind === "message") {
        const preparation = input.preparation;
        const preparedMessage =
          input.preparedMessageJson === undefined
            ? undefined
            : {
                messageJson: input.preparedMessageJson,
                persistedMessage: JSON.parse(input.preparedMessageJson),
              };
        result = appendTranscriptMessageInTransaction(
          database,
          input.scope,
          {
            ...input.options,
            ...(preparation
              ? {
                  prepareMessageAfterIdempotencyCheck: () => {
                    const current = readTranscriptContextVersionInTransaction(
                      database,
                      input.scope.sessionId,
                    );
                    if (
                      !preparation.prepared ||
                      current.generation !== preparation.version.generation ||
                      current.rawSeq !== preparation.version.rawSeq ||
                      current.updatedAt !== preparation.version.updatedAt
                    ) {
                      throw new SqliteTranscriptMutationConflictError(input.scope.sessionId);
                    }
                    return preparedMessage?.persistedMessage;
                  },
                }
              : {}),
            beforeFreshMessageCommit: () => {
              if (!input.freshAuthorityPrepared) {
                throw new SqliteTranscriptMutationConflictError(input.scope.sessionId);
              }
              assertSources(true, input.freshSources);
            },
          },
          preparedMessage,
          projection,
        )?.result;
        if (result && input.sequenced) {
          rememberCommittedTranscriptMessageSequencesInTransaction(
            database,
            input.scope.sessionId,
            [result],
          );
          messageSeq = readCommittedTranscriptMessageSequence(result);
        }
      } else {
        if (input.snapshot && !snapshotCurrent) {
          throw new SqliteTranscriptMutationConflictError(input.scope.sessionId);
        }
        replacementDigest = replaceSqliteTranscriptEventsInTransaction(
          database,
          input.scope,
          input.events,
          { ...projection, captureSnapshotDigest: true },
        );
      }
      assertLockedTranscriptWriteAllowed(database, input.scope, input.fence);
      const candidate: LockedTranscriptCommitted = {
        kind: "session-transcript-locked",
        result,
        messageSeq,
        lifecycleRevision: entry?.lifecycleRevision,
        custody: readSessionPendingInputWorkerReceipt(database),
        authority: input.custody?.preparedAuthority
          ? readSessionPendingInputAuthorityFacts(
              database,
              input.custody.sessionKey,
              input.custody.agentId,
            )
          : undefined,
        projectionNeedsReconcile,
        snapshot: replacementDigest
          ? { kind: "current", digest: replacementDigest }
          : input.snapshot
            ? snapshotCurrent
              ? {
                  kind: "current",
                  digest: extendSqliteTranscriptDigest(
                    database,
                    input.scope.sessionId,
                    snapshotDigest,
                  ),
                }
              : { kind: "stale" }
            : undefined,
      };
      return transferSessionEntryWorkerCandidate(database, context.admit, candidate);
    }),
  );
}

export function commitSessionTranscriptEvent(
  input: SessionMessageRewriteOperations["session.transcript.event.append"]["input"],
  context: AgentWorkerOperationContext,
) {
  return applySessionTranscriptEvent(input, context, (database, candidate) =>
    transferSessionEntryWorkerCandidate(database, context.admit, candidate),
  );
}

export function applySessionTranscriptEvent<T>(
  input: SessionMessageRewriteOperations["session.transcript.event.append"]["input"],
  { writeTransaction }: AgentWorkerOperationContext,
  publish: (database: OpenClawAgentDatabase, candidate: SessionTranscriptEventCommitted) => T,
) {
  const event: TranscriptEvent = JSON.parse(input.eventJson);
  assertNonMessageTranscriptEvent(event);
  return writeTransaction("session.transcript.event-append", "Transcript event", (database) => {
    if (input.fence) {
      const entry =
        assertLockedTranscriptWriteAllowed(database, input.scope, input.fence) ??
        readSessionEntryRow(database, input.scope.sessionKey, "list")?.entry;
      if (entry?.sessionId !== input.scope.sessionId) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
    } else {
      assertSessionTranscriptHot(database.db, input.scope.sessionId);
    }
    const resolvedEvent = resolveTranscriptEventAppendParent(
      database,
      input.scope.sessionId,
      event,
      input,
    );
    const candidate: SessionTranscriptEventCommitted = {
      kind: "session-transcript-event",
      appended: false,
      projectionNeedsReconcile: false,
    };
    candidate.appended =
      appendTranscriptEventInTransaction(database, input.scope, resolvedEvent, {
        eventJson: resolvedEvent === event ? input.eventJson : undefined,
        scheduleProjectionReconcile: false,
        onProjectionReconcileNeeded: () => {
          candidate.projectionNeedsReconcile = true;
        },
      }) !== false;
    return publish(database, candidate);
  });
}

function commitSessionTranscriptCorrection(
  input: SessionMessageRewriteOperations["session.transcript.correct"]["input"],
  { writeTransaction, admit }: AgentWorkerOperationContext,
) {
  return writeTransaction(
    "session.transcript.rewrite-exact",
    "Transcript correction",
    (database) => {
      return transferSessionEntryWorkerCandidate(
        database,
        admit,
        applySessionTranscriptCorrection(database, input),
      );
    },
  );
}

export function applySessionTranscriptCorrection(
  database: OpenClawAgentDatabase,
  input: SessionMessageRewriteOperations["session.transcript.correct"]["input"],
): SessionTranscriptCorrectionCommitted {
  assertLockedTranscriptWriteAllowed(database, input.scope, input.fence);
  const current = readTranscriptContextVersionInTransaction(database, input.scope.sessionId);
  const candidate: SessionTranscriptCorrectionCommitted = {
    kind: "session-transcript-correction",
    generation: null,
    projectionNeedsReconcile: false,
  };
  if (
    current.generation !== input.version.generation ||
    (!input.allowLaterAppends &&
      (current.rawSeq !== input.version.rawSeq || current.updatedAt !== input.version.updatedAt))
  ) {
    if (input.allowLaterAppends) {
      return candidate;
    }
    throw new SqliteTranscriptMutationConflictError(input.scope.sessionId);
  }
  const rows = input.rows.map((row) => {
    const identity = readTranscriptIdentityByEventId(database, input.scope.sessionId, row.entryId);
    if (!identity) {
      throw new SqliteTranscriptMutationConflictError(input.scope.sessionId);
    }
    return { ...row, seq: identity.seq };
  });
  const generation = rewriteSqliteTranscriptEventRowsInTransaction(database, input.scope, rows, {
    previousGeneration: current.generation,
    onProjectionReconcileNeeded: () => {
      candidate.projectionNeedsReconcile = true;
    },
  });
  assertLockedTranscriptWriteAllowed(database, input.scope, input.fence);
  candidate.generation = generation ?? current.generation;
  return candidate;
}

export function prepareSessionMessageRewrite(
  input: SessionMessageRewriteSelection,
  { open }: Pick<AgentWorkerOperationContext, "open">,
): SessionMessageRewriteSnapshot | null {
  const database = open();
  const facts = readSessionActorRewriteFacts(
    database,
    input.scope,
    input.target.kind === "anchor" ? input.target.anchor.entryId : undefined,
  );
  assertMessageRewriteAllowed(input, database, facts);
  return prepareMessageRewrite(input, database);
}

function assertMessageRewriteAllowed(
  input: SessionMessageRewriteSelection,
  database: OpenClawAgentDatabase,
  facts: SessionActorRewriteFacts | undefined,
): string | undefined {
  const { scope, target, expectedEntry } = input;
  if (!facts) {
    assertSessionTranscriptHot(database.db, scope.sessionId);
  }
  if (expectedEntry) {
    const current = facts ? facts.entry : readSessionEntryRow(database, scope.sessionKey)?.entry;
    if (
      !transcriptWriteScopeIsCurrent(current, scope.sessionId, {
        sessionKey: scope.sessionKey,
        expectedOwner: expectedEntry.owner,
      }) ||
      current?.lifecycleRevision !== (expectedEntry.lifecycleRevision ?? undefined) ||
      (expectedEntry.activeWriterRunId !== undefined &&
        current?.activeWriterRunId !== (expectedEntry.activeWriterRunId ?? undefined))
    ) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
  }
  if (target.kind === "anchor" && target.active) {
    const active = facts
      ? facts.anchor
      : readActiveTranscriptEntryAnchorInTransaction({
          database,
          resolved: scope,
          entryId: target.anchor.entryId,
        });
    if (
      target.active === "exact"
        ? !sameExactTranscriptEntryAnchor(active, target.anchor)
        : active?.rawSeq !== target.anchor.rawSeq
    ) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    return active?.generation;
  }
  return facts?.generation;
}

function prepareMessageRewrite(
  input: SessionMessageRewriteSelection,
  database: OpenClawAgentDatabase,
): SessionMessageRewriteSnapshot | null {
  const { scope, target } = input;
  let seq: number;
  if (target.kind === "anchor") {
    seq = target.anchor.rawSeq;
  } else {
    const found = findTranscriptEventInDatabase(
      database,
      scope.sessionId,
      (event) =>
        isRecord(event) &&
        isRecord(event.message) &&
        readSessionTranscriptRunId(event.message) === target.runId &&
        resolveTerminalAssistantTranscriptRunId(event.message, target.runId) !== undefined,
    );
    const event = found?.event;
    if (!isRecord(event) || typeof event.id !== "string") {
      return null;
    }
    const identity = readTranscriptIdentityByEventId(database, scope.sessionId, event.id);
    if (!identity) {
      return null;
    }
    seq = identity.seq;
  }
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("transcript_events")
      .select(transcriptEventJsonSql(database.db).as("event_json"))
      .where("session_id", "=", scope.sessionId)
      .where("seq", "=", seq),
  );
  if (!row) {
    return null;
  }
  const event: unknown = JSON.parse(row.event_json);
  if (
    !isRecord(event) ||
    event.type !== "message" ||
    typeof event.id !== "string" ||
    (target.kind === "anchor" && event.id !== target.anchor.entryId)
  ) {
    return null;
  }
  return { seq, eventJson: row.event_json, event };
}

type SessionMessageRewriteInput = SessionMessageRewriteSelection &
  (
    | { expected: SessionMessageRewriteSnapshot; message: unknown }
    | { modelPromptProjection: string }
  );

export function commitSessionMessageRewrite(
  input: SessionMessageRewriteInput,
  context: AgentWorkerOperationContext,
) {
  return applySessionMessageRewrite(input, context, (database, candidate) =>
    transferSessionEntryWorkerCandidate(database, context.admit, candidate),
  );
}

function projectConfirmedRecording(
  database: OpenClawAgentDatabase,
  sessionId: string,
  seq: number,
  eventJson: string,
  payload: TranscriptPayloadRecord,
) {
  const updated = executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .updateTable("session_transcript_active_events")
      .set({ context_eligible: 1 })
      .where("session_id", "=", sessionId)
      .where("event_seq", "=", seq),
  );
  const serializedBytes = transcriptSerializedBytes(database.db, eventJson);
  if (updated.numAffectedRows === 1n) {
    createSessionTranscriptActiveFactsInserter(
      database.db,
      sessionId,
    )([{ eventSeq: seq, contextEligible: 1, facts: { serializedBytes, payload } }]);
  }
  const transcript = readSessionActorTransactionState(database, { sessionId })?.transcript;
  if (transcript) {
    const active = transcript.active.get(seq);
    if (active) {
      transcript.active = writableSessionActorMap(transcript.active);
      transcript.active.set(seq, { ...active, context_eligible: 1 });
    }
    transcript.contextMetadata = undefined;
    transcript.payloads = writableSessionActorMap(transcript.payloads);
    transcript.payloads.set(seq, {
      event: JSON.parse(eventJson),
      serializedBytes,
    });
  }
}

export function applySessionMessageRewrite<T>(
  input: SessionMessageRewriteInput,
  { writeTransaction }: AgentWorkerOperationContext,
  publish: (
    database: OpenClawAgentDatabase,
    candidate: SessionMessageRewriteCommitted,
    current: SessionMessageRewriteSnapshot | null,
  ) => T,
  options: { touchMutation?: boolean } = {},
) {
  return writeTransaction(
    "session.transcript.message-rewrite",
    "Transcript rewrite",
    (database: OpenClawAgentDatabase) => {
      const facts = readSessionActorRewriteFacts(
        database,
        input.scope,
        input.target.kind === "anchor" ? input.target.anchor.entryId : undefined,
      );
      const checkedGeneration = assertMessageRewriteAllowed(input, database, facts);
      const current = "expected" in input ? input.expected : prepareMessageRewrite(input, database);
      if (!current) {
        return publish(
          database,
          { kind: "session-message-rewrite", result: null, projectionNeedsReconcile: false },
          null,
        );
      }
      const message =
        "message" in input
          ? input.message
          : prepareModelPromptProjection(current.event.message, input.modelPromptProjection);
      const changed = message !== undefined;
      let generation: string | undefined;
      let projectionNeedsReconcile = false;
      if (changed) {
        try {
          generation = rewriteSqliteTranscriptEventRowsInTransaction(
            database,
            input.scope,
            [
              {
                event: { ...current.event, message },
                expectedEventJson: current.eventJson,
                seq: current.seq,
              },
            ],
            {
              confirmRecording: (seq, eventJson, payload) =>
                projectConfirmedRecording(database, input.scope.sessionId, seq, eventJson, payload),
              projectionCurrent: facts !== undefined,
              touchMutation: options.touchMutation,
              previousGeneration: checkedGeneration,
              onProjectionReconcileNeeded: () => {
                projectionNeedsReconcile = true;
              },
            },
          );
        } catch (error) {
          if (error instanceof SqliteTranscriptMutationConflictError) {
            throw new SessionTranscriptWriterClaimReboundError();
          }
          throw error;
        }
      }
      generation ??=
        checkedGeneration ?? readTranscriptGenerationInTransaction(database, input.scope.sessionId);
      const candidate: SessionMessageRewriteCommitted = {
        kind: "session-message-rewrite",
        projectionNeedsReconcile,
        result:
          generation &&
          (changed ||
            input.target.kind === "terminal-assistant" ||
            "modelPromptProjection" in input)
            ? {
                generation,
                messageId: String(current.event.id),
                message: changed ? message : current.event.message,
                ...(!changed && "modelPromptProjection" in input
                  ? { unchanged: true as const }
                  : {}),
              }
            : null,
      };
      return publish(database, candidate, current);
    },
    undefined,
    false,
    "modelPromptProjection" in input ? input.scope.sessionKey : undefined,
  );
}
