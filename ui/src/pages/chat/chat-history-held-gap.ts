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
import type { RecoveredChatHistory } from "./chat-history-hydration.ts";
import { retainPersistedStreamPrefix } from "./chat-history-live-stream.ts";
import {
  nativeHistoryMessagePosition,
  type ChatHistoryPagination,
} from "./chat-history-pagination.ts";
import {
  type ChatHistoryRecovery,
  CHAT_HISTORY_OLDER_PAGE_LIMIT,
  requestOlderChatHistoryPage,
} from "./chat-history-request.ts";
import {
  type ChatHistoryResult,
  type ChatHistoryDeltaResult,
  type ObservedChatHistoryResponse,
  isHistoryCursor,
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
import {
  applyChatPendingInputs,
  confirmedInputReceipts,
  getChatPendingInputs,
  loadPendingInputRuntime,
  loadOwnCancelledInputs,
  mayRestoreOwnCancelledInputs,
  reconcilePendingInputPage,
} from "./chat-pending-inputs.ts";
import type { CommitOwnInputs } from "./chat-pending-inputs.types.ts";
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

export { recoverOversizedRows } from "./chat-history-oversized-rows.ts";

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

function historyReplacement(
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

function restoreMissingOwnInputs(
  state: ChatHistoryHost,
  ownsFailure: () => boolean,
  commit: CommitOwnInputs,
  invited: boolean,
) {
  const view = getChatPendingInputs(state);
  const candidates = view?.ownCancellationRuns;
  const preservePage =
    view &&
    (view.request ||
      view.error ||
      view.before !== undefined ||
      view.page.total ||
      view.page.items.length ||
      view.queuedCount);
  const queued =
    view &&
    (view.queuedInputs.length ||
      (candidates?.size &&
        ((preservePage && view.before === undefined) ||
          Array.from(candidates.values()).some((input) => input.confirmed))))
      ? view.queuedInputs
      : undefined;
  if (!mayRestoreOwnCancelledInputs(state) || (queued ? !invited : preservePage)) {
    return undefined;
  }
  const requests = chatHistoryRequests(state);
  if (requests.ownInputLookup?.current()) {
    return requests.ownInputLookup.resume(ownsFailure, commit);
  }
  const sessionId = state.currentSessionId;
  const revision = view?.revision;
  const runId = state.chatRunId;
  const generation = state.chatRunLifecycleGeneration ?? 0;
  const sameTurn = () =>
    state.chatRunId
      ? state.chatRunId === runId && (state.chatRunLifecycleGeneration ?? 0) === generation
      : (state.chatRunLifecycleGeneration ?? 0) === generation + (runId ? 1 : 0);
  const owner = { isCurrent: ownsFailure, commit };
  const current = (): boolean =>
    requests.ownInputLookup?.current === current &&
    owner.isCurrent() &&
    sameTurn() &&
    state.currentSessionId === sessionId &&
    getChatPendingInputs(state) === view &&
    (queued !== undefined || view?.revision === revision);
  const lookup = loadOwnCancelledInputs(
    state,
    current,
    (apply) => owner.commit(apply),
    queued,
  ).finally(() => {
    if (requests.ownInputLookup?.current === current) {
      delete requests.ownInputLookup;
    }
  });
  requests.ownInputLookup = {
    current,
    resume(isCurrent, nextCommit) {
      owner.isCurrent = isCurrent;
      owner.commit = nextCommit;
      return lookup;
    },
  };
  return lookup;
}

type CompletedReply = (messages: unknown[] | undefined, runId?: string, delta?: boolean) => unknown;

function confirmsCompletedTurn(
  result: ChatHistoryResult | ChatHistoryDeltaResult,
  sessionId: string,
  runId: string,
  displayed: boolean,
  completedReply: CompletedReply,
): boolean {
  if (
    historySessionId(result) !== sessionId ||
    result.inFlightRun ||
    result.sessionInfo?.hasActiveRun ||
    result.sessionInfo?.activeRunIds?.length ||
    result.sessionInfo?.status !== "done"
  ) {
    return false;
  }
  const last = result.sessionInfo.lastRunId;
  if (last && last !== runId) {
    return false;
  }
  const delta = isHistoryCursor(result);
  return (
    (last === runId && (displayed || (!delta && result.sessionInfo.silentReplyRunId === runId))) ||
    completedReply(result.messages, runId, delta) !== undefined
  );
}

type HeldRecovery = {
  result?: Promise<Awaited<ChatHistoryRecovery> | undefined>;
  turn?: RecoveredChatHistory["turn"];
  commitOwnInputs: CommitOwnInputs;
  invited: boolean;
  requiredReset: boolean;
  settledAtDeadline: boolean;
  beforeReset: RecoveredChatHistory["beforeReset"];
  beforeCursorRead: RecoveredChatHistory["beforeCursorRead"];
  completedReply: CompletedReply;
  settled: () => unknown;
  owns: () => boolean;
  fail: (error: unknown) => Promise<void>;
  inputRunIds: string[];
  inputs: () => NonNullable<RecoveredChatHistory["inputSnapshot"]>;
  atRead: ReturnType<typeof getChatSessionProjection>;
  recover: (history: RecoveredChatHistory) => void;
  onSettled: () => void;
};

export async function resumeHeldHistory(state: ChatHistoryHost, recovery: HeldRecovery) {
  const { result, turn, owns, commitOwnInputs, invited } = recovery;
  const restore = () => restoreMissingOwnInputs(state, owns, commitOwnInputs, invited);
  if (!result || !turn) {
    return restore();
  }
  const lookup = invited ? restore() : undefined;
  const response = await result;
  if (response?.observation && owns()) {
    await reconcileLateHistory(
      state,
      { ...response, observation: response.observation },
      turn,
      recovery,
    );
  }
  return lookup ?? (owns() ? restore() : undefined);
}

async function reconcileLateHistory(
  state: ChatHistoryHost,
  result: ObservedChatHistoryResponse,
  timedOutTurn: NonNullable<RecoveredChatHistory["turn"]>,
  recovery: HeldRecovery,
) {
  const {
    requiredReset,
    settledAtDeadline,
    beforeCursorRead,
    completedReply,
    settled,
    owns: ownsResult,
    fail,
    inputRunIds,
    inputs,
    atRead,
    recover,
    onSettled,
  } = recovery;
  let { beforeReset } = recovery;
  const page = isHistoryCursor(result) && result.kind === "reset" ? undefined : result;
  const replacement = page && !isHistoryCursor(page) && (page.windowReset || requiredReset);
  const { sessionId, runId } = timedOutTurn;
  const current = timedOutTurn.isCurrent();
  const displayed = !current && settled();
  if (!current && !displayed) {
    return;
  }
  if (page) {
    if (beforeReset && isHistoryCursor(page)) {
      return;
    }
    if (!current && replacement) {
      const decision = historyReplacement(
        state,
        page,
        runId,
        displayed,
        settledAtDeadline,
        completedReply(page.messages, runId) !== undefined,
      );
      if (decision !== "replace" && decision !== "keep") {
        return;
      }
    } else if (!confirmsCompletedTurn(page, sessionId, runId, !current, completedReply)) {
      return;
    }
  } else if (!beforeCursorRead || beforeReset) {
    return;
  }
  if (!current) {
    if (replacement) {
      beforeReset ??= atRead;
    } else if (page && !requiredReset) {
      const inputSnapshot = inputs();
      const { view } = inputSnapshot;
      const hasRows = page.pendingInputs?.items.length;
      if (inputSnapshot.canReplaceFallback(page.pendingInputs)) {
        applyChatPendingInputs(state, page.pendingInputs, {
          receipts: page.inputReceipts,
          queriedRunIds: inputRunIds,
        });
      } else if (hasRows || page.inputReceipts?.length) {
        if (hasRows || view?.request || view?.page.items.length || view?.queuedInputs.length) {
          const pending =
            loadPendingInputRuntime.peek() ??
            (await loadPendingInputRuntime().catch((error: unknown) =>
              ownsResult() ? fail(error) : undefined,
            ));
          if (!pending || !ownsResult() || !settled()) {
            return;
          }
          pending.preparePartialInputs(state, inputs(), page, inputRunIds).apply();
        } else if (view === getChatPendingInputs(state) && !view?.ownOnly) {
          const confirmed = confirmedInputReceipts(page.inputReceipts, inputRunIds);
          if (confirmed?.length) {
            reconcilePendingInputPage(state, undefined, confirmed);
          }
        }
      }
      return onSettled();
    }
  }
  recover({
    response: result,
    inputRunIds,
    inputSnapshot: inputs(),
    turn: timedOutTurn,
    beforeReset,
    beforeCursorRead,
  });
}

export function assessHeldHistory(
  state: ChatState,
  page: ChatHistoryResult,
  runId: string,
  previous: readonly unknown[],
  completedReply: CompletedReply,
) {
  const displayed = completedReply(state.chatMessages, runId);
  if (!displayed) {
    return undefined;
  }
  const decision = historyReplacement(
    state,
    page,
    runId,
    displayed,
    previous.includes(displayed),
    completedReply(page.messages, runId) !== undefined,
  );
  return { runId, displayed, decision, completedReply };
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
  const tail =
    retainsTranscriptIdentity && heldSession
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
    prepareSnapshot(replacement: ReturnType<typeof assessHeldHistory>) {
      const authoritative = tail?.messages ?? visibleMessages;
      const visible =
        beforeReset && heldSession && (res.windowReset || !nextPagination.hasMore)
          ? resetHistoryVisibility(state, beforeReset, res, authoritative)
          : isVisibleChatHistoryMessage;
      if (!replacement) {
        return visible;
      }
      const { runId, displayed, decision, completedReply } = replacement;
      const adoptsFinal =
        !authoritative.includes(displayed) &&
        (decision === "replace" ||
          (decision === "keep" &&
            beforeReset &&
            !nextPagination.hasMore &&
            replacesHeldPrompt(beforeReset, visibleMessages) &&
            completedReply(visibleMessages)));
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
}): string | null {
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
