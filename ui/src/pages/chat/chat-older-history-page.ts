import {
  readSessionMessageIdentity,
  reduceSessionProjection,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../../../src/shared/transcript-only-openclaw-assistant.js";
import { t } from "../../i18n/index.ts";
import {
  nativeHistoryMessageSourceIdentity,
  oldestNativeHistoryMessage,
  prependUniqueNativeMessages,
} from "../../lib/chat/history-message-identity.ts";
import { yieldAfterLayout } from "../../lib/layout-frame.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import {
  type AutomationProjection,
  hasAutomationActivity,
  loadAutomationProjection,
} from "./chat-automation-projection-loader.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type { ChatHistoryPagination } from "./chat-history-pagination.ts";
import {
  CHAT_HISTORY_OLDER_PAGE_LIMIT,
  captureOlderHistoryWindow,
  loadOlderChatHistoryPage,
  readOlderHistoryWindow,
  type OlderHistoryPage,
} from "./chat-history-request.ts";
import {
  commitCurrentChatHistorySnapshot,
  resolveChatHistoryPagination,
  type ChatHistoryResult,
} from "./chat-history-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { requiresChatHistoryReload } from "./chat-older-history-reload.ts";
import { projectChatReasoning } from "./chat-reasoning.ts";
import { isHandoffBoundaryItem } from "./chat-sessions-yield.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjectionMessages,
  retireChatSubmissionDisplay,
} from "./history-merge.ts";
import { scheduleChatScroll } from "./scroll.ts";
import { cacheChatSessionSnapshot, readChatSessionSnapshot } from "./session-message-cache.ts";
import {
  prunePersistedAssistantStreamSegments,
  reconcileNativeToolPreambles,
} from "./stream-segment-pruning.ts";
import { loadNoticeContent } from "./system-notice-kinds.ts";
import { yieldChatTask } from "./yield-chat-task.ts";

function prepareOlderHistory(messages: unknown[]) {
  const automation = messages.some(hasAutomationActivity) ? loadAutomationProjection() : undefined;
  if (
    !loadNoticeContent.peek() &&
    messages.some((message) => {
      const row = asOptionalRecord(message);
      return (
        row?.role === "custom" ||
        row?.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER ||
        asOptionalRecord(row?.provenance)?.kind === "internal_system"
      );
    })
  ) {
    return Promise.all([automation, loadNoticeContent.preload()]).then(([projector]) => projector);
  }
  return automation;
}

export type StagedOlderHistory = {
  controller: AbortController;
  page: OlderHistoryPage | null;
  load: Promise<void> | null;
};

function stageNextOlderPage(state: ChatPageHost, staged: StagedOlderHistory) {
  const pagination = state.chatHistoryPagination;
  if (staged.page || staged.load || !pagination.hasMore || !pagination.olderCursor) {
    return;
  }
  const cursor = pagination.olderCursor;
  staged.load = (async () => {
    try {
      const page = await loadOlderChatHistoryPage(state, { cursor }, staged.controller.signal);
      if (page && !staged.controller.signal.aborted) {
        staged.page = page;
      }
    } catch {
    } finally {
      staged.load = null;
    }
  })();
}

export async function prependNativeHistoryPage({
  state,
  paneId,
  staged,
  first,
  signal,
  compactFill,
  readerIntent,
  isCurrent,
  interrupted,
  clearStaged,
}: {
  state: ChatPageHost;
  paneId: string;
  staged: StagedOlderHistory;
  first: OlderHistoryPage | null | undefined;
  signal: AbortSignal;
  compactFill: boolean;
  readerIntent: boolean;
  isCurrent: () => boolean;
  interrupted: () => void;
  clearStaged: () => void;
}) {
  if (staged.load && !staged.page) {
    await staged.load;
    if (!isCurrent() || signal.aborted) {
      return undefined;
    }
  }
  const stagedPage = staged.page;
  staged.page = null;
  const pagination = state.chatHistoryPagination;
  const window = captureOlderHistoryWindow(state);
  const { selector } = window;
  if (!pagination.hasMore || !selector) {
    return undefined;
  }
  const expectedSessionId = state.currentSessionId?.trim() ?? "";
  const boundary =
    "messageId" in selector
      ? nativeHistoryMessageSourceIdentity(oldestNativeHistoryMessage(state.chatMessages))
      : undefined;
  const page =
    first !== null
      ? first
      : stagedPage?.isCurrent()
        ? stagedPage
        : await readOlderHistoryWindow(window, signal, compactFill);
  if (!isCurrent() || signal.aborted) {
    return undefined;
  }
  if (!page) {
    interrupted();
    return undefined;
  }
  const pageIsCurrent = () => isCurrent() && page.isCurrent();
  if (!pageIsCurrent()) {
    return undefined;
  }
  const applied = await applyOlderHistoryPage({
    state,
    paneId,
    result: page.result,
    expectedSessionId,
    boundary,
    requestedCursor: pagination.olderCursor,
    totalMessages: pagination.totalMessages,
    readerIntent,
    isCurrent: pageIsCurrent,
    clearStaged,
  });
  if (!applied || !isCurrent()) {
    return undefined;
  }
  if (applied.stage && !staged.controller.signal.aborted) {
    stageNextOlderPage(state, staged);
  }
  return applied;
}

