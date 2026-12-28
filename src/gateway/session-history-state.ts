import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { captureSessionActorTranscriptRead } from "../config/sessions/session-actor-transcript-read.js";
import type {
  PaginatedSessionHistory,
  SessionHistoryMessage,
  SessionHistoryReadParams,
  SessionHistorySnapshot,
  SessionHistoryTranscriptTarget,
} from "../config/sessions/session-history-types.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { readUserProfileAliasRevision } from "../state/user-profile-events.js";
import {
  projectChatDisplayMessages,
  projectChatDisplayMessagesWithState,
  createCurrentUserProfileMessageProjector,
} from "./chat-display-projection.core.js";
import { prepareForwardedMessageCronJobNameResolver } from "./chat-display-projection.cron.js";
import { DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS } from "./chat-display-projection.helpers.js";
import {
  createSubagentCoordinationHistoryProjection,
  projectForwardedMessages,
} from "./chat-display-projection.history.js";
import {
  prepareLinkedChannelSenderDisplay,
  type LinkedChannelSenderDisplayResolver,
} from "./chat-display-projection.linked-sender-preparation.js";
import { hasProfileDependentHistorySender } from "./chat-display-projection.linked-senders.js";
import { resolveCurrentUserProfileDisplay } from "./current-user-profile-display.js";
import {
  createPreparedSessionHistorySubagentProjection,
  readSessionHistorySubagentLookup,
} from "./session-history-delta-visibility.js";
import { readSessionHistorySnapshotKernel } from "./session-history-snapshot.js";
import {
  buildPaginatedSessionHistory,
  readChatHistoryMessageSeq as resolveMessageSeq,
} from "./session-history-tail.js";
import {
  readTranscriptMessageIdempotencyKey,
  attachOpenClawTranscriptMeta,
} from "./session-transcript-entry-message.js";
import { createSessionActorTranscriptReader } from "./session-transcript-memory-reader.js";
import { resolveTranscriptPathForComparison } from "./session-transcript-path.js";
import type { SubagentCoordinationDisplayResolver } from "./session-transcript-read.types.js";
import * as sessionTranscriptReaders from "./session-transcript-readers.js";

type InlineSessionHistoryAppend = {
  message?: SessionHistoryMessage;
  messageSeq?: number;
  shouldRefresh?: boolean;
};

export const MAX_SESSION_HISTORY_LIMIT = 1000;

export async function readSessionHistorySnapshotAsync(
  params: SessionHistoryReadParams,
): Promise<SessionHistorySnapshot> {
  const memory = captureSessionActorTranscriptRead(params.target);
  if (memory) {
    const snapshot = await readSessionHistorySnapshotKernel(params, {
      readers: createSessionActorTranscriptReader(memory),
      readOnly: true,
      resolveCurrentUserProfileDisplay,
      prepareLinkedChannelDisplay: prepareLinkedChannelSenderDisplay,
      resolveCronJobName: () => undefined,
    });
    const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(
      snapshot.history.messages,
    );
    const messages = projectForwardedMessages(snapshot.history.messages, resolveCronJobName);
    memory.assertCurrent();
    return { ...snapshot, history: { ...snapshot.history, items: messages, messages } };
  }
  if (
    !params.target.storePath ||
    params.target.sessionEntry?.incognito ||
    isIncognitoSessionKey(params.target.sessionKey)
  ) {
    const snapshot = await readSessionHistorySnapshotKernel(params, {
      readers: sessionTranscriptReaders,
      resolveCurrentUserProfileDisplay,
      prepareLinkedChannelDisplay: prepareLinkedChannelSenderDisplay,
      // Match the worker projection: install current names on the completed page below.
      resolveCronJobName: () => undefined,
    });
    const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(
      snapshot.history.messages,
    );
    const messages = projectForwardedMessages(snapshot.history.messages, resolveCronJobName);
    return { ...snapshot, history: { ...snapshot.history, items: messages, messages } };
  }
  const { readSessionHistoryPageInWorker } =
    await import("../config/sessions/session-history-worker-runtime.js");
  const entry = params.target.sessionEntry;
  const snapshot = await readSessionHistoryPageInWorker({
    kind: "http",
    params: {
      ...params,
      target: {
        ...params.target,
        sessionEntry: entry
          ? {
              sessionId: entry.sessionId,
              updatedAt: entry.updatedAt,
              sessionStartedAt: entry.sessionStartedAt,
            }
          : undefined,
      },
    },
  });
  const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(
    snapshot.history.messages,
  );
  const project = createCurrentUserProfileMessageProjector(resolveCurrentUserProfileDisplay);
  const messages = projectForwardedMessages(snapshot.history.messages, resolveCronJobName).map(
    project,
  );
  return { ...snapshot, history: { ...snapshot.history, items: messages, messages } };
}

