import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { ChatWorkContext } from "../../../packages/gateway-protocol/src/chat-work-context.js";
import type { AgentInternalEvent } from "../../agents/internal-events.js";
import type { SpawnedRunMetadata } from "../../agents/spawned-context.js";
import type { PromptMode, SilentReplyPromptMode } from "../../agents/system-prompt.types.js";
import type {
  SourceReplyDeliveryMode,
  TaskSuggestionDeliveryMode,
} from "../../auto-reply/get-reply-options.types.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ChannelOutboundTargetMode } from "../../channels/plugins/types.public.js";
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
import type { ExecApprovalContinuationPromptRange } from "../bash-tools.exec-approval-output.js";
import type { ExecElevatedDefaults } from "../bash-tools.exec-types.js";
import type { BootstrapContextRunKind } from "../bootstrap-mode.js";
import type { CliSessionBindingFacts } from "../cli-runner/session-binding.types.js";
import type { RunEmbeddedAgentParams } from "../embedded-agent-runner/run/params.js";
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
  /** Transport-native chat/conversation ID for plugin hook identity context. */
  chatId?: string;
  /** Channel-specific sender/chat metadata for plugin hook identity context. */
  channelContext?: PluginHookChannelContext;
  currentThreadTs?: string;
  currentInboundAudio?: boolean;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  /** Server-verified identity used only by personal MCP. */
  mcpRequesterProfileId?: string;
  replyToMode?: "off" | "first" | "all" | "batched";
  hasRepliedRef?: { value: boolean };
};

