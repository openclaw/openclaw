import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import type { ChatErrorState } from "./chat-error-state.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";

export type BackgroundRequestControls = {
  moveRunId: string;
  state: ChatHistoryHost & Pick<ChatErrorState, "setRecoverableChatError">;
  getSnapshot: () => Pick<ApplicationGatewaySnapshot, "client" | "hello" | "phase"> | null;
  session?: GatewaySessionRow;
  sessionId?: string;
  agentId?: string;
  ownsActionTarget: () => boolean;
  onDenied: (reason: string) => void;
};
