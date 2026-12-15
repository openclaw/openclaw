import { lazyModule } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { captureOlderHistoryWindow } from "./chat-history-request.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { handleChatInputHistoryKey, type ChatInputRecall } from "./input-history.ts";

export type RecallPage = ReturnType<typeof captureOlderHistoryWindow>;
const olderPrompts = lazyModule(() => import("./input-history-older.ts"));

export function createInputHistoryNavigation(
  state: ChatPageHost,
  gateway: ApplicationGateway,
): ChatPageHost["handleChatInputHistoryKey"] {
  const pages = new WeakMap<ChatInputRecall, RecallPage>();
  let clearError: (() => void) | undefined;
  const error = (message?: string) => {
    clearError?.();
    clearError = message ? state.setRecoverableChatError(message) : undefined;
  };
  const read = (round: ChatInputRecall, index: number) => {
    let page = pages.get(round);
    if (!page?.isCurrent(true)) {
      page = captureOlderHistoryWindow(state);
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
    const { chatMessage } = state;
    const agentId = resolveChatAgentId(state);
    const controller = new AbortController();
    const current = () =>
      !controller.signal.aborted &&
      state.chatInputRecall === round &&
      round.pending?.controller === controller &&
      state.chatMessage === chatMessage &&
      page.ownsChat() &&
      resolveChatAgentId(state) === agentId;
    const result = olderPrompts()
      .then(
        ({ readInput }) =>
          current() &&
          readInput(state, gateway, round, index, page, controller.signal, current, error),
      )
      .catch(() => {
        if (current()) {
          error(t("lazyView.staleSubtitle"));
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
      current: () => current() && (index < round.items.length || page.isCurrent(true)),
    };
    return result;
  };
  return (input) => handleChatInputHistoryKey(state, input, read);
}
