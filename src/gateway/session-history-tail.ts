import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  PaginatedSessionHistory,
  SessionHistoryMessage,
} from "../config/sessions/session-history-types.js";
import { SessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveTranscriptPageEnd } from "../sessions/transcript-anchor-page.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import type { TranscriptReadWindow } from "../sessions/transcript-read-window.js";
import {
  projectChatDisplayMessagesWithState,
  type ChatDisplayProjectionOptions,
  createChatHistoryRecoveryProjection,
  isChatHistoryRecoveryUserBoundary,
} from "./chat-display-projection.core.js";
import {
  dropPreSessionStartAnnouncePairs,
  projectedHistoryTurnBoundary,
  createPreSessionStartAnnouncePairFilter,
} from "./chat-display-projection.history.js";
import type { CurrentUserProfileDisplayResolver } from "./current-user-profile-display.js";
import type {
  SessionTranscriptPageReader,
  ReadRecentSessionMessagesResult,
  SessionTranscriptReadScope,
} from "./session-transcript-read.types.js";

export const SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES = 8_000;
const SILENT_CHAT_HISTORY_TAIL_SCAN_CHUNK_MESSAGES = 100;
const SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_CHUNK_MESSAGES = 400;
const HISTORY_PAGE_MAX_BYTES = 1024 * 1024;

