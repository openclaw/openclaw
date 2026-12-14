import type { SessionProjectionScope } from "@openclaw/gateway-client/browser";
import { findUniqueSnapshotTerminalMatch } from "../../../../packages/gateway-client/src/session-projection-final-identity.js";
import {
  readSessionMessageIdentity,
  sameTranscriptIdentity,
} from "../../../../packages/gateway-client/src/session-projection-message-identity.js";
import { t } from "../../i18n/index.ts";
import {
  nativeHistoryMessageSourceId,
  nativeHistoryMessageSourceIdentity,
} from "../../lib/chat/history-message-identity.ts";
import {
  isVisibleChatHistoryMessage,
  visibleChatHistoryMessages,
} from "../../lib/chat/message-visibility.ts";
import {
  prepareChatHistoryPages,
  oldestPositionedHistoryMessage,
} from "./chat-history-page-preparation.ts";
import {
  nativeHistoryMessagePosition,
  type ChatHistoryPagination,
} from "./chat-history-pagination.ts";
import { CHAT_HISTORY_REQUEST_LIMIT } from "./chat-history-request-params.ts";
import { requestOlderChatHistoryPage } from "./chat-history-request.ts";
import {
  type ChatHistoryResult,
  type ObservedChatHistoryResult,
  historySessionId,
  resolveChatHistoryPagination,
} from "./chat-history-snapshot.ts";
import { MAX_RESIDENT_SEGMENTS, prepareChatHistoryPacket } from "./chat-history-window.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import {
  getChatSessionProjection,
  ownsChatSessionProjectionScope,
  readChatLocalOutputEntries,
  readChatSessionProjectionScope,
} from "./history-merge.ts";
import { hasPendingManualChatScroll } from "./scroll.ts";

type HeldHistoryContinuity = {
  scope: SessionProjectionScope & { sessionId: string; activeLeafEntryId: string };
  cursor: string;
  source: string;
  messageId: string;
};

/** Capture only the accepted scope and native reader identity, never held bodies. */
export function captureHeldHistoryContinuity(
  state: ChatState,
  cursor: string,
): HeldHistoryContinuity | undefined {
  const source = state.readTranscriptReaderSnapshot?.()?.anchor;
  if (!state.chatHistoryPagination.hasNewer || !source || hasPendingManualChatScroll(state)) {
    return undefined;
  }
  const messageId = nativeHistoryMessageSourceId(
    state.chatMessages.find((message) => nativeHistoryMessageSourceIdentity(message) === source),
  );
  const scope = getChatSessionProjection(state).scope;
  const { sessionId, activeLeafEntryId } = scope;
  return messageId && sessionId && activeLeafEntryId
    ? { scope: { ...scope, sessionId, activeLeafEntryId }, cursor, source, messageId }
    : undefined;
}

/** Only a fresh selected packet may replace a detached window after Stop. */
export async function readContinuousHeldHistory(
  state: ChatState,
  client: NonNullable<ChatState["client"]>,
  sessionKey: string,
  requestAgentId: string | undefined,
  predecessor: HeldHistoryContinuity,
  observation: ObservedChatHistoryResult["observation"],
  isCurrent: () => boolean,
  signal: AbortSignal,
) {
  const ownsReader = () =>
    isCurrent() &&
    !hasPendingManualChatScroll(state) &&
    state.readTranscriptReaderSnapshot?.()?.anchor === predecessor.source &&
    ownsChatSessionProjectionScope(state, predecessor.scope);
  if (!ownsReader()) {
    return undefined;
  }
  const continuity = {
    cursor: predecessor.cursor,
    activeLeafEntryId: predecessor.scope.activeLeafEntryId,
  };
  const page = await requestOlderChatHistoryPage(
    client,
    sessionKey,
    requestAgentId,
    { messageId: predecessor.messageId, sessionId: predecessor.scope.sessionId, continuity },
    ownsReader,
    signal,
  );
  if (!ownsReader()) {
    return undefined;
  }
  if (
    page.windowReset ||
    historySessionId(page) !== predecessor.scope.sessionId ||
    page.continuity?.cursor !== continuity.cursor ||
    page.continuity.activeLeafEntryId !== continuity.activeLeafEntryId ||
    !page.continuity.accepted ||
    !page.deltaCursor ||
    !Object.hasOwn(page.sessionInfo ?? {}, "activeLeafEntryId") ||
    !page.messages?.some(
      (message) => nativeHistoryMessageSourceIdentity(message) === predecessor.source,
    )
  ) {
    // A later around read cannot validate the earlier tail's bodies. Keep the
    // failed held view visible; Latest owns an explicit fresh-window recovery.
    throw new Error(t("chat.messages.originalUnavailable"));
  }
  return {
    result: { ...page, observation },
    scope: predecessor.scope,
    ownsReader,
    // Carry only the loaded function; hydration rechecks current custody at publication.
    preparePages: prepareChatHistoryPages,
  };
}

