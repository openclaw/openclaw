import type { ChatErrorState } from "./chat-error-state.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";

export type BackgroundRequestControls = {
  moveRunId: string;
  state: ChatHistoryHost & Pick<ChatErrorState, "setRecoverableChatError">;
  sessionId?: string;
  agentId?: string;
  ownsActionTarget: () => boolean;
  onDenied: (reason: string) => void;
};
