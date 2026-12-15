import { lazyModule } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  captureOlderHistoryClaim,
  chatHistoryBoundarySelector,
  chatHistoryOlderSelector,
} from "./chat-history-request.ts";
import { acceptsHistoryResult, setChatError } from "./chat-history-state.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { handleChatInputHistoryKey, type ChatInputRecall } from "./input-history.ts";

type OlderPage = {
  claim: ReturnType<typeof captureOlderHistoryClaim> | null;
  selector: ReturnType<typeof chatHistoryOlderSelector>;
  boundaryId?: string;
  current(): boolean;
};
const olderPrompts = lazyModule(() => import("./input-history-older.ts"));

export function createInputHistoryNavigation(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): ChatPageHost["handleChatInputHistoryKey"] {
  const pages = new WeakMap<ChatInputRecall, OlderPage>();
  const read = (round: ChatInputRecall, index: number) => {
    const { client, connected, currentSessionId, chatMessage } = state;
    const ownsConnection = captureChatConnectionOwner(state, connected);
    const agentId = resolveChatAgentId(state);
    const ownsScope = () =>
      ownsConnection() &&
      state.connected === connected &&
      state.sessionKey === round.sessionKey &&
      state.currentSessionId === currentSessionId &&
      resolveChatAgentId(state) === agentId;
    let older: OlderPage | undefined;
    if (index >= round.items.length) {
      older = pages.get(round);
      if (!older?.current()) {
        const selector = client && connected ? chatHistoryOlderSelector(state) : null;
        const pagination = state.chatHistoryPagination;
        const claim = client && captureOlderHistoryClaim(state, client);
        older = {
          selector,
          claim,
          boundaryId: selector && "messageId" in selector ? selector.messageId : undefined,
          current() {
            return (
              ownsScope() &&
              state.chatHistoryPagination === pagination &&
              (!claim || acceptsHistoryResult(state, claim)) &&
              (!this.boundaryId ||
                chatHistoryBoundarySelector(state)?.messageId === this.boundaryId)
            );
          },
        };
        pages.set(round, older);
      }
      if (
        !older.selector &&
        (round.firstMessage === state.chatMessages[0] ||
          !state.chatMessages.includes(round.firstMessage))
      ) {
        return null;
      }
    }
    const controller = new AbortController();
    const current = () =>
      !controller.signal.aborted &&
      state.chatInputRecall === round &&
      round.pending?.controller === controller &&
      !state.chatLoading &&
      state.chatMessage === chatMessage &&
      (older ? older.current() : ownsScope());
    const result = olderPrompts()
      .then(({ recallOlderInput, selectFullInput }) => {
        if (!current()) {
          return false;
        }
        return older
          ? recallOlderInput(
              state,
              gateway,
              round,
              older.claim,
              older,
              currentSessionId,
              controller.signal,
              current,
            )
          : selectFullInput(state, gateway, round, index, current);
      })
      .catch(() => {
        if (current()) {
          setChatError(state, (state.recallError = t("lazyView.staleSubtitle")));
        }
        return false;
      })
      .finally(() => {
        if (round.pending?.controller === controller) {
          round.pending = undefined;
        }
      });
    round.pending = { controller, result, current };
    return result;
  };
  return (input) => handleChatInputHistoryKey(state, input, read);
}
