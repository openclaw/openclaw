import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { findUniqueSnapshotTerminalMatch } from "../../../../packages/gateway-client/src/session-projection-final-identity.js";
import {
  readSessionMessageIdentity,
  readSessionMessageSequence,
  sameTranscriptIdentity,
} from "../../../../packages/gateway-client/src/session-projection-message-identity.js";
import { CHAT_MESSAGE_MAX_CHARS } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ChatMessageGetResult } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { TranscriptDisplayPosition } from "../../../../src/chat/transcript-display-position.ts";
import { resolveSavedAssistantNotice } from "../../../../src/shared/chat-message-content.js";
import { readModelFallbackNotice } from "../../../../src/shared/model-fallback-notice.js";
import { t } from "../../i18n/index.ts";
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
import { listen } from "../../lib/reactive/listener.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  assistantMessageCanOwnTurnActions,
  isCompletedAssistantReply,
} from "./chat-assistant-reply.ts";
import { retainPersistedStreamPrefix } from "./chat-history-live-stream.ts";
import {
  boundedHistoryRow,
  chatHistoryTrimOrder,
  nativeHistoryMessagePosition,
  needsFullText,
  pendingTailEntry,
  tailEntryRetries,
  type ChatHistoryPagination,
  type HistoryGap,
  type PendingGap,
} from "./chat-history-pagination.ts";
import { CHAT_HISTORY_REQUEST_MAX_BYTES as entryBudget } from "./chat-history-request-params.ts";
import {
  CHAT_HISTORY_OLDER_PAGE_LIMIT,
  captureOlderHistoryWindow,
  readOlderHistoryWindow,
  requestOlderChatHistoryPage,
} from "./chat-history-request.ts";
import { isRetryableChatReadError } from "./chat-history-retry.ts";
import {
  type ChatHistoryResult,
  commitCurrentChatHistorySnapshot,
  historySessionId,
  pendingHistoryGaps,
  resolveChatHistoryPagination,
} from "./chat-history-snapshot.ts";
import {
  acquireHistoryRead,
  chatHistoryRequests,
  getAcceptedChatHistorySession,
  interruptedTailRetries,
  matchesChatHistoryTarget,
  pendingTailEntries,
} from "./chat-history-state.ts";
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
  retireChatSubmissionDisplay,
} from "./history-merge.ts";
import {
  keepFull,
  readChatSessionSnapshot,
  replaceSavedParts,
  resolveChatSnapshotKey,
  savedEntry,
  savedEntryParts,
} from "./session-message-cache.ts";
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
  } = options;
  const previousSessionId = state.currentSessionId ?? null;
  const retainsTranscriptIdentity =
    !chatHistoryRequests(state).windowReset?.isCurrent() &&
    res.windowReset !== true &&
    (!previousSessionId || !nextSessionId || previousSessionId === nextSessionId);
  const { acceptedHistory: prior } = chatHistoryRequests(state);
  const reuseHeld =
    res.boundedTail &&
    !beforeReset &&
    state.chatDisplayedLeafEntryId &&
    state.chatDisplayedLeafEntryId === res.sessionInfo?.activeLeafEntryId &&
    (!prior ||
      (prior.connectionEpoch !== state.connectionEpoch &&
        prior.sessionId === previousSessionId &&
        matchesChatHistoryTarget(state, prior.sessionKey, prior.requestAgentId) &&
        prior.recoveryScope &&
        prior.recoveryScope === state.client?.recoveryScope &&
        !state.client.offlineRecoveryRetired));
  const gap = !beforeReset && pendingHistoryGaps.get(state.chatHistoryPagination);
  const keepWindow =
    gap === manualGap &&
    res.boundedTail &&
    (findHistoryTailEdge(visibleMessages, previousMessages, false)?.overlap ?? -1) >= 0;
  const cached =
    gap && !keepWindow && state.chatMessagesBySession
      ? readChatSessionSnapshot(state.chatMessagesBySession, state, {
          sessionKey: state.sessionKey,
        })
      : undefined;
  const anchor = cached?.sessionId === previousSessionId ? cached : undefined;
  const previousLeaf = anchor ? anchor.displayedLeafEntryId : state.chatDisplayedLeafEntryId;
  const tail =
    retainsTranscriptIdentity && heldSession
      ? reconcileHistoryTail(state, {
          sameLeaf: previousLeaf === undefined || previousLeaf === nextDisplayedLeafEntryId,
          nextMessages:
            reuseHeld || keepWindow ? keepFull(visibleMessages, previousMessages) : visibleMessages,
          nextPagination,
          nextSessionId,
          previousMessages: anchor?.messages ?? previousMessages,
          previousPagination: anchor?.pagination ?? state.chatHistoryPagination,
          previousSessionId,
        })
      : null;
  const nextGap = keepWindow && tail?.retainedBoundary ? manualGap : tail?.catchUp;
  if (!beforeReset && tail && nextGap) {
    pendingHistoryGaps.set(tail.pagination, nextGap);
  }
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

