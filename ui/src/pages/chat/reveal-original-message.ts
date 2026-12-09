import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { scopedAgentIdForSession } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { requestOlderChatHistoryPage } from "./chat-history-request.ts";
import type { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
import { createSidebarFullMessageLoader } from "./chat-pane-sidebar-layout.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { buildMessageItems, persistedMessageEntryId } from "./chat-thread-items.ts";
import { isKeyedAssistantStreamFallbackMessage } from "./chat-thread-run-identity.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";

// Search identifies lines in the saved entry, not words to search for again. A line
// outside the projected commentary belongs to the remaining answer.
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
  // Some stores can locate the entry but not a narrower passage. Don't invent one.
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

/** Load the original on a reader action rather than at chat startup. */
export async function revealOriginalMessage(
  pane: ChatPaneReplyNavigation,
  state: ChatPageHost,
  messageId: string,
  route: URL | undefined,
  ownsNavigation: () => boolean,
  ownsPosition: () => boolean,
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
    // An in-flight page belongs to the entry, not to a particular passage in it.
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
    // Only search or page the live thread for a message from its own transcript.
    let parts = currentTranscript ? state.chatMessages.filter(isOriginal) : undefined;
    while (parts?.length === 0 && state.chatHistoryPagination.hasMore) {
      const loaded = await loadOlder();
      if (!currentPassage()) {
        return;
      }
      if (!loaded && state.chatHistoryPagination.hasMore) {
        if (route && document.visibilityState === "hidden" && !pane.history.olderError) {
          // The history owner resumes this route when the document returns.
          waitingForHistoryRetry = true;
          return;
        }
        waitingForHistoryRetry = Boolean(transcript && pane.history.olderError?.retryMessage);
        if (waitingForHistoryRetry) {
          // The inline retry lives at the start of the retained history, not at the tail.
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
        // An explicit anchor can read across a reset without changing the live window or its cache.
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
      // A source read folds display siblings together. Only replace a single capped original,
      // never a selected commentary segment or an oversized reference to a whole group.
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
      // Files can select a loaded message that the transcript filter has removed from its row index.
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
        const slot = state.handleOpenSidebar({ kind: "markdown", content });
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
    // If selection changed while rendering, project the new passage from the loaded entry.
    if (!current()) {
      if (route && currentPassage()) {
        return pane.openReplyMessage(messageId, route);
      }
      return;
    }
    if (!ownsPosition()) {
      return;
    }
    if (
      !pane.transcript.revealMessage(firstKey ? { messageKey: firstKey, matchedKeys } : messageId)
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
