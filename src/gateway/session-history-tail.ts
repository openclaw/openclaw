import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  PaginatedSessionHistory,
  SessionHistoryMessage,
} from "../config/sessions/session-history-types.js";
import { SessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveTranscriptPageEnd } from "../sessions/transcript-anchor-page.js";
import type { TranscriptReadWindow } from "../sessions/transcript-read-window.js";
import { isSteeredTurnInput } from "../sessions/user-turn-transcript.metadata.js";
import { isSilentAssistantTranscriptMessage } from "../shared/chat-message-content.js";
import { messageHasToolResultShape } from "./chat-display-projection.canvas.js";
import {
  projectChatDisplayMessagesWithState,
  type ChatDisplayProjectionOptions,
  createChatHistoryRecoveryProjection,
  hasAssistantHistoryMaterial,
  isChatHistoryRecoveryUserBoundary,
} from "./chat-display-projection.core.js";
import {
  dropPreSessionStartAnnouncePairs,
  projectedHistoryTurnBoundary,
  createPreSessionStartAnnouncePairFilter,
} from "./chat-display-projection.history.js";
import {
  chatTurnRunId,
  ChatTurnVisibility,
  isChatTurnActivity,
  isSilentChatTurnEnd,
  readSessionSendInputRunId,
  readToolUseIds,
} from "./chat-turn-visibility.js";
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

function fillsPageSlot(message: unknown): boolean {
  const row = asOptionalRecord(message);
  return row?.role !== "assistant" || hasAssistantHistoryMaterial(row);
}

function isPageFilled(messages: unknown[], limit: number, maxRows: number): boolean {
  return messages.length >= maxRows || messages.filter(fillsPageSlot).length >= limit;
}