/** Full trusted option surface for running an agent command. */
export type AgentCommandOpts = {
  message: string;
  /** User-visible transcript body; defaults to message and excludes runtime-only context. */
  transcriptMessage?: string;
  /** Durable media metadata for the user-visible transcript turn. */
  transcriptMedia?: UserTurnInput["media"];
  images?: ImageContent[];
  /** Original inline/offloaded attachment order for inbound images. */
  imageOrder?: PromptImageOrderEntry[];
  /** Ordered facts represented by attachment text in this prompt. */
  media?: MediaFact[];
  /** Optional client-provided tools (OpenResponses hosted tools). */
  clientTools?: ClientToolDefinition[];
  /** Agent id override (must exist in config). */
  agentId?: string;
  provider?: string;
  model?: string;
  /** Explicit ordered fallback chain for this run. Undefined uses normal selection policy. */
  modelFallbacksOverride?: string[];
  to?: string;
  sessionId?: string;
  sessionKey?: string;
  thinking?: string;
  thinkingOnce?: string;
  /** Host-owned: treat the thinking request as a machine preference resolved per model, not a command. */
  normalizeThinkingLevelOverride?: boolean;
  /** With `thinkingOnce`: run an unsupported level at the closest supported one instead of failing. */
  thinkingOnceClosest?: boolean;
  verbose?: string;
  /** Verbose level for this run only; unlike `verbose`, never saved to the session. */
  verboseOnce?: string;
  json?: boolean;
  timeout?: string;
  deliver?: boolean;
  /** Override delivery target (separate from session routing). */
  replyTo?: string;
  /** Override delivery channel (separate from session routing). */
  replyChannel?: string;
  /** Override delivery account id (separate from session routing). */
  replyAccountId?: string;
  /** Override delivery thread/topic id (separate from session routing). */
  threadId?: string | number;
  messageChannel?: string;
  /** Tool-policy/output surface context. Defaults to messageChannel. */
  messageProvider?: string;
  channel?: string;
  /** Account ID for multi-account channel routing. */
  accountId?: string;
  runContext?: AgentRunContext;
  /** Client capabilities captured by trusted Gateway ingress. */
  clientCaps?: string[];
  /** Exact Control UI destination captured by trusted Gateway ingress. */
  gatewayUiCommandTarget?: GatewayUiCommandTarget;
  /** Tool bindings admitted by the originating Gateway request. */
  toolBindings?: Readonly<Record<string, unknown>>;
  /** Captured chat work context for plugin tools; quoted reference data, never authority. */
  workContext?: ChatWorkContext;
  /** Follow-up task action sink admitted by the originating Gateway client. */
  taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  /** Device-scoped operator session allowed to review approvals initiated by this run. */
  approvalReviewerDeviceId?: string;
  /** Internal trusted exec approval follow-up elevated defaults. */
  bashElevated?: ExecElevatedDefaults;
  /** Trusted span whose final cap is resolved with the selected model. */
  execApprovalContinuationPromptRange?: ExecApprovalContinuationPromptRange;
  /** Corresponding span in the undecorated transcript message. */
  execApprovalContinuationTranscriptPromptRange?: ExecApprovalContinuationPromptRange;
  /** Trusted sender identity bit for command/channel-action auth; defaults true for local CLI calls. */
  senderIsOwner?: boolean;
  /** Host-verified current requester for Git credit only; never accepted from public ingress. */
  gitContributorProfileId?: string;
  /** Whether this caller is authorized to use provider/model per-run overrides. */
  allowModelOverride?: boolean;
  /** Optional runtime tool allow-list; when set, only these tools are exposed for this run. */
  toolsAllow?: string[];
  /** The installer owns initial bootstrap until shared setup has completed. */
  deferWorkspaceBootstrap?: true;
  /** Trusted owner-scoped plugin tool grant; normal policy and deny rules still apply. */
  runtimePluginToolGrant?: RuntimePluginToolGrant;
  /** Consumed in-process subagent-completion capability; never accepted from public RPC params. */
  trustedInternalHandoff?: TrustedSubagentCompletionHandoff;
  /** Internal marker identifying a server-managed default cap. */
  toolsAllowIsDefault?: boolean;
  /** Trusted server-stamped authority for an explicitly capped scheduled run. */
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  /** Host-authorized dashboard authoring without an originating inline renderer. */
  pinnedWidgetAuthoring?: boolean;
  /** Preserve the originating run's message-tool policy across internal continuation turns. */
  requireExplicitMessageTarget?: boolean;
  cliSessionBindingFacts?: CliSessionBindingFacts;
  /** Group/spawn metadata for subagent policy inheritance and routing context. */
  groupId?: SpawnedRunMetadata["groupId"];
  groupChannel?: SpawnedRunMetadata["groupChannel"];
  groupSpace?: SpawnedRunMetadata["groupSpace"];
  spawnedBy?: SpawnedRunMetadata["spawnedBy"];
  deliveryTargetMode?: ChannelOutboundTargetMode;
  bestEffortDeliver?: boolean;
  abortSignal?: AbortSignal;
  /** Private source-owner fence; cancellation alone does not establish current authority. */
  assertSourceCurrent?: import("../../auto-reply/command-owner-authority.js").CommandOwnerAssertion;
  /** Host-only source check after queue selection, before preflight or execution. */
  assertTurnAdmissionCurrent?: () => void;
  /** Original operator restriction; host-only and never accepted from public ingress. */
  operatorAuthority?: import("../admitted-run-context.js").AdmittedRunOperatorAuthority;
  /** Host-captured requester identity for policy resolution across internal continuations. */
  requesterOrigin?: RequesterOrigin;
  runtimePolicySessionKey?: string;
  lane?: string;
  swarmExecutionLane?: CommandLaneConfiguration;
  runId?: string;
  /** Immutable gateway lifecycle ownership captured when this run was admitted. */
  lifecycleGeneration?: string;
  /** Startup awaits returned work; incidental synchronous return values are ignored. */
  onExecutionStarted?: () => unknown;
  extraSystemPrompt?: string;
  /** Internal conversation-producer annotation, not accepted from public ingress. */
  extraSystemPromptTurnContext?: { start: number; text: string };
  /** Conversation preparation owns silence guidance; required-reply enforcement is separate. */
  silentReplyPromptMode?: SilentReplyPromptMode;
  bootstrapContextMode?: "full" | "lightweight";
  bootstrapContextRunKind?: BootstrapContextRunKind;
  internalEvents?: AgentInternalEvent[];
  runtimeContextFragments?: RuntimeContextFragment[];
  inputProvenance?: InputProvenance;
  /** Internal runs can execute against a session without updating visible status/model/usage. */
  sessionEffects?: "visible" | "internal";
  /** Internal handoffs can write transcript turns without changing user-facing model/usage state. */
  preserveUserFacingSessionModelState?: boolean;
  /** Admitted private completion owns a hidden input and its processing receipt. */
  privateCompletion?: true;
  /** Input-owner obligation, captured by trusted ingress; never supplied by model output. */
  replyExpectation?: ReplyExpectation;
  /** Visible source replies must be sent through the message tool when set. */
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  /** Internal runs can omit the channel message tool entirely. */
  disableMessageTool?: boolean;
  /** Collector children fail closed instead of emitting operator approval requests. */
  swarmCollector?: boolean;
  /** Synthetic structured_output input schema for collector children. */
  swarmOutputSchema?: Record<string, unknown>;
  /** Invocation-owned Code Mode activation; limits still come from config. */
  codeModeOverride?: boolean | "auto";
  /** Host-owned: deliver only authored output; runtime error payloads stay out of the chat. */
  internalDeliverySuppressErrors?: boolean;
  /** Gateway ingress that already persisted visible activity can skip the duplicate pre-run touch. */
  skipInitialSessionTouch?: boolean;
  /** Per-call stream param overrides (best-effort). */
  streamParams?: AgentStreamParams;
  /** Resolved per-run fast mode from channel/directive handling. */
  fastMode?: FastMode;
  /** Resolved per-run auto cutoff seconds for fast mode. */
  fastModeAutoOnSeconds?: number;
  /** Explicit workspace directory override (for subagents to inherit parent workspace). */
  workspaceDir?: SpawnedRunMetadata["workspaceDir"];
  /** Explicit task working directory for this run. Bootstrap still uses workspaceDir. */
  cwd?: string;
  /** Force bundled MCP teardown when a one-shot local run completes. */
  cleanupBundleMcpOnRunEnd?: boolean;
  /** Settle memory managers before a temporary one-shot caller retires their state. */
  cleanupMemoryOnRunEnd?: boolean;
  /** Force long-lived CLI live session teardown when a one-shot local run completes. */
  cleanupCliLiveSessionOnRunEnd?: boolean;
  /** Mark explicit one-shot local CLI runs so plugin tools can release resources promptly. */
  oneShotCliRun?: boolean;
  /** The explicit agent --local CLI route. */
  local?: boolean;
  /** Record a root session this run creates as a direct chat with its local operator. */
  operatorDirectRoot?: boolean;
  /** Gateway-owned runs can late-bind plugin subagent and node runtime helpers. */
  allowGatewaySubagentBinding?: boolean;
  /** Gateway-owned exact operational instance shared with its abort controller. */
  operationalRunInstance?: import("../admitted-run-context.js").OperationalRunInstanceRef;
  skillLibraryAuthoring?: import("../../skills/library/authoring.js").SkillLibraryAuthoringCapability;
  /** Host-issued message action authority bound to this agent, run, and session. */
  messageActionTurnCapability?: string;
  /** Gateway-minted exact-run capability for late Codex creator-authority capture. */
  cronCreatorAuthorityCapability?: CronCreatorAuthorityCapability;
  /** Private exact-instance binding hook invoked after delegated authority admission. */
  onAdmittedRunContext?: (
    context: import("../admitted-run-context.js").AdmittedRunContext,
  ) => void | Promise<void>;
  /** Private owner binding hook invoked only after exact admission has resolved. */
  onPostAdmittedRunContext?: (
    context: import("../admitted-run-context.js").AdmittedRunContext,
  ) => void | Promise<void>;
  /** Gateway owns final media projection and joins transcript writes before delivery or cleanup. */
  beforeTerminalDelivery?: (
    reply?: {
      payloads: ReplyPayload[];
      sessionId: string;
      lifecycleRevision?: string;
      storePath?: string;
    },
    producerError?: unknown,
  ) => Promise<void>;
  /** Exact Gateway execution outcome; terminal cleanup retains its session admission. */
  isTerminalOutcomeObserved?: () => boolean;
  /** Gateway-owned preparation of runtime-appended assistant transcript messages. */
  prepareAssistantTranscriptMessage?: AgentRunTranscriptContext["prepareAssistantTranscriptMessage"];
  /** Called when the actual run model is selected, including fallback retries. */
  onActiveModelSelected?: (ctx: { provider: string; model: string }) => void | Promise<void>;
  onModelFallbackExhausted?: () => void;
  /** Called before delivery projection when the raw run contains an error payload. */
  onResultErrorPayload?: (message?: string) => void;
  onAgentToolResult?: RunEmbeddedAgentParams["onAgentToolResult"];
  /** Host-only opt-in collector; never accepted from public ingress. */
  skillExposure?: import("../skill-exposure-receipt.js").SkillExposureReceiptCollector;
  /** Called when compaction rotates the active run onto a successor session. */
  onSessionIdChanged?: (sessionId: string) => void;
  /** Internal one-shot model probe mode: no tools, no workspace/chat prompt policy. */
  modelRun?: boolean;
  /** Internal prompt-mode override for trusted local/gateway callsites. */
  promptMode?: PromptMode;
  /** Internal ACP-ready session turn source. Manual spawn turns bypass only the dispatch gate. */
  acpTurnSource?: "manual_spawn";
  /** Internal handoffs can feed the model without writing the synthetic prompt to transcript. */
  suppressPromptPersistence?: boolean;
  /** Gateway/channel ingress can provide a canonical user-turn persistence owner. */
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
};

