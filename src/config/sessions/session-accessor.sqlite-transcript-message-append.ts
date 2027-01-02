import { randomUUID } from "node:crypto";
import { resolveTimestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { decodeQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import type { AssistantHistoryMessage } from "../../llm/types.js";
import { canonicalizePersistedUserMessageMedia } from "../../media/media-facts.js";
import { withReplyRecipient } from "../../sessions/reply-recipient.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import type {
  TranscriptMessageAppendOptions,
  TranscriptMessageAppendResult,
} from "./session-accessor.sqlite-contract.js";
import { readSessionEntryRow, writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import {
  consumeSessionPendingInput,
  resolveSessionPendingInputAppend,
  type SessionPendingInputAppend,
} from "./session-accessor.sqlite-pending-inputs.js";
import { readTranscriptIdentityByEventId } from "./session-accessor.sqlite-read.js";
import { readRunReplyRecipientInTransaction } from "./session-accessor.sqlite-reply-recipient.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import {
  createTranscriptMessageAppendMetadataFromWrites,
  readActiveTranscriptEntryAnchorInTransaction,
  readTranscriptMessageAppendMetadataInTransaction,
  readTranscriptMessageAppendMetadataBatchInTransaction,
  stampCommittedTranscriptEntryAnchor,
} from "./session-accessor.sqlite-transcript-anchor.js";
import type { TranscriptAppendCursor } from "./session-accessor.sqlite-transcript-append.types.js";
import { createTranscriptAppendBatch } from "./session-accessor.sqlite-transcript-batch.js";
import { ensureTranscriptHeader } from "./session-accessor.sqlite-transcript-header.js";
import {
  readTranscriptMessageByEventId,
  readTranscriptMessageByScopedIdempotencyKey,
} from "./session-accessor.sqlite-transcript-identity.js";
import type { PreparedTranscriptMessageAppend } from "./session-accessor.sqlite-transcript-message-append.types.js";
import {
  assertRecordingLeaf,
  isTranscriptEntryOnActivePathInTransaction,
  resolveTranscriptMessageAppendParent,
} from "./session-accessor.sqlite-transcript-parent.js";
import {
  readTranscriptContextVersionInTransaction,
  readTranscriptAppendStateInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import {
  appendTranscriptEventInTransaction,
  sanitizeTranscriptMessageForStorage,
} from "./session-accessor.sqlite-transcript-store.js";
import type { SessionTranscriptTurnMessageAppend } from "./session-accessor.types.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { applySessionMentionInvitationsInTransaction } from "./session-mention-invitation.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import {
  pendingInputWithStoredProjection,
  resolvePendingInputRelocation,
  withPendingInputContextExclusion,
} from "./session-pending-input-value.js";
import { createRestartResumeMarker } from "./session-restart-resume-scope.js";
import {
  derivePersistedSessionLifecyclePatch,
  restartResumeSkipReason,
} from "./session-run-lifecycle-projection.js";
import type {
  SessionMentionInvitationCommit,
  PreparedSessionMentionInvitation,
  SessionMentionInvitation,
} from "./session-sharing-authority.types.js";
import {
  readTranscriptAppendPostimage,
  retainTranscriptAppendPostimage,
} from "./session-transcript-append-postimage.js";
import type { SessionTranscriptAuthority } from "./session-transcript-authority.types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { TranscriptPathSelection } from "./session-transcript-index.js";
import { createSessionTranscriptHeader } from "./transcript-header.js";
import { normalizeTranscriptJsonValue } from "./transcript-json-normalize.js";
import { messagesMatchForIdempotentReplay } from "./transcript-message-equality.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";

export type { PreparedTranscriptMessageAppend } from "./session-accessor.sqlite-transcript-message-append.types.js";

type TranscriptMessageCommit<TMessage> = {
  result: TranscriptMessageAppendResult<TMessage>;
  recordTimestamp?: string;
  membershipChanged?: boolean;
  visibleTailEntryId?: string;
};

type TranscriptMessageTurnContext = {
  cursor: TranscriptAppendCursor;
  headerEnsured: boolean;
  parentId?: string | null;
};

class TranscriptTurnAdmissionConflictError extends Error {
  constructor(idempotencyKey: string) {
    super(`Transcript idempotency key "${idempotencyKey}" conflicts with the admitted message.`);
    this.name = "TranscriptTurnAdmissionConflictError";
  }
}

type TranscriptMessageEnvelope = {
  type: "message";
  id: string;
  parentId: string | null;
  appendMode?: "side";
  supersedesEntryId?: string;
  timestamp: string;
};

function serializePreparedMessageEvent(envelope: TranscriptMessageEnvelope, messageJson: string) {
  return `${JSON.stringify(envelope).slice(0, -1)},"message":${messageJson}}`;
}

function persistRequesterRecovery(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  recovery: NonNullable<SessionPendingInputAppend["requesterRecovery"]>,
): void {
  const { runId, originSourceJson, independentSessionOnly, sourcePolicy } = recovery;
  const selected = readSessionEntryRow(database, scope.sessionKey);
  const entry = selected?.entry;
  if (
    entry?.sessionId !== scope.sessionId ||
    (entry.activeWriterRunId !== runId && entry.lifecycleRunId !== runId) ||
    entry.lastRunId === runId ||
    (independentSessionOnly && !entry.createdIndependently) ||
    restartResumeSkipReason(scope.sessionKey, entry)
  ) {
    return;
  }
  let admittedSource;
  try {
    admittedSource = { ...decodeQueuedOperatorRecoverySource(JSON.parse(originSourceJson)) };
  } catch {
    return;
  }
  const agentRequest = "agentRequest" in admittedSource ? admittedSource.agentRequest : undefined;
  if (
    admittedSource.kind === "unavailable" ||
    (recovery.directAgentRequest && (!agentRequest || agentRequest.toolsAllow))
  ) {
    return;
  }
  Reflect.deleteProperty(admittedSource, "agentRequest");
  const settings = { permissionMode: entry.permissionMode, toolOverrides: entry.toolOverrides };
  const now = Date.now();
  const saved = entry.resumeAfterRestart;
  const lifecycle =
    entry.lifecycleRunId === runId
      ? undefined
      : derivePersistedSessionLifecyclePatch({
          entry,
          event: { runId, ts: now, data: { phase: "start", startedAt: now } },
          currentLifecycleGeneration: getAgentEventLifecycleGeneration(),
        });
  writeSessionEntry(
    database,
    scope.sessionKey,
    {
      ...entry,
      ...lifecycle,
      resumeAfterRestart:
        recovery.deferredChatRecovery ??
        createRestartResumeMarker({
          sourceRunId: runId,
          admittedSource,
          sourcePolicy: (saved?.sourceRunId === runId && saved.sourcePolicy) || sourcePolicy,
          ...(recovery.directAgentRequest && {
            sourcePolicy: { ...asOptionalRecord(sourcePolicy), settings },
            route: { channel: INTERNAL_MESSAGE_CHANNEL },
          }),
        }),
    },
    { canonicalPreviousEntry: entry, canonicalPreviousRow: selected?.row },
  );
}

export function prepareTranscriptMessageAppend<TMessage extends object>(
  options: Pick<TranscriptMessageAppendOptions<TMessage>, "message" | "config">,
): PreparedTranscriptMessageAppend<TMessage> | undefined {
  if (!isRecord(options.message) || options.message.role === "user") {
    return undefined;
  }
  return prepareTranscriptMessageAppendForWorker(options);
}

export function prepareTranscriptMessageAppendForWorker<TMessage extends object>(
  options: Pick<TranscriptMessageAppendOptions<TMessage>, "message" | "config">,
): PreparedTranscriptMessageAppend<TMessage> {
  const message = sanitizeTranscriptMessageForStorage(options.message);
  const persistedMessage = normalizeTranscriptJsonValue(
    canonicalizePersistedUserMessageMedia(message).message,
    "",
  ) as TMessage; // SAFETY: JSON normalization preserves the admitted message's storage shape.
  return { messageJson: JSON.stringify(persistedMessage), persistedMessage };
}

function createTranscriptMessageEvent<TMessage>(params: {
  message: TMessage;
  messageId: string;
  parentId: string | null;
  now: number;
  appendMode?: "side";
  supersedesEntryId?: string;
}) {
  return {
    type: "message" as const,
    id: params.messageId,
    parentId: params.parentId,
    ...(params.appendMode ? { appendMode: params.appendMode } : {}),
    ...(params.supersedesEntryId ? { supersedesEntryId: params.supersedesEntryId } : {}),
    timestamp: resolveTimestampMsToIsoString(params.now),
    message: params.message,
  };
}

export function prepareInitialAssistantTranscript(params: {
  sessionId: string;
  cwd?: string;
  message: AssistantHistoryMessage;
  idempotencyKey?: string;
}) {
  const prepared = prepareTranscriptMessageAppendForWorker({
    message: {
      ...params.message,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    },
  });
  const now = Date.now();
  return [
    createSessionTranscriptHeader({
      sessionId: params.sessionId,
      cwd: params.cwd,
      timestamp: resolveTimestampMsToIsoString(now),
    }),
    createTranscriptMessageEvent({
      message: prepared.persistedMessage,
      messageId: randomUUID(),
      parentId: null,
      now,
    }),
  ];
}

export function appendFreshLinearTranscriptMessagesInTransaction(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  messages: readonly SessionTranscriptTurnMessageAppend[],
  projection?: Parameters<typeof appendTranscriptMessageInTransaction>[4],
):
  | {
      commits: TranscriptMessageCommit<unknown>[];
      sequences: (number | undefined)[];
      windowUpdatedAt?: number;
      version?: SessionTranscriptContextVersion;
    }
  | undefined {
  if (
    messages.length < 2 ||
    readSessionActorTransactionState(database, resolved) ||
    messages.some(
      (append) =>
        !isRecord(append.message) ||
        append.message.idempotencyKey !== undefined ||
        (append.eventId !== undefined &&
          (!append.eventId || append.eventId !== append.eventId.trim())) ||
        append.parentId !== undefined ||
        append.appendIntent !== undefined ||
        append.idempotencyLookup !== undefined ||
        append.expectedTranscript !== undefined ||
        append.expectedMutationAt !== undefined ||
        append.useRawWhenLinear !== undefined ||
        append.shouldAppend !== undefined ||
        append.shouldAppendInTransaction !== undefined ||
        append.predicate !== undefined ||
        append.workerPreparation !== undefined ||
        append.preparation !== undefined ||
        append.prepareMessageAfterIdempotencyCheck !== undefined ||
        append.beforeFreshMessageCommit !== undefined ||
        append.mentionInvitation !== undefined,
    )
  ) {
    return undefined;
  }
  const eventIds = messages.map((append) => append.eventId ?? randomUUID());
  if (new Set(eventIds).size !== eventIds.length) {
    return undefined;
  }
  const batch = createTranscriptAppendBatch(
    database,
    resolved,
    messages.flatMap((append, index) =>
      append.eventId === undefined
        ? []
        : [
            {
              type: "message",
              id: eventIds[index]!,
              message: append.message,
            },
          ],
    ),
    projection ?? {},
  );
  if (batch.cursor.batch?.knownEventIds.size) {
    return undefined;
  }
  const context: TranscriptMessageTurnContext = { cursor: batch.cursor, headerEnsured: false };
  const commits: TranscriptMessageCommit<unknown>[] = [];
  let adjustedTime = -1;
  let publicationAssistant: SessionTranscriptAuthority["lastAssistantMessage"];
  let projectionNeedsRebuild = false;
  const deferredProjection = {
    scheduleProjectionReconcile: false,
    onProjectionReconcileNeeded: () => {
      projectionNeedsRebuild = true;
    },
  };
  let completed = false;
  let version: SessionTranscriptContextVersion | undefined;
  const positions: { seq: number; messagePosition: number }[] = [];
  try {
    for (const [index, append] of messages.entries()) {
      const committed = appendTranscriptMessageInTransaction(
        database,
        resolved,
        { ...append, eventId: eventIds[index]! },
        undefined,
        deferredProjection,
        context,
      );
      if (!committed?.result.appended) {
        throw new Error("Fresh transcript turn reused an existing event identity");
      }
      commits.push(committed);
      const postimage = context.cursor.appendToIndex?.readPostimage();
      const seq = context.cursor.nextSeq === undefined ? undefined : context.cursor.nextSeq - 1;
      if (seq !== undefined && postimage?.state.indexedSeq === seq) {
        positions.push({ seq, messagePosition: postimage.state.activeMessageCount - 1 });
      }
      const assistant = context.cursor.rowTranscript?.lastAssistantMessage;
      if (assistant !== "unchanged" || commits.length === 1) {
        publicationAssistant = assistant;
      } else if (publicationAssistant === undefined) {
        publicationAssistant = "unknown";
      }
      adjustedTime = Math.max(adjustedTime + 1, Date.now());
      batch.flushFullChunk();
    }
    completed = true;
  } finally {
    version = batch.settle(completed, commits.length, projectionNeedsRebuild, {
      steps: commits.length,
      adjustedTime,
      publicationAssistant,
    });
  }
  if (projectionNeedsRebuild) {
    projection?.onProjectionReconcileNeeded?.();
  }
  const postimage = context.cursor.appendToIndex?.readPostimage();
  const metadata =
    !projectionNeedsRebuild &&
    version?.generation &&
    version.rawSeq !== null &&
    postimage?.flushed &&
    postimage.state.indexedSeq === version.rawSeq &&
    positions.length === commits.length
      ? createTranscriptMessageAppendMetadataFromWrites(
          database,
          resolved,
          commits.map(({ result }, index) => ({
            ...result,
            parentId: result.effectiveParentId ?? null,
            ...positions[index]!,
          })),
          { ...version, generation: version.generation, rawSeq: version.rawSeq },
        )
      : readTranscriptMessageAppendMetadataBatchInTransaction(
          database,
          resolved,
          commits.map(({ result }) => result),
        );
  for (const committed of commits) {
    const facts = metadata.get(committed.result.messageId);
    const anchor = stampCommittedTranscriptEntryAnchor(
      database,
      resolved,
      facts?.anchor,
      { timestamp: committed.recordTimestamp, message: committed.result.message },
      projectionNeedsRebuild ? undefined : postimage?.state,
    );
    if (anchor) {
      committed.result.anchor = anchor;
    }
    if (facts?.visibleTailEntryId !== undefined) {
      committed.visibleTailEntryId = facts.visibleTailEntryId;
    }
    retainTranscriptAppendPostimage(committed, readTranscriptAppendPostimage(facts));
  }
  return {
    commits,
    windowUpdatedAt: context.cursor.windowUpdatedAt,
    version: metadata.get(commits.at(-1)!.result.messageId)?.version,
    sequences: commits.map(({ result }) =>
      result.anchor ? result.anchor.activeMessagePosition + 1 : undefined,
    ),
  };
}

export function appendTranscriptMessageInTransaction<TMessage>(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  options: TranscriptMessageAppendOptions<TMessage> & {
    mentionInvitation?: SessionMentionInvitation;
    prepareMentionInvitation?: (message: unknown) => PreparedSessionMentionInvitation | undefined;
    appendMode?: "side";
    supersedesEntryId?: string;
  },
  preparedMessage?: PreparedTranscriptMessageAppend<TMessage>,
  projection?: {
    scheduleProjectionReconcile?: boolean;
    onProjectionReconcileNeeded?: () => void;
    pathSelection?: TranscriptPathSelection;
  },
  turn?: TranscriptMessageTurnContext,
  deferMentionInvitations?: (commit: SessionMentionInvitationCommit) => void,
): TranscriptMessageCommit<TMessage> | undefined {
  const pending = resolveSessionPendingInputAppend(database, resolved, options.message);
  const consumePending = (input: SessionPendingInputAppend) => {
    if (input.requesterRecovery) {
      persistRequesterRecovery(database, resolved, input.requesterRecovery);
    }
    consumeSessionPendingInput(database, input);
  };
  const storagePreparation = pending ? undefined : preparedMessage;
  if (
    pending &&
    readSessionEntryRow(database, resolved.sessionKey)?.entry.sessionId !== resolved.sessionId
  ) {
    throw new Error("Pending input session changed before transcript promotion");
  }
  const serializeForStorage = (message: TMessage): TMessage =>
    storagePreparation?.persistedMessage ?? sanitizeTranscriptMessageForStorage(message);
  const readAnchor = (params: {
    message: unknown;
    messageId: string;
  }): TranscriptMessageAppendResult<TMessage>["anchor"] =>
    readActiveTranscriptEntryAnchorInTransaction({
      database,
      resolved,
      entryId: params.messageId,
      message: params.message,
    });
  const existingAppendResult = (found: {
    message: unknown;
    messageId: string;
    timestamp?: string;
  }) => {
    const anchor = stampCommittedTranscriptEntryAnchor(
      database,
      resolved,
      readAnchor(found),
      found,
    );
    if (pending) {
      if (
        found.messageId !== pending.inputId ||
        !messagesMatchForIdempotentReplay(
          found.message,
          pendingInputWithStoredProjection(pending.message, found.message),
        )
      ) {
        throw new TranscriptTurnAdmissionConflictError(pending.inputId);
      }
      if (
        !anchor &&
        !isTranscriptEntryOnActivePathInTransaction(database, resolved.sessionId, found.messageId)
      ) {
        throw new Error("Pending input is no longer active in its admitted transcript");
      }
      consumePending(pending);
    }
    return {
      result: {
        appended: false as const,
        ...(anchor ? { anchor } : {}),
        effectiveParentId:
          !pending && anchor
            ? anchor.effectiveParentId
            : (readTranscriptIdentityByEventId(database, resolved.sessionId, found.messageId)
                ?.parentId ?? null),
        message: found.message as TMessage,
        messageId: found.messageId,
      },
    };
  };
  const idempotencyKey = readMessageIdempotencyKey(options.message);
  if (idempotencyKey && options.idempotencyLookup !== "caller-checked") {
    const existing = readTranscriptMessageByScopedIdempotencyKey(
      database,
      resolved,
      idempotencyKey,
      options.idempotencyLookup,
    );
    if (existing) {
      if (
        !pending &&
        !options.prepareMessageAfterIdempotencyCheck &&
        !messagesMatchForIdempotentReplay(existing.message, serializeForStorage(options.message))
      ) {
        throw new TranscriptTurnAdmissionConflictError(idempotencyKey);
      }
      return existingAppendResult(existing);
    }
  }

  if (pending?.alreadyPromoted && !pending.stageRelocation) {
    const committed = readTranscriptMessageByEventId(database, resolved, pending.inputId);
    if (!committed) {
      throw new Error("Pending input custody ended before transcript promotion");
    }
    return existingAppendResult(committed);
  }
  if (pending?.stageRelocation) {
    const source = readTranscriptMessageByEventId(database, resolved, pending.inputId);
    pending.message = resolvePendingInputRelocation(
      pending.message,
      source?.message,
      options.message,
    );
  }
  if (pending && !pending.alreadyPromoted) {
    pending.message = withPendingInputContextExclusion(pending.message, options.message);
  }
  const prepared = pending
    ? (pending.message as TMessage) // SAFETY: exact private custody supplies this keyed user's approved storage bytes.
    : options.prepareMessageAfterIdempotencyCheck
      ? options.prepareMessageAfterIdempotencyCheck(options.message)
      : options.message;
  if (prepared === undefined) {
    return undefined;
  }

  if (!pending && options.recordingLeaf !== undefined) {
    assertRecordingLeaf(database, resolved.sessionId, options.recordingLeaf);
  }
  if (!pending && options.expectedTranscript) {
    const current = readTranscriptContextVersionInTransaction(database, resolved.sessionId);
    const expected = options.expectedTranscript;
    if (
      current.generation !== expected.generation ||
      current.rawSeq !== expected.rawSeq ||
      current.updatedAt !== expected.updatedAt
    ) {
      throw new SqliteTranscriptMutationConflictError(resolved.sessionId);
    }
  }

  const messageId =
    pending && !pending.alreadyPromoted ? pending.inputId : (options.eventId ?? randomUUID());
  const now = options.now ?? Date.now();
  const finalMessage = pending ? prepared : serializeForStorage(prepared);
  const storedMessage =
    !options.supersedesEntryId && isRecord(finalMessage) && finalMessage.role === "assistant"
      ? withReplyRecipient(
          finalMessage,
          readRunReplyRecipientInTransaction(database, resolved, finalMessage),
        )
      : finalMessage;
  const eventPreparation = storedMessage === finalMessage ? storagePreparation : undefined;
  const preparedInvitation = !pending
    ? options.prepareMentionInvitation?.(finalMessage)
    : undefined;
  preparedInvitation?.assertCurrent();
  if (!pending) {
    options.beforeFreshMessageCommit?.();
  }
  const cursor: TranscriptAppendCursor | undefined =
    turn?.cursor ?? (readSessionActorTransactionState(database, resolved) ? undefined : {});
  if (cursor && !cursor.initialized && !cursor.initialState) {
    cursor.initialState = readTranscriptAppendStateInTransaction(database, resolved, true);
  }
  if (!turn?.headerEnsured) {
    ensureTranscriptHeader(database, resolved, options.cwd, projection, cursor);
    if (turn) {
      turn.headerEnsured = true;
    }
  }
  if (turn && turn.parentId === undefined) {
    turn.parentId = resolveTranscriptMessageAppendParent(
      database,
      resolved.sessionId,
      options,
      cursor?.initialState?.parent,
    );
  }
  const parentId = turn
    ? turn.parentId
    : resolveTranscriptMessageAppendParent(
        database,
        resolved.sessionId,
        options,
        cursor?.initialState?.parent,
      );
  const event = createTranscriptMessageEvent({
    messageId,
    parentId: parentId ?? null,
    appendMode: options.appendMode,
    supersedesEntryId: options.supersedesEntryId,
    now,
    message: storedMessage,
  });
  let eventJson: string | undefined;
  if (eventPreparation) {
    const { message: _message, ...envelope } = event;
    eventJson = serializePreparedMessageEvent(envelope, eventPreparation.messageJson);
  }
  const appendCursor = cursor ?? {};
  const appended = appendTranscriptEventInTransaction(
    database,
    resolved,
    event,
    {
      ...projection,
      ...(turn ? { touchMutation: false, independentMessageProjection: true } : {}),
      eventJson,
      preparedPayload: eventPreparation?.physicalPayload,
      idempotencyKeyMode:
        options.idempotencyLookup === "caller-checked"
          ? "relocate-owner"
          : options.idempotencyLookup === "scan-assistant"
            ? "preserve-owner"
            : "dedupe",
    },
    appendCursor,
  );
  if (!appended) {
    const existing =
      (idempotencyKey && options.idempotencyLookup !== "caller-checked"
        ? readTranscriptMessageByScopedIdempotencyKey(
            database,
            resolved,
            idempotencyKey,
            options.idempotencyLookup,
          )
        : undefined) ?? readTranscriptMessageByEventId(database, resolved, messageId);
    if (existing) {
      if (
        !options.prepareMessageAfterIdempotencyCheck &&
        !messagesMatchForIdempotentReplay(existing.message, finalMessage)
      ) {
        throw new TranscriptTurnAdmissionConflictError(idempotencyKey ?? `event:${messageId}`);
      }
      return existingAppendResult(existing);
    }
    throw new Error(`SQLite transcript append did not insert message ${messageId}.`);
  }
  const persistedMessage =
    eventPreparation?.persistedMessage ??
    // SAFETY: Receipt custody comes from this event's exact committed JSON after storage normalization.
    (JSON.parse(appended) as typeof event).message;
  const invitations = pending
    ? pending.mentionInvitations
    : options.mentionInvitation
      ? [options.mentionInvitation]
      : preparedInvitation
        ? [preparedInvitation.invitation]
        : undefined;
  let membershipChanged = false;
  if (invitations?.length) {
    const { generation, rawSeq } = readTranscriptContextVersionInTransaction(
      database,
      resolved.sessionId,
    );
    if (generation === null || rawSeq === null) {
      throw new Error("Mention invitation lost its original transcript identity");
    }
    const commit = { message: persistedMessage, invitations, source: { generation, rawSeq } };
    if (deferMentionInvitations) {
      deferMentionInvitations(commit);
    } else {
      membershipChanged = applySessionMentionInvitationsInTransaction(database, resolved, commit);
    }
  }
  if (turn) {
    turn.parentId = messageId;
  }
  const metadata = turn
    ? undefined
    : readTranscriptMessageAppendMetadataInTransaction({
        database,
        resolved,
        entryId: messageId,
        message: persistedMessage,
      });
  const anchor = stampCommittedTranscriptEntryAnchor(
    database,
    resolved,
    metadata?.anchor,
    { timestamp: event.timestamp, message: persistedMessage },
    appendCursor.appendToIndex?.readPostimage()?.state,
  );
  if (pending) {
    if (pending.stageRelocation) {
      pending.stageRelocation(messageId);
    } else {
      consumePending(pending);
    }
  }
  return retainTranscriptAppendPostimage(
    {
      result: {
        appended: true,
        ...(anchor ? { anchor } : {}),
        effectiveParentId: parentId ?? null,
        message: persistedMessage,
        messageId,
      },
      recordTimestamp: event.timestamp,
      membershipChanged,
      ...(metadata?.visibleTailEntryId !== undefined
        ? { visibleTailEntryId: metadata.visibleTailEntryId }
        : {}),
    },
    readTranscriptAppendPostimage(metadata),
  );
}
