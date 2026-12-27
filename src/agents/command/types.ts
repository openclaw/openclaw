import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { SessionPermissionMode } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { ConfiguredAcpTarget } from "../../acp/persistent-bindings.types.js";
import type { AgentInternalEvent } from "../../agents/internal-events.js";
import type { SpawnedRunMetadata } from "../../agents/spawned-context.js";
import type { PromptMode, SilentReplyPromptMode } from "../../agents/system-prompt.types.js";
import type {
  SourceReplyDeliveryMode,
  TaskSuggestionDeliveryMode,
} from "../../auto-reply/get-reply-options.types.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ContinuationTrigger } from "../../auto-reply/types.js";
import type { ChannelOutboundTargetMode } from "../../channels/plugins/types.public.js";
import type { ConversationEntry } from "../../gateway/agent-prompt.js";
import type { CronCreatorAuthorityCapability } from "../../gateway/cron-creator-authority-grant.types.js";
import type { GatewayUiCommandTarget } from "../../gateway/ui-command-target.types.js";
import type { ImageContent as LlmImageContent } from "../../llm/types.js";
import type { MediaFact } from "../../media/media-facts.js";
import type { PromptImageOrderEntry } from "../../media/prompt-image-order.js";
import type { PluginHookChannelContext } from "../../plugins/hook-types.js";
import type { RuntimePluginToolGrant } from "../../plugins/runtime/tool-grant.js";
import type { CommandLaneConfiguration } from "../../process/lanes.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { ToolGrant } from "../../shared/tool-grant.js";
import type { ExecApprovalContinuationPromptRange } from "../bash-tools.exec-approval-output.js";
import type { ExecElevatedDefaults } from "../bash-tools.exec-types.js";
import type { BootstrapContextRunKind } from "../bootstrap-mode.js";
import type { CliSessionBindingFacts } from "../cli-runner/session-binding.types.js";
import type { RuntimeContextFragment } from "../internal-runtime-context.js";
import type { ReplyExpectation } from "../reply-completion.js";
import type { RequesterOrigin } from "../requester-origin.js";
import type { ScheduledToolPolicyContext } from "../scheduled-tool-policy.js";
import type { TrustedSubagentCompletionHandoff } from "../subagents/announce/subagent-announce-handoff.js";
import type { AgentRunTranscriptContext } from "./execution-context.types.js";
import type { AgentStreamParams, ClientToolDefinition } from "./shared-types.js";

export type ImageContent = Pick<LlmImageContent, "type" | "data" | "mimeType">;

export type AgentRunContext = {
  messageChannel?: string;
  accountId?: string;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  currentChannelId?: string;
  chatId?: string;
  channelContext?: PluginHookChannelContext;
  currentThreadTs?: string;
  currentInboundAudio?: boolean;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  mcpRequesterProfileId?: string;
  replyToMode?: "off" | "first" | "all" | "batched";
  hasRepliedRef?: { value: boolean };
};

