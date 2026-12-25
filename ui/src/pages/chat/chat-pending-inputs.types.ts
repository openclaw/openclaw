import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";

export type ChatPendingInputAction =
  | { kind: "steer"; runId: string }
  | { kind: "dismiss" | "copy"; inputId: string };

export type PendingInputRequest = {
  before?: number;
  kind: "navigation" | "refresh" | "discovery";
  refreshAfterRequest?: boolean;
  accepted?: Pick<ChatPendingInputView, "page" | "queuedInputs">;
  settled?: { queuedInputs: ChatPendingInputView["queuedInputs"]; runIds: Set<string> };
  client: GatewayBrowserClient;
  connectionEpoch: number;
};

export type ChatPendingInputView = {
  sessionKey: string;
  sessionId: string | null;
  agentId: string | undefined;
  page: ChatPendingInputsPage;
  ownOnly?: true;
  queuedInputs: Array<
    ChatPendingInputsPage["items"][number] & Pick<ChatPendingInputsPage, "waitingFor">
  >;
  receiptRunIds: string[];
  queuedCount: number;
  queueBefore?: number;
  before?: number;
  readonly loading: boolean;
  error?: string;
  request?: PendingInputRequest;
  cancelling?: Set<string>;
  dismissing?: Map<string, object>;
  dismissed?: ReadonlySet<string>;
};