async function applyOlderHistoryPage({
  state,
  paneId,
  result,
  expectedSessionId,
  boundary,
  requestedCursor,
  totalMessages,
  readerIntent,
  isCurrent,
  clearStaged,
}: {
  state: ChatPageHost;
  paneId: string;
  result: ChatHistoryResult;
  expectedSessionId: string;
  boundary?: string | null;
  requestedCursor?: string | null;
  totalMessages?: number;
  readerIntent: boolean;
  isCurrent: () => boolean;
  clearStaged: () => void;
}) {
  if (requiresChatHistoryReload(result, expectedSessionId, boundary)) {
    clearStaged();
    await reloadChatHistoryWindow(state);
    return { prepended: true, visible: true };
  }
  const nextPagination = resolveChatHistoryPagination(result, totalMessages);
  if (boundary) {
    reopenChatHistoryBoundary(state, boundary, nextPagination);
    return { prepended: true, visible: !nextPagination.hasMore };
  }
  if (nextPagination.hasMore && nextPagination.olderCursor === requestedCursor) {
    throw new Error("History returned the same older boundary. Reload the session to retry.");
  }
  const messages = Array.isArray(result.messages) ? result.messages : [];
  const preparation = readerIntent && prepareOlderHistory(messages);
  const projector = preparation ? await preparation : undefined;
  if (!isCurrent()) {
    return undefined;
  }
  const latestTotal = state.chatHistoryPagination.totalMessages;
  if (
    latestTotal !== undefined &&
    nextPagination.totalMessages !== undefined &&
    latestTotal > nextPagination.totalMessages
  ) {
    if (nextPagination.hasMore && nextPagination.nextOffset !== undefined) {
      nextPagination.nextOffset += latestTotal - nextPagination.totalMessages;
    }
    nextPagination.totalMessages = latestTotal;
  }
  const projection = getChatSessionProjection(state);
  const pendingRunIds = projection.entries.flatMap((entry) =>
    entry.pending && entry.identity?.role === "user" && entry.pendingRunId
      ? [entry.pendingRunId]
      : [],
  );
  if (pendingRunIds.length) {
    const canonicalUsers = messages.filter((message) => {
      const identity = readSessionMessageIdentity(message);
      return (
        identity?.role === "user" &&
        !identity.isImported &&
        (identity.id !== null || identity.sequence !== null)
      );
    });
    const adopted = reduceSessionProjection(projection, {
      type: "snapshotLoaded",
      messages: canonicalUsers,
      scope: projection.scope,
    });
    const remaining = new Set(
      adopted.entries
        .filter((entry) => entry.pending && entry.identity?.role === "user")
        .map((entry) => entry.pendingRunId),
    );
    retireChatSubmissionDisplay(
      state,
      new Set(pendingRunIds.filter((runId) => !remaining.has(runId))),
    );
  }
  const prepare = () => {
    const current = state.chatMessages;
    const next = prependUniqueNativeMessages(messages, current);
    const visible =
      !readerIntent ||
      hasVisibleOlderHistoryPage(
        state,
        paneId,
        next.slice(0, next.length - current.length),
        projector,
      );
    return { current, next, visible };
  };
  let page = prepare();
  if (readerIntent && !pendingRunIds.length && messages.length >= CHAT_HISTORY_OLDER_PAGE_LIMIT) {
    const display = () => [
      state.chatRunId,
      state.chatReasoning,
      state.settings.chatShowThinking,
      state.settings.chatShowToolCalls,
      state.settings.chatPersistCommentary,
      selectedChatSessionRow(state),
    ];
    const previous = display();
    const cursor = () =>
      state.chatHistoryPagination?.hasMore ? state.chatHistoryPagination.olderCursor : undefined;
    const before = cursor();
    const paint = yieldAfterLayout();
    if (paint) {
      await Promise.race([
        paint,
        new Promise<void>((resolve) => {
          setTimeout(resolve, 80);
        }),
      ]);
    } else {
      await yieldChatTask();
    }
    if (!isCurrent() || cursor() !== before) {
      return undefined;
    }
    if (
      page.current !== state.chatMessages ||
      display().some((value, i) => value !== previous[i])
    ) {
      page = prepare();
    }
  }
  const { next, visible } = page;
  const previousCount = state.chatMessages.length;
  publishChatSessionProjectionMessages(state, next);
  const added = state.chatMessages.length - previousCount;
  for (let i = 0; i < added && state.chatStreamSegments.length; i++) {
    prunePersistedAssistantStreamSegments(state, state.chatMessages[i]);
  }
  if (added > 0 && state.chatRunId) {
    reconcileNativeToolPreambles(state, state.chatRunId);
  }
  state.chatHistoryPagination = nextPagination;
  commitCurrentChatHistorySnapshot(state);
  scheduleChatScroll(state, false);
  return {
    prepended: added > 0 || nextPagination.hasMore,
    visible,
    stage: nextPagination.hasMore && readerIntent,
  };
}

