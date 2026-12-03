import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { loadOlderChatHistoryPage, readChatHistoryPageRuntime } from "./chat-history-request.ts";
import { formatChatHistoryLoadError } from "./chat-history-retry.ts";
import { reloadChatHistoryWindow } from "./chat-history.ts";
import type { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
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
  signal: AbortSignal,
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
  try {
    if (route) {
      const search = getTranscriptState(pane.presentationId).search;
      if (search.snapshot.open) {
        search.close();
      }
      const transcript = route.searchParams.get("transcript");
      if (transcript && transcript !== state.currentSessionId) {
        state.lastError = t("chat.messages.originalUnavailable");
        return;
      }
    }
    const isOriginal = (message: unknown) => persistedMessageEntryId(message) === messageId;
    const readParts = () => state.chatMessages.filter(isOriginal);
    let parts = readParts();
    let outsideWindow = false;
    if (!parts.length) {
      // A reply or search hit can be beyond either resident edge. Reopen its
      // producer-owned group directly instead of scanning every older page.
      if (!state.currentSessionId) {
        await reloadChatHistoryWindow(state);
      }
      if (!currentPassage() || !state.currentSessionId) {
        return;
      }
      const requestedSessionId = state.currentSessionId;
      const result = await loadOlderChatHistoryPage(
        state,
        { messageId, sessionId: requestedSessionId, limit: 1 },
        signal,
        currentPassage,
      );
      if (!currentPassage()) {
        return;
      }
      if (!result) {
        state.lastError = t("chat.thread.earlierInterrupted");
        return;
      }
      if (result.historyOrigin === "current") {
        // Only the source owner can certify membership in the live transcript.
        const runtime = readChatHistoryPageRuntime()!;
        if (runtime.requiresChatHistoryReload(result, state.currentSessionId)) {
          await reloadChatHistoryWindow(state);
        } else {
          runtime.admitChatHistoryPages(state, [result], "around");
        }
        if (!currentPassage()) {
          return;
        }
        parts = readParts();
      } else {
        // Historical and unclassified reads remain detached from resident state.
        if (
          result.sessionId !== requestedSessionId ||
          state.currentSessionId !== requestedSessionId
        ) {
          state.lastError = t("chat.messages.originalUnavailable");
          return;
        }
        parts = result.messages?.filter(isOriginal) ?? [];
        outsideWindow = true;
      }
      if (!parts.length) {
        state.lastError = t("chat.messages.originalUnavailable");
        return;
      }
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
    if (outsideWindow) {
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
    if (
      !pane.transcript.revealMessage(firstKey ? { messageKey: firstKey, matchedKeys } : messageId)
    ) {
      state.lastError = t("chat.messages.originalUnavailable");
    }
  } catch (error) {
    if (currentPassage()) {
      state.lastError = route
        ? t("chat.messages.originalUnavailable")
        : formatChatHistoryLoadError(error);
    }
  } finally {
    if (route && current()) {
      route.searchParams.delete("message");
      route.searchParams.delete("transcript");
      if (route.hash.startsWith("#hit=")) {
        route.hash = "";
      }
      pane.context.replace("chat", route);
    }
  }
}
