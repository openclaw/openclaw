import type { AgentRunTimeoutPhase } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import type {
  SessionContextBudgetStatus,
  SessionSystemPromptReport,
} from "../../../config/sessions/types.js";
import type { ContextEngine, ContextEnginePromptCacheInfo } from "../../../context-engine/types.js";
import type { DiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import type { MessagePresentation } from "../../../interactive/payload.js";
import type { AssistantHistoryMessage, Model } from "../../../llm/types.js";
import type { CommandQueueTaskDeadline } from "../../../process/command-queue.types.js";
import type { AccessProgramFallback } from "../../../shared/access-program-notice.js";
import type { ToolGrantOptions } from "../../../shared/tool-grant.js";
import type { AcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import type { AgentHarnessCompletionScope } from "../../agent-harness-completion-scope.js";
import type { AgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import type { PreparedAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import type { AgentTerminalSnapshot } from "../../agent-terminal-snapshot.js";
import type { AuthProfileStore } from "../../auth-profiles/types.js";
import type { ContextWindowInfo } from "../../context-window-guard.js";
import type { DelegationCapability } from "../../delegation-capability.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../../embedded-agent-messaging.types.js";
import type { FailoverError } from "../../failover/error.js";
import type { AgentHarnessRuntimeArtifactBinding } from "../../harness/runtime-artifact.types.js";
import type { McpConnectAction } from "../../mcp-connect-action.js";
import type { McpAppChannelView } from "../../mcp-ui-resource.js";
import type { ModelRef } from "../../model-selection.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import type { ReplyDeliveryState } from "../../reply-completion.js";
import type { AgentRuntimeModelAttempt, AgentRuntimePlan } from "../../runtime-plan/types.js";
import type { AgentMessage } from "../../runtime/index.js";
import type { resolveSandboxRuntimeStatus } from "../../sandbox/runtime-status.js";
import type { SandboxContext } from "../../sandbox/types.js";
import type { AuthStorage, ModelRegistry } from "../../sessions/index.js";
import type { ToolEffectReceipt } from "../../tool-effect-receipt.js";
import type { ToolErrorSummary } from "../../tool-error-summary.js";
import type { ToolOutcomeObserver } from "../../tool-outcome-observation.js";
import type { NormalizedUsage } from "../../usage.js";
import type { EmbeddedRunReplayMetadata, EmbeddedRunReplayState } from "../replay-state.js";
import type { EmbeddedRunLivenessState } from "../types.js";
import type {
  DeferredEmbeddedRunLifecycleOwner,
  EmbeddedAttemptDeferredLifecycleOwner,
} from "./deferred-lifecycle-owner.js";
import type { RunEmbeddedAgentParams } from "./params.js";

export type StreamRunState = {
  aborted: boolean;
  promptError: unknown;
  timedOut: boolean;
  yieldDetected: boolean;
};

export type EmbeddedAttemptExecutionState = {
  agentTerminal?: AgentTerminalSnapshot;
  beforeAgentRunBlockedBy: string | undefined;
  deferredLifecycleOwner?: EmbeddedAttemptDeferredLifecycleOwner;
  terminal: AgentRunAttemptTerminal;
  trajectoryEndRecorded: boolean;
  diagnosticFinalResponse?: string;
};

export type EmbeddedAttemptExternalAbortController = {
  arm: () => void;
  dispose: () => void;
  setActiveSessionAbort: (abort: (reason?: unknown) => Promise<void>) => void;
  setCompactionState: (state: {
    isInFlight: () => boolean;
    isPendingOrRetrying: () => boolean;
  }) => void;
  setRunAbort: (abort: (isTimeout?: boolean, reason?: unknown) => void) => void;
  throwIfFired: () => void;
  throwIfFiredAfterPrepCleanup: () => Promise<void>;
};

export type EmbeddedAttemptClientToolCallSlot = {
  toolCallId: string;
  name: string;
  params?: Record<string, unknown>;
  completed: boolean;
};

export type EmbeddedRunAttemptBase = Omit<
  RunEmbeddedAgentParams,
  | "provider"
  | "model"
  | "authProfileId"
  | "authProfileIdSource"
  | "thinkLevel"
  | "fastMode"
  | "lane"
  | "enqueue"
  | "sessionFile"
  | "preparedRunAdmission"
  | "admittedRunContext"
>;

export type EmbeddedRunFastModeParam =
  | Exclude<FastMode, "auto">
  | (() => Exclude<FastMode, "auto"> | undefined);

export type EmbeddedRunAttemptTrajectoryRecorder = {
  recordEvent: (type: string, data?: Record<string, unknown>) => void;
  flush: () => Promise<void>;
};

type HarnessAttemptBase = Omit<EmbeddedRunAttemptBase, "toolsAllow"> & ToolGrantOptions;

export type EmbeddedRunAttemptParams = HarnessAttemptBase & {
  promptCacheLifecycleRevision?: string;
  memoryFlushPin?: import("../session-fork-request.js").SessionForkPin & {
    dispatcher?: "tool-search" | "code-mode";
  };
  replayCurrentTranscript?: true | "with_tool_failure_instruction";
  afterRepetition?: true;
  inputAlreadyDelivered?: true;
  transportConfig?: RunEmbeddedAgentParams["config"];
  modelCallSequence?: { value: number };
  projectMemoryBudget?: import("../../../plugins/project-memory-budget.js").ProjectMemoryBudget;
  githubPublicationAvailable?: boolean;
  disableToolSearch?: true;
  compactionForbidden?: boolean;
  reuseChatPrompt?: boolean;
  onlyAccount?: import("../../prompt-cache-keep-warm-candidates.js").ServedAccount;
  sessionReadScopeKey?: string;
  admittedRunContext: NonNullable<RunEmbeddedAgentParams["admittedRunContext"]>;
  prepareSessionProjectGuidance?: (canCreateSessions?: boolean) => Promise<string | undefined>;
  sessionProjectMoveEligible?: boolean;
  startedAtMs?: number;
  contextEngineAgentId?: string;
  sandbox?: SandboxContext | null;
  nativePlacementSandbox?: SandboxContext;
  hostCapabilities?: import("../../harness/host-capability-types.js").AgentHarnessHostCapabilities;
  operation?: "attempt" | "settled-tool-finalization";
  pluginHarnessToolPolicyRestricted?: boolean;
  preparedWebSearchPolicy?: {
    allowed: boolean;
    persistentAllowed: boolean;
    modelRef?: ModelRef;
    requesterFacts?: import("../../subagents/spawn/subagent-session-store.js").SessionCapabilitySnapshot[];
  };
  pluginHarnessToolPolicyScope?: "conversation" | "turn";
  pluginHarnessToolPolicySafeDeniedTools?: readonly string[];
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  preparedTtsPreferences?: import("../../../tts/tts-preferences.js").PreparedTtsPreferences;
  sessionFile: string;
  initialReplayState?: EmbeddedRunReplayState;
  contextEngine?: ContextEngine;
  modelContextWindow?: number;
  authoredContextTokenCap?: number;
  contextWindowInfo?: ContextWindowInfo;
  resolvedApiKey?: string;
  authProfileId?: string;
  recordingAccount?: string;
  authProfileIdSource?: "auto" | "user";
  provider: string;
  modelId: string;
  requestedModelId?: string | null;
  fallbackActive?: boolean;
  fallbackReason?: string | null;
  delegationCapability?: DelegationCapability;
  degradedReason?: string | null;
  supportsTurnScopedToolRestrictions?: boolean;
  expectedSessionRuntimeOwnership?: {
    model: "native";
    auth: "native" | "host";
    modelRef?: ModelRef;
  };
  captureRuntimeArtifact?: boolean;
  expectedRuntimeArtifact?: AgentHarnessRuntimeArtifactBinding;
  runtimePlan?: AgentRuntimePlan;
  observeToolTerminal?: (observation: {
    toolCallId?: string;
    toolName: string;
    arguments?: unknown;
    result?: unknown;
    meta?: string;
    executionStarted?: boolean;
    replaySafe?: boolean;
    outcome: "success" | "failure";
    failure?: Omit<ToolErrorSummary, "toolName" | "meta" | "mutatingAction">;
    nativeMutation?: {
      mutatingAction: boolean;
      replaySafe: boolean;
    };
    ownerMutation?: {
      ownerKey: string;
    };
  }) => {
    lastToolError?: ToolErrorSummary;
    executionStarted: boolean;
    executedArguments?: Record<string, unknown>;
    sideEffectEvidence: boolean;
    effectReceipt: ToolEffectReceipt;
  };
  agentHarnessCompletionScope?: AgentHarnessCompletionScope;
  inputAttachmentMedia?: RunEmbeddedAgentParams["media"];
  trajectoryRecorder?: EmbeddedRunAttemptTrajectoryRecorder | null;
  onToolOutcome?: ToolOutcomeObserver;
  /** Reports whether a tool call may have changed something, decided where its real arguments are known. */
  onToolEffect?: (toolCallId: string, possible: boolean) => void;
  isTurnTainted?: () => boolean;
  onAttemptTimeoutArmed?: () => void;
  onAttemptDeadlineChanged?: (deadline: CommandQueueTaskDeadline) => void;
  onAttemptTimeout?: (reason: Error) => void;
  onAttemptAbort?: () => void;
  onSettledTurn?: (
    attempt: EmbeddedRunAttemptResult,
    captureContext: () => Promise<EmbeddedRunAttemptResult["settledTurnFinalizationContext"]>,
  ) => Promise<void>;
  onDeferredLifecycleOwner?: (owner: DeferredEmbeddedRunLifecycleOwner) => void;
  onDeferredLifecycleAbort?: (reason?: "user_abort" | "restart" | "superseded") => void;
  pluginRuntimeRefreshPending?: () => boolean;
  registerPluginRuntimeRefreshConsumer?: (isCurrent: () => boolean) => void;
  pluginRuntimeRefreshMessages?: AgentMessage[];
  pluginRuntimeRefreshUserPrompt?: string;
  continuation?: {
    prompt: string;
    messages: AgentMessage[];
  };
  permissionChange?: {
    readonly owner: object;
    readonly baseExecOverrides: Readonly<NonNullable<RunEmbeddedAgentParams["execOverrides"]>>;
    readonly fullAccessConsentSessionId?: string;
    readonly notice?: string;
    request: (
      mode: NonNullable<RunEmbeddedAgentParams["permissionMode"]> | null,
    ) => Promise<boolean>;
    applied: () => boolean;
    recordApplied: (mode: NonNullable<RunEmbeddedAgentParams["permissionMode"]> | null) => void;
  };
  allocateToolOutcomeOrdinal?: (toolCallId?: string) => number;
  model: Model & { requestTimeoutMs?: number };
  authStorage: AuthStorage;
  authProfileStore: AuthProfileStore;
  toolAuthProfileStore?: AuthProfileStore;
  modelRegistry: ModelRegistry;
  thinkLevel: ThinkLevel;
  requestedThinkLevel?: ThinkLevel;
  fastMode?: EmbeddedRunFastModeParam;
  fastModeAuto?: boolean;
  beforeAgentFinalizeRevisionAttempts?: number;
  maxBeforeAgentFinalizeRevisions?: number;
};

export type EmbeddedRunThinking =
  | { kind: "resolved"; level: ThinkLevel }
  | { kind: "native"; requestedLevel?: ThinkLevel };

export type NativeAwareEmbeddedRunAttemptParams =
  | EmbeddedRunAttemptParams
  | (Omit<EmbeddedRunAttemptParams, "thinkLevel" | "expectedSessionRuntimeOwnership"> & {
      expectedSessionRuntimeOwnership: NonNullable<
        EmbeddedRunAttemptParams["expectedSessionRuntimeOwnership"]
      > & { model: "native"; auth: "native" };
      thinkLevel?: ThinkLevel;
    });

export type EmbeddedRunAttemptInternalResult = EmbeddedRunAttemptResult & {
  providerRetryMaxWindowMs?: number;
};

export type EmbeddedRunAttemptResult = {
  agentTerminal?: AgentTerminalSnapshot;
  inputAlreadyDelivered?: true;
  cyberAccessProgram?: "standard" | "daybreak_blue" | "daybreak_red";
  cyberAccessProgramFallback?: AccessProgramFallback;
  cyberAccessProgramRepair?: {
    previous: "standard" | "daybreak_blue" | "daybreak_red";
    program: "standard" | "daybreak_blue" | "daybreak_red";
  };
  terminal: AgentRunAttemptTerminal;
  preparedTerminalReply?: PreparedAgentRunTerminalReply;
  sandboxRuntime?: ReturnType<typeof resolveSandboxRuntimeStatus>;
  assistantTranscriptOwned?: boolean;
  assistantTranscriptIdempotencyKey?: string;
  contextEngineTerminalAnchor?: import("../../../config/sessions/transcript-entry-anchor.js").TranscriptEntryAnchor;
  requestBoundaryCompacted?: true;
  engineCompactionRequested?: true;
  boundarySummaryFailure?: FailoverError;
  sessionIdUsed: string;
  sessionFileUsed?: string;
  diagnosticTrace?: DiagnosticTraceContext;
  agentHarnessId?: string;
  modelAttempt?: AgentRuntimeModelAttempt;
  runtimeModelSelection?: ModelRef;
  authBindingFingerprint?: string;
  runtimeArtifact?: AgentHarnessRuntimeArtifactBinding;
  agentHarnessResultClassification?: "empty" | "reasoning-only" | "planning-only";
  promptTimeoutOutcome?: {
    message?: string;
    replayInvalid?: boolean;
    livenessState?: EmbeddedRunLivenessState;
    timeoutPhase?: AgentRunTimeoutPhase;
    providerStarted?: boolean;
  };
  codexAppServerFailure?: {
    kind:
      | "client_closed_before_turn_completed"
      | "turn_settlement_timeout"
      | "turn_completion_idle_timeout";
    turnWatchTimeoutKind?: "progress" | "completion" | "terminal";
    transport: "stdio" | "unix" | "websocket";
    threadId?: string;
    turnId?: string;
    replaySafe: boolean;
    replayBlockedReason?:
      | "assistant_output"
      | "tool_activity"
      | "potential_side_effect"
      | "active_item";
    diagnostics?: {
      transportError?: string;
      idleMs?: number;
      timeoutMs?: number;
      lastActivityReason?: string;
      lastNotificationMethod?: string;
      lastNotificationItemId?: string;
      lastNotificationItemType?: string;
      lastNotificationItemRole?: string;
      lastAssistantTextPreview?: string;
      activeAppServerTurnRequests?: number;
      activeTurnItemCount?: number;
      terminalTurnNotificationQueued?: boolean;
      completionIdleWatchArmed?: boolean;
      assistantCompletionIdleWatchArmed?: boolean;
      terminalIdleWatchArmed?: boolean;
    };
  };
  bootstrapPromptWarningSignaturesSeen?: string[];
  bootstrapPromptWarningSignature?: string;
  systemPromptReport?: SessionSystemPromptReport;
  finalPromptText?: string;
  modelIterations?: number;
  providerRetryMaxRetries?: number;
  providerRequestTimeoutExplicit?: boolean;
  providerRetryMaxDelayMs?: number;
  messagesSnapshot: AgentMessage[];
  pluginRuntimeRefreshMessages?: AgentMessage[];
  settledTurnFinalizationContext?:
    | { readonly source: "openclaw-transcript"; readonly messages: readonly AgentMessage[] }
    | { readonly source: "harness"; readonly data: unknown }
    | { readonly source: "unavailable" };
  beforeAgentFinalizeRevisionReason?: string;
  finalPresentation?: MessagePresentation;
  assistantTexts: string[];
  textToolCallAttempt?: boolean;
  textToolCallName?: string;
  preparedReplyMedia?: import("../../../auto-reply/reply/reply-media-paths.js").PreparedReplyMedia;
  latestMcpAppChannelView?: McpAppChannelView;
  latestMcpConnectAction?: McpConnectAction;
  lastAssistantTextMessageIndex?: number;
  toolMetas: Array<{
    toolName: string;
    toolCallId?: string;
    meta?: string;
    replaySafe?: boolean;
    isError?: boolean;
    terminate?: boolean;
    asyncStarted?: boolean;
    asyncTaskRunId?: string;
    asyncTaskId?: string;
    codeModeSuspended?: boolean;
  }>;
  acceptedSessionSpawns?: AcceptedSessionSpawn[];
  requesterContinuationSettled?: true;
  runtimeContinuationStarted?: boolean;
  lastAssistant: AssistantHistoryMessage | undefined;
  currentAttemptAssistant?: AssistantHistoryMessage | undefined;
  currentAttemptCompletedAssistant?: AssistantHistoryMessage | undefined;
  hasSuccessfulModelResponse?: boolean;
  lastToolError?: ToolErrorSummary;
  didSendViaMessagingTool: boolean;
  didDeliverSourceReplyViaMessageTool?: boolean;
  sourceReplyDelivered?: true;
  sourceReplyDeliveryState?: ReplyDeliveryState;
  didSendDeterministicApprovalPrompt?: boolean;
  messagingToolSentTexts: string[];
  messagingToolSentMediaUrls: string[];
  messagingToolSentTargets: MessagingToolSend[];
  messagingToolSourceReplyPayloads?: MessagingToolSourceReplyPayload[];
  toolMediaUrls?: string[];
  hostOwnedToolMediaUrls?: string[];
  inspectedImageUrls?: string[];
  toolAudioAsVoice?: boolean;
  toolTrustedLocalMedia?: boolean;
  hasToolMediaBlockReply?: boolean;
  successfulCronAdds?: number;
  cloudCodeAssistFormatError: boolean;
  contextTokens?: number;
  contextTokensSource?: "runtime" | "runtime-configured" | "resolved";
  attemptUsage?: NormalizedUsage;
  promptCache?: ContextEnginePromptCacheInfo;
  contextBudgetStatus?: SessionContextBudgetStatus;
  compactionCount?: number;
  compactionTokensAfter?: number;
  clientToolCalls?: Array<{ name: string; params: Record<string, unknown> }>;
  yieldDetected?: boolean;
  yieldAcknowledgment?: string;
  yieldMessageWaitRegistered?: boolean;
  yieldExecWakeArmed?: boolean;
  codeModeEngaged?: boolean;
  assistantTurns?: number;
  bridgeCalls?: {
    search: number;
    describe: number;
    call: number;
  };
  replayMetadata: EmbeddedRunReplayMetadata;
  currentAttemptReplayMetadata?: EmbeddedRunReplayMetadata;
  itemLifecycle: {
    startedCount: number;
    completedCount: number;
    activeCount: number;
  };
  setTerminalLifecycleMeta?: (meta: {
    replayInvalid?: boolean;
    livenessState?: EmbeddedRunLivenessState;
    stopReason?: string;
    yielded?: boolean;
    timeoutPhase?: AgentRunTimeoutPhase;
    providerStarted?: boolean;
    aborted?: boolean;
  }) => void;
};