/** A Stop reset may cut a transcript held from its start. Only fresh server
 * packets can refill it; larger gaps keep their lazy, authoritative boundary. */
function heldHistoryGapCursor(options: {
  result: ChatHistoryResult;
  previousMessages: unknown[];
  previousPagination: ChatHistoryPagination;
  previousSessionId: string | null;
}): string | null {
  const next = resolveChatHistoryPagination(options.result);
  if (
    !next.hasMore ||
    !next.olderCursor ||
    next.nextOffset === undefined ||
    next.totalMessages === undefined ||
    options.result.windowReset === true ||
    options.previousPagination.hasNewer ||
    options.previousMessages.length === 0 ||
    !options.previousSessionId ||
    options.previousSessionId !== historySessionId(options.result)
  ) {
    return null;
  }
  const previous = options.previousPagination;
  const edge = oldestPositionedHistoryMessage(options.result.messages ?? []);
  const firstId = nativeHistoryMessageSourceId(edge?.message ?? options.result.messages?.[0]);
  if (
    previous.hasMore &&
    firstId &&
    options.previousMessages.some((message) => {
      const position = nativeHistoryMessagePosition(message);
      return (
        nativeHistoryMessageSourceId(message) === firstId &&
        (!edge ||
          (position?.source === edge.position.source && position.rawSeq === edge.position.rawSeq))
      );
    })
  ) {
    return null;
  }
  const omittedPrefix = previous.hasMore
    ? previous.totalMessages !== undefined && previous.nextOffset !== undefined
      ? previous.totalMessages - previous.nextOffset
      : undefined
    : 0;
  const gap =
    omittedPrefix === undefined ? undefined : next.totalMessages - next.nextOffset - omittedPrefix;
  return gap !== undefined && gap >= 0 && gap <= CHAT_HISTORY_REQUEST_LIMIT * MAX_RESIDENT_SEGMENTS
    ? next.olderCursor
    : null;
}

/** Reuse hydration's request claim and the resident admission budget. Coverage
 * stays separate: concatenated rows must never earn one wire-packet certificate. */
