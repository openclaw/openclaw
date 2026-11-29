import { t } from "../../i18n/index.ts";
import {
  SESSION_MESSAGE_PARAM,
  SESSION_TRANSCRIPT_PARAM,
} from "../../lib/sessions/route-navigation.ts";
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
  if (!current() || (route && route.searchParams.get(SESSION_MESSAGE_PARAM) !== messageId)) {
    return;
  }
  try {
    if (route) {
      const search = getTranscriptState(pane.presentationId).search;
      if (search.snapshot.open) {
        search.close();
      }
      const transcript = route.searchParams.get(SESSION_TRANSCRIPT_PARAM);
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
    await pane.awaitDomCommit();
    if (current()) {
      pane.transcript.revealMessage(messageId);
    }
  } finally {
    if (route && current()) {
      route.searchParams.delete(SESSION_MESSAGE_PARAM);
      route.searchParams.delete(SESSION_TRANSCRIPT_PARAM);
      pane.context.replace("chat", route);
    }
  }
}