const rawAt = (rows: unknown[], i = 0) => rows.at(chatHistoryTrimOrder(rows)?.at(i) ?? i);

function savedEnd(last: unknown, first: unknown, start: number | null, total = 0) {
  const end = savedEntry(last);
  if (!total || !end || end.messageId !== nativeHistoryMessageSourceId(last)) {
    return null;
  }
  const sameSource = nativeHistoryMessagePosition(first)?.source === end.source;
  return sameSource && readSessionMessageSequence(first) === start ? end.seq : null;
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
  const overlaps = (rows: unknown[]) =>
    (findHistoryTailEdge(rows, previousMessages, sameLeaf)?.overlap ?? -1) >= 0;
  const clips = (row: unknown) => pendingTailEntry(boundedHistoryRow(row)) && overlaps([row]);
  return overlaps(messages) && !(result.boundedTail && messages.some(clips));
}

type HeldTail = {
  messages: unknown[];
  pagination: ChatHistoryPagination;
  retainedBoundary?: true;
  continuedFrom?: ChatHistoryPagination;
};

const tailQueues = new WeakMap<() => boolean, object[]>();

export async function recoverTailEntries(
  state: ChatState,
  current: () => boolean,
  signal: AbortSignal,
  rows = state.chatMessages.filter(pendingTailEntry),
  selected = false,
): Promise<void> {
  const { currentSessionId: sessionId } = state;
  const { client, sessionKey: key, agentId, ownsChat } = captureOlderHistoryWindow(state, null);
  if (!client || !sessionId) {
    return;
  }
  const ownsRow = (row: object) =>
    ownsChat() && getChatSessionProjection(state).messages.includes(row);
  const replace = (source: object, target: object) => {
    const index = state.chatMessages.indexOf(source);
    if (index < 0 || !ownsRow(source)) {
      return false;
    }
    publishChatSessionProjectionMessages(state, state.chatMessages.with(index, target));
    return true;
  };
  if (tailQueues.has(current)) {
    return;
  }
  const commit = () =>
    commitCurrentChatHistorySnapshot(state, undefined, getAcceptedChatHistorySession(state));
  const queue = rows.slice();
  tailQueues.set(current, queue);
  while (queue.length) {
    const answer =
      queue.length > 1 &&
      state.chatMessages.findLast((row) => {
        const message = asNullableRecord(row);
        return (
          message?.role === "assistant" &&
          (pendingTailEntry(row)
            ? message.phase !== "commentary"
            : !message.openclawStreamFallback &&
              !resolveSavedAssistantNotice(row) &&
              !readModelFallbackNotice(row) &&
              assistantMessageCanOwnTurnActions(row))
        );
      });
    const index = queue.findIndex((row) => row === answer);
    const [row] = queue.splice(index, 1);
    const entry = row && state.chatMessages.includes(row) && savedEntry(row);
    if (!entry || !current() || !ownsRow(row)) {
      continue;
    }
    const leaf = state.chatDisplayedLeafEntryId;
    const displayed = savedEntryParts(state.chatMessages, entry.key);
    const sameEntry = (part: unknown) => savedEntry(part)?.key === entry.key;
    const query = { sessionId, messageId: entry.messageId, limit: 1, maxBytes: entryBudget };
    let messages: unknown[] | undefined;
    let method = "chat.history";
    if (!selected) {
      pendingTailEntries.set(signal, () =>
        current() && ownsRow(row) ? [row, ...queue] : undefined,
      );
    }
    try {
      const page = await requestOlderChatHistoryPage(
        client,
        key,
        agentId,
        query,
        () => false,
        signal,
      );
      if (
        !current() ||
        !ownsChat() ||
        page.windowReset ||
        historySessionId(page) !== sessionId ||
        !page.messages?.length ||
        !page.messages.every(sameEntry)
      ) {
        return;
      }
      const nextLeaf = page.sessionInfo?.activeLeafEntryId;
      if (nextLeaf === undefined || leaf === undefined || nextLeaf === leaf) {
        messages = page.messages;
      }
      if (state.chatDisplayedLeafEntryId === leaf && messages?.some(needsFullText)) {
        method = "chat.message.get";
        const full = await client.request<ChatMessageGetResult>(
          method,
          {
            sessionKey: key,
            sessionId,
            messageId: entry.messageId,
            ...(agentId ? { agentId } : {}),
            maxChars: CHAT_MESSAGE_MAX_CHARS,
            asHistory: true,
          },
          { signal },
        );
        const parts = full.messages ?? [full.message];
        if (
          !full.ok ||
          parts.some(
            (part) => asNullableRecord(asNullableRecord(part)?.["__openclaw"])?.truncated === true,
          )
        ) {
          const oversized = !full.ok && full.unavailableReason === "oversized";
          if (oversized && current() && state.chatDisplayedLeafEntryId === leaf && ownsRow(row)) {
            commit();
          }
          continue;
        }
        if (!parts.length || !parts.every(sameEntry)) {
          return;
        }
        messages = parts;
      }
    } catch (error) {
      if (!isRetryableChatReadError(error, method)) {
        return;
      }
      messages = undefined;
    } finally {
      if (!selected) {
        pendingTailEntries.delete(signal);
      }
    }
    if (!current() || !ownsRow(row)) {
      continue;
    }
    const present = savedEntryParts(state.chatMessages, entry.key);
    if (present.length !== displayed.length || present.some((part, i) => part !== displayed[i])) {
      continue;
    }
    if (!messages || state.chatDisplayedLeafEntryId !== leaf) {
      const failed = { ...row };
      const retryLabel = () => `${t("common.retry")} #${entry.seq}`;
      const onRetryFullMessage = () => {
        const requests = chatHistoryRequests(state);
        if (requests.acceptedHistory?.sessionId !== sessionId) {
          return;
        }
        const pending = { ...failed };
        if (replace(failed, pending)) {
          const { read, release } = acquireHistoryRead(requests);
          const live = () => !read.signal.aborted && ownsChat();
          const restoreRetry = () => {
            const resume = requests.acceptedHistory?.resumeTail;
            if ((!resume || resume.selected) && replace(pending, failed)) {
              (resume?.selected ?? interruptedTailRetries.get(read.signal))?.push(
                onRetryFullMessage,
              );
            }
          };
          const stopAbort = listen(read.signal, "abort", restoreRetry, { once: true });
          const finish = () => {
            stopAbort();
            release();
          };
          void recoverTailEntries(state, live, read.signal, [pending], true).then(finish, finish);
        }
      };
      tailEntryRetries.set(failed, { expanded: false, retryLabel, onRetryFullMessage });
      replace(row, failed);
      continue;
    }
    publishChatSessionProjectionMessages(
      state,
      replaceSavedParts(state.chatMessages, displayed, messages),
    );
    messages.forEach((part) => prunePersistedAssistantStreamSegments(state, part));
    commit();
  }
  tailQueues.delete(current);
}

