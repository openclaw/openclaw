import type { ProviderRefusalReview } from "@openclaw/llm-core/diagnostics";
import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentRunTimeoutPhase } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type {
  CliSessionBinding,
  SessionContextBudgetStatus,
  SessionSystemPromptReport,
} from "../../config/sessions/types.js";
import type { AccessProgramFallback } from "../../shared/access-program-notice.js";
import type { UltrafastFallback } from "../../shared/fast-mode.js";
import type { AgentRunTerminalReceipt } from "../agent-run-terminal-receipt.js";
import type { AgentRunTerminalReplySnapshot } from "../agent-run-terminal-reply.types.js";
import type { AgentTerminalSnapshot } from "../agent-terminal-snapshot.js";
import type { FailoverReason } from "../failover/signal.js";
import type { FallbackAttempt } from "../model-fallback.types.js";
import type { ReplyExpectation } from "../reply-completion.js";
import type { AgentRuntimeCredentialSource } from "../runtime-plan/credential-source.types.js";
import type { NormalizedUsage } from "../usage.js";

export type EmbeddedAgentMeta = {
  sessionId: string;
  requestedFastMode?: FastMode;
  fastModeDeclined?: { runtime: string; reason: string };
  cyberAccessProgram?: "standard" | "daybreak_blue" | "daybreak_red";
  cyberAccessProgramFallback?: AccessProgramFallback;
  ultrafastFallback?: UltrafastFallback;
  cyberAccessProgramRepair?: {
    previous: "standard" | "daybreak_blue" | "daybreak_red";
    program: "standard" | "daybreak_blue" | "daybreak_red";
  };
  sessionFile?: string;
  provider: string;
  model: string;
  contextTokens?: number;
  contextTokensSource?: "runtime" | "runtime-configured" | "resolved" | "resolved-v1";
  agentHarnessId?: string;
  providerRefusal?: {
    provider?: string;
    category?: string;
    review?: ProviderRefusalReview;
    accessProgram?: "standard" | "daybreak_blue" | "daybreak_red";
    authProfileId?: string;
    nativeThreadId?: string;
    nativeTurnId?: string;
  };
  runtimeModelSelection?: ProviderModelRef;
  credentialSource?: AgentRuntimeCredentialSource;
  authProfileIdHash?: string;
  fallbackAttempts?: FallbackAttempt[];
  cliSessionBinding?: CliSessionBinding;
  clearCliSessionBinding?: boolean;
  compactionCount?: number;
  compactionSkipReason?: string;
  compactionTokensAfter?: number;
  compactionTokensBefore?: number;
  promptTokens?: number;
  usage?: NormalizedUsage;
  diagnosticUsage?: NormalizedUsage;
  cliUsageWrite?: "recorded" | "blocked";
  lastCallUsage?: NormalizedUsage;
  promptCacheExpiresAt?: number;
  contextBudgetStatus?: SessionContextBudgetStatus;
  codeModeEngaged?: boolean;
  assistantTurns?: number;
  bridgeCalls?: {
    search: number;
    describe: number;
    call: number;
  };
  costUsd?: number;
  terminalReceipt?: Omit<AgentRunTerminalReceipt, "terminalDisposition">;
};

export type TraceAttempt = {
  provider: string;
  model: string;
  authProfileIdHash?: string;
  result:
    | "success"
    | "timeout"
    | "surface_error"
    | "candidate_failed"
    | "rotate_profile"
    | "same_model_transient"
    | "fallback_model"
    | "aborted"
    | "error";
  reason?: string;
  stage?: "prompt" | "assistant";
  elapsedMs?: number;
  status?: number;
};

export type ToolSummaryTrace = {
  calls: number;
  tools: string[];
  failures?: number;
  unresolvedError?: { toolName: string };
  totalToolTimeMs?: number;
};

export type EmbeddedRunLivenessState = "working" | "paused" | "blocked" | "abandoned";

export type EmbeddedRunFailureSignal = {
  kind: "execution_denied";
  source: "tool";
  toolName?: string;
  code: "SYSTEM_RUN_DENIED" | "INVALID_REQUEST";
  message: string;
  fatalForCron: true;
};