/** Public ingress clears the same host-owned fields its option type excludes. */
export const AGENT_COMMAND_PUBLIC_INGRESS_DEFAULTS = {
  clientCaps: undefined,
  gatewayUiCommandTarget: undefined,
  toolBindings: undefined,
  workContext: undefined,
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
  onAgentToolResult: undefined,
  skillExposure: undefined,
  operatorDirectRoot: undefined,
  cleanupMemoryOnRunEnd: undefined,
  normalizeThinkingLevelOverride: undefined,
} as const satisfies Partial<AgentCommandOpts>;

type AgentCommandGatewayOnlyKey = Exclude<
  keyof typeof AGENT_COMMAND_PUBLIC_INGRESS_DEFAULTS,
  "senderIsOwner"
>;

/** Restricted option surface for external ingress callsites. */
export type AgentCommandIngressOpts = Omit<
  AgentCommandOpts,
  AgentCommandGatewayOnlyKey | "senderIsOwner" | "allowModelOverride"
> & {
  /** @deprecated Public and named-channel ingress ignore this claim; trusted channel-less plugins may use it. */
  senderIsOwner?: boolean;
  /** Ingress callsites must always pass explicit model-override authorization state. */
  allowModelOverride: boolean;
};

/** Gateway-only ingress carries host-issued authority and execution ownership. */
export type AgentCommandGatewayIngressOpts = AgentCommandIngressOpts &
  Pick<AgentCommandOpts, AgentCommandGatewayOnlyKey>;
