import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { findUniqueSnapshotTerminalMatch } from "../../../../packages/gateway-client/src/session-projection-final-identity.js";
import {
  readSessionMessageIdentity,
  sameTranscriptIdentity,
} from "../../../../packages/gateway-client/src/session-projection-message-identity.js";
import type { TranscriptDisplayPosition } from "../../../../src/chat/transcript-display-position.ts";
import {
  nativeHistoryMessageIdentity,
  nativeHistoryMessageSourceIdentity,
  nativeHistoryMessageSourceId,
  prependUniqueNativeMessages,
} from "../../lib/chat/history-message-identity.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import {
  isVisibleChatHistoryMessage,
  visibleChatHistoryMessages,
} from "../../lib/chat/message-visibility.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { isCompletedAssistantReply } from "./chat-assistant-reply.ts";
import { retainPersistedStreamPrefix } from "./chat-history-live-stream.ts";
import {
  nativeHistoryMessagePosition,
  type ChatHistoryPagination,
} from "./chat-history-pagination.ts";
import {
  CHAT_HISTORY_OLDER_PAGE_LIMIT,
  requestOlderChatHistoryPage,
} from "./chat-history-request.ts";
import {
  type ChatHistoryResult,
  historySessionId,
  resolveChatHistoryPagination,
} from "./chat-history-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import {
  materializeVisibleAssistantStreamMessages,
  historyStreamVisibility,
} from "./chat-history-stream.ts";
import {
  reconcileNativeToolPreambles,
  persistedCurrentToolStreamIds,
  prunePersistedToolStreamMessages,
} from "./chat-history-tool-reconciliation.ts";
import { isChatRunRecoveryStatus, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import {
  advanceProjectedInputLeaf,
  getChatSessionProjection,
  publishChatSessionProjectionMessages,
} from "./history-merge.ts";
import { lastUserMessageIndex } from "./stream-causal-boundary.ts";
import {
  hasAssistantStreamPartReplacement,
  visibleAssistantStreamParts,
  visibleCurrentAssistantStreamTail,
} from "./stream-reconciliation.ts";
import { prunePersistedAssistantStreamSegments } from "./stream-segment-pruning.ts";
import { resetToolStream } from "./tool-stream-state.ts";

export function pruneReplacedHistoryTools(state: ChatHistoryHost) {
  const retained = state.toolStreamOrder.filter(
    (id) => state.toolStreamById.get(id)?.retainedAfterSend,
  );
  prunePersistedToolStreamMessages(state, new Set(retained));
}

function savedReplyAtPosition(messages: unknown[], live: unknown) {
  const prior = readSessionMessageIdentity(live);
  if (!prior?.id || prior.isImported || prior.sequence === null) {
    return undefined;
  }
  for (const message of messages) {
    const saved = readSessionMessageIdentity(message);
    if (
      saved?.role === "assistant" &&
      saved.sequence === prior.sequence &&
      !saved.isImported &&
      saved.id &&
      isCompletedAssistantReply(message, saved.runId ?? undefined)
    ) {
      return saved.id === prior.id ? "keep" : "replace";
    }
  }
  return undefined;
}

export function historyReplacement(
  state: ChatState,
  page: ChatHistoryResult,
  runId: string,
  live: unknown,
  settledAtDeadline: boolean,
  matchesRun: boolean,
) {
  const info = page.sessionInfo;
  if (
    !state.currentSessionId ||
    historySessionId(page) !== state.currentSessionId ||
    !Array.isArray(page.messages)
  ) {
    return undefined;
  }
  const complete = !resolveChatHistoryPagination(page).hasMore;
  if (
    page.inFlightRun ||
    info?.hasActiveRun ||
    info?.activeRunIds?.length ||
    (info && isSessionRunStateActive(info))
  ) {
    if (complete) {
      return undefined;
    }
    return savedReplyAtPosition(page.messages, live) === "keep" ? "keep" : "incomplete";
  }
  if (matchesRun) {
    return !info?.lastRunId || info.lastRunId === runId || (complete && settledAtDeadline)
      ? "replace"
      : undefined;
  }
  const saved = savedReplyAtPosition(page.messages, live);
  if (saved || complete) {
    return saved ?? "keep";
  }
  const prompt = state.chatMessages[lastUserMessageIndex(state.chatMessages)];
  const tail = page.messages.at(-1);
  const savedPrompt = readSessionMessageIdentity(tail);
  return savedPrompt?.role === "user" &&
    !savedPrompt.isImported &&
    savedPrompt.id &&
    sameTranscriptIdentity(savedPrompt, readSessionMessageIdentity(prompt)) &&
    extractText(prompt) === extractText(tail) &&
    (!Object.hasOwn(info ?? {}, "activeLeafEntryId") ||
      info?.activeLeafEntryId === state.chatDisplayedLeafEntryId)
    ? "omitted"
    : "incomplete";
}

export function prepareHeldHistory(
  state: ChatHistoryHost,
  res: ChatHistoryResult,
  options: {
    heldSession: ChatHistoryHost["currentSessionId"];
    beforeReset: ReturnType<typeof getChatSessionProjection> | undefined;
    heldGapBridged: boolean;
    nextSessionId: string | null;
    nextDisplayedLeafEntryId: string | null;
    previousMessages: unknown[];
    visibleMessages: unknown[];
    nextPagination: ChatHistoryPagination;
  },
) {
  const {
    heldSession,
    beforeReset,
    heldGapBridged,
    nextSessionId,
    nextDisplayedLeafEntryId,
    previousMessages,
    visibleMessages,
    nextPagination,
  } = options;
  const previousSessionId = state.currentSessionId ?? null;
  const retainsTranscriptIdentity =
    !chatHistoryRequests(state).windowReset?.isCurrent() &&
    res.windowReset !== true &&
    (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId);
  // A cursorless bridge already merged and published its own continuation;
  // tail reconciliation would re-derive retention over that authoritative page.
  const tail =
    retainsTranscriptIdentity && heldSession && !heldGapBridged
      ? reconcileHistoryTail({
          sameLeaf:
            state.chatDisplayedLeafEntryId === undefined ||
            state.chatDisplayedLeafEntryId === nextDisplayedLeafEntryId,
          nextMessages: visibleMessages,
          nextPagination,
          nextSessionId,
          previousMessages,
          previousPagination: state.chatHistoryPagination,
          previousSessionId,
        })
      : null;
  return {
    tail,
    replacesPrompt: () =>
      beforeReset && !nextPagination.hasMore && replacesHeldPrompt(beforeReset, visibleMessages),
    prepareSnapshot(runId: string | undefined, displayed: unknown, adoptsFinal: boolean) {
      const visible =
        beforeReset && heldSession && (res.windowReset || !nextPagination.hasMore)
          ? resetHistoryVisibility(state, beforeReset, res, tail?.messages ?? visibleMessages)
          : isVisibleChatHistoryMessage;
      if (!displayed || !runId) {
        return visible;
      }
      if (
        !adoptsFinal &&
        heldSession &&
        heldSession === nextSessionId &&
        nextDisplayedLeafEntryId &&
        nextDisplayedLeafEntryId !== state.chatDisplayedLeafEntryId &&
        res.sessionInfo?.lastRunId === runId &&
        res.sessionInfo.status === "done" &&
        !res.inFlightRun &&
        !res.sessionInfo.hasActiveRun &&
        !res.sessionInfo.activeRunIds?.length
      ) {
        const saved = readSessionMessageIdentity(visibleMessages.at(-1));
        const index = lastUserMessageIndex(state.chatMessages);
        const prompt = state.chatMessages[index];
        const current = readSessionMessageIdentity(prompt);
        if (
          saved?.role === "user" &&
          saved.id === nextDisplayedLeafEntryId &&
          !saved.isImported &&
          current &&
          !current.isImported &&
          current.runId === runId &&
          (!saved.runId || saved.runId === runId) &&
          extractText(prompt) === extractText(visibleMessages.at(-1))
        ) {
          advanceProjectedInputLeaf(state, nextDisplayedLeafEntryId, index);
        }
      }
      return (message: unknown) =>
        message === displayed
          ? !adoptsFinal && isVisibleChatHistoryMessage(message)
          : visible(message);
    },
    reconcileStream: () => reconcileHistoryStream(state, res, retainsTranscriptIdentity),
  };
}

function replacesHeldPrompt(
  before: ReturnType<typeof getChatSessionProjection>,
  messages: unknown[],
) {
  const saved = messages[lastUserMessageIndex(messages)];
  const next = readSessionMessageIdentity(saved);
  if (!next?.id || next.isImported || next.sequence === null) {
    return false;
  }
  const held = before.entries.findLast(({ identity }) => identity?.role === "user");
  if (!held?.identity?.id || held.identity.isImported || held.identity.sequence === null) {
    return false;
  }
  if (held.identity.sequence !== next.sequence) {
    return held.identity.sequence > next.sequence;
  }
  if (held.identity.id !== next.id) {
    return true;
  }
  const from = extractText(held.message);
  const to = extractText(saved);
  return from !== null && to !== null && from !== to;
}

function hasVisibleAssistantMessageAfterUser(
  messages: unknown[],
  isHiddenAssistantMessage: ReturnType<typeof historyStreamVisibility>["isHiddenAssistantMessage"],
): boolean {
  const startIndex = lastUserMessageIndex(messages) + 1;
  return messages.slice(startIndex).some((message) => {
    const role = normalizeLowercaseStringOrEmpty(asNullableRecord(message)?.role);
    if (role !== "assistant" || isHiddenAssistantMessage(message)) {
      return false;
    }
    return Boolean(extractText(message)?.trim());
  });
}

export function historyReplacedVisibleStream(
  messages: unknown[],
  parts: ReturnType<typeof visibleAssistantStreamParts>,
  opts: Pick<
    ReturnType<typeof historyStreamVisibility>,
    "isHiddenAssistantMessage" | "persistCommentary"
  >,
): boolean {
  const required = opts.persistCommentary ? parts : parts.filter((part) => !part.itemId);
  return (
    parts.length > 0 &&
    (required.length > 0 ||
      hasVisibleAssistantMessageAfterUser(messages, opts.isHiddenAssistantMessage)) &&
    required.every((part) =>
      hasAssistantStreamPartReplacement(messages, part, opts.isHiddenAssistantMessage),
    )
  );
}

function reconcileHistoryStream(
  state: ChatHistoryHost,
  res: ChatHistoryResult,
  retainsTranscriptIdentity: boolean,
) {
  const streamReconciliation = historyStreamVisibility(state, state.chatRunId ? true : undefined);
  const pruneKeyed = () => {
    if (!state.chatStreamSegments.length) {
      return;
    }
    for (const message of state.chatMessages) {
      prunePersistedAssistantStreamSegments(state, message);
    }
  };
  const publishStream = (opts?: Parameters<typeof materializeVisibleAssistantStreamMessages>[2]) =>
    publishChatSessionProjectionMessages(
      state,
      materializeVisibleAssistantStreamMessages(state.chatMessages, state, opts),
    );
  pruneKeyed();
  if (retainsTranscriptIdentity && state.chatRunId) {
    reconcileNativeToolPreambles(state, state.chatRunId);
  }
  const parts = visibleAssistantStreamParts(state, streamReconciliation);
  const historyReplacedStream =
    !res.inFlightRun &&
    historyReplacedVisibleStream(state.chatMessages, parts, streamReconciliation);
  const liveToolIds = state.toolStreamOrder ?? [];
  if (
    state.chatRunId &&
    (parts.length > 0 ||
      liveToolIds.some((id) => state.toolStreamById.get(id)?.runId === state.chatRunId)) &&
    !isChatRunRecoveryStatus(state.chatRunStartup)
  ) {
    reconcileChatRunStartup(state, { state: "activity", runId: state.chatRunId });
  }
  const persistedToolStreamIds = persistedCurrentToolStreamIds(state.chatMessages, state);
  const allToolsPersisted = liveToolIds.every((id) => persistedToolStreamIds.has(id));
  const reconcileToolStream = () => {
    if (allToolsPersisted) {
      resetToolStream(state, { preserveStreamSegments: state.chatRunId !== null });
    } else {
      prunePersistedToolStreamMessages(state, persistedToolStreamIds);
    }
  };
  if (!parts.length || historyReplacedStream) {
    if (state.chatRunId && historyReplacedStream) {
      retainPersistedStreamPrefix(state);
    }
    reconcileToolStream();
  } else if (!state.chatRunId) {
    publishStream();
    resetToolStream(state);
  } else if (persistedToolStreamIds.size) {
    publishStream({
      includeCurrent: false,
      requirePersistedTool: !allToolsPersisted,
      persistCommentary: true,
    });
    if (!visibleCurrentAssistantStreamTail(state, streamReconciliation.isHiddenStreamText)) {
      state.chatStreamStartedAt = null;
    }
    pruneKeyed();
    reconcileToolStream();
  }
}

function oldestPositionedHistoryMessage(messages: unknown[]) {
  let oldest: { message: unknown; position: TranscriptDisplayPosition } | undefined;
  for (const message of messages) {
    const position = nativeHistoryMessagePosition(message);
    if (
      position &&
      (!oldest ||
        (position.source === oldest.position.source && position.rawSeq < oldest.position.rawSeq))
    ) {
      oldest = { message, position };
    }
  }
  return oldest;
}

function retainedRawHistoryStart(pagination: ChatHistoryPagination): number | null {
  const totalMessages = asSafeIntegerInRange(pagination.totalMessages, { min: 0 });
  if (totalMessages === undefined) {
    return null;
  }
  const retainedDepth = pagination.hasMore ? pagination.nextOffset : totalMessages;
  if (retainedDepth === undefined) {
    return null;
  }
  const start = totalMessages - retainedDepth + 1;
  return asSafeIntegerInRange(start, { min: 1 }) ?? null;
}

function findHistoryTailEdge(messages: unknown[], previousMessages: unknown[], sameLeaf: boolean) {
  const edge = oldestPositionedHistoryMessage(messages);
  const previousEdge = oldestPositionedHistoryMessage(previousMessages);
  if (
    (!sameLeaf && !edge) ||
    (edge && previousEdge && edge.position.source !== previousEdge.position.source)
  ) {
    return null;
  }
  const edgeMessage = edge?.message ?? messages[0];
  const firstSource = nativeHistoryMessageSourceIdentity(edgeMessage);
  const overlap = firstSource
    ? previousMessages.findIndex((message) => {
        const position = nativeHistoryMessagePosition(message);
        return (
          nativeHistoryMessageSourceIdentity(message) === firstSource &&
          (!edge ||
            (position?.source === edge.position.source && position.rawSeq === edge.position.rawSeq))
        );
      })
    : previousMessages.indexOf(edgeMessage);
  return { edge, overlap };
}

export function compactOpeningOverlapsSavedHistory(state: ChatState, result: ChatHistoryResult) {
  if (
    result.windowReset ||
    !state.currentSessionId ||
    state.currentSessionId !== historySessionId(result)
  ) {
    return false;
  }
  const previousTotal = state.chatHistoryPagination.totalMessages;
  if (
    previousTotal !== undefined &&
    result.totalMessages !== undefined &&
    result.totalMessages < previousTotal
  ) {
    return false;
  }
  const sameLeaf =
    state.chatDisplayedLeafEntryId === undefined ||
    !Object.hasOwn(result.sessionInfo ?? {}, "activeLeafEntryId") ||
    state.chatDisplayedLeafEntryId === (result.sessionInfo?.activeLeafEntryId?.trim() || null);
  const previousMessages = sameLeaf
    ? state.chatMessages
    : state.chatMessages.filter(nativeHistoryMessageSourceId);
  const messages = visibleChatHistoryMessages(
    Array.isArray(result.messages) ? result.messages : [],
  );
  return (findHistoryTailEdge(messages, previousMessages, sameLeaf)?.overlap ?? -1) >= 0;
}

function reconcileHistoryTail(options: {
  sameLeaf: boolean;
  nextMessages: unknown[];
  nextPagination: ChatHistoryPagination;
  nextSessionId: string | null;
  previousMessages: unknown[];
  previousPagination: ChatHistoryPagination;
  previousSessionId: string | null;
}): { messages: unknown[]; pagination: ChatHistoryPagination; retainedBoundary?: true } | null {
  if (!options.previousSessionId || options.previousSessionId !== options.nextSessionId) {
    return null;
  }
  const previousMessages = options.sameLeaf
    ? options.previousMessages
    : options.previousMessages.filter(nativeHistoryMessageSourceId);
  const previousByIdentity = new Map<string, unknown[]>();
  for (const message of previousMessages) {
    const identity = nativeHistoryMessageIdentity(message);
    if (identity) {
      const matches = previousByIdentity.get(identity) ?? [];
      matches.push(message);
      previousByIdentity.set(identity, matches);
    }
  }
  const messages = options.nextMessages.map((message) => {
    const identity = nativeHistoryMessageIdentity(message);
    return (identity ? previousByIdentity.get(identity)?.shift() : undefined) ?? message;
  });
  const reconciled = { messages, pagination: options.nextPagination };
  if (!options.nextPagination.hasMore) {
    return reconciled;
  }
  if (!options.nextPagination.olderCursor) {
    // A cursorless continuation is the bridge's retained-cache boundary: it re-anchors
    // by message id and was published after the bridge already re-read past the pending
    // older page. That page is superseded, so do not claim a retained boundary that
    // would keep it alive or restore its stale cursor over the published one.
    return reconciled;
  }
  const previousTotal = options.previousPagination.totalMessages;
  const nextTotal = options.nextPagination.totalMessages;
  if (previousTotal !== undefined && nextTotal !== undefined && nextTotal < previousTotal) {
    return reconciled;
  }
  const matched = findHistoryTailEdge(messages, previousMessages, options.sameLeaf);
  if (!matched) {
    return reconciled;
  }
  const nextStart = retainedRawHistoryStart(options.nextPagination);
  const { edge, overlap } = matched;
  const adjoining =
    options.sameLeaf &&
    typeof previousTotal === "number" &&
    nextStart !== null &&
    (previousMessages.length === 0
      ? nextStart <= previousTotal + 1
      : nextStart === previousTotal + 1);
  if (overlap < 0 && !adjoining) {
    return reconciled;
  }
  const prefix = edge
    ? previousMessages.filter((message) => {
        const position = nativeHistoryMessagePosition(message);
        return position?.source === edge.position.source && position.rawSeq < edge.position.rawSeq;
      })
    : overlap >= 0
      ? previousMessages.slice(0, overlap)
      : previousMessages;
  const unavailable =
    options.previousPagination.hasMore &&
    !options.previousPagination.olderCursor &&
    !options.previousPagination.needsBoundary;
  if (unavailable && prefix.length === 0) {
    return reconciled;
  }
  const previousStart = retainedRawHistoryStart(options.previousPagination);
  const nextOffset =
    previousStart !== null && typeof nextTotal === "number"
      ? nextTotal - previousStart + 1
      : undefined;
  return {
    retainedBoundary: true,
    messages: [...prefix, ...messages],
    pagination: {
      ...options.previousPagination,
      ...(unavailable ? { needsBoundary: true as const } : {}),
      ...(nextTotal !== undefined ? { totalMessages: nextTotal } : {}),
      ...(options.previousPagination.hasMore && nextOffset !== undefined ? { nextOffset } : {}),
    },
  };
}

function heldHistoryGapCursor(options: {
  result: ChatHistoryResult;
  previousMessages: unknown[];
  previousPagination: ChatHistoryPagination;
  previousSessionId: string | null;
}): { cursor: string; gap: number } | null {
  const next = resolveChatHistoryPagination(options.result);
  if (
    !next.hasMore ||
    !next.olderCursor ||
    next.nextOffset === undefined ||
    next.totalMessages === undefined ||
    options.result.windowReset === true ||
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
  return gap !== undefined && gap >= 0 && gap <= CHAT_HISTORY_OLDER_PAGE_LIMIT
    ? { cursor: next.olderCursor, gap }
    : null;
}

// Total bridge reads (including the first) before an unjoined window is
// published fresh-only. Each read covers up to CHAT_HISTORY_OLDER_PAGE_LIMIT
// rows, so the budget bounds recovery of a byte-limited gap without looping.
const CURSORLESS_BRIDGE_READ_LIMIT = 3;

function cursorlessHeldGap(options: {
  result: ChatHistoryResult;
  previousMessages: unknown[];
  previousPagination: ChatHistoryPagination;
  previousSessionId: string | null;
  sameLeaf: boolean;
}): { cursor: string; gap: number; requestLimit: number } | null {
  const next = resolveChatHistoryPagination(options.result);
  const nextStart = retainedRawHistoryStart(next);
  if (
    !next.hasMore ||
    !next.olderCursor ||
    nextStart === null ||
    options.result.windowReset === true ||
    options.previousMessages.length === 0 ||
    // Same physical-session admission as the delta path: a replacement session
    // shares no window with the held rows, so there is nothing to bridge.
    !options.previousSessionId ||
    options.previousSessionId !== historySessionId(options.result)
  ) {
    return null;
  }
  let heldNewest: number | undefined;
  for (const message of options.previousMessages) {
    const position = nativeHistoryMessagePosition(message);
    if (position && (heldNewest === undefined || position.rawSeq > heldNewest)) {
      heldNewest = position.rawSeq;
    }
  }
  const heldTotal = asSafeIntegerInRange(options.previousPagination.totalMessages, { min: 0 });
  const newest = heldNewest === undefined ? heldTotal : Math.max(heldNewest, heldTotal ?? 0);
  if (newest === undefined) {
    return null;
  }
  const gap = nextStart - newest - 1;
  if (!(gap >= 0 && gap < CHAT_HISTORY_OLDER_PAGE_LIMIT)) {
    return null;
  }
  if (gap === 0 && options.sameLeaf) {
    // Adjoining rows on the same leaf are provably continuous: the tail
    // reconciler joins them without a bridge read.
    return null;
  }
  // Read one row beyond the gap so the reply also carries the held boundary row.
  // A changed leaf can only be joined through a row both pages hold, and numeric
  // adjacency alone cannot tell an append from a replacement. At gap zero that
  // is a single boundary-row overlap read.
  return { cursor: next.olderCursor, gap, requestLimit: gap + 1 };
}

// Claude-only imports keep a stable source ID but no transcript position, so the
// join compares IDs first and falls back to the native source identity.
function historyJoinKey(message: unknown): string | null {
  return nativeHistoryMessageSourceId(message) ?? nativeHistoryMessageSourceIdentity(message);
}

function retainedCursorlessPrefix(
  previousMessages: unknown[],
  merged: unknown[],
  olderHasMore: boolean,
): { prefix: unknown[] | null; joined: boolean } {
  const mergedKeys = new Set<string>();
  for (const message of merged) {
    const key = historyJoinKey(message);
    if (key) {
      mergedKeys.add(key);
    }
  }
  // Pending steer rows and live stream rows carry no persisted identity. The
  // projection re-materializes them, so they neither join nor veto the join of
  // the persisted cache window.
  const heldRows: unknown[] = [];
  const heldKeys: string[] = [];
  for (const message of previousMessages) {
    const key = historyJoinKey(message);
    if (key !== null) {
      heldRows.push(message);
      heldKeys.push(key);
    }
  }
  // Find how many of the newest held rows the merged page also carries.
  // The join must reach through the newest held row so a page that never
  // covered the cache cannot retain rows it never re-read.
  let boundary = heldKeys.length;
  while (boundary > 0 && mergedKeys.has(heldKeys[boundary - 1]!)) {
    boundary--;
  }
  if (boundary === heldKeys.length) {
    // The merged page does not contain the newest held row. A reply with a
    // continuation stopped short of the cache (byte budget, page limit): the
    // caller follows that continuation until the window joins or the budget
    // runs out. An end-of-history reply that misses the cache establishes no
    // join, so the fresh page stands alone.
    return {
      prefix: olderHasMore && heldRows.length > 0 ? heldRows : null,
      joined: false,
    };
  }
  const prefix = heldRows.slice(0, boundary);
  return { prefix: prefix.length > 0 ? prefix : null, joined: true };
}

// Backscroll follows the published continuation, so it must describe the oldest
// displayed row rather than the newest page's boundary. A joined window is
// contiguous from its oldest displayed row, so the bridge's own cursor points
// into its middle and is withheld; the pane re-anchors by message id.
function publishedCursorlessPagination(options: {
  tail: ChatHistoryResult;
  older: ChatHistoryResult;
  olderPage: ChatHistoryPagination;
  previousPagination: ChatHistoryPagination;
  prefixRetained: boolean;
  joined: boolean;
  prefixStart?: number;
}): ChatHistoryPagination {
  const totalMessages = asSafeIntegerInRange(
    options.tail.totalMessages ?? options.older.totalMessages,
    { min: 0 },
  );
  const withTotal = (pagination: ChatHistoryPagination): ChatHistoryPagination =>
    totalMessages === undefined ? pagination : { ...pagination, totalMessages };
  if (options.prefixRetained) {
    // A retained prefix implies the bridge joined through the newest held row,
    // so the displayed window is contiguous from the prefix's first row.
    if (!options.olderPage.hasMore || !options.previousPagination.hasMore) {
      // Either the bridge reached the start of the transcript or the cached
      // window already claimed it; the join extends that window, so the merged
      // result is complete and backscroll must not re-read displayed rows.
      return withTotal({
        hasMore: false,
        ...(options.older.completeSnapshot === true ? { completeSnapshot: true as const } : {}),
      });
    }
    // Older history remains below the retained prefix, but the bridge's cursor
    // describes a boundary inside the displayed window. Withhold it and let the
    // pane re-anchor from the oldest shown message id (the older selector falls
    // back to a message-id boundary when no cursor exists).
    return withTotal({
      hasMore: true,
      ...(options.prefixStart === undefined || totalMessages === undefined
        ? {}
        : { nextOffset: totalMessages - options.prefixStart + 1 }),
    });
  }
  if (options.olderPage.hasMore) {
    // Backscroll continues from the bridged rows, so publish the continuation the
    // bridge itself returned instead of the newest page's boundary.
    return withTotal(options.olderPage);
  }
  const oldest = oldestPositionedHistoryMessage(options.older.messages ?? []);
  if (options.joined || oldest?.position.rawSeq === 1) {
    // The Gateway reported this bridge page reached the start of the transcript.
    // When the bridge re-read through the newest held row, honor that result even
    // if the oldest bridged row is an unpositioned import (Claude CLI rows carry
    // a source id but no rawSeq), so backscroll does not re-read displayed rows.
    return withTotal({
      hasMore: false,
      ...(options.older.completeSnapshot === true ? { completeSnapshot: true as const } : {}),
    });
  }
  // An end-of-history reply that never reached the cached window cannot be
  // verified against the held rows. Keep a retryable boundary at the oldest
  // bridged row so backscroll continues there instead of at the newest page's
  // boundary.
  return withTotal({
    hasMore: true,
    ...(options.tail.olderCursor ? { olderCursor: options.tail.olderCursor } : {}),
    ...(oldest && totalMessages !== undefined
      ? { nextOffset: totalMessages - oldest.position.rawSeq + 1 }
      : options.tail.nextOffset !== undefined
        ? { nextOffset: options.tail.nextOffset }
        : {}),
  });
}

export async function fillHeldHistoryGap<Tail extends ChatHistoryResult>(
  state: ChatState,
  client: NonNullable<ChatState["client"]>,
  sessionKey: string,
  requestAgentId: string | undefined,
  tail: Tail,
  isCurrent: () => boolean,
  signal: AbortSignal,
  cursorless = false,
): Promise<Tail> {
  if (
    cursorless &&
    state.chatHistoryPagination &&
    state.chatMessages.length > 0 &&
    compactOpeningOverlapsSavedHistory(state, tail)
  ) {
    return tail;
  }
  const gap = heldHistoryGapCursor({
    result: tail,
    previousMessages: state.chatMessages,
    previousPagination: state.chatHistoryPagination,
    previousSessionId: state.currentSessionId ?? null,
  });
  const bridge = cursorless
    ? cursorlessHeldGap({
        result: tail,
        previousMessages: state.chatMessages,
        previousPagination: state.chatHistoryPagination,
        previousSessionId: state.currentSessionId ?? null,
        sameLeaf:
          state.chatDisplayedLeafEntryId === undefined ||
          !Object.hasOwn(tail.sessionInfo ?? {}, "activeLeafEntryId") ||
          state.chatDisplayedLeafEntryId === (tail.sessionInfo?.activeLeafEntryId?.trim() || null),
      })
    : null;
  if (cursorless && !bridge) {
    return tail;
  }
  const selected = bridge ?? gap;
  let older = selected
    ? await requestOlderChatHistoryPage(
        client,
        sessionKey,
        requestAgentId,
        { cursor: selected.cursor },
        isCurrent,
        signal,
        cursorless,
        bridge ? bridge.requestLimit : undefined,
      ).catch(() => undefined)
    : undefined;
  if (!older || older.windowReset || historySessionId(older) !== historySessionId(tail)) {
    return tail;
  }
  if (cursorless) {
    const tailMessages = tail.messages ?? [];
    let merged = prependUniqueNativeMessages(older.messages ?? [], tailMessages);
    // A bridge that contributed no rows establishes nothing; keep the tail as-is
    // so a failed or empty read never resurrects a stale cache over the fresh page.
    if (merged.length === tailMessages.length) {
      return tail;
    }
    let olderPage = resolveChatHistoryPagination(older);
    let { prefix, joined } = retainedCursorlessPrefix(
      state.chatMessages,
      merged,
      olderPage.hasMore,
    );
    // A byte-limited bridge can stop short of the cache. Follow its own
    // continuation until the merged window joins through the newest held row,
    // the transcript start proves the cache was replaced, or the read budget
    // runs out. The held rows stay displayed while the gap is recovered.
    let reads = 1;
    while (
      !joined &&
      prefix !== null &&
      olderPage.hasMore &&
      olderPage.olderCursor &&
      reads < CURSORLESS_BRIDGE_READ_LIMIT
    ) {
      const continuation = await requestOlderChatHistoryPage(
        client,
        sessionKey,
        requestAgentId,
        { cursor: olderPage.olderCursor },
        isCurrent,
        signal,
        true,
      ).catch(() => undefined);
      if (
        !continuation ||
        continuation.windowReset ||
        historySessionId(continuation) !== historySessionId(tail)
      ) {
        break;
      }
      const extended = prependUniqueNativeMessages(continuation.messages ?? [], merged);
      const progressed = extended.length > merged.length;
      older = continuation;
      olderPage = resolveChatHistoryPagination(continuation);
      merged = extended;
      reads += 1;
      if (!progressed) {
        break;
      }
      ({ prefix, joined } = retainedCursorlessPrefix(
        state.chatMessages,
        merged,
        olderPage.hasMore,
      ));
    }
    if (!joined) {
      // Replacement confirmed, or the read budget ran out: the fresh merged
      // window stands alone with its own continuation. Never republish the
      // stale cache through a join no page verified.
      prefix = null;
    }
    const pagination = publishedCursorlessPagination({
      tail,
      older,
      olderPage,
      previousPagination: state.chatHistoryPagination,
      prefixRetained: prefix !== null,
      joined,
      prefixStart: prefix ? oldestPositionedHistoryMessage(prefix)?.position.rawSeq : undefined,
    });
    // The tail's continuation describes its newest-page boundary, which the bridged
    // rows no longer sit behind, so publish the page the merge actually displays.
    return {
      ...tail,
      messages: prefix ? prependUniqueNativeMessages(prefix, merged) : merged,
      hasMore: pagination.hasMore,
      olderCursor: pagination.hasMore ? pagination.olderCursor : undefined,
      nextOffset: pagination.hasMore ? pagination.nextOffset : undefined,
      totalMessages: pagination.totalMessages,
      ...(pagination.hasMore ? {} : { completeSnapshot: pagination.completeSnapshot }),
    } as Tail;
  }
  return {
    ...tail,
    messages: prependUniqueNativeMessages(older.messages ?? [], tail.messages ?? []),
    hasMore: older.hasMore,
    olderCursor: older.olderCursor,
    nextOffset: older.nextOffset,
  };
}

function resetHistoryVisibility(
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
    const identity = readSessionMessageIdentity(finished.message, { runId });
    if (identity?.role !== "assistant" || identity.runId !== runId) {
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
    const terminal =
      candidates.find((entry) => sameTranscriptIdentity(identity, entry.identity)) ??
      findUniqueSnapshotTerminalMatch(
        { live: true, identity, message: finished.message },
        candidates,
        finished,
        current.entries,
      )?.entry;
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
