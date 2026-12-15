import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";

export type ChatQueuePreview = {
  connection: GatewayConnectionScope;
  snapshotKey: string;
  sessionId: string;
  leaf: string | null | undefined;
  items: ChatPendingInputsPage["items"];
};

export type ChatPendingInputAction =
  | { kind: "steer"; runId: string }
  | { kind: "dismiss" | "copy" | "steer-queued"; inputId: string };

export type PendingInputRequest = {
  before?: number;
  kind: "navigation" | "refresh" | "discovery";
  client: GatewayBrowserClient;
  connectionEpoch: number;
};

export type ChatPendingInputView = {
  sessionKey: string;
  sessionId: string | null;
  agentId: string | undefined;
  page: ChatPendingInputsPage;
  ownOnly?: true;
  queuedInputs: ChatPendingInputsPage["items"];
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
