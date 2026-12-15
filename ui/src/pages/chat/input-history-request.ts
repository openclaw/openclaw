import { lazyModule } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  captureOlderHistoryWindow,
  chatHistoryBoundarySelector,
  chatHistoryOlderSelector,
} from "./chat-history-request.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { handleChatInputHistoryKey, type ChatInputRecall } from "./input-history.ts";

export type RecallPage = {
  window: ReturnType<typeof captureOlderHistoryWindow>;
  selector: ReturnType<typeof chatHistoryOlderSelector>;
  boundaryId?: string;
  current(): boolean;
};
const olderPrompts = lazyModule(() => import("./input-history-older.ts"));

export function createInputHistoryNavigation(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): ChatPageHost["handleChatInputHistoryKey"] {
  const pages = new WeakMap<ChatInputRecall, RecallPage>();
  let clearError: (() => void) | undefined;
  const showError = (message: string) => {
    clearError = state.setRecoverableChatError(message);
  };
  const read = (round: ChatInputRecall, index: number) => {
    const { connected, currentSessionId, chatMessage } = state;
    const ownsConnection = captureChatConnectionOwner(state, connected);
    const agentId = resolveChatAgentId(state);
    const ownsScope = () =>
      ownsConnection() &&
      state.connected === connected &&
      state.sessionKey === round.sessionKey &&
      state.currentSessionId === currentSessionId &&
      resolveChatAgentId(state) === agentId;
    let page = pages.get(round);
    if (!page?.current()) {
      const selector = chatHistoryOlderSelector(state);
      const window = selector ? captureOlderHistoryWindow(state, selector) : undefined;
      const pagination = state.chatHistoryPagination;
      page = {
        window,
        selector: window ? selector : null,
        boundaryId: selector && "messageId" in selector ? selector.messageId : undefined,
        current() {
          return (
            (window
              ? window.isCurrent()
              : ownsScope() && state.chatHistoryPagination === pagination) &&
            (!this.boundaryId || chatHistoryBoundarySelector(state)?.messageId === this.boundaryId)
          );
        },
      };
      pages.set(round, page);
    }
    if (
      index >= round.items.length &&
      !page.selector &&
      (state.chatMessages[0] === round.firstMessage ||
        !state.chatMessages.includes(round.firstMessage))
    ) {
      return null;
    }
    const controller = new AbortController();
    const current = () =>
      !controller.signal.aborted &&
      state.chatInputRecall === round &&
      round.pending?.controller === controller &&
      state.chatMessage === chatMessage &&
      ownsScope();
    const previousError = clearError;
    const result = olderPrompts()
      .then(async ({ readInput }) => {
        if (!current()) {
          return false;
        }
        const selected = await readInput(
          state,
          gateway,
          round,
          index,
          page,
          controller.signal,
          current,
          showError,
        );
        if (selected && clearError === previousError) {
          clearError?.();
          clearError = undefined;
        }
        return selected;
      })
      .catch(() => {
        if (current()) {
          showError(t("lazyView.staleSubtitle"));
        }
        return false;
      })
      .finally(() => {
        if (round.pending?.controller === controller) {
          round.pending = undefined;
        }
      });
    round.pending = {
      controller,
      result,
      current: () => current() && (index < round.items.length || page.current()),
    };
    return result;
  };
  return (input) => handleChatInputHistoryKey(state, input, read);
}