export type EmbeddedRunTerminalToolFailure =
  | {
      source: "tool";
      toolName: "exec" | "wait";
      code: "UNKNOWN_TOOL_ID";
      configuredToolName?: never;
    }
  | {
      source: "tool";
      toolName: "dispatch_action";
      code: "UNKNOWN_TOOL_ID";
      configuredToolName: string;
    };

export type EmbeddedAgentRunMeta = {
  agentTerminal?: AgentTerminalSnapshot;
  durationMs: number;
  agentMeta?: EmbeddedAgentMeta;
  aborted?: boolean;
  systemPromptReport?: SessionSystemPromptReport;
  finalPromptText?: string;
  finalAssistantVisibleText?: string;
  finalAssistantRawText?: string;
  finalAssistantMessageRawText?: string;
  replayInvalid?: boolean;
  hadPotentialSideEffects?: boolean;
  livenessState?: EmbeddedRunLivenessState;
  timeoutPhase?: AgentRunTimeoutPhase;
  providerStarted?: boolean;
  modelFallbackTranscriptToModel?: string;
  ultrafastFallbackNotice?: "transcript" | "live";
  modelFallbackStopReason?:
    | "agent_run_terminal_timeout"
    | "idle_timeout_circuit_breaker"
    | "provider_review_continuation";
  agentHarnessResultClassification?: "empty" | "reasoning-only" | "planning-only";
  intentionalTerminalCompletion?: "tool-batch" | "pending-yield";
  terminalReply?: AgentRunTerminalReplySnapshot;
  terminalReplyExpectation?: ReplyExpectation;
  suppressErrorNotice?: boolean;
  workspaceConflictNotice?: string;
  yielded?: boolean;
  yieldAcknowledgment?: string;
  continuationPending?: true;
  providerRefusalHandoff?: true;
  error?: {
    kind:
      | "context_overflow"
      | "compaction_failure"
      | "role_ordering"
      | "image_size"
      | "retry_limit"
      | "incomplete_turn"
      | "hook_block";
    message: string;
    code?: string;
    reason?: FailoverReason;
    rateLimitResetAt?: number;
    fallbackSafe?: boolean;
    terminalPresentation?: boolean;
    notice?: string;
  };
  failureSignal?: EmbeddedRunFailureSignal;
  terminalToolFailure?: EmbeddedRunTerminalToolFailure;
  stopReason?: string;
  pendingToolCalls?: Array<{
    id: string;
    name: string;
    arguments: string;
  }>;
  executionTrace?: {
    winnerProvider?: string;
    winnerModel?: string;
    attempts?: TraceAttempt[];
    fallbackUsed?: boolean;
    runner?: "embedded" | "cli";
    /** CLI backend that ran the turn; unlike the winner, it survives a failed terminal. */
    cliBackendId?: string;
    providerPolicyRetry?: {
      category: "cyber";
      provider: string;
      model: string;
    };
  };
  requestShaping?: {
    authMode?: string;
    thinking?: string;
    thinkingClamp?: string;
    reasoning?: string;
    verbose?: string;
    trace?: string;
    fallbackEligible?: boolean;
    blockStreaming?: string;
  };
  promptSegments?: {
    key: string;
    chars: number;
  }[];
  toolSummary?: ToolSummaryTrace;
  completion?: {
    finishReason?: string;
    stopReason?: string;
    refusal?: boolean;
  };
  contextManagement?: {
    sessionCompactions?: number;
    lastTurnCompactions?: number;
    preflightCompactionApplied?: boolean;
    postCompactionContextInjected?: boolean;
  };
};

export type EmbeddedAgentRunPayload = {
  presentation?: ReplyPayload["presentation"];
  interactive?: ReplyPayload["interactive"];
  btw?: ReplyPayload["btw"];
  text?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  replyToId?: string;
  isError?: boolean;
  failure?: ReplyPayload["failure"];
  isStatusNotice?: boolean;
  isReasoning?: boolean;
  isCommentary?: boolean;
  audioAsVoice?: boolean;
  trustedLocalMedia?: boolean;
  channelData?: Record<string, unknown>;
};
