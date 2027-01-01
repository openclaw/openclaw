import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";

export type ChatPendingInputAction =
  | { kind: "steer"; runId: string }
  | { kind: "dismiss" | "copy"; inputId: string };

export type CommitOwnInputs = (apply: () => void) => void;

export type PendingInputHistory = {
  page?: ChatPendingInputsPage;
  receipts?: ChatInputReceipts;
};

export type PendingInputRequest = {
  before?: number;
  kind: "navigation" | "refresh" | "discovery";
  refreshAfterRequest?: boolean;
  accepted?: Pick<ChatPendingInputView, "page" | "queuedInputs">;
  observeHistory?: (
    page: ChatPendingInputsPage,
    options: { receipts?: ChatInputReceipts; queriedRunIds?: readonly string[]; merge?: boolean },
    queued: ChatPendingInputView["queuedInputs"],
  ) => void;
  client: GatewayBrowserClient;
  connectionEpoch: number;
};

export type ChatSteerNote = {
  kind: "queued" | "refused" | "unconfirmed" | "recorded";
  label: string;
  text: string;
  outcome?: ChatPendingInputsPage["items"][number]["steerOutcome"];
  previousOutcome?: ChatPendingInputsPage["items"][number]["steerOutcome"];
};
export type ChatSteerFeedback = ReadonlyMap<string, ChatSteerNote>;

export type ChatPendingInputView = {
  sessionKey: string;
  sessionId: string | null;
  agentId: string | undefined;
  page: ChatPendingInputsPage;
  revision: number;
  ownOnly?: true;
  ownCancellationRuns?: Map<string, { id: string; confirmed?: true }>;
  queuedInputs: Array<
    ChatPendingInputsPage["items"][number] & Pick<ChatPendingInputsPage, "waitingFor">
  >;
  queuedInputPageBounds?: ReadonlyMap<string, number>;
  receiptRunIds: string[];
  queuedCount: number;
  queueBefore?: number;
  before?: number;
  readonly loading: boolean;
  error?: string;
  steerFeedback?: ChatSteerFeedback;
  request?: PendingInputRequest;
  cancelling?: Set<string>;
  clearing?: Promise<boolean>;
  dismissing?: Map<string, object>;
  dismissed?: ReadonlySet<string>;
};
