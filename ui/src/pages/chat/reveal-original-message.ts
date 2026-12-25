import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { takeMessageSearchPassage } from "../../lib/sessions/message-search-passage.ts";
import { scopedAgentIdForSession } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { requestOlderChatHistoryPage } from "./chat-history-request.ts";
import type { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
import { createSidebarFullMessageLoader } from "./chat-pane-sidebar-layout.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { buildMessageItems, persistedMessageEntryId } from "./chat-thread-items.ts";
import { isKeyedAssistantStreamFallbackMessage } from "./chat-thread-run-identity.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";

function selectedSearchKeys(
  items: ReturnType<typeof buildMessageItems>,
  match: URLSearchParams,
): Set<string> {
  const lines = new Set(
    match
      .getAll("line")
      .filter((value) => /^\d+$/u.test(value))
      .map(Number),
  );
  if (!lines.size) {
    return new Set(items.map((item) => item.key));
  }
  const keys = new Set<string>();
  const answerKeys: string[] = [];
  for (const { message, key } of items) {
    const segment = asOptionalRecord(asOptionalRecord(message)?.openclawStreamFallback);
    if (!segment) {
      answerKeys.push(key);
      continue;
    }
    const { startLine, endLine } = segment;
    if (typeof startLine !== "number" || typeof endLine !== "number") {
      continue;
    }
    for (const line of lines) {
      if (startLine <= line && line < endLine) {
        keys.add(key);
        lines.delete(line);
      }
    }
  }
  if (lines.size) {
    for (const key of answerKeys) {
      keys.add(key);
    }
  }
  return keys.size ? keys : new Set(items.map((item) => item.key));
}

export async function revealOriginalMessage(
  pane: ChatPaneReplyNavigation,
  state: ChatPageHost,
  messageId: string,
  route: URL | undefined,
  ownsNavigation: () => boolean,
  loadOlder: () => Promise<boolean>,
) {
  const current = () =>
    ownsNavigation() &&
    (!route ||
      (pane.active &&
        pane.presented &&
        pane.routeMessageId === messageId &&
        window.location.href === route.href));
  const currentPassage = () => {
    if (route && window.location.hash.startsWith("#hit=")) {
      route.hash = window.location.hash;
    }
    return current();
  };
  if (!currentPassage() || (route && route.searchParams.get("message") !== messageId)) {
    return;
  }
  const transcript = route?.searchParams.get("transcript");
  const currentTranscript = !transcript || transcript === state.currentSessionId;
  let waitingForHistoryRetry = false;
  try {
    if (route) {
      const search = getTranscriptState(pane.presentationId).search;
      if (search.snapshot.open) {
        search.close();
      }
    }
    const isOriginal = (message: unknown) => persistedMessageEntryId(message) === messageId;
    let parts = currentTranscript ? state.chatMessages.filter(isOriginal) : undefined;
    while (parts?.length === 0 && state.chatHistoryPagination.hasMore) {
      const loaded = await loadOlder();
      if (!currentPassage()) {
        return;
      }
      if (!loaded && state.chatHistoryPagination.hasMore) {
        if (route && document.visibilityState === "hidden" && !pane.history.olderError) {
          waitingForHistoryRetry = true;
          return;
        }
        waitingForHistoryRetry = Boolean(transcript && pane.history.olderError?.retryMessage);
        if (waitingForHistoryRetry) {
          pane.revealHistoryRetry();
        } else if (route && !state.lastError) {
          state.lastError = t("chat.messages.originalUnavailable");
        }
        return;
      }
      parts = state.chatMessages.filter(isOriginal);
    }
    let openInReview = !parts?.length;
    if (transcript && state.currentSessionId && state.client && state.connected) {
      const ownsConnection = captureChatConnectionOwner(state);
      const agentId = scopedAgentIdForSession(state, state.sessionKey);
      const ownsRead = () =>
        currentPassage() &&
        ownsConnection() &&
        scopedAgentIdForSession(state, state.sessionKey) === agentId;
      const anchor = { messageId, sessionId: transcript };
      if (openInReview) {
        const result = await requestOlderChatHistoryPage(
          state.client,
          state.sessionKey,
          agentId,
          anchor,
          ownsRead,
        ).catch(() => undefined);
        if (!ownsRead()) {
          return;
        }
        if (
          result?.sessionId === transcript &&
          (currentTranscript || result.sessionInfo?.sessionId === state.currentSessionId)
        ) {
          parts = result.messages?.filter(isOriginal);
        }
      }
      const row = parts?.length === 1 ? asOptionalRecord(parts[0]) : undefined;
      const meta = asOptionalRecord(row?.["__openclaw"]);
      if (
        meta?.truncated === true &&
        meta.reason === "display-cap" &&
        !meta.truncatedField &&
        !row?.openclawStreamFallback
      ) {
        const load = createSidebarFullMessageLoader(state, pane.context.gateway);
        const full = await load?.({ ...anchor, sessionKey: state.sessionKey, agentId }).catch(
          () => undefined,
        );
        if (!ownsRead()) {
          return;
        }
        parts = full?.ok && full.message ? [full.message] : [];
        openInReview = true;
      }
    }
    if (!parts?.length) {
      state.lastError = t("chat.messages.originalUnavailable");
      return;
    }
    if (!route) {
      const search = getTranscriptState(pane.presentationId).search;
      if (search.snapshot.open && search.snapshot.query.trim()) {
        search.close();
      }
    }
    const match = route && new URLSearchParams(route.hash.slice(1));
    const items = buildMessageItems(parts);
    const matchedKeys = match?.has("hit")
      ? selectedSearchKeys(items, match)
      : parts.length === 1 && isKeyedAssistantStreamFallbackMessage(parts[0])
        ? new Set(items.map((item) => item.key))
        : undefined;
    if (openInReview) {
      const content = items
        .filter((item) => !matchedKeys || matchedKeys.has(item.key))
        .map(({ message }) => prepareChatMessageRender(message).displayMarkdown)
        .join("\n\n");
      if (content.trim()) {
        const query = route && takeMessageSearchPassage(route.href);
        let passage = query ? compileTranscriptSearch(query).highlightMatcher : undefined;
        const expiry = passage
          ? window.setTimeout(() => {
              passage = undefined;
            }, 30_000)
          : undefined;
        const slot = state.handleOpenSidebar({
          kind: "markdown",
          content,
          takeSearchPassage: passage
            ? () => {
                window.clearTimeout(expiry);
                const matcher = passage;
                passage = undefined;
                return matcher;
              }
            : undefined,
        });
        if (slot) {
          pane.onSidebarPanelOpened(slot);
        }
      } else {
        state.lastError = t("chat.messages.originalUnavailable");
      }
      return;
    }
    const firstKey = matchedKeys?.values().next().value;
    pane.revealedMessage =
      matchedKeys && state.currentSessionId
        ? { sessionId: state.currentSessionId, keys: matchedKeys }
        : undefined;
    await pane.awaitDomCommit();
    if (!current()) {
      if (route && currentPassage()) {
        return pane.openReplyMessage(messageId, route);
      }
      return;
    }
    const query = route && takeMessageSearchPassage(route.href);
    const passage = query ? compileTranscriptSearch(query).highlightMatcher : undefined;
    const targetKey = firstKey ?? (passage ? items[0]?.key : undefined);
    if (
      !pane.transcript.revealMessage(
        targetKey ? { messageKey: targetKey, matchedKeys, passage } : messageId,
      )
    ) {
      state.lastError = t("chat.messages.originalUnavailable");
    }
  } finally {
    if (route && !waitingForHistoryRetry && current()) {
      route.searchParams.delete("message");
      route.searchParams.delete("transcript");
      if (route.hash.startsWith("#hit=")) {
        route.hash = "";
      }
      pane.context.replace(pane.routeFace ?? "chat", route);
    }
  }
}
