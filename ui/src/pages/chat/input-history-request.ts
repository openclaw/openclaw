import { lazyModule } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import {
  captureOlderHistoryClaim,
  chatHistoryBoundarySelector,
  chatHistoryOlderSelector,
} from "./chat-history-request.ts";
import { acceptsHistoryResult, setChatError } from "./chat-history-state.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { handleChatInputHistoryKey, type ChatInputRecall } from "./input-history.ts";

type OlderPage = {
  current(): boolean;
  hasMore(): boolean;
  read(
    consume: typeof import("./input-history-older.ts").recallOlderInput,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<boolean>;
};
const olderPrompts = lazyModule(() => import("./input-history-older.ts"));

export function createInputHistoryNavigation(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): ChatPageHost["handleChatInputHistoryKey"] {
  const olderPages = new WeakMap<ChatInputRecall, OlderPage>();
  const read = (round: ChatInputRecall, index: number) => {
    const { client, connected, currentSessionId, connectionEpoch, chatMessage } = state;
    const agentId = resolveChatAgentId(state);
    const paged = index >= round.items.length;
    let older = paged ? olderPages.get(round) : undefined;
    if (paged && !older?.current()) {
      const selector = client && state.connected ? chatHistoryOlderSelector(state) : null;
      const cursor = {
        selector,
        boundaryId: selector && "messageId" in selector ? selector.messageId : undefined,
      };
      const pagination = state.chatHistoryPagination;
      const claim = client && captureOlderHistoryClaim(state, client);
      older = {
        current: () =>
          state.currentSessionId === currentSessionId &&
          state.chatHistoryPagination === pagination &&
          (!claim || acceptsHistoryResult(state, claim)) &&
          (!cursor.boundaryId ||
            chatHistoryBoundarySelector(state)?.messageId === cursor.boundaryId),
        hasMore: () =>
          Boolean(cursor.selector) ||
          (round.firstMessage !== state.chatMessages[0] &&
            state.chatMessages.includes(round.firstMessage)),
        read: (consume, signal, current) =>
          consume(state, gateway, round, claim, cursor, currentSessionId, signal, current),
      };
      olderPages.set(round, older);
    }
    if (paged && !older?.hasMore()) return null;
    const controller = new AbortController();
    const current = () =>
      !controller.signal.aborted &&
      state.chatInputRecall === round &&
      round.pending?.controller === controller &&
      !state.chatLoading &&
      state.chatMessage === chatMessage &&
      state.sessionKey === round.sessionKey &&
      state.client === client &&
      state.connected === connected &&
      resolveChatAgentId(state) === agentId &&
      state.connectionEpoch === connectionEpoch &&
      state.currentSessionId === currentSessionId &&
      (!older || older.current());
    const result = olderPrompts()
      .then(({ recallOlderInput, selectFullInput }) => {
        if (!current()) return false;
        return older
          ? older.read(recallOlderInput, controller.signal, current)
          : selectFullInput(state, gateway, round, index, current);
      })
      .catch(() => {
        if (current()) setChatError(state, (state.recallError = t("lazyView.staleSubtitle")));
        return false;
      })
      .finally(() => {
        if (round.pending?.controller === controller) round.pending = undefined;
      });
    round.pending = { controller, result, current };
    return result;
  };
  return (input) => handleChatInputHistoryKey(state, input, read);
}
