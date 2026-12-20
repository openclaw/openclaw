import type { ProviderStateScope } from "@openclaw/ai/internal/runtime";
import type { ReasoningStreamPayload } from "../../../auto-reply/get-reply-options.types.js";
import type { ReplyPayload } from "../../../auto-reply/reply-payload.js";
import type { VerifiedDiscordRequesterSource } from "../../../channels/inbound-event/verified-requester-source.js";
import type { SessionDeliveryState } from "../../../config/sessions/types.js";
import type { CronRuntimeAuthority } from "../../../cron/runtime-authority.js";
import type { CronScheduledToolCallerOrigin } from "../../../cron/scheduled-tool-policy.js";
import type { CronCreatorAuthorityCapability } from "../../../gateway/cron-creator-authority-grant.types.js";
import type { CommandQueueEnqueueFn } from "../../../process/command-queue.types.js";
import type { ToolGrant } from "../../../shared/tool-grant.js";
import type { ExplicitSkillSelection } from "../../../skills/types.js";
import type { MemoryFlushToolRunContext } from "../../agent-tools.memory-flush.types.js";
import type { AssistantErrorTranscript } from "../../assistant-error-transcript.js";
import type { ExecApprovalContinuationPromptRange } from "../../bash-tools.exec-approval-output.js";
import type { ExecElevatedDefaults, ExecToolDefaults } from "../../bash-tools.exec-types.js";
import type {
  AgentRunExecutionContext,
  AgentRunMessageContext,
  AgentRunChannelContext,
} from "../../command/execution-context.types.js";
import type { QueuedAgentRunParams } from "../../command/queued-run-params.types.js";
import type { AgentStreamParams, ClientToolDefinition } from "../../command/shared-types.js";
import type { ConversationRecallContext } from "../../conversation-recall.types.js";
import type {
  BlockReplyChunking,
  EmbeddedAgentEvent,
  ToolProgressDetailMode,
  ToolResultFormat,
} from "../../embedded-agent-subscribe.shared-types.js";
import type { ExecSessionDefaults } from "../../exec-defaults.js";
import type { ExpectedAgentHarnessRuntimeArtifact } from "../../harness/runtime-artifact.types.js";
import type { AgentInternalEvent } from "../../internal-events.js";
import type { CurrentInboundPromptContext } from "../../internal-runtime-context.js";
import type { PreparedModelThinkingCapability } from "../../model-catalog-lookup.js";
import type { ModelFallbackAvailability } from "../../model-fallback.types.js";
import type { ReplyDeliveryObserver } from "../../reply-completion.js";
import type { ResolvedToolPromptFinalizer } from "../../resolved-tool-prompt.types.js";
import type { AgentRunSessionTarget } from "../../run-session-target.types.js";
import type { EmbeddedRunTrigger } from "../../run-trigger.js";
import type { PromptMode } from "../../system-prompt.types.js";
import type { EmbeddedAgentExecutionPhaseInfo } from "../execution-phase.js";
import type { SessionForkRequest } from "../session-fork-request.js";
import type { BlockReplyFlushContext } from "../types.js";
import type { AuthProfileFailurePolicy } from "./auth-profile-failure-policy.types.js";
export type { CurrentInboundPromptContext } from "../../internal-runtime-context.js";

export type RunEmbeddedAgentParams = Pick<
  QueuedAgentRunParams,
  | "toolBindings"
  | "conversationRoutePeerId"
  | "conversationToolPolicy"
  | "memberRoleIds"
  | "permissionMode"
  | "sessionRoot"
  | "blindPrompt"
  | "modelSelectionLocked"
  | "authProfileIdSource"
  | "verboseLevel"
  | "reasoningLevel"
  | "trustedInternalHandoff"
  | "runtimePluginToolGrant"
  | "silentReplyPromptMode"
  | "enforceFinalTag"
  | "silentExpected"
  | "terminalReplyExpectation"
  | "suppressTranscriptOnlyAssistantPersistence"
  | "skillLibraryAuthoring"
