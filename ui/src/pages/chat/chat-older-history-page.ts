import {
  readSessionMessageIdentity,
  reduceSessionProjection,
} from "@openclaw/gateway-client/browser";
import { prependUniqueNativeMessages } from "../../lib/chat/history-message-identity.ts";
import { yieldAfterLayout } from "../../lib/layout-frame.ts";
import {
  type AutomationProjection,
  hasAutomationActivity,
  loadAutomationProjection,
} from "./chat-automation-projection-loader.ts";
import { CHAT_HISTORY_OLDER_PAGE_LIMIT } from "./chat-history-request.ts";
import {
  commitCurrentChatHistorySnapshot,
  reopenChatHistoryBoundary,
  resolveChatHistoryPagination,
  type ChatHistoryResult,
} from "./chat-history-snapshot.ts";
import { requiresChatHistoryReload, reloadChatHistoryWindow } from "./chat-history.ts";
import { projectChatReasoning } from "./chat-reasoning.ts";
import { isHandoffBoundaryItem } from "./chat-sessions-yield.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjectionMessages,
  retireChatSubmissionDisplay,
} from "./history-merge.ts";
import { scheduleChatScroll } from "./scroll.ts";
import { yieldChatTask } from "./yield-chat-task.ts";

export async function applyOlderHistoryPage({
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
  const projector =
    readerIntent && messages.some(hasAutomationActivity)
      ? await loadAutomationProjection()
      : undefined;
  if (!isCurrent()) {
    return undefined;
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
  const grew = state.chatMessages.length > previousCount;
  state.chatHistoryPagination = nextPagination;
  commitCurrentChatHistorySnapshot(state);
  scheduleChatScroll(state, false);
  return {
    prepended: grew || nextPagination.hasMore,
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
  const projector = messages.some(hasAutomationActivity)
    ? await loadAutomationProjection()
    : undefined;
  return isCurrent() ? hasVisibleOlderHistoryPage(state, paneId, messages, projector) : undefined;
}