/** Tracks session-history SSE state and decides when inline appends are still valid. */
export class SessionHistorySseState {
  private readonly target: SessionHistoryTranscriptTarget;
  private readonly maxChars: number;
  private readonly limit: number | undefined;
  private cursor: string | undefined;
  private sentHistory: PaginatedSessionHistory;
  private profileDependent: boolean;
  private aliases = readUserProfileAliasRevision();
  // Null marks conflicting displays published since the last full snapshot.
  private readonly authors = new Map<string, { avatar: unknown; label?: unknown } | null>();
  private rawTranscriptSeq: number;
  private turnBoundaryPending: boolean;
  private assistantErrorPending: boolean;
  private transcriptPath: string | undefined;

  static fromSnapshot(
    params: SessionHistoryReadParams & {
      snapshot: SessionHistorySnapshot;
    },
  ): SessionHistorySseState {
    return new SessionHistorySseState(params);
  }

  private constructor(
    params: SessionHistoryReadParams & {
      snapshot: SessionHistorySnapshot;
    },
  ) {
    this.target = params.target;
    this.maxChars = params.maxChars ?? DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS;
    this.limit = params.limit;
    const snapshot = params.snapshot;
    this.cursor = snapshot.history.windowReset ? undefined : params.cursor;
    this.sentHistory = snapshot.history;
    this.profileDependent = snapshot.hasProfileDependentSender ?? true;
    this.rememberAuthors(snapshot.history.messages);
    this.rawTranscriptSeq = snapshot.rawTranscriptSeq;
    this.turnBoundaryPending = snapshot.turnBoundaryPending;
    this.assistantErrorPending = snapshot.assistantErrorPending;
    this.transcriptPath = resolveTranscriptPathForComparison(snapshot.transcriptPath);
  }

  snapshot(): PaginatedSessionHistory {
    return this.sentHistory;
  }

  // Track distinct displayed authors, not transcript bodies. A full stream can
  // cover more messages than the bounded preview retained for inline appends.
  private rememberAuthors(messages: readonly SessionHistoryMessage[]): void {
    if (!this.profileDependent) {
      return;
    }
    for (const message of messages) {
      if (this.authors.size > MAX_SESSION_HISTORY_LIMIT) {
        return;
      }
      const meta = asOptionalRecord(message["__openclaw"]);
      const sender = asOptionalRecord(meta?.senderIdentity);
      const id =
        meta?.senderDisplayProfileId ?? (sender?.type === "profile" ? sender.id : undefined);
      if (typeof id !== "string") {
        continue;
      }
      const prior = this.authors.get(id);
      const avatar = meta?.senderProfileAvatarUrl;
      if (prior === null) {
        continue;
      }
      if (
        prior &&
        (prior.avatar !== avatar ||
          (meta?.senderDisplayProfileId &&
            "label" in prior &&
            prior.label !== meta.senderDisplayName))
      ) {
        this.authors.set(id, null);
      } else if (meta?.senderDisplayProfileId || !prior) {
        this.authors.set(id, {
          avatar,
          ...(meta?.senderDisplayProfileId ? { label: meta.senderDisplayName } : {}),
        });
      }
    }
  }

  get needsProfileRefresh(): boolean {
    if (!this.profileDependent) {
      return false;
    }
    // Unlinked observations have no displayed author. Link, unlink and merge
    // commits advance the alias revision even when this map is empty.
    if (
      this.aliases !== readUserProfileAliasRevision() ||
      this.authors.size > MAX_SESSION_HISTORY_LIMIT
    ) {
      return true;
    }
    for (const [id, author] of this.authors) {
      if (!author) {
        return true;
      }
      const display = resolveCurrentUserProfileDisplay(id);
      if (
        display.kind !== "resolved" ||
        display.profileId !== id ||
        display.avatarUrl !== author.avatar ||
        ("label" in author && display.label !== author.label)
      ) {
        return true;
      }
    }
    return false;
  }

