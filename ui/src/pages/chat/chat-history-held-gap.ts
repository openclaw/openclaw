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
    nextSessionId: string | null;
    nextDisplayedLeafEntryId: string | null;
    previousMessages: unknown[];
    visibleMessages: unknown[];
    nextPagination: ChatHistoryPagination;
    refilled?: boolean;
  },
) {
  const {
    heldSession,
    beforeReset,
    nextSessionId,
    nextDisplayedLeafEntryId,
    previousMessages,
    visibleMessages,
    nextPagination,
    refilled,
  } = options;
  const previousSessionId = state.currentSessionId ?? null;
  const retainsTranscriptIdentity =
    !chatHistoryRequests(state).windowReset?.isCurrent() &&
    res.windowReset !== true &&
    (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId);
  const tail =
    retainsTranscriptIdentity && heldSession
      ? reconcileHistoryTail({
          refilled: refilled === true,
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

const HELD_HISTORY_OVERLAP = 16;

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

function isImportedHistoryMessage(message: unknown) {
  return readSessionMessageIdentity(message)?.isImported === true;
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

function findHistoryTailEdge(
  messages: unknown[],
  previousMessages: unknown[],
  sameLeaf: boolean,
  refilled = false,
) {
  const edge = oldestPositionedHistoryMessage(messages);
  const previousEdge = oldestPositionedHistoryMessage(previousMessages);
  // An import that arrived late can lead a refill, so join at the first leading
  // import that is already held.
  let first = -1;
  if (isImportedHistoryMessage(messages[0])) {
    const held = previousMessages.map(nativeHistoryMessageSourceIdentity);
    for (const message of refilled ? messages : messages.slice(0, 1)) {
      if (first >= 0 || !isImportedHistoryMessage(message)) {
        break;
      }
      const source = nativeHistoryMessageSourceIdentity(message);
      first = source ? held.indexOf(source) : -1;
    }
  }
  if (
    (!sameLeaf && !edge && first < 0) ||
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
  return { edge, overlap: first < 0 ? overlap : first };
}

function keepsDisplayedLeaf(state: ChatState, result: ChatHistoryResult) {
  return (
    state.chatDisplayedLeafEntryId === undefined ||
    !Object.hasOwn(result.sessionInfo ?? {}, "activeLeafEntryId") ||
    state.chatDisplayedLeafEntryId === (result.sessionInfo?.activeLeafEntryId?.trim() || null)
  );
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
  const sameLeaf = keepsDisplayedLeaf(state, result);
  const previousMessages = sameLeaf
    ? state.chatMessages
    : state.chatMessages.filter(nativeHistoryMessageSourceId);
  const messages = visibleChatHistoryMessages(
    Array.isArray(result.messages) ? result.messages : [],
  );
  return (findHistoryTailEdge(messages, previousMessages, sameLeaf)?.overlap ?? -1) >= 0;
}

function reconcileHistoryTail(options: {
  refilled: boolean;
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
  // An import dated above the held rows moves the count, so a refill can start
  // too early. Rows above the oldest held one would push the view down: leave
  // them to the next scroll up.
  if (options.refilled && options.previousPagination.hasMore) {
    const oldest = previousMessages.map(nativeHistoryMessageSourceIdentity).find(Boolean);
    const lead = oldest
      ? messages.findIndex((message) => nativeHistoryMessageSourceIdentity(message) === oldest)
      : -1;
    if (lead > 0) {
      const { totalMessages } = options.nextPagination;
      return {
        messages: messages.slice(lead),
        pagination: {
          hasMore: true,
          needsBoundary: true,
          ...(totalMessages !== undefined ? { totalMessages } : {}),
        },
      };
    }
  }
  const reconciled = { messages, pagination: options.nextPagination };
  if (!options.nextPagination.hasMore) {
    return reconciled;
  }
  const previousTotal = options.previousPagination.totalMessages;
  const nextTotal = options.nextPagination.totalMessages;
  if (previousTotal !== undefined && nextTotal !== undefined && nextTotal < previousTotal) {
    return reconciled;
  }
  const matched = findHistoryTailEdge(
    messages,
    previousMessages,
    options.sameLeaf,
    options.refilled,
  );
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
  const pageSources = new Set(messages.map(nativeHistoryMessageSourceIdentity));
  const prefix = edge
    ? previousMessages.filter((message, index) => {
        const position = nativeHistoryMessagePosition(message);
        return position
          ? position.source === edge.position.source && position.rawSeq < edge.position.rawSeq
          : (overlap < 0 || index < overlap) &&
              isImportedHistoryMessage(message) &&
              !pageSources.has(nativeHistoryMessageSourceIdentity(message));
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
  // A cursorless refill can publish its continuation only when it reaches the
  // oldest displayed row. When a cached prefix stays in front of the refill
  // page, that cursor is interior: re-anchor the next older read at the
  // displayed boundary instead so rows that belong inside the prefix cannot be
  // prepended ahead of it. A retained complete cached prefix also cannot stay
  // marked complete when the Gateway page still reports earlier rows before it.
  const useRefillContinuation = options.refilled && prefix.length === 0;
  const reconcilesRefillPrefix = options.refilled && prefix.length > 0;
  const joined = [...prefix, ...messages];
  // A chat that was loaded to its first row stays complete when every row the
  // Gateway counts is here. A row that is still missing keeps the re-anchor.
  const complete =
    reconcilesRefillPrefix &&
    !options.previousPagination.hasMore &&
    nextTotal !== undefined &&
    new Set(joined.map(nativeHistoryMessageSourceIdentity).filter(Boolean)).size >= nextTotal;
  if (complete) {
    return { messages: joined, pagination: { hasMore: false, totalMessages: nextTotal } };
  }
  return {
    ...(useRefillContinuation || reconcilesRefillPrefix ? {} : { retainedBoundary: true as const }),
    messages: joined,
    pagination: useRefillContinuation
      ? {
          ...options.nextPagination,
          ...(nextTotal !== undefined ? { totalMessages: nextTotal } : {}),
        }
      : reconcilesRefillPrefix
        ? {
            hasMore: true,
            needsBoundary: true as const,
            ...(nextTotal !== undefined ? { totalMessages: nextTotal } : {}),
          }
        : {
            ...options.previousPagination,
            ...(unavailable ? { needsBoundary: true as const } : {}),
            ...(nextTotal !== undefined ? { totalMessages: nextTotal } : {}),
            ...(options.previousPagination.hasMore && nextOffset !== undefined
              ? { nextOffset }
              : {}),
          },
  };
}

function heldHistoryStart(pagination: ChatHistoryPagination, messages: unknown[]): number | null {
  const retained = retainedRawHistoryStart(pagination);
  if (retained !== null) {
    return retained;
  }
  const totalMessages = asSafeIntegerInRange(pagination.totalMessages, { min: 0 });
  if (totalMessages === undefined) {
    return null;
  }
  return messages.length > 0
    ? (asSafeIntegerInRange(totalMessages - messages.length + 1, { min: 1 }) ?? null)
    : null;
}

function heldHistoryGap(options: {
  cursorReset: boolean;
  sameLeaf: boolean;
  result: ChatHistoryResult;
  previousMessages: unknown[];
  previousPagination: ChatHistoryPagination;
  previousSessionId: string | null;
}): { cursor: string; limit?: number } | null {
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
  if (!options.cursorReset) {
    const pageStart = next.totalMessages - next.nextOffset;
    if (
      previous.totalMessages === undefined ||
      previous.totalMessages > pageStart ||
      (previous.totalMessages === pageStart && options.sameLeaf)
    ) {
      return null;
    }
    const heldStart = previous.hasMore ? heldHistoryStart(previous, options.previousMessages) : 1;
    if (heldStart !== null) {
      const fullLimit = pageStart - (heldStart - 1);
      if (fullLimit > 0 && fullLimit <= CHAT_HISTORY_OLDER_PAGE_LIMIT) {
        return { cursor: next.olderCursor, limit: fullLimit };
      }
    }
    const heldDepth = previous.hasMore
      ? (previous.nextOffset ?? options.previousMessages.length)
      : options.previousMessages.length;
    const overlapBase = Math.max(
      0,
      previous.totalMessages - Math.min(HELD_HISTORY_OVERLAP, heldDepth),
    );
    // Close to the page limit, a shorter overlap still joins; one held row is enough.
    const limit = Math.min(pageStart - overlapBase, CHAT_HISTORY_OLDER_PAGE_LIMIT);
    return limit > pageStart - previous.totalMessages ? { cursor: next.olderCursor, limit } : null;
  }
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
    ? { cursor: next.olderCursor }
    : null;
}

export async function fillHeldHistoryGap<Tail extends ChatHistoryResult>(
  state: ChatState,
  client: NonNullable<ChatState["client"]>,
  sessionKey: string,
  requestAgentId: string | undefined,
  tail: Tail,
  isCurrent: () => boolean,
  signal: AbortSignal,
  cursorReset: boolean,
): Promise<Tail> {
  const gap = heldHistoryGap({
    cursorReset,
    sameLeaf: keepsDisplayedLeaf(state, tail),
    result: tail,
    previousMessages: state.chatMessages,
    previousPagination: state.chatHistoryPagination,
    previousSessionId: state.currentSessionId ?? null,
  });
  const older = gap
    ? await requestOlderChatHistoryPage(
        client,
        sessionKey,
        requestAgentId,
        { cursor: gap.cursor },
        isCurrent,
        signal,
        false,
        gap.limit,
      ).catch(() => undefined)
    : undefined;
  if (!older || older.windowReset || historySessionId(older) !== historySessionId(tail)) {
    return tail;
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
