import { lazyModule } from "solid-js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { captureOlderHistoryWindow } from "./chat-history-request.ts";
import { chatHistoryRequests, getAcceptedChatHistorySessionId } from "./chat-history-state.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  handleChatInputHistoryKey,
  recallPrefixEnd,
  type ChatInputRecall,
} from "./input-history.ts";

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
    // A handoff can retain the draft before the receiving pane has hydrated its transcript.
    // Admit reads only for the owning round; the captured window rechecks that ID on completion.
    if (round.sessionId !== state.currentSessionId) {
      return null;
    }
    let page = pages.get(round);
    if (!page?.isCurrent(true)) {
      page = captureOlderHistoryWindow(state);
      pages.set(round, page);
    }
    if (index >= round.items.length && !page.selector && recallPrefixEnd(state, round) <= 0) {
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
    const result = (async () => {
      try {
        const { readInput } = await olderPrompts();
        return (
          current() &&
          (await readInput(state, gateway, round, index, page, controller.signal, current, error))
        );
      } catch {
        if (current()) {
          error(t("lazyView.staleSubtitle"));
        }
        return false;
      } finally {
        if (round.pending?.controller === controller) {
          round.pending = undefined;
        }
      }
    })();
    round.pending = {
      controller,
      result,
      current: () => current() && (index < round.items.length || page.isCurrent(true)),
    };
    return result;
  };
  const canRecallWhileLoading = () =>
    Boolean(getAcceptedChatHistorySessionId(state)) &&
    !chatHistoryRequests(state).windowReset?.isCurrent();
  return (input) => handleChatInputHistoryKey(state, input, read, canRecallWhileLoading);
}