const manualGap = () => undefined;

export function joinPagedHistoryGap(
  state: ChatState,
  messages: unknown[],
  pagination: ChatHistoryPagination,
) {
  if (!pendingHistoryGaps.has(state.chatHistoryPagination) || !state.chatMessagesBySession) {
    return undefined;
  }
  const prior = readChatSessionSnapshot(state.chatMessagesBySession, state, state);
  if (!prior || prior.sessionId !== state.currentSessionId) {
    return undefined;
  }
  const anchor = savedEntry(rawAt(prior.messages, -1));
  if (
    pagination.hasMore &&
    (!anchor || !messages.some((row) => savedEntry(row)?.key === anchor.key))
  ) {
    pendingHistoryGaps.set(pagination, manualGap);
    return undefined;
  }
  const joined = reconcileHistoryTail(state, {
    sameLeaf: false,
    previousSessionId: prior.sessionId,
    previousMessages: prior.messages,
    previousPagination: prior.pagination,
    nextSessionId: prior.sessionId,
    nextMessages: messages,
    nextPagination: pagination,
  });
  if (!joined) {
    return undefined;
  }
  const recover: object[] = [];
  if (!prior.deltaCursor) {
    const missing = new Set(
      prior.messages
        .filter((row) => boundedHistoryRow(row) !== row)
        .map((row) => savedEntry(row)?.key),
    );
    if (missing.size) {
      joined.messages = joined.messages.map((row) => {
        const pending = boundedHistoryRow(row);
        if (pendingTailEntry(row) || !pendingTailEntry(pending)) {
          return row;
        }
        const entry = savedEntry(row);
        if (!entry || !missing.has(entry.key)) {
          return row;
        }
        recover.push(pending);
        return pending;
      });
    }
  }
  return { ...joined, recover };
}