  retainRecentMessages(maxMessages: number): PaginatedSessionHistory {
    if (this.sentHistory.messages.length <= maxMessages) {
      return this.snapshot();
    }

    const messages = this.sentHistory.messages.slice(-maxMessages);
    const firstSeq = resolveMessageSeq(messages[0]);
    this.sentHistory = buildPaginatedSessionHistory({
      messages,
      hasMore: true,
      ...(firstSeq !== undefined ? { nextCursor: String(firstSeq) } : {}),
    });
    return this.snapshot();
  }

  async prepareInlineMessage(update: {
    message: unknown;
    messageId?: string;
    messageSeq?: number;
  }): Promise<() => InlineSessionHistoryAppend | null> {
    if (this.limit !== undefined || this.cursor !== undefined) {
      return () => null;
    }
    const carriedSeq = asPositiveSafeInteger(update.messageSeq);
    if (carriedSeq !== undefined && carriedSeq <= this.rawTranscriptSeq) {
      return () => ({ shouldRefresh: true });
    }
    const messageSeq = carriedSeq ?? this.rawTranscriptSeq + 1;
    const idempotencyKey = readTranscriptMessageIdempotencyKey(update.message);
    const message = attachOpenClawTranscriptMeta(update.message, {
      ...(typeof update.messageId === "string" ? { id: update.messageId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      seq: messageSeq,
    });
    const memory = captureSessionActorTranscriptRead(this.target);
    const readers = memory && createSessionActorTranscriptReader(memory);
    let subagentCoordination: SubagentCoordinationDisplayResolver | undefined;
    const lookup = readSessionHistorySubagentLookup(message);
    if (readers && lookup) {
      await readers.prepareVisibility([message]);
      subagentCoordination = readers.subagentCoordination;
    }
    if (
      lookup &&
      this.target.storePath &&
      !this.target.sessionEntry?.incognito &&
      !isIncognitoSessionKey(this.target.sessionKey)
    ) {
      const { readSessionHistoryPageInWorker } =
        await import("../config/sessions/session-history-worker-runtime.js");
      const prepared = await readSessionHistoryPageInWorker({
        kind: "inline-visibility",
        params: { target: this.target, lookup },
      });
      subagentCoordination = createPreparedSessionHistorySubagentProjection(
        prepared.subagentCoordination,
        prepared.assertCurrent,
      );
    }
    const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver([
      ...this.sentHistory.messages,
      message,
    ]);
    const resolveLinkedChannelSenderDisplay = await prepareLinkedChannelSenderDisplay([message]);
    // The stream queue retains ordering; its publisher reauthorizes before applying this transition.
    return () => {
      memory?.assertCurrent();
      return this.appendInlineMessage(
        message,
        messageSeq,
        subagentCoordination,
        resolveCronJobName,
        resolveLinkedChannelSenderDisplay,
      );
    };
  }

  private appendInlineMessage(
    message: unknown,
    messageSeq: number,
    subagentCoordination: SubagentCoordinationDisplayResolver | undefined,
    resolveCronJobName: (jobId: string) => string | undefined,
    resolveLinkedChannelSenderDisplay: LinkedChannelSenderDisplayResolver,
  ): InlineSessionHistoryAppend | null {
    subagentCoordination?.assertCurrent?.();
    const hadPendingTurnBoundary = this.turnBoundaryPending;
    const nextMessage = createSubagentCoordinationHistoryProjection(subagentCoordination)([
      message,
    ])[0];
    const nextProjection = projectChatDisplayMessagesWithState([nextMessage], {
      includeCommentaryFallbacks: true,
      maxChars: this.maxChars,
      turnBoundaryPending: hadPendingTurnBoundary,
      assistantErrorPending: this.assistantErrorPending,
      resolveCronJobName,
      resolveLinkedChannelSenderDisplay,
    });
    // Projection can split, drop, or rewrite raw transcript messages. When one
    // raw append changes multiple visible rows, callers must refresh instead of
    // emitting a misleading single SSE item.
    const projectedMessages = projectChatDisplayMessages(
      [nextMessage],
      {
        includeCommentaryFallbacks: true,
        maxChars: this.maxChars,
        resolveCurrentUserProfileDisplay,
        resolveCronJobName,
        resolveLinkedChannelSenderDisplay,
      },
      this.sentHistory.messages,
    );
    subagentCoordination?.assertCurrent?.();
    this.rawTranscriptSeq = messageSeq;
    this.turnBoundaryPending = nextProjection.turnBoundaryPending;
    this.assistantErrorPending = nextProjection.assistantErrorPending;
    if (nextProjection.assistantErrorRecoveryObserved) {
      // Keep only the pending bit here: retaining raw transcript context would
      // undo the bounded SSE memory contract. The caller rereads canonical
      // history so full projection can remove the already-emitted placeholder.
      return { shouldRefresh: true };
    }
    const projectedPrefix = projectedMessages.slice(0, this.sentHistory.messages.length);
    // A rewritten prefix needs a full refresh; only an unchanged prefix can append inline.
    if (
      projectedMessages.length > this.sentHistory.messages.length &&
      isDeepStrictEqual(projectedPrefix, this.sentHistory.messages)
    ) {
      const addedMessages = projectedMessages.slice(this.sentHistory.messages.length);
      // The full projection no longer contains the hidden input that armed the
      // boundary. Copy the flag only when this append itself carried it.
      // A visible user consumes the flag without carrying it.
      const attachedPendingBoundary = nextProjection.messages.some(
        (projected) => asOptionalRecord(projected["__openclaw"])?.turnBoundary === true,
      );
      if (attachedPendingBoundary) {
        const firstAdded = attachOpenClawTranscriptMeta(addedMessages[0], {
          turnBoundary: true,
        }) as SessionHistoryMessage;
        addedMessages[0] = firstAdded;
        projectedMessages[this.sentHistory.messages.length] = firstAdded;
      }
      if (addedMessages.length === 1) {
        const projectedMessage = expectDefined(addedMessages[0], "projected inline message");
        const emittedMessage: SessionHistoryMessage =
          resolveMessageSeq(projectedMessage) === undefined
            ? (attachOpenClawTranscriptMeta(projectedMessage, {
                seq: this.rawTranscriptSeq,
              }) as SessionHistoryMessage)
            : projectedMessage;
        this.sentHistory = buildPaginatedSessionHistory({
          messages: [...this.sentHistory.messages, emittedMessage],
          hasMore: false,
        });
        this.profileDependent ||= hasProfileDependentHistorySender(message);
        this.rememberAuthors([emittedMessage]);
        return { message: emittedMessage, messageSeq: resolveMessageSeq(emittedMessage) };
      }
    }
    if (
      nextProjection.messages.length === 0 &&
      isDeepStrictEqual(projectedMessages, this.sentHistory.messages)
    ) {
      return null;
    }
    this.sentHistory = buildPaginatedSessionHistory({
      messages: projectedMessages,
      hasMore: false,
    });
    return { shouldRefresh: true };
  }

  shouldRefreshForTranscriptPath(updatePath: string | undefined): boolean {
    const nextPath = resolveTranscriptPathForComparison(updatePath);
    return Boolean(this.transcriptPath && nextPath && this.transcriptPath !== nextPath);
  }

  async refreshAsync(): Promise<PaginatedSessionHistory> {
    const aliases = readUserProfileAliasRevision();
    const snapshot = await readSessionHistorySnapshotAsync({
      target: this.target,
      maxChars: this.maxChars,
      limit: this.limit,
      cursor: this.cursor,
    });
    if (snapshot.history.windowReset) {
      this.cursor = undefined;
    }
    this.rawTranscriptSeq = snapshot.rawTranscriptSeq;
    this.turnBoundaryPending = snapshot.turnBoundaryPending;
    this.assistantErrorPending = snapshot.assistantErrorPending;
    this.transcriptPath = resolveTranscriptPathForComparison(snapshot.transcriptPath);
    this.sentHistory = snapshot.history;
    this.profileDependent = snapshot.hasProfileDependentSender ?? true;
    this.aliases = aliases;
    this.authors.clear();
    this.rememberAuthors(snapshot.history.messages);
    return snapshot.history;
  }
}