export type AgentCommandOpts = {
  message: string;
  clientConversation?: ConversationEntry[];
  transcriptMessage?: string;
  transcriptMedia?: UserTurnInput["media"];
  images?: ImageContent[];
  imageOrder?: PromptImageOrderEntry[];
  media?: MediaFact[];
  clientTools?: ClientToolDefinition[];
  agentId?: string;
  provider?: string;
  model?: string;
  modelFallbacksOverride?: string[];
  to?: string;
  sessionId?: string;
  sessionKey?: string;
  thinking?: string;
  thinkingOnce?: string;
  normalizeThinkingLevelOverride?: boolean;
  thinkingOnceClosest?: boolean;
  verbose?: string;
  verboseOnce?: string;
  json?: boolean;
  timeout?: string;
  deliver?: boolean;
  replyTo?: string;
  replyChannel?: string;
  replyAccountId?: string;
  threadId?: string | number;
  messageChannel?: string;
  messageProvider?: string;
  channel?: string;
  accountId?: string;
  runContext?: AgentRunContext;
  clientCaps?: string[];
  gatewayUiCommandTarget?: GatewayUiCommandTarget;
  toolBindings?: Readonly<Record<string, unknown>>;
  taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  approvalReviewerDeviceId?: string;
  bashElevated?: ExecElevatedDefaults;
  execApprovalContinuationPromptRange?: ExecApprovalContinuationPromptRange;
  execApprovalContinuationTranscriptPromptRange?: ExecApprovalContinuationPromptRange;
  senderIsOwner?: boolean;
  gitContributorProfileId?: string;
  allowModelOverride?: boolean;
  toolsAllow?: ToolGrant;
  /** Mode of a restricted session that sent this request; the run calls tools within it. */
  senderPermissionMode?: SessionPermissionMode;
  deferWorkspaceBootstrap?: true;
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  trustedInternalHandoff?: TrustedSubagentCompletionHandoff;
  toolsAllowIsDefault?: boolean;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  pinnedWidgetAuthoring?: boolean;
  requireExplicitMessageTarget?: boolean;
  cliSessionBindingFacts?: CliSessionBindingFacts;
  groupId?: SpawnedRunMetadata["groupId"];
  groupChannel?: SpawnedRunMetadata["groupChannel"];
  groupSpace?: SpawnedRunMetadata["groupSpace"];
  spawnedBy?: SpawnedRunMetadata["spawnedBy"];
  deliveryTargetMode?: ChannelOutboundTargetMode;
  bestEffortDeliver?: boolean;
  abortSignal?: AbortSignal;
  assertSourceCurrent?: import("../../auto-reply/command-owner-authority.js").CommandOwnerAssertion;
  assertTurnAdmissionCurrent?: () => void;
  operatorAuthority?: import("../admitted-run-context.js").AdmittedRunOperatorAuthority;
  requesterOrigin?: RequesterOrigin;
  toolPolicyCeilingOrigin?: RequesterOrigin;
  runtimePolicySessionKey?: string;
  lane?: string;
  swarmExecutionLane?: CommandLaneConfiguration;
  runId?: string;
  /** Structured lifecycle metadata for internally-triggered turns. */
  continuationTrigger?: ContinuationTrigger;
  /** When true, the run drains the pending continuation delegate queue after completion. */
  drainsContinuationDelegateQueue?: boolean;
  /** Inherited continuation trace context for this run. */
  traceparent?: string;
  lifecycleGeneration?: string;
  onExecutionStarted?: () => unknown;
  extraSystemPrompt?: string;
  extraSystemPromptTurnContext?: { start: number; text: string };
  silentReplyPromptMode?: SilentReplyPromptMode;
  bootstrapContextMode?: "full" | "lightweight";
  bootstrapContextRunKind?: BootstrapContextRunKind;
  internalEvents?: AgentInternalEvent[];
  runtimeContextFragments?: RuntimeContextFragment[];
  inputProvenance?: InputProvenance;
  sessionEffects?: "visible" | "internal";
  preserveUserFacingSessionModelState?: boolean;
  privateCompletion?: true;
  replyExpectation?: ReplyExpectation;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  disableMessageTool?: boolean;
  swarmCollector?: boolean;
  swarmOutputSchema?: Record<string, unknown>;
  codeModeOverride?: boolean | "auto";
  internalDeliverySuppressErrors?: boolean;
  skipInitialSessionTouch?: boolean;
  streamParams?: AgentStreamParams;
  fastMode?: FastMode;
  fastModeAutoOnSeconds?: number;
  workspaceDir?: SpawnedRunMetadata["workspaceDir"];
  cwd?: string;
  cleanupBundleMcpOnRunEnd?: boolean;
  cleanupMemoryOnRunEnd?: boolean;
  cleanupCliLiveSessionOnRunEnd?: boolean;
  oneShotCliRun?: boolean;
  local?: boolean;
  operatorDirectRoot?: boolean;
  allowGatewaySubagentBinding?: boolean;
  operationalRunInstance?: import("../admitted-run-context.js").OperationalRunInstanceRef;
  skillLibraryAuthoring?: import("../../skills/library/authoring.js").SkillLibraryAuthoringCapability;
  messageActionTurnCapability?: string;
  cronCreatorAuthorityCapability?: CronCreatorAuthorityCapability;
  onAdmittedRunContext?: (
    context: import("../admitted-run-context.js").AdmittedRunContext,
  ) => void | Promise<void>;
  onPostAdmittedRunContext?: (
    context: import("../admitted-run-context.js").AdmittedRunContext,
  ) => void | Promise<void>;
  beforeTerminalDelivery?: (
    reply?: {
      payloads: ReplyPayload[];
      sessionId: string;
      lifecycleRevision?: string;
      storePath?: string;
    },
    producerError?: unknown,
  ) => Promise<void>;
  isTerminalOutcomeObserved?: () => boolean;
  prepareAssistantTranscriptMessage?: AgentRunTranscriptContext["prepareAssistantTranscriptMessage"];
  onActiveModelSelected?: (ctx: { provider: string; model: string }) => void | Promise<void>;
  onModelFallbackExhausted?: () => void;
  onResultErrorPayload?: (message?: string) => void;
  onSessionIdChanged?: (sessionId: string) => void;
  modelRun?: boolean;
  promptMode?: PromptMode;
  acpTurnSource?: "manual_spawn";
  configuredAcpTarget?: ConfiguredAcpTarget;
  suppressPromptPersistence?: boolean;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
};

export const AGENT_COMMAND_PUBLIC_INGRESS_DEFAULTS = {
  clientConversation: undefined,
  clientCaps: undefined,
  gatewayUiCommandTarget: undefined,
  toolBindings: undefined,
  taskSuggestionDeliveryMode: undefined,
  runtimeContextFragments: undefined,
  senderIsOwner: false,
  gitContributorProfileId: undefined,
  pinnedWidgetAuthoring: undefined,
  operationalRunInstance: undefined,
  assertSourceCurrent: undefined,
  assertTurnAdmissionCurrent: undefined,
  operatorAuthority: undefined,
  requesterOrigin: undefined,
  toolPolicyCeilingOrigin: undefined,
  runtimePolicySessionKey: undefined,
  privateCompletion: undefined,
  extraSystemPromptTurnContext: undefined,
  replyExpectation: undefined,
  skillLibraryAuthoring: undefined,
  cronCreatorAuthorityCapability: undefined,
  messageActionTurnCapability: undefined,
  onAdmittedRunContext: undefined,
  onPostAdmittedRunContext: undefined,
  beforeTerminalDelivery: undefined,
  isTerminalOutcomeObserved: undefined,
  prepareAssistantTranscriptMessage: undefined,
  internalDeliverySuppressErrors: undefined,
  operatorDirectRoot: undefined,
  cleanupMemoryOnRunEnd: undefined,
  normalizeThinkingLevelOverride: undefined,
} as const satisfies Partial<AgentCommandOpts>;

export type AgentCommandIngressOpts = Omit<
  AgentCommandOpts,
  keyof typeof AGENT_COMMAND_PUBLIC_INGRESS_DEFAULTS | "allowModelOverride" | "toolsAllow"
> & {
  /** @deprecated Public and named-channel ingress ignore this claim; trusted channel-less plugins may use it. */
  senderIsOwner?: boolean;
  allowModelOverride: boolean;
  toolsAllow?: string[];
};

export type AgentCommandGatewayIngressOpts = AgentCommandOpts & { allowModelOverride: boolean };
