import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { GroupToolPolicyConfig } from "../config/types.tools.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { SkillSnapshot, SkillUsagePath } from "../skills/types.js";
import type { OperationalRunInstanceRef } from "./admitted-run-context.js";
import type { HookContext } from "./agent-tools.before-tool-call.types.js";
import type { MemoryFlushToolRunContext } from "./agent-tools.memory-flush.types.js";
import type { SkillInstructionDeliveryCache } from "./agent-tools.read.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import type { ProcessToolDefaults } from "./bash-tools.process.js";
import type {
  AgentRunClientContext,
  AgentRunMessageContext,
  AgentRunChannelContext,
} from "./command/execution-context.types.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import type { DelegationCapability } from "./delegation-capability.js";
import type { HostFileMutationPreparer } from "./host-file-write.js";
import type { ModelAuthMode } from "./model-auth.js";
import type { ContinuationRunToolOptions } from "./openclaw-tools.continuation.types.js";
import type { ModelAwareToolContext } from "./openclaw-tools.model-context.js";
import type { OpenClawToolsOptions, OpenClawSharedToolsOptions } from "./openclaw-tools.types.js";
import type { SandboxContext } from "./sandbox/types.js";
import type { SpawnedToolContext } from "./spawned-context.js";
import type { TrustedSubagentCompletionHandoff } from "./subagents/announce/subagent-announce-handoff.js";
import type { OpenClawCodingToolConstructionPlan } from "./tool-catalog.js";
import type { PreparedSessionPermissionPolicy } from "./tool-fs-policy.js";
import type { ToolOutcomeObserver } from "./tool-outcome-observation.js";
import type { ToolSearchConfig } from "./tool-search-protocol.js";
import type {
  ToolSearchCatalogRef,
  ToolSearchCatalogToolExecutor,
  ToolSearchToolContext,
} from "./tool-search.js";
import type { CronCreatorToolAllowlistEntry, CronToolsAllowCaptureRef } from "./tools/cron-tool.js";

export type OpenClawCodingToolsOptions = {
  agentId?: string;
  policyAgentId?: string;
  exec?: ExecToolDefaults & ProcessToolDefaults;
  toolPolicyMessageProvider?: string;
  messageTo?: string;
  messageThreadId?: string | number;
  sandbox?: SandboxContext | null;
  sessionKey?: string;
  requesterThinkingLevel?: ThinkLevel;
  requesterModel?: SpawnedToolContext["requesterModel"];
  operationalRunInstance?: OperationalRunInstanceRef;
  pairedNodeComputerUse?: import("./computer-use-node-capabilities.js").PreparedPairedComputerUse;
  trace?: DiagnosticTraceContext;
  trigger?: string;
  jobId?: string;
  memoryFlushWritePath?: string;
  memoryFlushTools?: MemoryFlushToolRunContext;
  workspaceDir?: string;
  requireWorkspaceOnly?: true;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  abortSignal?: AbortSignal;
  emitBeforeToolCallDiagnostics?: boolean;
  delegationCapability?: DelegationCapability;
  modelApi?: string;
  modelBaseUrl?: string;
  modelParams?: Record<string, unknown>;
  modelCompat?: ModelCompatConfig;
  suppressManagedWebSearch?: boolean;
  modelAuthMode?: ModelAuthMode;
  hookChannelId?: string;
  memberRoleIds?: string[];
  inheritRuntimeToolAllowlist?: boolean;
  runtimePluginToolGrant?: import("../plugins/runtime/tool-grant.js").RuntimePluginToolGrant;
  inheritedToolAllowlistRef?: string[];
  cronCreatorToolAllowlistRef?: CronCreatorToolAllowlistEntry[];
  cronCreatorToolAllowlistCaptureRef?: CronToolsAllowCaptureRef;
  skillInstructionDeliveryCache?: SkillInstructionDeliveryCache;
  forceMessageTool?: boolean;
  includeCoreTools?: boolean;
  includeToolSearchControls?: boolean;
  toolSearchConfig?: ToolSearchConfig;
  toolSearchCatalogExecutor?: ToolSearchCatalogToolExecutor;
  toolSearchCatalogRef?: ToolSearchCatalogRef;
  codeModeSkills?: ToolSearchToolContext["codeModeSkills"];
  toolConstructionPlan?: OpenClawCodingToolConstructionPlan;
  systemAgentTool?: import("./tools/system-agent-tool.js").SystemAgentToolOptions;
  onToolOutcome?: ToolOutcomeObserver;
  allocateToolOutcomeOrdinal?: (toolCallId?: string) => number;
  skillUsagePaths?: SkillUsagePath[];
  conversationCapabilityProfile?: ResolvedConversationCapabilityProfile;
  conversationToolPolicy?: GroupToolPolicyConfig;
  inputProvenance?: InputProvenance;
  trustedInternalHandoff?: TrustedSubagentCompletionHandoff;
} & OpenClawSharedToolsOptions &
  ContinuationRunToolOptions &
  Omit<ModelAwareToolContext, "requesterAgentIdOverride"> &
  AgentRunClientContext &
  AgentRunMessageContext &
  AgentRunChannelContext;

