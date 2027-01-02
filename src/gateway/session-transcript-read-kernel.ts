import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptBoundedMessageTailPageFromProjection } from "../config/sessions/session-accessor.sqlite-active-events-read.js";
import {
  resolveLogicalMessagePosition,
  resolveHistoryReadWindowChange,
  resolveVisibleHistoryProjection,
  resolveVisibleHistoryEventCount,
} from "../config/sessions/session-accessor.sqlite-history-projection.js";
import {
  readRecentSessionTranscriptHistoryEventsFromProjection,
  prepareExactHistoryRead,
  type ExactHistoryRead,
  readSessionTranscriptHistoryEventLookupFromProjection,
  readSessionTranscriptHistoryEventPageFromProjection,
  readSessionTranscriptHistoryAnchorPageFromProjection,
} from "../config/sessions/session-accessor.sqlite-history-query.js";
import {
  readActiveMessageCandidates,
  readSessionTranscriptSourcePageFromProjection,
} from "../config/sessions/session-accessor.sqlite-history-source.js";
import type {
  CurrentTranscriptProjection,
  SessionTranscriptMessageEvent,
} from "../config/sessions/session-accessor.sqlite-projection-read.js";
import { readTranscriptDisplayDeltaFromProjection } from "../config/sessions/session-accessor.sqlite-raw-delta-read.js";
import {
  iterateVisibleMessageRange,
  resolveVisibleMessagePositions,
} from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { SessionTranscriptStorageUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { readRecentTranscriptConversationText } from "../config/sessions/transcript-recent-text.js";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import {
  boundHistoryAnchorPageRange,
  type TranscriptAnchorPageOptions,
} from "../sessions/transcript-anchor-page.js";
import type { TranscriptReadWindowOptions } from "../sessions/transcript-read-window.js";
import {
  createChatHistoryRecoveryProjection,
  isPendingAssistantError,
  projectChatDisplayMessage,
  projectChatDisplayMessagesWithState,
} from "./chat-display-projection.core.js";
import {
  dropPreSessionStartAnnouncePairs,
  isPreSessionStartAssistantMessage,
} from "./chat-display-projection.history.js";
import { MAX_PAYLOAD_BYTES } from "./payload-limits.js";
import {
  readChatHistoryMessageId,
  readChatHistoryRecoveryContext,
} from "./session-history-tail.js";
import { ArchivedTranscriptReader } from "./session-transcript-archive-reader.js";
import { sqliteMessageEventWithSeq } from "./session-transcript-entry-message.js";
import type { ResolvedTranscriptReadTarget } from "./session-transcript-read-target.js";
import type {
  ReadRecentSessionMessagesOptions,
  ReadRecentSessionMessagesResult,
  ReadSessionMessageByIdResult,
  ReadSessionMessagesAroundIdResult,
  ReadSessionMessagesResult,
  SessionTranscriptMessageBatch,
  SessionTranscriptMessageByIdOptions,
  SessionTranscriptProjectionSelection,
  SessionTranscriptProjectionSelectionResults,
  SessionTranscriptReadOptions,
  SessionTranscriptReadScope,
  SessionTranscriptReader,
  SessionTranscriptPageReader,
  SessionTranscriptVisitor,
  SubagentCoordinationDisplayResolver,
  VisibleMessageCursorGuard,
} from "./session-transcript-read.types.js";
import {
  prepareSessionTranscriptSummaryReader,
  type SessionTranscriptSummaryQuery,
} from "./session-transcript-summary.js";
import { matchesVisiblePrefixCursor } from "./session-visible-prefix-cursor.js";

export type SessionTranscriptReadAccess = {
  subagentCoordination?: SubagentCoordinationDisplayResolver;
  resolveTarget: (scope: SessionTranscriptReadScope) => Promise<ResolvedTranscriptReadTarget>;
  readSnapshot: <T>(
    target: ResolvedTranscriptReadTarget,
    read: (projection: CurrentTranscriptProjection) => T,
    options?: { readOnly?: boolean },
  ) => Promise<T>;
};

function archivedTranscriptReader(target: ResolvedTranscriptReadTarget): ArchivedTranscriptReader {
  return new ArchivedTranscriptReader({
    agentId: target.agentId,
    sessionId: target.sessionId,
    storePath: target.storePath,
  });
}

function projectSqliteHistoryEvents(entries: readonly SessionTranscriptMessageEvent[]): unknown[] {
  const messages: unknown[] = [];
  for (const entry of entries) {
    const message = sqliteMessageEventWithSeq(entry);
    if (message) {
      messages.push(message);
    }
  }
  return messages;
}

function capAnchorEventsByBytes(
  events: SessionTranscriptMessageEvent[],
  options: TranscriptAnchorPageOptions,
): SessionTranscriptMessageEvent[] {
  if (options.maxBytes === undefined) {
    return events;
  }
  const anchor = events.findIndex(({ event }) => asOptionalRecord(event)?.id === options.messageId);
  const range = boundHistoryAnchorPageRange(
    { readStart: 0, endExclusive: events.length, hasOverreadContext: false, offset: 0 },
    anchor >= 0 ? anchor : options.direction === "newer" ? 0 : events.length - 1,
    Math.max(1_024, Math.floor(options.maxBytes)),
    (index) => jsonUtf8Bytes(events[index]) + 1,
  );
  return events.slice(range.start, range.endExclusive);
}

function readRecentSqliteMessageRecords(
  projection: CurrentTranscriptProjection,
  opts?: Partial<ReadRecentSessionMessagesOptions> & TranscriptReadWindowOptions,
): ReadRecentSessionMessagesResult {
  const maxMessages = Math.max(0, Math.floor(opts?.maxMessages ?? 0));
  const page = readRecentSessionTranscriptHistoryEventsFromProjection(projection, {
    maxMessages,
    maxBytes: resolveIntegerOption(opts?.maxBytes, 8 * 1024 * 1024, { min: 1024 }),
    maxLines: resolveIntegerOption(opts?.maxLines, maxMessages * 20 + 20, { min: maxMessages }),
    captureReadWindow: opts?.captureReadWindow,
    expectedReadWindow: opts?.expectedReadWindow,
  });
  return {
    ...(page.activeLeafEntryId !== undefined ? { activeLeafEntryId: page.activeLeafEntryId } : {}),
    ...(page.deltaCursor ? { deltaCursor: page.deltaCursor } : {}),
    displaySource: page.displaySource,
    ...(page.readWindow ? { readWindow: page.readWindow } : {}),
    ...(page.windowReset ? { windowReset: true } : {}),
    messages: projectSqliteHistoryEvents(page.events),
    totalMessages: page.totalMessages,
  };
}

function filterSessionMessagesMatchingId(messages: unknown[], messageId: string): unknown[] {
  return messages.filter(
    (message) => asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id === messageId,
  );
}

type PageSelection = Exclude<SessionTranscriptProjectionSelection, { kind: "by-id" | "by-ids" }>;

function selectSessionTranscriptProjection<Selection extends PageSelection>(
  projection: CurrentTranscriptProjection,
  selection: Selection,
  sessionFile?: string,
): SessionTranscriptProjectionSelectionResults[Selection["kind"]];
function selectSessionTranscriptProjection(
  projection: CurrentTranscriptProjection,
  selection: PageSelection,
  sessionFile?: string,
): SessionTranscriptProjectionSelectionResults[PageSelection["kind"]] {
  switch (selection.kind) {
    case "recent-text":
      return readRecentTranscriptConversationText(
        (page) => readSessionTranscriptBoundedMessageTailPageFromProjection(projection, page),
        selection.options,
      );
    case "delta":
      return readTranscriptDisplayDeltaFromProjection(projection, selection.options);
    case "count":
      return resolveVisibleHistoryEventCount(projection);
    case "recent":
      return {
        ...readRecentSqliteMessageRecords(projection, selection.options),
        transcriptPath: sessionFile,
        transcriptSource: "active",
      };
    case "page": {
      const page = readSessionTranscriptHistoryEventPageFromProjection(
        projection,
        selection.options,
      );
      return {
        ...(Object.hasOwn(page, "activeLeafEntryId")
          ? { activeLeafEntryId: page.activeLeafEntryId }
          : {}),
        ...(page.olderOffset !== undefined ? { olderOffset: page.olderOffset } : {}),
        ...(page.deltaCursor ? { deltaCursor: page.deltaCursor } : {}),
        ...(page.omittedOversized ? { omittedOversized: true } : {}),
        messages: projectSqliteHistoryEvents(page.events),
        displaySource: page.displaySource,
        ...(page.readWindow ? { readWindow: page.readWindow } : {}),
        ...(page.windowReset ? { windowReset: true } : {}),
        totalMessages: page.totalMessages,
        transcriptPath: sessionFile,
        transcriptSource: "active",
      };
    }
    case "around-id": {
      const page = readSessionTranscriptHistoryAnchorPageFromProjection(
        projection,
        selection.options,
      );
      if (!page.found) {
        return {
          found: false,
          hasOverreadContext: false,
          messages: [],
          offset: 0,
          totalMessages: page.totalMessages,
          transcriptPath: sessionFile,
        };
      }
      const events = capAnchorEventsByBytes(page.events, selection.options);
      return {
        found: true,
        ...(page.windowReset ? { windowReset: true } : {}),
        ...(page.readWindow ? { readWindow: page.readWindow } : {}),
        displaySource: page.displaySource,
        ...(page.historical ? { historical: true } : {}),
        hasOverreadContext: page.hasOverreadContext && events[0] === page.events[0],
        messages: events.map(sqliteMessageEventWithSeq).filter((message) => message !== undefined),
        offset: events.length ? page.totalMessages - events.at(-1)!.seq : page.offset,
        totalMessages: page.totalMessages,
        transcriptPath: sessionFile,
      };
    }
    case "source": {
      if (selection.options.mode === "probe-active-ids") {
        const events = readActiveMessageCandidates(projection, selection.options.messageIds ?? []);
        return { messages: projectSqliteHistoryEvents(events), transcriptPath: sessionFile };
      }
      const { events, ...page } = readSessionTranscriptSourcePageFromProjection(
        projection,
        selection.options,
      );
      return {
        ...page,
        messages: projectSqliteHistoryEvents(events),
        transcriptPath: sessionFile,
      };
    }
    case "lookup": {
      const lookup = readSessionTranscriptHistoryEventLookupFromProjection(
        projection,
        selection.messageId,
      );
      return {
        hasDisplayMessages: lookup.hasDisplayMessages,
        messages: filterSessionMessagesMatchingId(
          projectSqliteHistoryEvents(lookup.events),
          selection.messageId,
        ),
      };
    }
  }
  throw new Error("Unsupported transcript history selection");
}

type VisitProjectionMessage = (
  message: unknown,
  seq: number,
  entry?: Parameters<typeof sqliteMessageEventWithSeq>[0],
) => void;

function visitProjectionMessages(
  projection: CurrentTranscriptProjection,
  visit: VisitProjectionMessage,
  isDone?: () => boolean,
): number {
  let count = 0;
  const visible = resolveVisibleMessagePositions(projection);
  for (const entry of iterateVisibleMessageRange(projection, 0, visible.total)) {
    const message = asOptionalRecord(entry.event)?.message;
    if (message !== undefined) {
      visit(message, entry.seq, entry);
      count += 1;
      if (isDone?.()) {
        break;
      }
    }
  }
  return count;
}

export async function filterSessionMessageHistoryVisibility(
  selected: ReadSessionMessageByIdResult,
  scope: SessionTranscriptReadScope,
  messageId: string,
  visibility: SessionTranscriptMessageByIdOptions["historyVisibility"],
  readers: SessionTranscriptPageReader,
): Promise<ReadSessionMessageByIdResult> {
  const { historyContext, ...result } = selected;
  if (!visibility || !result.found) {
    return result;
  }
  if (
    !dropPreSessionStartAnnouncePairs(
      historyContext?.precedingMessage === undefined
        ? [result.message]
        : [historyContext.precedingMessage, result.message],
      visibility.sessionStartedAt,
    ).includes(result.message)
  ) {
    return { found: false, oversized: false, historyHidden: true, readWindow: result.readWindow };
  }
  if (result.oversized) {
    return {
      found: true,
      oversized: true,
      readWindow: result.readWindow,
      ...(result.seq === undefined ? {} : { seq: result.seq }),
    };
  }
  if (isPendingAssistantError(result.message)) {
    const archive = historyContext?.transcriptPath
      ? new ArchivedTranscriptReader({
          exactArchivePath: historyContext.transcriptPath,
          sessionId: scope.sessionId,
        })
      : undefined;
    const recoveryReaders = {
      ...readers,
      readSessionMessagesAroundIdWithStatsAsync: archive
        ? (_scope: SessionTranscriptReadScope, options: TranscriptAnchorPageOptions) =>
            archive.readAroundId(options)
        : readers.readSessionMessagesAroundIdWithStatsAsync,
    };
    const createRecovery = () =>
      createChatHistoryRecoveryProjection({
        maxChars: MAX_PAYLOAD_BYTES,
        subagentCoordination: readers.subagentCoordination,
      });
    const recovery = createRecovery();
    recovery.append([result.message]);
    const context = await readChatHistoryRecoveryContext({
      assistantErrorPending: true,
      hasOlder: false,
      hasNewer: true,
      messages: [result.message],
      createRecovery: () => recovery,
      readers: recoveryReaders,
      readScope: scope,
      displaySource: historyContext?.displaySource,
      maxBytes: MAX_PAYLOAD_BYTES,
      sessionStartedAt: visibility.sessionStartedAt,
    });
    const projected = projectChatDisplayMessagesWithState([result.message, ...context.newer], {
      maxChars: MAX_PAYLOAD_BYTES,
      subagentCoordination: readers.subagentCoordination,
      resolveCronJobName: () => undefined,
    });
    const projectedMessage = projected.messages.find(
      (message) => readChatHistoryMessageId(message) === messageId,
    );
    if (!projectedMessage) {
      return { found: false, oversized: false, historyHidden: true, readWindow: result.readWindow };
    }
    return { ...result, message: projectedMessage };
  }
  if (visibility.requireVisible) {
    const projected = projectChatDisplayMessagesWithState([result.message], {
      maxChars: MAX_PAYLOAD_BYTES,
      includeCommentaryFallbacks: true,
      subagentCoordination: readers.subagentCoordination,
      resolveCronJobName: () => undefined,
    });
    const message = projected.messages.find(
      (entry) => readChatHistoryMessageId(entry) === messageId,
    );
    return message
      ? { ...result, message }
      : { found: false, oversized: false, historyHidden: true, readWindow: result.readWindow };
  }
  return result;
}

export function createExactMessageProjector(
  scope: SessionTranscriptReadScope,
  batch: SessionTranscriptMessageBatch,
  readers: SessionTranscriptPageReader,
) {
  return async (result: ReadSessionMessageByIdResult, id: string) =>
    projectReplyPreview(
      await filterSessionMessageHistoryVisibility(
        result,
        scope,
        id,
        batch.options.historyVisibility,
        readers,
      ),
      batch,
      readers,
    );
}

function readExactGroup(
  projection: CurrentTranscriptProjection,
  select: ExactHistoryRead,
  start: number,
  options: SessionTranscriptMessageByIdOptions,
  remaining: number,
): ReadSessionMessageByIdResult[] {
  const readWindow = options.expectedReadWindow;
  if (
    readWindow &&
    resolveHistoryReadWindowChange(
      projection,
      resolveVisibleHistoryProjection(projection),
      readWindow,
    )
  ) {
    return Array.from({ length: remaining }, () => ({
      found: false,
      oversized: false,
      windowReset: true,
    }));
  }
  const visibility = options.historyVisibility;
  const results: ReadSessionMessageByIdResult[] = [];
  for (const event of select(projection, start)) {
    if (
      !event ||
      (readWindow &&
        (!readWindow.anchor ||
          event.seq > readWindow.anchor.seq ||
          (readWindow.latestResetRawSeq !== null && event.eventSeq < readWindow.latestResetRawSeq)))
    ) {
      results.push({ found: false, oversized: false, ...(readWindow ? { readWindow } : {}) });
      continue;
    }
    const result: ReadSessionMessageByIdResult = {
      found: true,
      message: sqliteMessageEventWithSeq(event),
      oversized: false,
      seq: event.seq,
      ...(readWindow ? { readWindow } : {}),
    };
    if (visibility) {
      result.historyContext = event.preceding
        ? {
            displaySource: event.displayPosition?.source,
            precedingMessage: sqliteMessageEventWithSeq(event.preceding),
          }
        : { displaySource: event.displayPosition?.source };
    }
    if (event.serializedBytes !== undefined) {
      result.serializedBytes = event.serializedBytes;
    }
    results.push(result);
  }
  return results;
}

export function createSessionTranscriptReader(access: SessionTranscriptReadAccess) {
  async function visitSessionMessagesAsync(
    scope: SessionTranscriptReadScope,
    visit: VisitProjectionMessage,
    isDone?: () => boolean,
  ): Promise<number> {
    const target = await access.resolveTarget(scope);
    return access.readSnapshot(target, (projection) =>
      visitProjectionMessages(projection, visit, isDone),
    );
  }

  async function readVisibleMessageBySeqAsync(
    scope: SessionTranscriptReadScope,
    seq: number,
    guard?: VisibleMessageCursorGuard,
  ): Promise<{ message: unknown; seq: number } | undefined> {
    if (!Number.isInteger(seq) || seq <= 0) {
      return undefined;
    }
    const target = await access.resolveTarget(scope);
    return access.readSnapshot(target, (projection) => {
      const visible = resolveVisibleMessagePositions(projection);
      if (guard && !matchesVisiblePrefixCursor(projection, visible, guard)) {
        return undefined;
      }
      const logical = resolveLogicalMessagePosition(visible, seq - 1);
      if (logical === undefined || logical >= visible.total) {
        return undefined;
      }
      for (const entry of iterateVisibleMessageRange(projection, logical, logical + 1)) {
        const message = asOptionalRecord(entry.event)?.message;
        return message !== undefined ? { message, seq: entry.seq } : undefined;
      }
      return undefined;
    });
  }

  async function readSessionTranscriptSummaryAsync(
    scope: SessionTranscriptReadScope,
    query: SessionTranscriptSummaryQuery,
  ) {
    const select = await prepareSessionTranscriptSummaryReader(query);
    const target = await access.resolveTarget(scope);
    return access.readSnapshot(target, (projection) =>
      select((visit) => {
        visitProjectionMessages(projection, visit);
      }),
    );
  }

  function readSnapshotIfPresent<Selection extends PageSelection>(
    target: ResolvedTranscriptReadTarget,
    selection: Selection,
    options?: SessionTranscriptReadOptions,
  ) {
    return withSnapshotIfPresent(
      target,
      (projection) => selectSessionTranscriptProjection(projection, selection, target.sessionFile),
      options,
    );
  }

  async function withSnapshotIfPresent<T>(
    target: ResolvedTranscriptReadTarget,
    read: (projection: CurrentTranscriptProjection) => T,
    options?: SessionTranscriptReadOptions,
  ): Promise<T | undefined> {
    try {
      return await access.readSnapshot(target, read, options);
    } catch (error) {
      if (
        error instanceof SessionTranscriptStorageUnavailableError &&
        error.reason === "database-missing" &&
        (options === undefined || options.allowResetArchiveFallback === true) &&
        !options?.readOnly
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async function readSessionMessageCountAsync(scope: SessionTranscriptReadScope): Promise<number> {
    const target = await access.resolveTarget(scope);
    return (await readSnapshotIfPresent(target, { kind: "count" })) ?? 0;
  }

  async function readSessionMessagesWithSourceAsync(
    scope: SessionTranscriptReadScope,
    opts: Parameters<SessionTranscriptReader["readSessionMessagesWithSourceAsync"]>[1],
  ): Promise<ReadSessionMessagesResult> {
    const target = await access.resolveTarget(scope);
    if (opts.cursor?.kind === "archive") {
      return archivedTranscriptReader(target).readSourcePage(opts, opts.cursor.snapshot);
    }
    const snapshot = (await readSnapshotIfPresent(
      target,
      { kind: "source", options: opts },
      opts,
    )) ?? { messages: [] };
    if (
      opts.allowResetArchiveFallback === true &&
      !opts.cursor &&
      (snapshot.snapshot?.totalMessages ?? 0) === 0
    ) {
      return archivedTranscriptReader(target).readSourcePage(
        opts,
        snapshot.snapshot ?? {
          indexedSeq: -1,
          activeEventCount: 0,
          totalMessages: 0,
          generation: undefined,
          tailEventSeq: undefined,
          resetSeq: null,
        },
      );
    }
    return snapshot;
  }

  async function readSessionMessageByIdAsync(
    scope: SessionTranscriptReadScope,
    messageId: string,
    opts?: SessionTranscriptMessageByIdOptions & { allowResetArchiveFallback?: boolean },
  ): Promise<ReadSessionMessageByIdResult> {
    const results = await readSessionMessagesByIdsAsync(scope, {
      messageIds: [messageId],
      options: opts ?? {},
    });
    return results[0]!;
  }

  async function readSessionMessagesByIdsAsync(
    scope: SessionTranscriptReadScope,
    batch: SessionTranscriptMessageBatch,
    signal?: AbortSignal,
  ): Promise<ReadSessionMessageByIdResult[]> {
    const target = await access.resolveTarget(scope);
    const { messageIds, options } = batch;
    const visibility = options.historyVisibility;
    const project = createExactMessageProjector(scope, batch, {
      ...reader,
      subagentCoordination: access.subagentCoordination,
    });
    const results: ReadSessionMessageByIdResult[] = [];
    const missing: string[] = [];
    let select: ExactHistoryRead | undefined;
    for (let start = 0; start < messageIds.length;) {
      signal?.throwIfAborted();
      const group = await withSnapshotIfPresent(target, (projection) => {
        select ??= prepareExactHistoryRead(
          projection,
          messageIds,
          options,
          visibility?.sessionStartedAt !== undefined
            ? (candidate) =>
                isPreSessionStartAssistantMessage(
                  sqliteMessageEventWithSeq(candidate),
                  visibility.sessionStartedAt,
                )
            : undefined,
        );
        return readExactGroup(projection, select, start, options, messageIds.length - start);
      });
      if (!group) {
        for (const id of messageIds.slice(start)) {
          missing.push(id);
          results.push({
            found: false,
            oversized: false,
            ...(options.expectedReadWindow ? { windowReset: true } : {}),
          });
        }
        break;
      }
      for (const result of group) {
        const id = messageIds[start++]!;
        if (!result.found) {
          missing.push(id);
        }
        results.push(await project(result, id));
      }
    }
    const archiveIds = options.expectedReadWindow
      ? messageIds.filter((_, index) => results[index]?.windowReset)
      : missing;
    if (options.allowResetArchiveFallback && !options.currentOnly && archiveIds.length) {
      const archived = await archivedTranscriptReader(target).readByIds(
        archiveIds,
        visibility,
        project,
        options.expectedReadWindow,
      );
      for (const [index, id] of messageIds.entries()) {
        const original = archived.get(id);
        if (original) {
          results[index] = original;
        }
      }
    }
    return results;
  }

  async function readSessionMessagesMatchingIdAsync(
    scope: SessionTranscriptReadScope,
    messageId: string,
  ): Promise<unknown[]> {
    const target = await access.resolveTarget(scope);
    const lookup = await access.readSnapshot(target, (projection) =>
      selectSessionTranscriptProjection(projection, { kind: "lookup", messageId }),
    );
    if (lookup.hasDisplayMessages) {
      return lookup.messages;
    }
    return filterSessionMessagesMatchingId(
      await archivedTranscriptReader(target).readMessageCandidatesById(messageId),
      messageId,
    );
  }

  async function readMessagePage(
    scope: SessionTranscriptReadScope,
    selection: Extract<SessionTranscriptProjectionSelection, { kind: "recent" | "page" }>,
  ): Promise<ReadRecentSessionMessagesResult> {
    const target = await access.resolveTarget(scope);
    const page = (await readSnapshotIfPresent(target, selection, selection.options)) ?? {
      messages: [],
      totalMessages: 0,
    };
    if (
      !page.windowReset &&
      page.totalMessages === 0 &&
      (selection.kind === "page" || page.messages.length === 0) &&
      selection.options.allowResetArchiveFallback === true
    ) {
      const archive = archivedTranscriptReader(target);
      return selection.kind === "recent"
        ? archive.readRecentWithStats(selection.options)
        : archive.readPage(selection.options);
    }
    return { ...page, transcriptPath: target.sessionFile, transcriptSource: "active" };
  }

  const readRecentSessionMessagesWithStatsAsync: SessionTranscriptReader["readRecentSessionMessagesWithStatsAsync"] =
    (scope, options) => readMessagePage(scope, { kind: "recent", options });
  const readSessionMessagesPageWithStatsAsync: SessionTranscriptReader["readSessionMessagesPageWithStatsAsync"] =
    (scope, options) => readMessagePage(scope, { kind: "page", options });
  async function readSessionMessagesAroundIdWithStatsAsync(
    scope: SessionTranscriptReadScope,
    opts: TranscriptAnchorPageOptions & SessionTranscriptReadOptions,
  ): Promise<ReadSessionMessagesAroundIdResult> {
    const target = await access.resolveTarget(scope);
    const sessionFile =
      !scope.sessionFile &&
      scope.sessionEntry?.sessionId &&
      scope.sessionEntry.sessionId !== scope.sessionId
        ? undefined
        : target.sessionFile;
    const page = await readSnapshotIfPresent(target, { kind: "around-id", options: opts }, opts);
    if (!page?.found) {
      if (opts.allowResetArchiveFallback === true) {
        return await new ArchivedTranscriptReader({
          agentId: target.agentId,
          sessionFile,
          sessionId: target.sessionId,
          storePath: target.storePath,
        }).readAroundId(opts);
      }
      return {
        found: false,
        hasOverreadContext: false,
        messages: [],
        offset: 0,
        totalMessages: page?.totalMessages ?? 0,
        transcriptPath: target.sessionFile,
      };
    }
    return page;
  }

  const reader = {
    visitSessionMessagesAsync,
    readVisibleMessageBySeqAsync,
    readSessionTranscriptSummaryAsync,
    readSessionMessageCountAsync,
    readSessionMessagesWithSourceAsync,
    readSessionMessageByIdAsync,
    readSessionMessagesByIdsAsync,
    readSessionMessagesMatchingIdAsync,
    readRecentSessionMessagesWithStatsAsync,
    readSessionMessagesPageWithStatsAsync,
    readSessionMessagesAroundIdWithStatsAsync,
  };
  return reader satisfies SessionTranscriptReader & SessionTranscriptVisitor;
}

export function projectReplyPreview(
  result: ReadSessionMessageByIdResult,
  batch: SessionTranscriptMessageBatch,
  readers: Pick<SessionTranscriptPageReader, "subagentCoordination">,
): ReadSessionMessageByIdResult {
  if (!batch.replyPreview || !result.message || result.oversized) {
    return result;
  }
  const projected = projectChatDisplayMessage(result.message, {
    maxChars: 500,
    includePluginSteering: batch.replyPreview.includePluginSteering,
    subagentCoordination: readers.subagentCoordination,
    resolveCronJobName: () => undefined,
  });
  if (!projected) {
    return { ...result, message: undefined };
  }
  const preview = { ...projected };
  delete preview.provider;
  delete preview.model;
  return jsonUtf8Bytes(preview) > 8 * 1024
    ? { ...result, oversized: true, message: undefined }
    : { ...result, message: structuredClone(preview) };
}
