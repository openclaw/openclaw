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
import { reconcileNativeToolPreambles } from "./chat-history-tool-reconciliation.ts";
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
import { prunePersistedAssistantStreamSegments } from "./stream-segment-pruning.ts";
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

export async function prependNativeHistoryPage(
  pane: {
    paneId: string;
    history: {
      loadingOlder: boolean;
      olderError: { message: string; retryMessage?: boolean } | null;
    };
  },
  state: ChatPageHost,
  staged: StagedOlderHistory,
  read: { controller: AbortController; released: boolean },
  admitted: ReturnType<typeof captureOlderHistoryWindow>,
  first: OlderHistoryPage | undefined,
  {
    readerIntent,
    compactFill,
    isCurrent,
    clearStaged,
  }: {
    readerIntent: boolean;
    compactFill: boolean;
    isCurrent: () => boolean;
    clearStaged: () => void;
  },
) {
  const { paneId, history } = pane;
  const { signal } = read.controller;
  const initial = state.chatHistoryPagination;
  const limit = readerIntent ? 3 : initial.hasMore && initial.needsBoundary ? 2 : 1;
  for (let index = 0; index < limit; index++) {
    const window = index === 0 ? admitted : captureOlderHistoryWindow(state);
    if (!window.selector) {
      return index > 0;
    }
    if (!isCurrent() || !window.isCurrent()) {
      return false;
    }
    if (staged.load || (!staged.page?.isCurrent() && !(index === 0 && first))) {
      history.loadingOlder = !read.released;
    }
    if (staged.load) {
      await staged.load;
      if (!isCurrent() || !window.isCurrent()) {
        return false;
      }
    }
    const { selector } = window;
    const pagination = state.chatHistoryPagination;
    if (!pagination.hasMore) {
      return false;
    }
    const expectedSessionId = state.currentSessionId?.trim() ?? "";
    const boundary =
      "messageId" in selector
        ? nativeHistoryMessageSourceIdentity(oldestNativeHistoryMessage(state.chatMessages))
        : undefined;
    const ready = staged.page;
    staged.page = null;
    const page =
      (index === 0 ? first : undefined) ??
      (ready?.isCurrent()
        ? ready
        : await readOlderHistoryWindow(window, signal, compactFill ? "compact" : "bulk"));
    if (!isCurrent()) {
      return false;
    }
    if (!page) {
      history.olderError = { message: t("chat.thread.earlierInterrupted"), retryMessage: true };
      return false;
    }
    const pageIsCurrent = () => isCurrent() && page.isCurrent();
    if (!pageIsCurrent()) {
      return false;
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
      return false;
    }
    if (applied.stage && !staged.controller.signal.aborted) {
      stageNextOlderPage(state, staged);
    }
    if (!applied.prepended || applied.visible || index + 1 === limit) {
      return applied.prepended;
    }
  }
  return true;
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
    delete chatHistoryRequests(state).retireOlderPages;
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

export async function revealCatalogPage(
  state: ChatPageHost,
  paneId: string,
  history: { catalogMessages: unknown[]; catalogCursor?: string; catalogLoading: boolean },
  initialCount: number,
  isCurrent: () => boolean,
  load: () => Promise<boolean>,
): Promise<boolean> {
  let count = initialCount;
  for (let page = 1; page <= 3; page++) {
    const messages = history.catalogMessages.slice(0, history.catalogMessages.length - count);
    const projector = await prepareOlderHistory(messages);
    if (!isCurrent()) {
      return false;
    }
    if (
      !history.catalogCursor ||
      history.catalogLoading ||
      page === 3 ||
      hasVisibleOlderHistoryPage(state, paneId, messages, projector)
    ) {
      return true;
    }
    count = history.catalogMessages.length;
    if (!(await load())) {
      return false;
    }
  }
  return true;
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
