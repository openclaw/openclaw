import type { ChatType } from "../channels/chat-type.js";
import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import type { ConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { InferredRoutingChatType } from "../channels/threading-tool-context-internal.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { HookContext } from "./agent-tools.before-tool-call.js";
import type { MemoryFlushToolRunContext } from "./agent-tools.memory-flush.types.js";
import type {
  AgentRunClientContext,
  AgentRunMessageContext,
} from "./command/execution-context.types.js";
import type { PreparedPairedComputerUse } from "./computer-use-node-capabilities.js";
import type { resolveConversationQuestionInputMode } from "./conversation-capability-profile.js";
import type { ConversationRecallContext } from "./conversation-recall.types.js";
import type { EmbeddedRunFastModeParam } from "./embedded-agent-runner/run/types.js";
import type { ExecPolicyOverrides, ExecSessionDefaults } from "./exec-defaults.js";
import type { InstalledSkill } from "./installed-skill-catalog.js";
import type { ModelAwareToolContext } from "./openclaw-tools.model-context.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import type { SandboxContext } from "./sandbox/types.js";
import type { SpillOwner } from "./sessions/tools/private-temp-file.js";
import type { SpawnedToolContext } from "./spawned-context.js";
import type { ToolFsPolicy } from "./tool-fs-policy.js";
import type { CronToolOptions } from "./tools/cron-tool.types.js";
import type { QuestionPromptDelivery } from "./tools/question-prompt-send.js";
import type {
  SessionsYieldCallback,
  SessionsYieldRuntimeClaim,
} from "./tools/sessions-yield-tool.js";
import type { UserExcerptSource } from "./tools/user-message-excerpt.js";

export type OpenClawSharedToolsOptions = {
  requesterFastMode?: EmbeddedRunFastModeParam;
  spillOwner?: SpillOwner;
  isTurnTainted?: () => boolean;
  listingClientCaps?: string[];
  scheduledToolPolicy?: import("./scheduled-tool-policy.js").ScheduledToolPolicyContext;
  installedSkills?: readonly InstalledSkill[];
  skillsSnapshot?: SkillSnapshot;
  questionPrompt?: QuestionPromptDelivery;
  toolBindings?: Readonly<Record<string, unknown>>;
  conversationRecall?: ConversationRecallContext;
  getCurrentUserMessages?: () => readonly UserExcerptSource[];
  memoryAudience?: MemoryAudience;
  memoryFlush?: Pick<MemoryFlushToolRunContext, "flushId" | "resolveUserMessageExcerpt">;
  nativeChannelId?: string;
  stagedMediaPaths?: ReadonlyMap<string, string>;
  runSessionKey?: string;
  sessionId?: string;
  oneShotCliRun?: boolean;
  runId?: string;
  computerTransport?: import("./tools/computer-tool.js").ComputerToolTransport | null;
  cwd?: string;
  spawnWorkspaceDir?: string;
  config?: OpenClawConfig;
  sessionConfigSource?: "runtime" | "pinned";
  sessionReadScopeKey?: string;
  wrapBeforeToolCallHook?: boolean;
  skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
  webFetchHostnameAllowlistRef?: { value?: string[] };
  webSearchEnabled?: boolean;
  nativeWebSearch?: () => Pick<
    import("./isolated-completion-types.js").RunIsolatedCompletionParams,
    | "provider"
    | "model"
    | "agentId"
    | "authProfileId"
    | "agentHarnessRuntimeOverride"
    | "operatorAuthority"
  >;
  onWebSearchConfiguration?: (configured: boolean) => void;
  retainUnavailableMessageTool?: boolean;
  onMessageToolAvailability?: (available: boolean) => void;
  currentMessagingTarget?: string;
  hasCurrentInboundAudio?: () => boolean;
  hasRepliedRef?: { value: boolean };
  allowGatewaySubagentBinding?: boolean;
  runtimeToolAllowlist?: string[];
  fixedToolListing?: boolean;
  githubPublicationAvailable?: boolean;
  sessionProjectMoveEligible?: boolean;
  cronCreatorAuthorityUnavailableReason?: CronToolOptions["creatorAuthorityUnavailableReason"];
  computerContextEpoch?: { value: number };
  computerExecutionId?: string;
  boundComputerClose?: true;
  registerRunCleanup?: (cleanup: (reason: string) => Promise<void>) => void;
  inboundEventKind?: InboundEventKind;
  disableMessageTool?: boolean;
  swarmCollector?: boolean;
  swarmOutputSchema?: Record<string, unknown>;
  progressCardVisibleInChat?: boolean;
  onProgressCardPlanSaved?: (unfinished: boolean) => void;
  onYield?: SessionsYieldCallback;
  claimYieldCompletion?: () => SessionsYieldRuntimeClaim | Promise<SessionsYieldRuntimeClaim>;
  recordToolPrepStage?: (name: string) => void;
};

export type OpenClawToolsWithListing = OpenClawToolsOptions & {
  listingClientCaps: string[] | undefined;
};

export type OpenClawToolsOptions = {
  sessionSendPermissionPolicy?: SpawnedToolContext["sessionPermissionPolicy"];
  readDelegationConfig?: () => OpenClawConfig;
  githubPublicationConfigurationAware?: true;
  githubPublicationPreview?: true;
  sandbox?: SandboxContext | null;
  abortSignal?: AbortSignal;
  resolveSessionExec?: () => import("./agent-tools.types.js").AnyAgentTool | undefined;
  pluginExecutionAuthority?: import("./admitted-run-context.js").AdmittedRunOperatorAuthority;
  pluginExecutionSkillsSnapshot?: SkillSnapshot;
  sandboxSessionRenameOnly?: boolean;
  sessionControlAuthority?: import("./admitted-run-context.js").AdmittedRunOperatorAuthority;
  sessionPortalTarget?: import("./tools/session-portal-target.js").SessionPortalToolTarget;
  sandboxBrowserBridgeUrl?: string;
  allowHostBrowserControl?: boolean;
  allowLocalBrowserLoopback?: boolean;
  assertLocalBrowserLoopbackCurrent?: () => void;
  agentSessionKey?: string;
  agentChannel?: string;
  questionInputMode?: ReturnType<typeof resolveConversationQuestionInputMode>;
  assertInvocationCurrent?: () => void;
  assertInputCommitAllowed?: () => void;
  execSession?: ExecSessionDefaults;
  execOverrides?: ExecPolicyOverrides;
  delegationExecAuthority?: () => "gateway-host" | undefined;
  approvalReviewerDeviceIds?: string[];
  gatewayCallerAccountId?: string;
  gatewayCallerChannel?: string | null;
  gatewayCallerLocal?: boolean;
  gatewayCallerScheduled?: boolean;
  scheduledToolTargets?: import("../cron/execution-context-registry.js").ScheduledToolTargets;
  agentTo?: string;
  agentThreadId?: string | number;
  loopbackDeliveryThreadId?: string;
  loopbackTurnCapability?: { token: string; sessionKey: string };
  admitScheduledMessageInvocation?: () => OpenClawConfig;
  sandboxRoot?: string;
  sandboxAgentId?: string;
  sandboxContainerWorkdir?: string;
  sandboxFsBridge?: SandboxFsBridge;
  sandboxReadOnlyResourceMounts?: readonly { hostPath: string; containerPath: string }[];
  sandboxWorkspaceMediaReadAllowed?: boolean;
  mediaHostReadAllowed?: boolean;
  fsPolicy?: ToolFsPolicy;
  sandboxed?: boolean;
  sandboxWorkspace?: "session" | Pick<SandboxContext, "enabled" | "required" | "workspaceAccess">;
  cronSandboxContext?: CronToolOptions["sandboxContext"];
  pluginToolAllowlist?: string[];
  pluginToolDenylist?: string[];
  gatewayManagementActionsAllowed?: boolean;
  cronCreatorToolAllowlist?: CronToolOptions["creatorToolAllowlist"];
  cronCreatorToolAllowlistCaptureRef?: CronToolOptions["creatorToolAllowlistCaptureRef"];
  resolveCronCreatorToolAuthority?: CronToolOptions["resolveCreatorToolAuthority"];
  currentChatType?: ChatType;
  /** Outbound confinement routing for a header-bound call; never its source `currentChatType`. */
  inferredRoutingChatType?: InferredRoutingChatType;
  sameChannelThreadRequired?: boolean;
  pairedNodeComputerUse?: PreparedPairedComputerUse;
  allowMediaInvokeCommands?: boolean;
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  cronSelfRemoveOnlyJobId?: string;
  requireCronCreationPlan?: boolean;
  sourceReplyOnly?: boolean;
  assertCollectorWriteAuthority?: () => void;
  disablePluginTools?: boolean;
  beforeToolCallHookContext?: HookContext;
  requesterSenderId?: string | null;
  processScopeKey?: string;
  inputProvenance?: InputProvenance;
} & OpenClawSharedToolsOptions &
  AgentRunClientContext &
  AgentRunMessageContext &
  SpawnedToolContext &
  ModelAwareToolContext;
