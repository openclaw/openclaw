import type { ChatEvent } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { OperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import type { ChatAbortDiagnosticReason } from "../agents/run-termination.js";
import type { LiveChatTerminalMessage } from "../gateway/server-chat-live-text.js";
import type { AgentEventRuntimePayload } from "../infra/agent-events.js";
import type { AgentRunDelegatedAuthority } from "../infra/agent-run-authority.types.js";
import type { Deferred } from "../shared/deferred.js";
import type {
  SessionControllerInput,
  SessionControllerSourceAdapter,
} from "./session-controller.contracts.js";

export type RpcSourceTiming = {
  readonly queuedAtMs: number;
  startedAtMs?: number;
  expiresAtMs: number;
  readonly queueDeadlineAtMs?: number;
  readonly timeoutMs: number;
  cancelQueueDeadline: () => void;
  expireQueue: () => void;
};

export type QueuedChatStopPresentation = {
  displayMessage?: LiveChatTerminalMessage;
  errorMessage?: string;
  localModelMayStillBeFinishing?: true;
};

export type RpcSourceAdapter = SessionControllerSourceAdapter & {
  timing?: RpcSourceTiming;
  abortedPartialSave?: Promise<string | undefined>;
  lifecycleGeneration?: string;
  operationalRunInstance?: OperationalRunInstanceRef;
  questionRequester?: Readonly<{ agentId: string; sessionKey: string }>;
  agentRunDelegatedAuthority?: AgentRunDelegatedAuthority;
  providerId?: string;
  authProviderId?: string;
  abortStopReason?: string;
  abortDiagnosticReason?: ChatAbortDiagnosticReason;
  queuedChatAbort?: {
    ownsTerminal: () => boolean;
    commitStop: (presentation: QueuedChatStopPresentation) => void;
  };
  sessionLifecycleState?: "queued-behind-writer" | "started" | "cancelled-while-queued";
  toolErrorSummary?: string;
  projectSessionTerminalPersisted?: boolean;
  terminalOutcomeObserved?: boolean;
  /** Bounded facts for the reply dispatcher that owns publication of this source's terminal. */
  terminalErrorDetail?: Extract<ChatEvent, { state: "error" }>["errorDetail"];
  suppressErrorNotice?: true;
  chatErrorDispatchOwned?: true;
  chatFailurePresentation?: Deferred<string | null | undefined> & {
    event?: AgentEventRuntimePayload;
  };
  projectSessionTerminalPending?: boolean;
  projectSessionTerminalObservedAt?: number;
  projectSessionTerminalPersistence?: Promise<void>;
  kind?: "chat-send" | "agent";
};

export type RpcSourceRef = Readonly<{ input: SessionControllerInput; adapter: RpcSourceAdapter }>;
