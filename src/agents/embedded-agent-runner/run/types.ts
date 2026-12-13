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
  /** Final assistant text captured for the run-completed diagnostic event; gated before export. */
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

/** Host-owned trajectory recorder supplied to plugin harnesses for attempt-local runtime events. */
export type EmbeddedRunAttemptTrajectoryRecorder = {
  recordEvent: (type: string, data?: Record<string, unknown>) => void;
  flush: () => Promise<void>;
};

export type EmbeddedRunAttemptParams = EmbeddedRunAttemptBase & {
  /** The detached source prefix; unlike a side question this never replays a prepared transport. */
  memoryFlushPin?: import("../session-fork-request.js").SessionForkPin & {
    dispatcher?: "tool-search" | "code-mode";
  };
  /** Resume an admitted turn's history without re-admitting its original input after steering. */
  replayCurrentTranscript?: true | "with_tool_failure_instruction";
  afterRepetition?: true;
  /** Set only by prompt admission after validating an already-delivered input. */
  inputAlreadyDelivered?: true;
  /** Transport hooks follow the current endpoint without changing admitted request policy. */
  transportConfig?: RunEmbeddedAgentParams["config"];
  modelCallSequence?: { value: number };
  projectMemoryBudget?: import("../../../plugins/project-memory-budget.js").ProjectMemoryBudget;
  /** Recomputed by the host for this attempt; never inherited from the requesting turn. */
  githubPublicationAvailable?: boolean;
  disableToolSearch?: true;
  /** Recovery checkpoints preserve their input until memory extraction finishes. */
  compactionForbidden?: boolean;
  sessionReadScopeKey?: string;
  admittedRunContext: NonNullable<RunEmbeddedAgentParams["admittedRunContext"]>;
  /** Looks up move destinations under the admitted requester when the harness offers session_project. */
  prepareSessionProjectGuidance?: () => Promise<string | undefined>;
  sessionProjectMoveEligible?: boolean;
  /**
   * Run-owned start timestamp captured by the embedded-run orchestrator before
   * admission. Flows onto the queue handle so recovery can project the active
   * run's authoritative start time instead of the session's subagent first-run.
   */
  startedAtMs?: number;
  /** Explicit session owner captured before fallback agent resolution. */
  contextEngineAgentId?: string;
  /** Host-resolved sandbox snapshot for plugin harness tool construction. */
  sandbox?: SandboxContext | null;
  /** Host-created authority available only after harness selection. */
  hostCapabilities?: import("../../harness/host-capability-types.js").AgentHarnessHostCapabilities;
  /** Sticky operation identity used to suppress ordinary retry and hook policy. */
  operation?: "attempt" | "settled-tool-finalization";
  /** Core-prepared fact that explicit requester/config policy restricts plugin-native tools. */
  pluginHarnessToolPolicyRestricted?: boolean;
  /** Requester policy prepared by core; turn-specific tool restrictions still apply. */
  preparedWebSearchPolicy?: {
    allowed: boolean;
    persistentAllowed: boolean;
    /** Core binds the policy to this tuple; optional for existing SDK callers. */
    modelRef?: ModelRef;
    /** Exact requester reads used during preparation; absence preserves existing SDK callers. */
    requesterFacts?: import("../../subagents/spawn/subagent-session-store.js").SessionCapabilitySnapshot[];
  };
  /** Host-prepared policy lifetime; turn-scoped policy can still allow every native tool. */
  pluginHarnessToolPolicyScope?: "conversation" | "turn";
  /** Audited exact denies that the plugin harness must enforce against native equivalents. */
  pluginHarnessToolPolicySafeDeniedTools?: readonly string[];
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  preparedTtsPreferences?: import("../../../tts/tts-preferences.js").PreparedTtsPreferences;
  /** Active file-backed artifact target resolved by the run/session target seam. */
  sessionFile: string;
  initialReplayState?: EmbeddedRunReplayState;
  /** Pluggable context engine for ingest/assemble/compact lifecycle. */
  contextEngine?: ContextEngine;
  /** Native model context window before session or operator caps are applied. */
  modelContextWindow?: number;
  /** Per-model contextTokens cap authored by the operator; absent when none was authored. */
  authoredContextTokenCap?: number;
  /** Source metadata for the resolved model context budget. */
  contextWindowInfo?: ContextWindowInfo;
  /** Resolved API key for this run when runtime auth did not replace it. */
  resolvedApiKey?: string;
  /** Auth profile resolved for this attempt's provider/model call. */
  authProfileId?: string;
  /** Source for the resolved auth profile (user-locked or automatic). */
  authProfileIdSource?: "auto" | "user";
  provider: string;
  modelId: string;
  /** Operator-requested or initial model id before any fallback resolution. */
  requestedModelId?: string | null;
  /** True when this attempt is running after a model fallback decision. */
  fallbackActive?: boolean;
  /** Concrete fallback reason that selected this attempt, when known. */
  fallbackReason?: string | null;
  /** Whether this attempt may start or redirect work to another agent/task. */
  delegationCapability?: DelegationCapability;
  /** Concrete degraded-runtime reason for this attempt, when known. */
  degradedReason?: string | null;
  /** Actual embedded harness declaration, supplied by its invocation owner. */
  supportsTurnScopedToolRestrictions?: boolean;
  /** Non-authorizing expectation; the harness must verify its current private binding. */
  expectedSessionRuntimeOwnership?: {
    model: "native";
    auth: "native" | "host";
    /** Host-prepared credentials must still target this exact native tuple at inference. */
    modelRef?: ModelRef;
  };
  /** Capture a local harness implementation only for setup/verified continuations. */
  captureRuntimeArtifact?: boolean;
  /** Exact implementation that must own the attempt before it creates a native thread. */
  expectedRuntimeArtifact?: AgentHarnessRuntimeArtifactBinding;
  /** OpenClaw-owned runtime policy prepared by the orchestrator for this attempt. */
  runtimePlan?: AgentRuntimePlan;
  /** Reports terminal tool facts to the host-owned attempt outcome accumulator. */
  observeToolTerminal?: (observation: {
    toolCallId?: string;
    toolName: string;
    arguments?: unknown;
    /** Original host result or error; public fields cannot supply effect provenance. */
    result?: unknown;
    meta?: string;
    executionStarted?: boolean;
    /** Exact-instance replay classification resolved by the host tool catalog. */
    replaySafe?: boolean;
    outcome: "success" | "failure";
    failure?: Omit<ToolErrorSummary, "toolName" | "meta" | "mutatingAction">;
    /** Protocol-owned mutation facts for native tools that do not use OpenClaw definitions. */
    nativeMutation?: {
      mutatingAction: boolean;
      replaySafe: boolean;
    };
    /** Concrete plugin owner; the terminal observer derives mutation facts from executed args. */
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
  /** Host-issued scope for harness-owned child completion. */
  agentHarnessCompletionScope?: AgentHarnessCompletionScope;
  /** Host-only originals retained across native image projection. */
  inputAttachmentMedia?: RunEmbeddedAgentParams["media"];
  /** Storage-aware trajectory recorder owned by the OpenClaw host. */
  trajectoryRecorder?: EmbeddedRunAttemptTrajectoryRecorder | null;
  /** Live observer called after wrapped tool outcomes are recorded. */
  onToolOutcome?: ToolOutcomeObserver;
  /** Reads the sticky untrusted-content flag for the current user turn. */
  isTurnTainted?: () => boolean;
  /** Shipped harness notification; core uses onAttemptDeadlineChanged for queue ownership. */
  onAttemptTimeoutArmed?: () => void;
  /** Hands the lane an authoritative deadline, never a progress-idle estimate. */
  onAttemptDeadlineChanged?: (deadline: CommandQueueTaskDeadline) => void;
  /** Signals that this attempt's timeout has fired and must unwind promptly. */
  onAttemptTimeout?: (reason: Error) => void;
  /** Signals an explicit cancellation through the active native run handle. */
  onAttemptAbort?: () => void;
  /** Called before attempt cleanup; only core decides whether to request verified context. */
  onSettledTurn?: (
    attempt: EmbeddedRunAttemptResult,
    captureContext: () => Promise<EmbeddedRunAttemptResult["settledTurnFinalizationContext"]>,
  ) => Promise<void>;
  onDeferredLifecycleOwner?: (owner: DeferredEmbeddedRunLifecycleOwner) => void;
  onDeferredLifecycleAbort?: (reason?: "user_abort" | "restart" | "superseded") => void;
  /** Host-requested runtime replacement takes effect after the current tool batch is persisted. */
  pluginRuntimeRefreshPending?: () => boolean;
  /** Registers the exact attempt owner able to stop before another model request. */
  registerPluginRuntimeRefreshConsumer?: (isCurrent: () => boolean) => void;
  /** Completed native attempt results excluded by the original admission read fence. */
  pluginRuntimeRefreshMessages?: AgentMessage[];
  /**
   * Set on a plugin-runtime refresh continuation: the logical turn's user prompt.
   * Prompt hooks see it instead of the synthetic continuation prompt, and turn-start
   * work (next-turn injections, agent_turn_prepare) is not repeated.
   */
  pluginRuntimeRefreshUserPrompt?: string;
  /** Host-owned same-turn recovery context; never a new user turn or execution authority. */
  continuation?: {
    /** Original current request, retained outside bounded historical projections. */
    prompt: string;
    /** Settled attempt snapshots, in order, including completed tool calls and results. */
    messages: AgentMessage[];
  };
  /** Run-owned permission changes survive native attempt replacement, never user cancellation. */
  permissionChange?: {
    readonly owner: object;
    readonly baseExecOverrides: Readonly<NonNullable<RunEmbeddedAgentParams["execOverrides"]>>;
    readonly fullAccessConsentSessionId?: string;
    readonly notice?: string;
    request: (
      mode: NonNullable<RunEmbeddedAgentParams["permissionMode"]> | null,
    ) => Promise<boolean>;
    /** False means a newer permission request superseded this prepared attempt. */
    applied: () => boolean;
    recordApplied: (mode: NonNullable<RunEmbeddedAgentParams["permissionMode"]> | null) => void;
  };
  /** Supplies run-global model-call ordering for parallel tool outcomes. */
  allocateToolOutcomeOrdinal?: (toolCallId?: string) => number;
  model: Model & { requestTimeoutMs?: number };
  authStorage: AuthStorage;
  /** Auth profile store already resolved during startup for this attempt. */
  authProfileStore: AuthProfileStore;
  /**
   * Full auth profile store for OpenClaw tool availability.
   * Plugin-owned harnesses may scope `authProfileStore` to model transport credentials.
   */
  toolAuthProfileStore?: AuthProfileStore;
  modelRegistry: ModelRegistry;
  thinkLevel: ThinkLevel;
  /** On host-prepared plugin routes, the admitted effort before host defaults or retry adjustments. */
  requestedThinkLevel?: ThinkLevel;
  fastMode?: EmbeddedRunFastModeParam;
  /** True when this attempt is running the auto fast-mode policy. */
  fastModeAuto?: boolean;
  beforeAgentFinalizeRevisionAttempts?: number;
  maxBeforeAgentFinalizeRevisions?: number;
};

/** Host-private thinking decision, captured before dispatch and retained on retries. */
export type EmbeddedRunThinking =
  | { kind: "resolved"; level: ThinkLevel }
  | { kind: "native"; requestedLevel?: ThinkLevel };

/** Internal native-aware carrier; the shipped concrete attempt type stays unchanged. */
export type NativeAwareEmbeddedRunAttemptParams =
  | EmbeddedRunAttemptParams
  | (Omit<EmbeddedRunAttemptParams, "thinkLevel" | "expectedSessionRuntimeOwnership"> & {
      expectedSessionRuntimeOwnership: NonNullable<
        EmbeddedRunAttemptParams["expectedSessionRuntimeOwnership"]
      > & { model: "native"; auth: "native" };
      thinkLevel?: ThinkLevel;
    });

export type ModelWatchdogTimeout = {
  timeoutKind: "first_sse_event" | "stream_creation" | "stream_idle" | "stream_no_progress";
  timeoutMs: number;
  timeoutCallId: string;
};

export type EmbeddedRunAttemptResult = {
  initiatingTimeout?: ModelWatchdogTimeout;
  /** Captured by the current attempt's agent_end owner; never carried across retries. */
  agentTerminal?: AgentTerminalSnapshot;
  /** Exact historical input acknowledged without another model turn. */
  inputAlreadyDelivered?: true;
  cyberAccessProgram?: "standard" | "daybreak_blue" | "daybreak_red";
  cyberAccessProgramFallback?: AccessProgramFallback;
  cyberAccessProgramRepair?: {
    previous: "standard" | "daybreak_blue" | "daybreak_red";
    program: "standard" | "daybreak_blue" | "daybreak_red";
  };
  terminal: AgentRunAttemptTerminal;
  preparedTerminalReply?: PreparedAgentRunTerminalReply;
  /** Prepared policy that explains unavailable tools without another session read. */
  sandboxRuntime?: ReturnType<typeof resolveSandboxRuntimeStatus>;
  /** True when the runtime made the authoritative final-assistant transcript decision. */
  assistantTranscriptOwned?: boolean;
  /** Exact idempotency key for the runtime-owned final-assistant transcript row. */
  assistantTranscriptIdempotencyKey?: string;
  /** Host-private terminal identity used to close the accepted transcript turn. */
  contextEngineTerminalAnchor?: import("../../../config/sessions/transcript-entry-anchor.js").TranscriptEntryAnchor;
  /** The request boundary committed a compaction and stopped the attempt to continue from it. */
  requestBoundaryCompacted?: true;
  /** The context engine asked for a compaction at that boundary; recovery runs it before continuing. */
  engineCompactionRequested?: true;
  sessionIdUsed: string;
  sessionFileUsed?: string;
  diagnosticTrace?: DiagnosticTraceContext;
  agentHarnessId?: string;
  /** Current physical model attempt; replaced from the prepared runtime plan at the boundary. */
  modelAttempt?: AgentRuntimeModelAttempt;
  /** Native owner's selected tuple, distinct from response/billing model attribution. */
  runtimeModelSelection?: ModelRef;
  /** Exact credential material fingerprint reported by a harness-owned auth boundary. */
  authBindingFingerprint?: string;
  /** Exact local implementation used by a plugin-owned harness attempt. */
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
      // Published harness result contract: older plugins may still report idle-watch failures.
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
  /** Exact provider-response count when the harness can observe model iterations directly. */
  modelIterations?: number;
  /** Saved provider retry setting resolved by the prepared session owner. */
  providerRetryMaxRetries?: number;
  /** Explicit provider/session request timeouts retain their configured retry policy. */
  providerRequestTimeoutExplicit?: boolean;
  /** Saved retry.provider.maxRetryDelayMs from the same owner; 0 disables the cap. */
  providerRetryMaxDelayMs?: number;
  messagesSnapshot: AgentMessage[];
  pluginRuntimeRefreshMessages?: AgentMessage[];
  /** Owner-eligible settled finalization, with frozen evidence or an unavailable projection. */
  settledTurnFinalizationContext?:
    | { readonly source: "openclaw-transcript"; readonly messages: readonly AgentMessage[] }
    | { readonly source: "harness"; readonly data: unknown }
    | { readonly source: "unavailable" };
  beforeAgentFinalizeRevisionReason?: string;
  /** Presentation accepted for this attempt's ordinary final, never evidence of completion. */
  finalPresentation?: MessagePresentation;
  assistantTexts: string[];
  /** The final reply imitates a call without a native call; only an available tool can be retried. */
  textToolCallAttempt?: boolean;
  textToolCallName?: string;
  /** Immutable delivery facts prepared before a remote harness releases its file reader. */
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
    /** Producer-recorded: this exec result parked a Code Mode run (status "waiting"). */
    codeModeSuspended?: boolean;
  }>;
  acceptedSessionSpawns?: AcceptedSessionSpawn[];
  /** Core successfully settled this requester's explicit yield in the registry. */
  requesterContinuationSettled?: true;
  /** This attempt accepted work whose future output has a runtime-owned delivery path. */
  runtimeContinuationStarted?: boolean;
  lastAssistant: AssistantHistoryMessage | undefined;
  /**
   * Omission preserves the legacy `lastAssistant` fallback; explicit `undefined`
   * means this attempt produced no assistant response.
   */
  currentAttemptAssistant?: AssistantHistoryMessage | undefined;
  /** Completed message_end snapshot owned by this model attempt. */
  currentAttemptCompletedAssistant?: AssistantHistoryMessage | undefined;
  /** A real model response completed successfully during this attempt, before any later failure. */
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
  /**
   * Native artifacts produced and owned by the harness, never model-selected
   * dynamic-tool output. Core validates this as a subset of toolMediaUrls.
   */
  hostOwnedToolMediaUrls?: string[];
  /** Images automatically projected from tool inspection, not generated artifacts. */
  inspectedImageUrls?: string[];
  toolAudioAsVoice?: boolean;
  toolTrustedLocalMedia?: boolean;
  hasToolMediaBlockReply?: boolean;
  successfulCronAdds?: number;
  cloudCodeAssistFormatError: boolean;
  /** Effective context window reported by the harness during this attempt. */
  contextTokens?: number;
  /** Whether the harness observed the window or carried prepared resolution forward. */
  contextTokensSource?: "runtime" | "runtime-configured" | "resolved";
  attemptUsage?: NormalizedUsage;
  promptCache?: ContextEnginePromptCacheInfo;
  contextBudgetStatus?: SessionContextBudgetStatus;
  compactionCount?: number;
  compactionTokensAfter?: number;
  /**
   * Client tool calls detected during this attempt (OpenResponses hosted
   * tools), in the order the underlying LLM emitted them. Field is
   * `undefined` when no client tools were called so existing truthiness
   * checks across the runner pipeline (`attempt.clientToolCalls ? ...`)
   * keep their meaning. When set, the array always has at least one entry.
   */
  clientToolCalls?: Array<{ name: string; params: Record<string, unknown> }>;
  /** True when sessions_yield tool was called during this attempt. */
  yieldDetected?: boolean;
  /** Explicit user-facing waiting status supplied to sessions_yield. */
  yieldAcknowledgment?: string;
  /** The registry accepted this attempt's explicit incoming-message wait. */
  yieldMessageWaitRegistered?: boolean;
  /** This attempt's sessions_yield armed background commands whose exit resumes the session. */
  yieldExecWakeArmed?: boolean;
  /**
   * True when code mode owned this attempt's model tool surface. Absent means
   * the harness did not report engagement (treated as not engaged), which is
   * how config-enabled code mode stays visible as a no-op on harness routes.
   */
  codeModeEngaged?: boolean;
  /** Completed assistant round trips observed during this attempt. */
  assistantTurns?: number;
  /** Inner bridge call counts from this attempt's tool-search/code-mode catalog. */
  bridgeCalls?: {
    search: number;
    describe: number;
    call: number;
  };
  replayMetadata: EmbeddedRunReplayMetadata;
  /**
   * Replay metadata for this attempt before prior session state is accumulated.
   * Older harnesses may omit it and retain conservative cumulative retry gating.
   */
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
