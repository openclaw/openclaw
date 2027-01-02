import type { IsolatedCompletionPurpose } from "../agents/isolated-completion-purpose.js";
import type { DiagnosticBaseEvent } from "./diagnostic-event-snapshot.js";
import type { DiagnosticMemoryUsage } from "./diagnostic-process-types.js";
import type { DiagnosticRunScopeFields } from "./diagnostic-run-types.js";

type DiagnosticModelCallPromptStats = Readonly<{
  inputMessagesCount?: number;
  inputMessagesChars?: number;
  systemPromptChars?: number;
  toolDefinitionsCount?: number;
  toolDefinitionsChars?: number;
  totalChars?: number;
}>;

export type DiagnosticModelCallUsage = Readonly<{
  usageReport?: { state: "available" | "unavailable" };
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  cacheWrite5m?: number;
  reasoningTokens?: number;
  promptTokens?: number;
  total?: number;
}>;

export type DiagnosticModelRetryEvent =
  | { kind: "backoff"; timestamp: number; delayMs: number }
  | { kind: "retry"; timestamp: number; status: number };

type DiagnosticModelCallTerminalFields = {
  durationMs: number;
  providerProcessingMs?: number;
  providerWaitEstimateMs?: number;
  requestPayloadBytes?: number;
  responseStreamBytes?: number;
  timeToFirstByteMs?: number;
  timeToFirstTokenMs?: number;
  timeToFirstTextDeltaMs?: number;
  timeToFirstTokenUpperBoundMs?: number;
  generationDurationMs?: number;
  retryEvents?: readonly DiagnosticModelRetryEvent[];
  usage?: DiagnosticModelCallUsage;
  responseModel?: string;
};
type DiagnosticModelCallBaseEvent = DiagnosticBaseEvent &
  Pick<DiagnosticRunScopeFields, "sessionKey" | "sessionId"> & {
    runId: string;
    agentId?: string;
    callId: string;
    provider: string;
    model: string;
    api?: string;
    transport?: string;
    observationUnit?: "request" | "turn";
    purpose?: IsolatedCompletionPurpose;
    contextTokenBudget?: number;
    contextWindowSource?: "model" | "modelsConfig" | "agentContextTokens" | "default";
    contextWindowReferenceTokens?: number;
    upstreamRequestIdHash?: string;
    promptStats?: DiagnosticModelCallPromptStats;
  };

export type DiagnosticModelCallStartedEvent = DiagnosticModelCallBaseEvent & {
  type: "model.call.started";
};

type DiagnosticModelCallEndedEvent = DiagnosticModelCallBaseEvent &
  DiagnosticModelCallTerminalFields;

export type DiagnosticModelCallCompletedEvent = DiagnosticModelCallEndedEvent & {
  type: "model.call.completed";
};

export type DiagnosticModelCallErrorEvent = DiagnosticModelCallEndedEvent & {
  type: "model.call.error";
  errorCategory: string;
  failureKind?: "aborted" | "connection_closed" | "connection_reset" | "terminated" | "timeout";
  /** Observed HTTP response status or safe provider error status; absent when neither is known. */
  httpStatus?: number;
  memory?: DiagnosticMemoryUsage;
};

export type DiagnosticModelResponseObservedEvent = Omit<
  DiagnosticModelCallBaseEvent,
  "observationUnit" | "promptStats" | "upstreamRequestIdHash"
> & {
  type: "model.response.observed";
  upstreamRequestIdHash: string;
  timestampSource: "receipt";
  usageSource: "native-normalized";
  usageScope: "response";
  usage?: DiagnosticModelCallUsage;
};