> & {
  /** Exact source facts for a live interactive run; never persisted. */
  verifiedDiscordSource?: VerifiedDiscordRequesterSource;
  /** Settles the session's initial workspace attribution before tools can act. */
  awaitSessionDiffBaseline?: () => Promise<void>;
  memoryAudience?: import("../../../plugins/memory-provider-types.js").MemoryAudience;
  sessionPersistence?: "durable" | "detached";
  promptCacheKeepWarm?: import("../../../config/sessions/types.js").SessionEntry["promptCacheKeepWarm"];
  providerStateScope?: ProviderStateScope;
  sessionTarget?: AgentRunSessionTarget;
  promptCacheKey?: string;
  sandboxSessionKey?: string;
  sandboxAgentId?: string;
  trigger?: EmbeddedRunTrigger;
  scheduledRuntimeAuthority?: CronRuntimeAuthority;
  scheduledRuntimeAuthorityRecoveryRequired?: boolean;
  memoryFlushWritePath?: string;
  memoryFlushTools?: MemoryFlushToolRunContext;
  initialTurnTainted?: boolean;
  messageTo?: string;
  messageThreadId?: string | number;
  isCanonicalWorkspace?: boolean;
  chatId?: string;
  currentMessagingTarget?: string;
  hasRepliedRef?: { value: boolean };
  disableMessageTool?: boolean;
  progressCardVisibleInChat?: boolean;
  swarmCollector?: boolean;
  swarmOutputSchema?: Record<string, unknown>;
  codeModeOverride?: boolean | "auto";
  modelRun?: boolean;
  retryConnectionErrors?: boolean;
  retryTransientErrors?: boolean;
  disableTrajectory?: boolean;
  promptMode?: PromptMode;
  forceMessageTool?: boolean;
  allowGatewaySubagentBinding?: boolean;
  /** @deprecated Use sessionTarget plus sessionId/sessionKey/agentId for runtime identity. */
  sessionFile?: string;
  requireWorkspaceOnly?: true;
  runtimeContextFragments?: import("../../internal-runtime-context.js").RuntimeContextFragment[];
  finalizePromptForResolvedTools?: ResolvedToolPromptFinalizer;
  currentInboundContext?: CurrentInboundPromptContext;
  explicitSkillSelections?: ExplicitSkillSelection[];
  clientTools?: ClientToolDefinition[];
  provider?: string;
  contextTokenBudget?: number;
  modelThinkingCapability?: PreparedModelThinkingCapability;
  modelFallbacksOverride?: string[];
  modelFallbackAvailability?: ModelFallbackAvailability;
  agentHarnessId?: string;
  agentHarnessRuntimeOverride?: string;
  expectedAgentHarnessRuntimeArtifact?: ExpectedAgentHarnessRuntimeArtifact;
  allowAuthProfileFallback?: boolean;
  toolResultFormat?: ToolResultFormat;
  toolProgressDetail?: ToolProgressDetailMode;
  bootstrapContextMode?: "full" | "lightweight";
  toolsAllow?: ToolGrant;
  toolExecutionAllow?: readonly string[];
  sessionForkRequest?: SessionForkRequest;
  cronCreatorAuthorityCapability?: CronCreatorAuthorityCapability;
  cronCreatorAuthorityUnavailableReason?: "queued-local-operator";
  execSession?: ExecSessionDefaults;
  sessionPromptDelivery?: SessionDeliveryState;
  execOverrides?: Pick<
    ExecToolDefaults,
    | "host"
    | "mode"
    | "security"
    | "ask"
    | "node"
    | "nodeCwd"
    | "notifyOnExit"
    | "notifyOnExitEmptySuccess"
  >;
  bashElevated?: ExecElevatedDefaults;
  execApprovalContinuationPromptRange?: ExecApprovalContinuationPromptRange;
  execApprovalContinuationTranscriptPromptRange?: ExecApprovalContinuationPromptRange;
  conversationRecall?: ConversationRecallContext;
  onExecutionStarted?: (info?: { lifecycleGeneration?: string; backend?: string }) => unknown;
  onExecutionPhase?: (info: EmbeddedAgentExecutionPhaseInfo) => void;
  onLaneWait?: (info: { waitMs: number; queuedAhead: number; waiting?: boolean }) => void;
  onRunProgress?: (info: {
    reason: string;
    provider?: string;
    model?: string;
    backend?: string;
  }) => void;
  onSessionIdChanged?: (sessionId: string) => void;
  shouldEmitToolResult?: () => boolean;
  shouldEmitToolOutput?: () => boolean;
  onAssistantMessageStart?: (assistantMessageIndex?: number) => void | Promise<void>;
  onCommentaryText?: (payload: { itemId: string; text: string }) => void | Promise<void>;
  onBlockReplyFlush?: (context: BlockReplyFlushContext) => void | Promise<void>;
  resolveReplyDelivery?: ReplyDeliveryObserver;
  blockReplyBreak?: "text_end" | "message_end";
  blockReplyChunking?: BlockReplyChunking;
  onReasoningStream?: (payload: ReasoningStreamPayload) => void | Promise<void>;
  streamReasoningInNonStreamModes?: boolean;
  onReasoningEnd?: () => void | Promise<void>;
  onToolResult?: (payload: ReplyPayload) => void | Promise<void>;
  onAgentToolResult?: (event: { toolName: string; result: unknown; isError: boolean }) => void;
  onAutoCompactionSucceeded?: (count: number) => void;
  onAgentEvent?: (evt: EmbeddedAgentEvent) => void | Promise<void>;
  onToolStreamBoundary?: () => void | Promise<void>;
  deferTerminalLifecycle?: boolean;
  /** @deprecated Use deferTerminalLifecycle. */
  deferTerminalLifecycleEnd?: boolean;
  enqueue?: CommandQueueEnqueueFn;
  gitCoauthorPrompt?: string;
  internalEvents?: AgentInternalEvent[];
  streamParams?: AgentStreamParams;
  suppressLiveStreamOutput?: boolean;
  allowEmptyAssistantReplyAsSilent?: boolean;
  authProfileFailurePolicy?: AuthProfileFailurePolicy;
  cliBackendDispatch?: "subscription-auth";
  allowTransientCooldownProbe?: boolean;
  assistantErrorTranscript?: AssistantErrorTranscript;
  skipPreparedUserTurnMessage?: boolean;
  onUserMessagePersistenceInvalidated?: () => void;
} & AgentRunExecutionContext;

