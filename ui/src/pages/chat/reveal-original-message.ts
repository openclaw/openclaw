import { t } from "../../i18n/index.ts";
import type { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { persistedMessageEntryId } from "./chat-thread-items.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";

/** Load the original on a reader action rather than at chat startup. */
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
  if (!current() || (route && route.searchParams.get("message") !== messageId)) {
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
    while (!state.chatMessages.some((m) => persistedMessageEntryId(m) === messageId)) {
      if (!state.chatHistoryPagination.hasMore) {
        state.lastError = t("chat.messages.originalUnavailable");
        return;
      }
      const loaded = await loadOlder();
      if (!current()) {
        return;
      }
      if (!loaded) {
        if ((route || !state.chatHistoryPagination.hasMore) && !state.lastError) {
          state.lastError = t("chat.messages.originalUnavailable");
        }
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
    pane.revealedCommentary =
      state.currentSessionId && state.settings.chatPersistCommentary === false
        ? { sessionId: state.currentSessionId, messageId }
        : undefined;
    await pane.awaitDomCommit();
    if (current() && !pane.transcript.revealMessage(messageId)) {
      state.lastError = t("chat.messages.originalUnavailable");
    }
  } finally {
    if (route && current()) {
      route.searchParams.delete("message");
      route.searchParams.delete("transcript");
      pane.context.replace("chat", route);
    }
  }
}