function hasVisibleOlderHistoryPage(
  state: ChatPageHost,
  paneId: string,
  messages: unknown[],
  projectAutomations?: AutomationProjection,
): boolean {
  if (messages.length === 0) {
    return false;
  }
  const { showReasoning, reasoning } = projectChatReasoning({
    showThinking: state.settings.chatShowThinking,
    selectedSession: selectedChatSessionRow(state),
    reasoning: state.chatReasoning,
    runId: state.chatRunId,
  });
  return buildChatItems(
    {
      paneId,
      sessionKey: state.sessionKey,
      messages,
      projectAutomations,
      toolMessages: [],
      streamSegments: [],
      stream: null,
      streamStartedAt: null,
      showToolCalls: state.settings.chatShowToolCalls,
      persistCommentary: state.settings.chatPersistCommentary !== false,
      showReasoning,
      reasoning,
    },
    undefined,
    "history",
  ).some((item) => !isHandoffBoundaryItem(item));
}

export async function catalogPageVisibility(
  state: ChatPageHost,
  paneId: string,
  messages: unknown[],
  isCurrent: () => boolean,
): Promise<boolean | undefined> {
  const projector = await prepareOlderHistory(messages);
  return isCurrent() ? hasVisibleOlderHistoryPage(state, paneId, messages, projector) : undefined;
}

function clearHistoryCursor(state: ChatState, sessionKey: string, agentId?: string): void {
  delete state.chatHistoryCursor;
  if (!state.chatMessagesBySession) {
    return;
  }
  const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, {
    sessionKey,
    agentId,
  });
  if (snapshot?.deltaCursor === undefined && snapshot?.historyState === undefined) {
    return;
  }
  const { deltaCursor: _deltaCursor, historyState: _historyState, ...withoutCursor } = snapshot;
  cacheChatSessionSnapshot(
    state.chatMessagesBySession,
    state,
    { sessionKey, agentId },
    withoutCursor,
  );
}

async function reloadChatHistoryWindow(state: ChatHistoryHost): Promise<void> {
  const ownsConnection = captureChatConnectionOwner(state);
  const sessionKey = state.sessionKey;
  const agentId = resolveChatAgentId(state);
  chatHistoryRequests(state).windowReset = {
    isCurrent: () =>
      ownsConnection() && state.sessionKey === sessionKey && resolveChatAgentId(state) === agentId,
  };
  clearHistoryCursor(state, sessionKey, agentId);
  if (!(await loadChatHistory(state, { supersedeInFlight: true }))) {
    throw new Error(state.chatError ?? t("chat.thread.earlierInterrupted"));
  }
}

function reopenChatHistoryBoundary(
  state: ChatState,
  boundary: string,
  pagination: ChatHistoryPagination,
): void {
  if (
    nativeHistoryMessageSourceIdentity(oldestNativeHistoryMessage(state.chatMessages)) !== boundary
  ) {
    throw new Error(t("chat.thread.earlierInterrupted"));
  }
  state.chatHistoryPagination = pagination;
  commitCurrentChatHistorySnapshot(state);
}