export type EmbeddedForegroundPromptContext = Pick<
  RunEmbeddedAgentParams,
  | "agentDir"
  | "sandboxAgentId"
  | "promptCacheKey"
  | "reasoningLevel"
  | "clientCaps"
  | "gatewayUiCommandTarget"
  | "toolBindings"
  | "trigger"
  | "messageTo"
  | "messageThreadId"
  | "conversationToolPolicy"
  | "memberRoleIds"
  | "isCanonicalWorkspace"
  | "chatId"
  | "currentMessagingTarget"
  | "disableMessageTool"
  | "progressCardVisibleInChat"
  | "conversationRecall"
  | "toolOverrides"
  | "permissionMode"
  | "execOverrides"
  | "skillsSnapshot"
  | "currentInboundEventKind"
  | "clientTools"
  | "disableTools"
  | "contextWindow"
  | "promptMode"
  | "forceMessageTool"
  | "allowGatewaySubagentBinding"
  | "extraSystemPrompt"
  | "extraSystemPromptTurnContext"
  | "sessionPromptDelivery"
  | "gitCoauthorPrompt"
  | "silentReplyPromptMode"
  | "ownerNumbers"
  | "runtimePluginToolGrant"
  | "inputProvenance"
  | "scheduledToolPolicy"
  | "modelThinkingCapability"
  | "modelFallbacksOverride"
> &
  AgentRunMessageContext &
  AgentRunChannelContext & {
    githubPublicationAvailable?: boolean;
    toolsAllow?: string[];
    agentId: string;
    workspaceDir: string;
    cwd?: string;
    sandboxSessionKey: string;
    cronCreatorCallerOrigin?: CronScheduledToolCallerOrigin;
  };
