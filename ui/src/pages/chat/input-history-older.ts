import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import { CHAT_MESSAGE_MAX_CHARS } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerChatRecallEnglish } from "../../i18n/locales/en-chat-recall.ts";
import { nativeHistoryMessageSourceIdentity } from "../../lib/chat/history-message-identity.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { resolveGatewayReadRetryDelayMs } from "../../lib/gateway-availability.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { oldestNativeHistoryMessage } from "./chat-history-pagination.ts";
import {
  requestOlderChatHistoryPage,
  chatHistoryBoundarySelector,
  chatHistoryOlderSelector,
} from "./chat-history-request.ts";
import { formatChatHistoryLoadError } from "./chat-history-retry.ts";
import { resolveChatHistoryPagination } from "./chat-history-snapshot.ts";
import { requiresChatHistoryReload } from "./chat-older-history-reload.ts";
import { createSidebarFullMessageLoader } from "./chat-pane-sidebar-layout.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { RecallPage } from "./input-history-request.ts";
import {
  CHAT_INPUT_HISTORY_LIMIT,
  userInput,
  recallPrefixEnd,
  selectChatInput,
  inputIdentity,
  type ChatInputRecall,
} from "./input-history.ts";

registerChatRecallEnglish();

type Selector = RecallPage["selector"];
const settledPages = new WeakMap<
  NonNullable<RecallPage["client"]>,
  WeakMap<ChatInputRecall["items"], { scope: string; next: Selector }>
>();

function resumePaging(state: ChatPageHost, round: ChatInputRecall, page: RecallPage) {
  const client = page.client;
  const sessionId = state.currentSessionId?.trim();
  if (!client || !sessionId) {
    return (next: Selector) => {
      page.selector = next;
    };
  }
  let pages = settledPages.get(client);
  if (!pages) {
    pages = new WeakMap();
    settledPages.set(client, pages);
  }
  const edge = chatHistoryOlderSelector(state);
  const scope = JSON.stringify([
    sessionId,
    resolveChatAgentId(state),
    state.connectionEpoch,
    client.recoveryScope,
    edge,
  ]);
  const saved = pages.get(round.items);
  if (saved) {
    const next = saved.next;
    if (
      saved.scope === scope &&
      (!next ||
        "cursor" in next ||
        next.messageId === chatHistoryBoundarySelector(state)?.messageId)
    ) {
      page.selector = next;
    } else {
      pages.delete(round.items);
      page.selector = edge;
    }
  }
  return (next: Selector) => {
    page.selector = next;
    pages.set(round.items, { scope, next });
  };
}

function appendOlderInputs(
  items: ChatInputRecall["items"],
  messages: unknown[],
  end = messages.length,
) {
  if (end <= 0) {
    return;
  }
  const known = new Set(items.map(inputIdentity));
  let complete = items.filter((item) => typeof item === "string").length;
  for (let i = end - 1; i >= 0 && complete < CHAT_INPUT_HISTORY_LIMIT; i--) {
    const text = userInput(asOptionalRecord(messages[i]));
    if (text && !known.has(inputIdentity(text))) {
      known.add(inputIdentity(text));
      items.push(text);
      if (typeof text === "string") {
        complete++;
      }
    }
  }
}

async function loadFullInput(
  state: ChatPageHost,
  gateway: ApplicationGateway,
  messageId: string | null,
) {
  if (messageId) {
    try {
      const result = await createSidebarFullMessageLoader(
        state,
        gateway,
      )?.({
        sessionKey: state.sessionKey,
        agentId: resolveChatAgentId(state),
        sessionId: state.currentSessionId ?? undefined,
        messageId,
        maxChars: CHAT_MESSAGE_MAX_CHARS,
      });
      const message = asOptionalRecord(result?.message);
      if (
        result?.ok &&
        message?.role === "user" &&
        asOptionalRecord(message["__openclaw"])?.truncated !== true
      ) {
        return extractText(message)?.replace(/\r\n?/g, "\n") ?? null;
      }
    } catch {
      // An unavailable full prompt must never replace the draft with its excerpt.
    }
  }
  return null;
}

export async function readInput(
  state: ChatPageHost,
  gateway: ApplicationGateway,
  round: ChatInputRecall,
  startIndex: number,
  page: RecallPage,
  signal: AbortSignal,
  current: () => boolean,
  errorState: (message?: string) => void,
): Promise<boolean> {
  const { items } = round;
  const select = (index: number, text: string) => {
    errorState();
    return selectChatInput(state, round, index, text);
  };
  let index = startIndex;
  let paged = index >= items.length;
  const accepts = () => current() && (!paged || page.isCurrent(true));
  let advance: ReturnType<typeof resumePaging> | undefined;
  let fullReads = 0,
    pageReads = 0;
  while (accepts()) {
    const item = items[index];
    if (typeof item === "string") {
      return select(index, item);
    }
    if (item) {
      if (!state.connected) {
        index++;
        continue;
      }
      if (fullReads++ >= CHAT_INPUT_HISTORY_LIMIT) {
        return false;
      }
      let full = await loadFullInput(state, gateway, item.messageId);
      if (full === null && item.messageId && accepts()) {
        await sleepWithAbort(resolveGatewayReadRetryDelayMs(null), signal);
        if (!accepts() || !state.connected) {
          return false;
        }
        full = await loadFullInput(state, gateway, item.messageId);
      }
      if (!accepts()) {
        return false;
      }
      if (full === null) {
        items.splice(index, 1);
        return false;
      }
      const duplicate = items.indexOf(full);
      if (duplicate >= 0) {
        // Keep the first occurrence in traversal order, not the first ID resolved.
        items.splice(duplicate < index ? index : duplicate, 1);
        if (duplicate < index) {
          continue;
        }
      }
      return select(index, full);
    }
    paged = true;
    if (!accepts()) {
      return false;
    }
    advance ??= resumePaging(state, round, page);
    const messages = state.chatMessages;
    if (round.firstMessage !== messages[0]) {
      const end = recallPrefixEnd(state, round);
      if (end > 0) {
        appendOlderInputs(items, messages, end);
        round.firstMessage = messages[0];
      }
      if (index < items.length) {
        continue;
      }
    }
    const requested = page.selector;
    if (!requested || !page.client || pageReads++ >= 3) {
      return false;
    }
    const boundary =
      "messageId" in requested
        ? nativeHistoryMessageSourceIdentity(oldestNativeHistoryMessage(state.chatMessages))
        : undefined;
    try {
      const result = await requestOlderChatHistoryPage(
        page.client,
        page.sessionKey,
        page.agentId,
        requested,
        accepts,
        signal,
      );
      if (!accepts()) {
        return false;
      }
      const next = resolveChatHistoryPagination(result);
      if (
        requiresChatHistoryReload(result, state.currentSessionId?.trim() ?? "", boundary) ||
        (next.hasMore &&
          (!next.olderCursor || ("cursor" in requested && requested.cursor === next.olderCursor)))
      ) {
        advance("cursor" in requested ? chatHistoryBoundarySelector(state) : null);
        errorState(
          page.selector ? t("chat.composer.recallRetry") : t("chat.composer.recallExhausted"),
        );
        return false;
      }
      advance(next.hasMore && next.olderCursor ? { cursor: next.olderCursor } : null);
      if ("cursor" in requested) {
        appendOlderInputs(items, result.messages ?? []);
      }
    } catch (error) {
      if (accepts()) {
        errorState(formatChatHistoryLoadError(error));
      }
      return false;
    }
  }
  return false;
}