function reconcileHistoryTail(
  state: ChatState,
  options: {
    sameLeaf: boolean;
    nextMessages: unknown[];
    nextPagination: ChatHistoryPagination;
    nextSessionId: string | null;
    previousMessages: unknown[];
    previousPagination: ChatHistoryPagination;
    previousSessionId: string | null;
  },
): (HeldTail & { catchUp?: PendingGap }) | null {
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
  if (!options.nextPagination.hasMore && !messages.some(pendingTailEntry)) {
    return reconciled;
  }
  const previousTotal = options.previousPagination.totalMessages;
  const nextTotal = options.nextPagination.totalMessages;
  if (previousTotal !== undefined && nextTotal !== undefined && nextTotal < previousTotal) {
    return reconciled;
  }
  if (!options.nextPagination.hasMore) {
    return (findHistoryTailEdge(previousMessages, messages, false)?.overlap ?? -1) >= 0
      ? { ...reconciled, continuedFrom: options.previousPagination }
      : reconciled;
  }
  const matched = findHistoryTailEdge(messages, previousMessages, options.sameLeaf);
  if (!matched) {
    return reconciled;
  }
  const nextStart = retainedRawHistoryStart(options.nextPagination);
  const { edge, overlap } = matched;
  const { boundedTail, olderCursor: cursor, nextOffset: offset } = options.nextPagination;
  const previousEnd =
    boundedTail && overlap < 0
      ? savedEnd(rawAt(options.previousMessages, -1), rawAt(messages), nextStart, previousTotal)
      : previousTotal;
  const adjoining =
    options.sameLeaf &&
    typeof previousTotal === "number" &&
    nextStart !== null &&
    (previousMessages.length === 0
      ? nextStart <= previousTotal + 1
      : nextStart - 1 === previousEnd);
  if (overlap < 0 && !adjoining) {
    const first = previousEnd
      ? previousEnd + Number(options.sameLeaf && previousEnd >= (previousTotal ?? 0))
      : 0;
    const limit = nextStart && first ? nextStart - first : 0;
    if (!boundedTail || !cursor || !offset || limit < 1) {
      return reconciled;
    }
    if (limit > 8) {
      return { ...reconciled, catchUp: manualGap };
    }
    const selector = { cursor, limit, maxBytes: 8192 };
    const catchUp: HistoryGap = async (current, signal) => {
      const window = captureOlderHistoryWindow(state, selector);
      const leaf = state.chatDisplayedLeafEntryId;
      const requests = chatHistoryRequests(state);
      const scope = window.client?.recoveryScope;
      const snapshotKey = resolveChatSnapshotKey(state, window);
      const held = () =>
        leaf === state.chatDisplayedLeafEntryId &&
        !requests.retireOlderPages &&
        !state.client?.offlineRecoveryRetired &&
        state.client?.recoveryScope === scope;
      pendingHistoryGaps.set(state.chatHistoryPagination, (deltaSessionId) => {
        const reconnected =
          deltaSessionId === options.nextSessionId &&
          state.currentSessionId === deltaSessionId &&
          scope &&
          state.client?.recoveryScopeReady &&
          matchesChatHistoryTarget(state, window.sessionKey, window.agentId) &&
          resolveChatSnapshotKey(state, window) === snapshotKey &&
          state.chatHistoryPagination.hasMore &&
          state.chatHistoryPagination.olderCursor === cursor;
        return held() && (window.isCurrent() || reconnected) ? catchUp : undefined;
      });
      const page = await readOlderHistoryWindow(window, signal);
      if (!page?.isCurrent() || !current() || !held()) {
        return;
      }
      const older = page.result;
      if (
        older.windowReset ||
        older.olderCursor === cursor ||
        historySessionId(older) !== options.nextSessionId ||
        (!older.olderCursor && (first !== 1 || older.hasMore))
      ) {
        return;
      }
      const rows = older.messages?.map(boundedHistoryRow) ?? [];
      let previous: ReturnType<typeof savedEntry>;
      for (const index of chatHistoryTrimOrder(rows) ?? rows.keys()) {
        const entry = savedEntry(rows[index]);
        if (
          !entry ||
          entry.source !== edge?.position.source ||
          entry.seq >= first + limit ||
          (previous
            ? entry.seq < previous.seq || (entry.seq === previous.seq && entry.key !== previous.key)
            : entry.seq !== first)
        ) {
          return;
        }
        previous = entry;
      }
      if (!previous || (previous.seq + 1 !== nextStart && !older.newerCursor)) {
        return;
      }
      const nextPagination = { ...options.nextPagination, nextOffset: offset + limit };
      const joined = reconcileHistoryTail(state, {
        ...options,
        nextMessages: rows,
        nextPagination,
      });
      if (!joined?.retainedBoundary) {
        return;
      }
      const saved = rows.map((row) => readSessionMessageIdentity(row));
      const sends = saved.flatMap((id) => (id?.sendId && !id.isImported ? [id.sendId] : []));
      retireChatSubmissionDisplay(state, new Set(sends));
      const before = state.chatMessages;
      const retained = keepFull(joined.messages, previousMessages);
      publishChatSessionProjectionMessages(state, prependUniqueNativeMessages(retained, before));
      const added = state.chatMessages.length - before.length;
      for (let i = 0; i < added && state.chatStreamSegments.length; i++) {
        prunePersistedAssistantStreamSegments(state, state.chatMessages[i]);
      }
      if (added > 0 && state.chatRunId) {
        reconcileNativeToolPreambles(state, state.chatRunId);
      }
      state.chatHistoryPagination = joined.pagination;
      commitCurrentChatHistorySnapshot(
        state,
        undefined,
        getAcceptedChatHistorySession(state),
        undefined,
        joined.continuedFrom,
      );
      const marked = retained.filter(pendingTailEntry);
      const queue = tailQueues.get(current);
      if (queue) {
        queue.unshift(...marked);
      } else if (marked.length) {
        const opening = before.filter(pendingTailEntry).filter((row) => !tailEntryRetries.has(row));
        await recoverTailEntries(state, current, signal, [...marked, ...opening]);
      }
    };
    return { ...reconciled, catchUp: () => catchUp };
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
  const resume = (row: unknown) => (pendingTailEntry(row) ? row : boundedHistoryRow(row));
  return {
    retainedBoundary: true,
    continuedFrom: options.previousPagination,
    messages: [...(boundedTail ? prefix.map(resume) : prefix), ...messages],
    pagination: {
      ...options.previousPagination,
      ...(options.previousPagination.hasMore && boundedTail ? { boundedTail } : {}),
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
}): string | null {
  const next = resolveChatHistoryPagination(options.result);
  if (
    !next.hasMore ||
    next.boundedTail ||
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
    ? next.olderCursor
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
): Promise<Tail> {
  const cursor = heldHistoryGapCursor({
    result: tail,
    previousMessages: state.chatMessages,
    previousPagination: state.chatHistoryPagination,
    previousSessionId: state.currentSessionId ?? null,
  });
  const older = cursor
    ? await requestOlderChatHistoryPage(
        client,
        sessionKey,
        requestAgentId,
        { cursor },
        isCurrent,
        signal,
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