export async function fillHeldHistoryGap<Tail extends ChatHistoryResult>(
  state: ChatState,
  client: NonNullable<ChatState["client"]>,
  sessionKey: string,
  requestAgentId: string | undefined,
  tail: Tail,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<{ result: Tail; pagination?: ChatHistoryPagination }> {
  let cursor = heldHistoryGapCursor({
    result: tail,
    previousMessages: state.chatMessages,
    previousPagination: state.chatHistoryPagination,
    previousSessionId: state.currentSessionId ?? null,
  });
  if (!cursor) {
    return { result: tail };
  }
  const scope = readChatSessionProjectionScope(state, {
    sessionKey,
    agentId: requestAgentId,
    sessionId: historySessionId(tail),
    ...(Object.hasOwn(tail.sessionInfo ?? {}, "activeLeafEntryId")
      ? { activeLeafEntryId: tail.sessionInfo?.activeLeafEntryId?.trim() || null }
      : {}),
  });
  const messages = visibleChatHistoryMessages(tail.messages ?? []);
  const pagination = resolveChatHistoryPagination(tail);
  // The old displayed viewport cannot constrain a fresh tail refill. Its
  // already accepted sources are protected explicitly throughout this chain.
  let prepared = prepareChatHistoryPages(
    state,
    [
      {
        ...tail,
        messages,
        packet: prepareChatHistoryPacket(messages, pagination, tail.newerCursor),
      },
    ],
    "around",
    readChatLocalOutputEntries(state),
    { messages: [], pagination: { hasMore: false }, reader: null, scope },
  );
  let result = tail;
  if (!prepared.fits) {
    return { result };
  }
  const heldOldest = oldestPositionedHistoryMessage(state.chatMessages);
  for (let attempt = 0; cursor && attempt < MAX_RESIDENT_SEGMENTS; attempt++) {
    const older = await requestOlderChatHistoryPage(
      client,
      sessionKey,
      requestAgentId,
      { cursor },
      isCurrent,
      signal,
    ).catch(() => undefined);
    if (
      !isCurrent() ||
      signal.aborted ||
      !older ||
      older.windowReset ||
      historySessionId(older) !== historySessionId(tail)
    ) {
      break;
    }
    const next = prepareChatHistoryPages(
      state,
      [older],
      "older",
      readChatLocalOutputEntries(state),
      { messages: prepared.messages, pagination: prepared.pagination, reader: null, scope },
    );
    const retained = new Set(next.pagination.segments?.flatMap((segment) => segment.sources));
    // Refilling cannot evict its fresh tail or an already accepted gap packet.
    // A non-fitting next packet leaves the last accepted edge available lazily.
    if (
      !next.fits ||
      prepared.pagination.segments?.some((segment) =>
        segment.sources.some((source) => !retained.has(source)),
      ) ||
      (next.pagination.hasMore && next.pagination.olderCursor === cursor)
    ) {
      break;
    }
    prepared = next;
    result = {
      ...tail,
      messages: next.messages,
      packet: undefined,
      hasMore: next.pagination.hasMore,
      olderCursor: next.pagination.hasMore ? next.pagination.olderCursor : undefined,
      nextOffset: next.pagination.hasMore ? next.pagination.nextOffset : undefined,
    };
    const freshOldest = oldestPositionedHistoryMessage(next.messages);
    // Stop at the held physical edge; equal ordinals from a rewritten source
    // cannot certify continuity. Missing positions retain the bounded fallback.
    if (
      heldOldest &&
      freshOldest &&
      heldOldest.position.source === freshOldest.position.source &&
      freshOldest.position.rawSeq <= heldOldest.position.rawSeq
    ) {
      break;
    }
    cursor = next.pagination.hasMore ? (next.pagination.olderCursor ?? null) : null;
  }
  return result === tail ? { result } : { result, pagination: prepared.pagination };
}

export function resetHistoryVisibility(
  state: ChatHistoryHost,
  beforeCursorRead: ReturnType<typeof getChatSessionProjection>,
  response: Pick<ChatHistoryResult, "inFlightRun" | "sessionInfo">,
  authoritativeMessages: unknown[],
) {
  const previousLive = beforeCursorRead.entries.filter((entry) => entry.live && !entry.pending);
  if (previousLive.length === 0) {
    return isVisibleChatHistoryMessage;
  }
  const activeRunId =
    response.inFlightRun?.runId ??
    (response.sessionInfo?.hasActiveRun === true ? state.chatRunId : undefined);
  const current = getChatSessionProjection(state);
  const completedMessages = new Set<unknown>();
  for (const [runId, previous] of Object.entries(beforeCursorRead.runs)) {
    const finished = current.runs[runId];
    if (previous.status !== "streaming" || finished?.status !== "completed") {
      continue;
    }
    const primary = finished.primary;
    const recordedIdentity =
      primary === undefined
        ? readSessionMessageIdentity(finished.message, { runId })
        : primary.identity;
    const identity =
      recordedIdentity?.runId === null ? { ...recordedIdentity, runId } : recordedIdentity;
    if (identity?.role !== "assistant" || identity.isImported || identity.runId !== runId) {
      continue;
    }
    const candidates = current.entries.filter(
      (entry) =>
        entry.live &&
        !entry.pending &&
        entry.identity?.role === "assistant" &&
        entry.identity.runId === runId &&
        !entry.identity.isImported,
    );
    const exact = candidates.filter((entry) => sameTranscriptIdentity(identity, entry.identity));
    const terminal =
      exact.length === 1
        ? exact[0]
        : exact.length === 0
          ? findUniqueSnapshotTerminalMatch(
              { live: true, identity, message: finished.message },
              candidates,
              finished,
              current.entries,
              primary,
            )?.entry
          : undefined;
    if (terminal) {
      completedMessages.add(terminal.message);
    }
  }
  const stale = new Set<unknown>();
  for (const entry of current.entries) {
    if (
      entry.live &&
      !entry.pending &&
      entry.identity?.role === "assistant" &&
      !completedMessages.has(entry.message) &&
      !(activeRunId && entry.identity.runId === activeRunId) &&
      previousLive.some(
        (previous) =>
          previous === entry || sameTranscriptIdentity(previous.identity, entry.identity),
      )
    ) {
      stale.add(entry.message);
    }
  }
  for (const message of authoritativeMessages) {
    stale.delete(message);
  }
  return (message: unknown) => !stale.has(message) && isVisibleChatHistoryMessage(message);
}