export function resolveCursorSeq(cursor: string | undefined): number | undefined {
  if (!cursor) {
    return undefined;
  }
  const normalized = cursor.startsWith("seq:") ? cursor.slice(4) : cursor;
  if (!/^\d+$/.test(normalized)) {
    return undefined;
  }
  const value = Number(normalized);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function buildPaginatedSessionHistory(params: {
  messages: SessionHistoryMessage[];
  hasMore: boolean;
  nextCursor?: string;
}): PaginatedSessionHistory {
  return {
    items: params.messages,
    messages: params.messages,
    hasMore: params.hasMore,
    ...(params.nextCursor ? { nextCursor: params.nextCursor } : {}),
  };
}

function resolveChatHistoryPageStart(
  messages: unknown[],
  limit: number,
  endExclusive = messages.length,
  sequence = readChatHistoryMessageSeq,
): number {
  let start = Math.max(0, endExclusive - limit);
  if (start > 0) {
    const pageSeqs = new Set<number>();
    let indexedStart = endExclusive;
    for (let index = start - 1; index >= 0; index--) {
      while (indexedStart > start) {
        const pageSeq = sequence(messages[--indexedStart]);
        if (pageSeq !== undefined) {
          pageSeqs.add(pageSeq);
        }
      }
      const seq = sequence(messages[index]);
      if (seq !== undefined && pageSeqs.has(seq)) {
        start = index;
      }
    }
  }
  return start;
}

export function paginateSessionMessages(
  messages: SessionHistoryMessage[],
  limit: number | undefined,
  cursor: string | undefined,
): PaginatedSessionHistory {
  const cursorSeq = resolveCursorSeq(cursor);
  let endExclusive = messages.length;
  if (typeof cursorSeq === "number") {
    endExclusive = messages.findIndex((message, index) => {
      const seq = readChatHistoryMessageSeq(message);
      if (typeof seq === "number") {
        return seq >= cursorSeq;
      }
      return index + 1 >= cursorSeq;
    });
    if (endExclusive < 0) {
      endExclusive = messages.length;
    }
  }
  const start =
    typeof limit === "number" && limit > 0
      ? resolveChatHistoryPageStart(messages, limit, endExclusive)
      : 0;
  const paginatedMessages = messages.slice(start, endExclusive);
  const firstSeq = readChatHistoryMessageSeq(paginatedMessages[0]);
  return buildPaginatedSessionHistory({
    messages: paginatedMessages,
    hasMore: start > 0,
    ...(start > 0 && typeof firstSeq === "number" ? { nextCursor: String(firstSeq) } : {}),
  });
}

export function readChatHistoryMessageId(message: unknown): string | undefined {
  const id = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id;
  return typeof id === "string" && id ? id : undefined;
}

export function readChatHistoryMessageSeq(message: unknown): number | undefined {
  const metadata = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  return asPositiveSafeInteger(metadata?.seq);
}

export function readChatHistoryPaginationKey(message: unknown): string | undefined {
  const id = readChatHistoryMessageId(message);
  if (id) {
    return `id:${id}`;
  }
  const seq = readChatHistoryMessageSeq(message);
  return seq === undefined ? undefined : `seq:${seq}`;
}

export function dropChatHistoryOverreadContextMessage(
  messages: unknown[],
  contextMessage: unknown,
): unknown[] {
  if (contextMessage === undefined) {
    return messages;
  }
  const index = messages.indexOf(contextMessage);
  return index < 0 ? messages : [...messages.slice(0, index), ...messages.slice(index + 1)];
}

export type IncrementalChatHistoryTail = {
  windowReset?: boolean;
  overreadContextMessage: unknown;
  projection: ReturnType<typeof projectChatDisplayMessagesWithState>;
  projected: unknown[];
  rawMessages: unknown[];
  rawPageMessages: number;
  readPage: ReadRecentSessionMessagesResult;
  oldestMessageId?: string;
  newestMessageId?: string;
  hasOlder: boolean;
};

export async function readChatHistoryAnchorPage(
  readers: SessionTranscriptPageReader,
  scope: SessionTranscriptReadScope,
  options: Parameters<SessionTranscriptPageReader["readSessionMessagesAroundIdWithStatsAsync"]>[1],
) {
  const page = await readers.readSessionMessagesAroundIdWithStatsAsync(scope, {
    ...options,
    captureReadWindow: Boolean(options.direction),
  });
  if (
    !options.direction ||
    !page.found ||
    page.windowReset ||
    page.messages.length !== 1 ||
    readChatHistoryMessageId(page.messages[0]) !== options.messageId ||
    (options.direction === "older"
      ? readChatHistoryMessageSeq(page.messages[0]) === 1
      : page.offset === 0)
  ) {
    return page;
  }
  const next = await readers.readSessionMessagesAroundIdWithStatsAsync(scope, {
    ...options,
    excludeAnchor: true,
    expectedReadWindow: page.readWindow,
  });
  if (!next.found || next.windowReset || next.displaySource !== page.displaySource) {
    return { ...next, messages: [], windowReset: true };
  }
  return {
    ...next,
    messages:
      options.direction === "older"
        ? [...next.messages, ...page.messages]
        : [...page.messages, ...next.messages],
  };
}

async function readNewerChatHistoryMessages(params: {
  anchorId: string;
  limit: number;
  readScope: SessionTranscriptReadScope;
  readers: SessionTranscriptPageReader;
  displaySource: string | undefined;
  expectedReadWindow?: TranscriptReadWindow;
  readOnly?: boolean;
}): Promise<unknown[]> {
  const page = await readChatHistoryAnchorPage(params.readers, params.readScope, {
    messageId: params.anchorId,
    maxMessages: params.limit + 1,
    direction: "newer",
    expectedReadWindow: params.expectedReadWindow,
    allowResetArchiveFallback: true,
    readOnly: params.readOnly,
  });
  if (page.windowReset || !page.found || page.displaySource !== params.displaySource) {
    throw new SessionTranscriptProjectionUnavailableError(
      params.readScope.sessionId,
      "window-changed",
    );
  }
  const anchorIndex = page.messages.findIndex(
    (message) => readChatHistoryMessageId(message) === params.anchorId,
  );
  if (anchorIndex < 0) {
    throw new SessionTranscriptProjectionUnavailableError(
      params.readScope.sessionId,
      "window-changed",
    );
  }
  return page.messages.slice(anchorIndex + 1, anchorIndex + 1 + params.limit);
}

export async function readChatHistoryRecoveryContext(params: {
  messages: unknown[];
  createRecovery: (messages: unknown[]) => {
    append: (messages: unknown[]) => void;
    readonly pending: boolean;
  };
  readScope: SessionTranscriptReadScope;
  readers: SessionTranscriptPageReader;
  displaySource: string | undefined;
  expectedReadWindow?: TranscriptReadWindow;
  maxBytes: number;
  readOnly?: boolean;
  sessionStartedAt?: number;
}): Promise<unknown[]> {
  const context: unknown[] = [];
  const filterAnnounces = createPreSessionStartAnnouncePairFilter(params.sessionStartedAt);
  let recovery: ReturnType<typeof params.createRecovery> | undefined;
  let anchorId = readChatHistoryMessageId(params.messages.at(-1));
  let scannedBytes = 0;
  let scannedMessages = 0;
  while (anchorId && scannedMessages < SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES) {
    const chunkSize = Math.min(
      SILENT_CHAT_HISTORY_TAIL_SCAN_CHUNK_MESSAGES,
      SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES - scannedMessages,
    );
    const newer = await readNewerChatHistoryMessages({
      anchorId,
      limit: chunkSize,
      readScope: params.readScope,
      readers: params.readers,
      displaySource: params.displaySource,
      expectedReadWindow: params.expectedReadWindow,
      readOnly: params.readOnly,
    });
    if (newer.length === 0) {
      break;
    }
    const previousContextLength = context.length;
    let boundaryReached = false;
    for (const message of newer) {
      scannedMessages++;
      scannedBytes += Buffer.byteLength(JSON.stringify(message), "utf8");
      if (scannedBytes > params.maxBytes) {
        return context;
      }
      anchorId = readChatHistoryMessageId(message);
      if (filterAnnounces([message]).length === 0) {
        continue;
      }
      context.push(message);
      if (isChatHistoryRecoveryUserBoundary(message)) {
        boundaryReached = true;
        break;
      }
    }
    if (boundaryReached) {
      break;
    }
    recovery ??= params.createRecovery(params.messages);
    recovery.append(context.slice(previousContextLength));
    if (!recovery.pending) {
      break;
    }
  }
  return context;
}

const PLAIN_CHAT_FIELDS = new Set([
  "role",
  "content",
  "timestamp",
  "__openclaw",
  "stopReason",
  "usage",
  "provider",
  "model",
  "api",
]);

function canResolveVisibility(message: unknown, readers: SessionTranscriptPageReader): boolean {
  return (
    readers.subagentCoordination !== undefined ||
    asOptionalRecord(message)?.role === "user" ||
    readSessionTranscriptRunId(message) === undefined
  );
}

function isBoundedChatText(value: unknown, maxChars: number): boolean {
  const message = asOptionalRecord(value);
  if (!message || (message.role !== "user" && message.role !== "assistant")) {
    return false;
  }
  const { content } = message;
  const block =
    Array.isArray(content) && content.length === 1 ? asOptionalRecord(content[0]) : undefined;
  const text = block?.type === "text" && Object.keys(block).length === 2 ? block.text : content;
  return (
    typeof text === "string" &&
    text.length <= maxChars &&
    message.stopReason !== "error" &&
    !asOptionalRecord(message["__openclaw"])?.catalogDisplay &&
    Object.keys(message).every((key) => PLAIN_CHAT_FIELDS.has(key))
  );
}

async function readIncrementalChatHistoryTailAttempt(params: {
  entry: SessionEntry | undefined;
  readScope: SessionTranscriptReadScope;
  readers: SessionTranscriptPageReader;
  effectiveMaxChars: number;
  toolResultMaxChars?: number;
  includePluginSteering?: boolean;
  includeCommentaryLineRanges?: boolean;
  max: number;
  maxBytes: number;
  offset?: number;
  beforeSeq?: number;
  preserveProjectionContext?: boolean;
  isPageFull?: (
    projection: Pick<
      ReturnType<typeof projectChatDisplayMessagesWithState>,
      "messages" | "activity"
    >,
  ) => boolean;
  readMessageSequence?: (message: unknown) => number | undefined;
  readOnly?: boolean;
  deferProfileDisplay?: boolean;
  resolveCurrentUserProfileDisplay?: CurrentUserProfileDisplayResolver;
  resolveCronJobName?: ChatDisplayProjectionOptions["resolveCronJobName"];
}): Promise<IncrementalChatHistoryTail> {
  const { resolveCurrentUserProfileDisplay } = params;
  const readSequence = params.readMessageSequence ?? readChatHistoryMessageSeq;
  let offset = params.offset ?? 0;
  const requestedBeforeSeq = params.beforeSeq;
  const rawHistoryWindowMessages = Math.max(1, Math.floor(params.max)) * 20 + 20;
  let initialMessages =
    requestedBeforeSeq !== undefined
      ? Math.min(rawHistoryWindowMessages, Math.max(1, params.max))
      : params.preserveProjectionContext && offset === 0
        ? rawHistoryWindowMessages
        : Math.min(
            rawHistoryWindowMessages,
            Math.max(1, offset === 0 ? params.max * 3 : params.max),
          );
  const readPage =
    offset === 0 && requestedBeforeSeq === undefined
      ? await params.readers.readRecentSessionMessagesWithStatsAsync(params.readScope, {
          maxMessages: initialMessages + 1,
          maxLines: initialMessages + 1,
          maxBytes: HISTORY_PAGE_MAX_BYTES,
          allowResetArchiveFallback: true,
          captureReadWindow: true,
          readOnly: params.readOnly,
        })
      : await params.readers.readSessionMessagesPageWithStatsAsync(params.readScope, {
          offset,
          ...(requestedBeforeSeq === undefined ? {} : { beforeSeq: requestedBeforeSeq }),
          maxMessages: initialMessages + 1,
          maxBytes: HISTORY_PAGE_MAX_BYTES,
          allowOversizedFirst: true,
          ...(requestedBeforeSeq !== undefined && params.preserveProjectionContext
            ? {
                recentAtHead: {
                  maxMessages: rawHistoryWindowMessages + 1,
                  maxLines: rawHistoryWindowMessages + 1,
                  maxBytes: HISTORY_PAGE_MAX_BYTES,
                },
              }
            : {}),
          allowResetArchiveFallback: true,
          captureReadWindow: true,
          readOnly: params.readOnly,
        });
  const readWindow = readPage.readWindow;
  const availableMessages = resolveTranscriptPageEnd(readPage.totalMessages, {
    beforeSeq: requestedBeforeSeq,
    offset,
  });
  const beforeSeq = availableMessages + 1;
  if (requestedBeforeSeq !== undefined) {
    offset = readPage.totalMessages - availableMessages;
    if (offset === 0 && params.preserveProjectionContext) {
      initialMessages = rawHistoryWindowMessages;
    }
  }
  const sessionStartedAt =
    typeof params.entry?.sessionStartedAt === "number" ? params.entry.sessionStartedAt : undefined;
  let rawPageMessages = Math.min(
    initialMessages,
    Math.max(readPage.messages.length, availableMessages > 0 ? 1 : 0),
  );
  let overreadContextMessage =
    readPage.messages.length > initialMessages ? readPage.messages[0] : undefined;
  let rawMessages = dropChatHistoryOverreadContextMessage(
    readPage.messages,
    overreadContextMessage,
  );
  let recoveryContext: unknown[] | undefined = offset === 0 ? [] : undefined;
  const newestPageSeq = readSequence(rawMessages.at(-1));
  const filterWindowMessages = (messages: unknown[], contextMessage: unknown) =>
    sessionStartedAt === undefined
      ? messages
      : dropChatHistoryOverreadContextMessage(
          dropPreSessionStartAnnouncePairs(
            contextMessage === undefined ? messages : [contextMessage, ...messages],
            sessionStartedAt,
          ),
          contextMessage,
        );
  const project = (
    messages = rawMessages,
    contextMessage = overreadContextMessage,
    resolveProfileDisplay = true,
    newerContext = recoveryContext ?? [],
  ) => {
    const filteredRawMessages = filterWindowMessages(messages, contextMessage);
    const projection = projectChatDisplayMessagesWithState(
      newerContext.length > 0 ? [...filteredRawMessages, ...newerContext] : filteredRawMessages,
      {
        subagentCoordination: params.readers.subagentCoordination,
        includeCommentaryFallbacks: true,
        includeCommentaryLineRanges: params.includeCommentaryLineRanges,
        includePluginSteering: params.includePluginSteering,
        maxChars: params.effectiveMaxChars,
        toolResultMaxChars: params.toolResultMaxChars,
        resolveCronJobName: params.resolveCronJobName,
        ...(resolveProfileDisplay && !params.deferProfileDisplay
          ? { resolveCurrentUserProfileDisplay }
          : {}),
        turnBoundaryPending: projectedHistoryTurnBoundary(contextMessage),
      },
    );
    if (newerContext.length > 0) {
      projection.messages = projection.messages.filter(
        (message) => (readSequence(message) ?? Infinity) <= (newestPageSeq ?? -1),
      );
    }
    const start = resolveChatHistoryPageStart(
      projection.messages,
      params.max,
      undefined,
      readSequence,
    );
    const projected = start > 0 ? projection.messages.slice(start) : projection.messages;
    return { filteredRawMessages, projected, projection };
  };
  const projectWindow = async () => {
    const result = project();
    if (
      recoveryContext !== undefined ||
      newestPageSeq === undefined ||
      !result.projection.assistantErrorPending
    ) {
      return result;
    }
    recoveryContext = await readChatHistoryRecoveryContext({
      messages: result.filteredRawMessages,
      createRecovery: (messages) => {
        const recovery = createChatHistoryRecoveryProjection({
          subagentCoordination: params.readers.subagentCoordination,
          maxChars: params.effectiveMaxChars,
        });
        recovery.append(messages);
        return recovery;
      },
      readScope: params.readScope,
      readers: params.readers,
      displaySource: readPage.displaySource,
      expectedReadWindow: readWindow,
      maxBytes: params.maxBytes,
      readOnly: params.readOnly,
      sessionStartedAt,
    });
    return project();
  };
  let result = await projectWindow();
  let estimatedProjection: Pick<typeof result.projection, "messages" | "activity"> =
    result.projection;
  let projectionDirty = false;
  let scanLimit = rawHistoryWindowMessages;
  let scannedBytes = 0;
  const unmeasuredPages: unknown[][] = [];
  let retained: unknown[] | undefined;
  const missing = params.max - result.projected.length;
  const boundedText = (message: unknown) =>
    isBoundedChatText(message, params.effectiveMaxChars) &&
    canResolveVisibility(message, params.readers);
  let tryShortRefill =
    params.max === 8 &&
    params.maxBytes === 256 * 1024 &&
    params.toolResultMaxChars === 512 &&
    (missing === 1 || missing === 2) &&
    offset === 0 &&
    requestedBeforeSeq === undefined &&
    readWindow?.anchor !== undefined &&
    !params.readMessageSequence &&
    !params.preserveProjectionContext &&
    !result.projection.assistantMergeCandidatesObserved &&
    !result.projection.activity.length &&
    (missing === 2 || isChatHistoryRecoveryUserBoundary(overreadContextMessage)) &&
    readPage.messages.every(boundedText);
  let nextChunkMessages = SILENT_CHAT_HISTORY_TAIL_SCAN_CHUNK_MESSAGES;
  while (rawPageMessages < availableMessages) {
    if (
      projectionDirty &&
      (estimatedProjection.messages.length >= params.max ||
        params.isPageFull?.(estimatedProjection))
    ) {
      result = await projectWindow();
      projectionDirty = false;
      estimatedProjection = result.projection;
    }
    if (
      result.projected.length >= params.max ||
      (!projectionDirty && params.isPageFull?.(result.projection))
    ) {
      break;
    }
    if (rawPageMessages >= rawHistoryWindowMessages) {
      scanLimit = rawHistoryWindowMessages + SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES;
    }
    if (rawPageMessages >= scanLimit) {
      break;
    }
    const shortRefill = tryShortRefill;
    tryShortRefill = false;
    const chunkMessages = Math.min(
      shortRefill ? missing + 1 : nextChunkMessages,
      scanLimit - rawPageMessages,
    );
    const page = await params.readers.readSessionMessagesPageWithStatsAsync(params.readScope, {
      beforeSeq,
      offset: rawPageMessages,
      expectedReadWindow: readWindow,
      maxMessages: chunkMessages + 1,
      ...(retained && { retainedNewestMessages: retained.length }),
      maxBytes: HISTORY_PAGE_MAX_BYTES,
      allowOversizedFirst: true,
      allowResetArchiveFallback: true,
      readOnly: params.readOnly,
    });
    if (page.windowReset || page.displaySource !== readPage.displaySource) {
      throw new SessionTranscriptProjectionUnavailableError(
        params.readScope.sessionId,
        "window-changed",
      );
    }
    const messages = retained ? page.messages.concat(retained) : page.messages;
    retained = undefined;
    if (messages.length === 0) {
      break;
    }
    const contextMessage = messages.length > chunkMessages ? messages[0] : undefined;
    const chunkRawMessages = dropChatHistoryOverreadContextMessage(messages, contextMessage);
    const combined = chunkRawMessages.concat(rawMessages);
    let probe: typeof result | undefined;
    if (shortRefill && contextMessage !== undefined) {
      const [spare, first] = chunkRawMessages;
      const spareRow = asOptionalRecord(spare);
      probe =
        !asOptionalRecord(spareRow?.["__openclaw"])?.catalogDisplay &&
        (spareRow?.role === "toolResult"
          ? canResolveVisibility(spare, params.readers)
          : spareRow?.role === "user" && boundedText(spare)) &&
        isChatHistoryRecoveryUserBoundary(first) &&
        chunkRawMessages.slice(1).every(boundedText)
          ? project(combined, contextMessage)
          : undefined;
      if (
        !probe ||
        probe.projection.assistantMergeCandidatesObserved ||
        probe.projection.commentaryFallbacksObserved ||
        probe.projected.length !== params.max ||
        probe.projection.messages.length !== params.max + 1 ||
        probe.projected[0]?.role !== "user" ||
        readChatHistoryMessageId(probe.projected[0]) !== readChatHistoryMessageId(first) ||
        probe.projection.activity.some(
          ({ messageId }) => messageId !== readChatHistoryMessageId(spare),
        )
      ) {
        retained = messages;
        continue;
      }
    }
    rawPageMessages += chunkRawMessages.length;
    rawMessages = combined;
    overreadContextMessage = contextMessage;
    if (probe) {
      result = probe;
      break;
    }
    const chunk = project(chunkRawMessages, contextMessage, false, []);
    estimatedProjection = {
      messages: chunk.projection.messages.concat(estimatedProjection.messages),
      activity: chunk.projection.activity.concat(estimatedProjection.activity),
    };
    projectionDirty = true;
    unmeasuredPages.push(messages);
    if (rawPageMessages > rawHistoryWindowMessages) {
      for (const batch of unmeasuredPages) {
        scannedBytes += Buffer.byteLength(JSON.stringify(batch), "utf8");
      }
      unmeasuredPages.length = 0;
      if (scannedBytes >= params.maxBytes) {
        break;
      }
    }
    nextChunkMessages = Math.min(
      nextChunkMessages * 2,
      SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_CHUNK_MESSAGES,
    );
  }
  if (projectionDirty) {
    result = await projectWindow();
  }
  params.readers.subagentCoordination?.assertCurrent?.();
  return {
    overreadContextMessage,
    projected: result.projected,
    projection: result.projection,
    rawMessages: result.filteredRawMessages,
    rawPageMessages,
    readPage,
    oldestMessageId: readChatHistoryMessageId(
      result.projected.length < result.projection.messages.length
        ? result.projected[0]
        : rawMessages[0],
    ),
    newestMessageId: readChatHistoryMessageId(rawMessages.at(-1)),
    hasOlder:
      rawPageMessages < availableMessages ||
      result.projected.length < result.projection.messages.length,
  };
}

export async function readIncrementalChatHistoryTail(
  params: Parameters<typeof readIncrementalChatHistoryTailAttempt>[0],
): Promise<IncrementalChatHistoryTail> {
  try {
    return await readIncrementalChatHistoryTailAttempt(params);
  } catch (error) {
    if (
      !(error instanceof SessionTranscriptProjectionUnavailableError) ||
      error.reason !== "window-changed"
    ) {
      throw error;
    }
    return {
      ...(await readIncrementalChatHistoryTailAttempt({
        ...params,
        offset: 0,
        beforeSeq: undefined,
      })),
      windowReset: true,
    };
  }
}