function resolveChatHistoryPageStart(
  messages: unknown[],
  limit: number,
  endExclusive = messages.length,
  sequence = readChatHistoryMessageSeq,
  maxRows = limit,
): number {
  const earliestStart = Math.max(0, endExclusive - maxRows);
  let start = endExclusive;
  for (let slots = 0; start > earliestStart && slots < limit;) {
    start -= 1;
    slots += fillsPageSlot(messages[start]) ? 1 : 0;
  }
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

export function orderCliRestartRows<T>(
  rows: T[],
  locate: (row: T) => { run: string; stream: number; anchor?: number } | number | null | undefined,
) {
  const slots: number[] = [];
  type Run = { before: number; rows: { row: T; anchor?: number }[] };
  const runs = new Map<string, Run>();
  const imported: typeof rows = [];
  rows.forEach((row, slot) => {
    const local = locate(row);
    if (local && typeof local !== "number") {
      const run = runs.get(local.run) ?? { before: imported.length - 1, rows: [] };
      if (run.rows[local.stream]) {
        return;
      }
      run.rows[local.stream] = { row, anchor: local.anchor };
      runs.set(local.run, run);
    } else if (typeof local === "number") {
      imported[local] = row;
    } else {
      return;
    }
    slots.push(slot);
  });
  let next = 0;
  let slot = 0;
  const emit = (through: number) => {
    while (next < imported.length && next <= through) {
      const row = imported[next++];
      if (row) {
        rows[slots[slot++]!] = row;
      }
    }
  };
  for (const run of runs.values()) {
    run.rows.forEach(({ row, anchor }) => {
      emit(anchor ?? run.before);
      run.before = -1;
      rows[slots[slot++]!] = row;
    });
  }
  emit(imported.length);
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
    historical: page.historical,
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

async function readAdjacentChatHistoryMessages(params: {
  direction: "older" | "newer";
  anchorId: string;
  historical?: true;
  limit: number;
  readScope: SessionTranscriptReadScope;
  readers: SessionTranscriptPageReader;
  displaySource: string | undefined;
  expectedReadWindow?: TranscriptReadWindow;
  readOnly?: boolean;
}): Promise<unknown[]> {
  const page = await readChatHistoryAnchorPage(params.readers, params.readScope, {
    messageId: params.anchorId,
    historical: params.historical,
    maxMessages: params.limit + 1,
    direction: params.direction,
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
  return params.direction === "older"
    ? page.messages.slice(Math.max(0, anchorIndex - params.limit), anchorIndex).toReversed()
    : page.messages.slice(anchorIndex + 1, anchorIndex + 1 + params.limit);
}

function isNewHistoryTurn(message: unknown): boolean {
  const row = asOptionalRecord(message);
  return Boolean(
    row &&
    isChatHistoryRecoveryUserBoundary(row) &&
    !isSteeredTurnInput(row) &&
    !messageHasToolResultShape(row),
  );
}

export function readChatHistorySilentReply({
  rawMessages,
  overreadContextMessage,
}: IncrementalChatHistoryTail) {
  const last = rawMessages.at(-1);
  if (!isSilentChatTurnEnd(last) || !isSilentAssistantTranscriptMessage(last)) {
    return undefined;
  }
  const runId = chatTurnRunId(last);
  const messageId = readChatHistoryMessageId(last);
  const start = rawMessages.findLastIndex(isNewHistoryTurn);
  if (!runId || !messageId || (start < 0 && !isNewHistoryTurn(overreadContextMessage))) {
    return undefined;
  }
  const turns = new ChatTurnVisibility();
  for (let index = start + 1; index < rawMessages.length; index++) {
    turns.observeRun(rawMessages[index]);
  }
  return turns.outcome(runId) === "silent" ? { runId, messageId } : undefined;
}

type ChatHistoryRecoveryContext = {
  newer: unknown[];
  keepActivityFor?: Set<string>;
  sessionSendRuns?: Map<string, ReadonlySet<string>>;
};

export async function readChatHistoryRecoveryContext(params: {
  historical?: true;
  messages: unknown[];
  assistantErrorPending: boolean;
  hasOlder: boolean;
  hasNewer: boolean;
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
}): Promise<ChatHistoryRecoveryContext> {
  const context: ChatHistoryRecoveryContext = { newer: [] };
  const turns = new ChatTurnVisibility();
  const firstRuns = new Set<string>();
  const lastRuns = new Set<string>();
  let firstTurn = params.hasOlder;
  for (const message of params.messages) {
    if (isNewHistoryTurn(message)) {
      firstTurn = false;
      lastRuns.clear();
      continue;
    }
    const runId = chatTurnRunId(message);
    if (runId && isChatTurnActivity(message)) {
      if (firstTurn) {
        firstRuns.add(runId);
      }
      lastRuns.add(runId);
    } else {
      turns.observe(runId, message);
    }
  }
  const olderCalls = new Map<string, string[]>();
  let scannedBytes = 0;
  let scannedMessages = 0;
  const filterAnnounces = createPreSessionStartAnnouncePairFilter(params.sessionStartedAt);
  for (const direction of ["newer", "older"] as const) {
    const forward = direction === "newer";
    if (forward && !params.hasNewer) {
      continue;
    }
    const runs = forward
      ? [...lastRuns]
      : [...firstRuns].filter((id) => turns.outcome(id) === "silent");
    const recovery =
      forward && params.assistantErrorPending ? params.createRecovery(params.messages) : undefined;
    let anchorId = readChatHistoryMessageId(params.messages.at(forward ? -1 : 0));
    while (anchorId) {
      if (!recovery?.pending && runs.every((id) => turns.outcome(id) === "visible")) {
        break;
      }
      if (
        scannedMessages >= SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES ||
        scannedBytes > params.maxBytes
      ) {
        context.keepActivityFor = forward ? new Set([...firstRuns, ...lastRuns]) : firstRuns;
        return context;
      }
      const page = await readAdjacentChatHistoryMessages({
        ...params,
        direction,
        anchorId,
        limit: Math.min(
          SILENT_CHAT_HISTORY_TAIL_SCAN_CHUNK_MESSAGES,
          SILENT_CHAT_HISTORY_TAIL_SCAN_MAX_MESSAGES - scannedMessages,
        ),
      });
      if (!page.length) {
        break;
      }
      const start = context.newer.length;
      for (const message of page) {
        scannedMessages++;
        scannedBytes += Buffer.byteLength(JSON.stringify(message), "utf8");
        if (scannedBytes > params.maxBytes) {
          break;
        }
        anchorId = readChatHistoryMessageId(message);
        if (forward) {
          if (!filterAnnounces([message]).length) {
            continue;
          }
          context.newer.push(message);
        } else {
          const sentRunId = readSessionSendInputRunId(
            message,
            params.readers.subagentCoordination?.isSubagentSession,
          );
          if (sentRunId && firstRuns.has(sentRunId)) {
            (context.sessionSendRuns ??= new Map()).set(
              sentRunId,
              new Set(olderCalls.get(sentRunId)),
            );
          }
        }
        if (isNewHistoryTurn(message)) {
          anchorId = undefined;
          break;
        }
        const runId = chatTurnRunId(message);
        turns.observe(runId, message);
        if (!forward && runId) {
          const { calls } = readToolUseIds(message);
          olderCalls.set(runId, [...(olderCalls.get(runId) ?? []), ...calls]);
        }
        if (!forward && runId && firstRuns.has(runId) && turns.outcome(runId) === "visible") {
          (context.keepActivityFor ??= new Set()).add(runId);
        }
      }
      recovery?.append(context.newer.slice(start));
    }
  }
  return context;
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
  maxRows?: number;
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
  const maxRows = params.maxRows ?? params.max;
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
    recoveryContext?: ChatHistoryRecoveryContext,
  ) => {
    const newerContext = recoveryContext?.newer ?? [];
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
        keepActivityFor: recoveryContext?.keepActivityFor,
        sessionSendRuns: recoveryContext?.sessionSendRuns,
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
      maxRows,
    );
    const projected = start > 0 ? projection.messages.slice(start) : projection.messages;
    return { filteredRawMessages, projected, projection };
  };
  const projectWindow = async () => {
    const result = project();
    if (
      newestPageSeq === undefined ||
      (offset === 0 &&
        !result.projected.some((row) => asOptionalRecord(row["__openclaw"])?.silentTurnActivity))
    ) {
      return result;
    }
    const context = await readChatHistoryRecoveryContext({
      messages: result.filteredRawMessages,
      hasOlder: (readSequence(result.filteredRawMessages[0]) ?? 1) > 1,
      hasNewer: offset > 0,
      assistantErrorPending: result.projection.assistantErrorPending,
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
    if (!context.newer.length && !context.keepActivityFor && !context.sessionSendRuns) {
      return result;
    }
    return project(rawMessages, overreadContextMessage, true, context);
  };
  let result = await projectWindow();
  let estimatedProjection: Pick<typeof result.projection, "messages" | "activity"> =
    result.projection;
  let projectionDirty = false;
  let scanLimit = rawHistoryWindowMessages;
  let scannedBytes = 0;
  const unmeasuredPages: unknown[][] = [];
  let nextChunkMessages = SILENT_CHAT_HISTORY_TAIL_SCAN_CHUNK_MESSAGES;
  while (rawPageMessages < availableMessages) {
    if (
      projectionDirty &&
      (isPageFilled(estimatedProjection.messages, params.max, maxRows) ||
        params.isPageFull?.(estimatedProjection))
    ) {
      result = await projectWindow();
      projectionDirty = false;
      estimatedProjection = result.projection;
    }
    if (
      isPageFilled(result.projected, params.max, maxRows) ||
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
    const chunkMessages = Math.min(nextChunkMessages, scanLimit - rawPageMessages);
    const page = await params.readers.readSessionMessagesPageWithStatsAsync(params.readScope, {
      beforeSeq,
      offset: rawPageMessages,
      expectedReadWindow: readWindow,
      maxMessages: chunkMessages + 1,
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
    if (page.messages.length === 0) {
      break;
    }
    const contextMessage = page.messages.length > chunkMessages ? page.messages[0] : undefined;
    const chunkRawMessages = dropChatHistoryOverreadContextMessage(page.messages, contextMessage);
    rawPageMessages += chunkRawMessages.length;
    rawMessages = chunkRawMessages.concat(rawMessages);
    overreadContextMessage = contextMessage;
    const chunkProjection = project(chunkRawMessages, contextMessage, false).projection;
    estimatedProjection = {
      messages: chunkProjection.messages.concat(estimatedProjection.messages),
      activity: chunkProjection.activity.concat(estimatedProjection.activity),
    };
    projectionDirty = true;
    unmeasuredPages.push(page.messages);
    if (rawPageMessages > rawHistoryWindowMessages) {
      for (const messages of unmeasuredPages) {
        scannedBytes += Buffer.byteLength(JSON.stringify(messages), "utf8");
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