export type InternalCodingToolsOptions = OpenClawCodingToolsOptions & {
  onReadAudio?: import("./sessions/tools/read.js").ReadToolOptions["onReadAudio"];
  sessionSendPermissionPolicy?: PreparedSessionPermissionPolicy;
  exactToolGrant?: import("../shared/tool-grant.js").ExactToolGrant;
  childToolPolicyCapture?: { refresh?: (tools: Array<{ name: string }>) => void };
  deferToolAbortWrapping?: true;
  readDelegationConfig?: OpenClawToolsOptions["readDelegationConfig"];
  githubPublicationConfigurationAware?: true;
  githubPublicationPreview?: true;
  assertInvocationCurrent?: () => void;
  prepareHostFileMutation?: HostFileMutationPreparer;
  nativeHarnessExecution?: true;
  unverifiedExecutionPolicy?: true;
  pluginExecutionAuthority?: import("./admitted-run-context.js").AdmittedRunOperatorAuthority;
  pluginExecutionSkillsSnapshot?: SkillSnapshot;
  recordedInputProvenance?: InputProvenance;
  awaitSessionDiffBaseline?: () => Promise<void>;
  watchdogAttempt?: HookContext["watchdogAttempt"];
  getRunAbortDeadlineAtMs?: () => number | undefined;
  additionalInheritedToolNamesRef?: string[];
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  toolPolicyScope?: "conversation" | "turn";
  childToolPolicyScope?: () => "conversation" | "restricted-conversation" | undefined;
  sessionEventSteerEligible?: true | (() => boolean);
  sessionEventSteerNarrowed?: () => boolean;
  runWaitsForJobs?: true;
  skillEnv?: import("../skills/runtime/env-overrides.js").SkillEnv;
};

export type PluginCodingToolsOptions = Omit<
  OpenClawCodingToolsOptions,
  | "sessionReadScopeKey"
  | "onProgressCardPlanSaved"
  | "onWebSearchConfiguration"
  | "sessionEventSteerNarrowed"
  | "runWaitsForJobs"
>;

/**
 * Adds the continuation tool options forwarded to createOpenClawTools.
 * Memory-flush runs cannot schedule post-turn continuation work. Detached cron-runner jobs
 * (isolated scheduled, hook and join-intro turns) own their retry lifecycle: same-session
 * continuation dispatch is an auto-reply turn contract and would strand work from that lane. A
 * job that runs as a turn of a shared session (main or session:<key>, such as a room heartbeat)
 * runs through that contract, whose host passes continueWorkOpts, so it keeps the tools.
 */
export function withContinuationOpts<T extends object>(
  options: OpenClawCodingToolsOptions | undefined,
  base: T,
) {
  const cronRunnerJob =
    (options?.trigger === "cron" || options?.trigger === "event") &&
    Boolean(options.jobId?.trim()) &&
    !options.continueWorkOpts;
  return {
    ...base,
    drainsContinuationDelegateQueue: options?.drainsContinuationDelegateQueue,
    disableContinuationTools:
      options?.disableContinuationTools === true || options?.trigger === "memory" || cronRunnerJob,
    continueWorkOpts: options?.continueWorkOpts,
    requestCompactionOpts: options?.requestCompactionOpts,
  };
}
