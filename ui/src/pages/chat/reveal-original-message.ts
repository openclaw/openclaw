import { t } from "../../i18n/index.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { foldSearchText } from "../../lib/text-match.ts";
import type { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { buildMessageItems, persistedMessageEntryId } from "./chat-thread-items.ts";
import { isKeyedAssistantStreamFallbackMessage } from "./chat-thread-run-identity.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";

// The search index names an entry. Its commentary and answer can be separate bubbles.
function selectSearchPart(messages: unknown[], query: string) {
  const parts = buildMessageItems(messages);
  const words = (value: string) => foldSearchText(value).match(/[\p{L}\p{N}\p{Co}]+/gu) ?? [];
  const terms = words(query);
  return terms.length
    ? parts.find(({ message }) => {
        const source = words(extractTextCached(message) ?? "");
        return terms.every((term, index) =>
          source.some(
            (word) =>
              word === term ||
              (index === terms.length - 1 && word.startsWith(term)) ||
              (/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}]/u.test(
                term,
              ) &&
                word.includes(term)),
          ),
        );
      })
    : undefined;
}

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
    const readParts = () =>
      state.chatMessages.filter((m) => persistedMessageEntryId(m) === messageId);
    let parts = readParts();
    while (!parts.length) {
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
      parts = readParts();
    }
    if (!route) {
      // Files can select a loaded message that the transcript filter has removed from its row index.
      const search = getTranscriptState(pane.presentationId).search;
      if (search.snapshot.open && search.snapshot.query.trim()) {
        search.close();
      }
    }
    const query = route && new URLSearchParams(route.hash.slice(1)).get("match");
    let selectedKey: string | undefined;
    if (parts.length === 1 && isKeyedAssistantStreamFallbackMessage(parts[0])) {
      selectedKey = buildMessageItems(parts)[0]?.key;
    } else if (query && parts.length > 1) {
      selectedKey = selectSearchPart(parts, query)?.key;
    }
    if (query && parts.length > 1 && !selectedKey) {
      state.lastError = t("chat.messages.originalUnavailable");
      return;
    }
    pane.revealedMessage =
      selectedKey && state.currentSessionId
        ? { sessionId: state.currentSessionId, key: selectedKey }
        : undefined;
    await pane.awaitDomCommit();
    if (
      current() &&
      !pane.transcript.revealMessage(selectedKey ? { messageKey: selectedKey } : messageId)
    ) {
      state.lastError = t("chat.messages.originalUnavailable");
    }
  } finally {
    if (route && current()) {
      route.searchParams.delete("message");
      route.searchParams.delete("transcript");
      if (route.hash.startsWith("#match=")) {
        route.hash = "";
      }
      pane.context.replace("chat", route);
    }
  }
}
