import { isAssistantHeartbeatAckForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { getChatSessionProjection, readChatSessionProjectionScope } from "./history-merge.ts";
import { materializeVisibleStreamState } from "./stream-reconciliation.ts";

export function materializeVisibleAssistantStreamMessages(
  messages: unknown[],
  state: ChatState,
  opts: {
    includeCurrent?: boolean;
    requirePersistedTool?: boolean;
    replacementMessages?: unknown[];
    persistCommentary?: boolean;
  } = {},
): unknown[] {
  return materializeVisibleStreamState(messages, state, {
    ...opts,
    ...historyStreamVisibility(state, opts.persistCommentary),
  });
}

export function historyStreamVisibility(
  state: ChatState,
  persistCommentary = state.settings?.chatPersistCommentary !== false,
) {
  return {
    persistCommentary,
    isHiddenAssistantMessage: isAssistantHeartbeatAckForDisplay,
    isHiddenStreamText: isHiddenAssistantStreamText,
  };
}

export function readRunProjections(state: ChatState, sessionKey: string, agentId?: string) {
  return getChatSessionProjection(
    state,
    readChatSessionProjectionScope(state, { sessionKey, agentId }),
  ).runs;
}
