import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { ToolResultContentSource } from "../../../packages/agent-core/src/types.js";
import type { SessionEventSourcePolicy } from "../../auto-reply/reply/session-event-contract.js";
import type { CliSessionBinding, SessionEntry } from "../../config/sessions.js";
import type { SessionTranscriptRuntimeTarget } from "../../config/sessions/session-accessor.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { SessionSystemPromptReport } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ContextEngine } from "../../context-engine/types.js";
import type { CronScheduledToolCallerOrigin } from "../../cron/scheduled-tool-policy.js";
import type { ImageContent } from "../../llm/types.js";
import type { DiagnosticEmbeddedRunOwner } from "../../logging/diagnostic-run-activity.js";
import type {
  CliBackendExecuteV2,
  CliBackendExecutionMode,
  CliBackendPromptContext,
} from "../../plugins/cli-backend.types.js";
import type { MemoryAudience } from "../../plugins/memory-provider-types.js";
import type { PluginInstanceConsumer } from "../../plugins/plugin-instance.types.js";
import type { SpawnSecretInput } from "../../process/supervisor/types.js";
import type { AdmittedRunContext } from "../admitted-run-context.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import type { CliForkImageSource } from "../cli-fork-requester.js";
import type { resolveCliSessionReuse } from "../cli-session.js";
import type { AgentRunExecutionContext } from "../command/execution-context.types.js";
import type { ContextWindowInfo } from "../context-window-guard.js";
import type { MessagingToolSend } from "../embedded-agent-messaging.types.js";
import type { EmbeddedAgentExecutionPhase } from "../embedded-agent-runner/execution-phase.js";
import type { RunEmbeddedAgentParams } from "../embedded-agent-runner/run/params.js";
import type { MediaImageLayout } from "../embedded-agent-runner/run/prompt-image-metadata.js";
import type { RunModelWorkState } from "../embedded-agent-runner/run/retry-budget.js";
import type { SessionForkRequest } from "../embedded-agent-runner/session-fork-request.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import type { AgentExecutionAuthBinding } from "../execution-auth-binding.js";
import type { FailoverReason } from "../failover/signal.js";
import type { PreparedQuestionAnswerAuthority } from "../harness/host-private-capabilities.js";
import type { AgentHarnessIsolatedCompletionParamsV2 } from "../harness/types.js";
import type { IsolatedCompletionPurpose } from "../isolated-completion-purpose.js";
import type { MemoryScribeWork } from "../knowledge-memory-scribe.js";
import type { OpenClawSharedToolsOptions } from "../openclaw-tools.types.js";
import type { prepareCliBundleMcpConfig } from "./bundle-mcp.js";
import type { CliSessionBindingFacts } from "./session-binding.types.js";

export type ClaudeCliForkHistory = {
  abortSignal?: AbortSignal;
  projectsDir: string;
  cliSessionId: string;
  throughCheckpointId: string;
};

export type CliMcpStartup = { digest: string; schemaHash: string; implicit: boolean };

export type NodeClaudePlacement = { nodeId: string; cwd?: string };

export type CliExecutionTarget =
  | { kind: "node"; placement: NodeClaudePlacement }
  | { kind: "plugin"; execute: CliBackendExecuteV2 }
  | { kind: "process" };

type CliSessionRetryParams = {
  provider: string;
  reason: FailoverReason;
  sessionId: string;
};

export type RunCliAgentParams = Pick<
  RunEmbeddedAgentParams,
  | "conversationToolPolicy"
  | "trustedInternalHandoff"
  | "trigger"
  | "finalizePromptForResolvedTools"
  | "currentInboundContext"
  | "runtimeContextFragments"
  | "silentReplyPromptMode"
  | "allowEmptyAssistantReplyAsSilent"
  | "terminalReplyExpectation"
  | "streamParams"
  | "bootstrapContextMode"
  | "chatId"
  | "bashElevated"
  | "toolsAllow"
  | "toolExecutionAllow"
  | "skillLibraryAuthoring"
  | "disableTrajectory"
  | "progressCardVisibleInChat"
  | "toolBindings"
  | "onToolResult"
> & {
  /** The provisional choice travels with the route until the final backend and wire model are known. */
  preparedModelProfile?: import("../model-profile.types.js").PreparedCandidateModelProfile;
  preparedTtsPreferences?: import("../../tts/tts-preferences.js").PreparedTtsPreferences;
  diagnosticOwner?: DiagnosticEmbeddedRunOwner;
  sessionTarget?: SessionTranscriptRuntimeTarget;
  publishContext?: (tokens: number) => Promise<void>;
  runtimePolicySessionKey?: string;
  sessionReadScopeKey?: string;
  sessionEntry?: SessionEntry;
  cliForkHistorySource?: SessionForkRequest["cliHistorySource"];
  enforceKnownForkAccount?: true;
  sessionFile: string;
  authProfileIdSource?: "auto" | "user";
  disableCliLiveSession?: boolean;
  runtimeFactsInTurn?: true;
  imagePrompt?: string;
  mediaImageLayout?: MediaImageLayout;
  executionMode?: CliBackendExecutionMode;
  promptOrigin?: "host";
  isolatedCompletion?: true;
  onWebSearchResults?: import("../isolated-completion-types.js").RunIsolatedCompletionParams["onWebSearchResults"];
  isolatedCompletionPurpose?: IsolatedCompletionPurpose;
  outputTextPolicy?: AgentHarnessIsolatedCompletionParamsV2["outputTextPolicy"];
  controlOperation?: "compact" | "fork";
  modelWorkState?: RunModelWorkState;
  onToolResultTaint?: () => void;
  persistAssistantTranscript?: boolean;
  storePath?: string;
  expectedLifecycleRevision?: string;
  expectedWriterRunId?: string;
  modelProvider?: string;
  requesterModel?: ProviderModelRef;
  modelContextWindow?: number;
  nativeModelId?: string;
  modelContextTokens?: number;
  provider: string;
  extraSystemPromptStatic?: string;
  cliSessionBindingFacts?: CliSessionBindingFacts;
  cliMcpStartup?: CliMcpStartup;
  cliSessionId?: string;
  cliSessionBinding?: CliSessionBinding;
  /** Clear a stored binding only after preparation checked the child's transcript root. */
  onMissingCliSessionTranscript?: (sessionId: string) => Promise<void>;
  forkCliSessionOnResume?: boolean;
  cliSessionResumeAt?: string;
  claimCliSessionFork?: () => Promise<boolean>;
  persistCliSessionForkSuccessor?: (sessionId: string) => Promise<void>;
  persistStoppedFirstCliSession?: (
    binding: CliSessionBinding,
    options?: { replacesInvalidatedSessionId?: string },
  ) => Promise<void>;
  onBeforeForkedCliSessionRetry?: (params: CliSessionRetryParams) => boolean | Promise<boolean>;
  onSuccessfulAuthBinding?: (binding: AgentExecutionAuthBinding) => void;
  onBeforeFreshCliSessionRetry?: (params: CliSessionRetryParams) => boolean | Promise<boolean>;
  execOverrides?: ExecPolicyOverrides;
  cronCreatorCallerOrigin?: CronScheduledToolCallerOrigin;
  cliToolAvailability?: {
    native: string[];
    discovery?: readonly string[];
    openClaw: string[];
  };
  assertCurrent?: SessionSourceAssertion;
  mapOperatorAuthorizationError?: (error: unknown) => Error;
  onExecutionStarted?: () => unknown;
  onCommandStart?: () => Promise<void>;
  getFallbackQueueDeadlineAtMs?: () => number | undefined;
  execCompletion?: true;
  beforePrompt?: () => Promise<void>;
  onExecutionPhase?: (info: {
    phase: EmbeddedAgentExecutionPhase;
    provider?: string;
    model?: string;
    backend?: string;
    source?: string;
    firstModelCallStarted?: boolean;
  }) => void;
  emitCommentaryText?: boolean;
  omitPreToolText?: boolean;
  carryCommentaryMedia?: boolean;
  onCurrentSourceMediaSends?: (sends: MessagingToolSend[]) => void;
  cleanupCliLiveSessionOnRunEnd?: boolean;
} & AgentRunExecutionContext;

export type CliSecretInput = SpawnSecretInput & {
  fingerprint: string;
};

type CliPreparedBackend = Awaited<ReturnType<typeof prepareCliBundleMcpConfig>> & {
  resetEnv?: readonly string[];
  skillEnv?: import("../../skills/runtime/env-overrides.js").SkillEnv;
  backendPreparedEnv?: Record<string, string>;
  closeLiveSession?: (
    reason: import("../../plugins/cli-backend.types.js").CliBackendLiveSessionCloseReason,
  ) => Promise<void>;
  claimLiveSessionResources?: () => (() => Promise<void>) | undefined;
  secretInput?: CliSecretInput;
  prepareCredentialUse?: () => Promise<void>;
  mcpClientGrantCapture?: {
    transportToken: string;
    adoptProcessToken: (processToken: string) => void;
    revokeProcessToken: () => void;
    activate: (
      captureKey: string,
      assertCurrent: () => void,
      getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"],
    ) => void;
    deactivate: (captureKey: string) => void;
    captureNativeTools?: (tools: unknown) => void;
  };
};

export type CliReusableSession =
  | ReturnType<typeof resolveCliSessionReuse>
  | {
      mode: "invalidate";
      invalidatedReason: "system-prompt" | "missing-transcript" | "orphaned-tool-use";
    };

export function captureCliRunStartTime() {
  return { started: Date.now(), startedMonotonicMs: performance.now() };
}

export type PreparedCliRunContext = {
  memoryScribe?: MemoryScribeWork;
  memoryImportTools?: readonly import("../agent-tools.types.js").AnyAgentTool[];
  params: RunCliAgentParams & { admittedRunContext: AdmittedRunContext };
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  bindQuestionAnswerAuthority?: (assertActive: () => void) => PreparedQuestionAnswerAuthority;
  effectiveAuthProfileId?: string;
  authProfileStore?: AuthProfileStore;
  agentDir?: string;
  started: number;
  startedMonotonicMs: number;
  workspaceDir: string;
  cwd?: string;
  backendResolved: ResolvedCliBackend;
  hostOwnedTools?: readonly string[];
  hasNativeWorktreeCreationAuthority?: () => boolean;
  prepareNativeWorktreeWorkspaceBinding?: () => (workspace: {
    workspaceDir: string;
    cwd: string;
    isCurrent: () => boolean;
  }) => import("../../gateway/mcp-grant-store.js").McpWorkspaceBindingOwner;
  mcpSkillReadContext?: Pick<
    import("../agent-tools.before-tool-call.types.js").HookContext,
    "skillsSnapshot" | "skillUsagePaths"
  >;
  memoryAudience?: MemoryAudience;
  preparedBackend: CliPreparedBackend;
  prepareRecoveryProcess?: () => Promise<
    Pick<PreparedCliRunContext, "preparedBackend" | "claudeSkillsPlugin">
  >;
  managedMcpToolTimeoutMs?: number;
  executionTarget: CliExecutionTarget;
  pluginExecutionConsumer?: PluginInstanceConsumer;
  reusableCliSession: CliReusableSession;
  requiredClaudeLiveSessionGeneration?: string;
  hadSessionFile: boolean;
  contextEngineConfig: OpenClawConfig;
  contextEngine?: ContextEngine;
  deferContextEngineDisposalUntil?: (promise: Promise<void>) => void;
  contextEngineTurnPrompt?: string;
  contextEngineSystemPromptAddition?: string;
  promptContext?: CliBackendPromptContext;
  beforeModelRequest?: import("./model-request-hook.js").CliModelRequestGate;
  submittedUserTurns?: NonNullable<RunCliAgentParams["userTurnTranscriptRecorder"]>[];
  turnTaint?: { observed: boolean };
  promptForHooks?: string;
  /** The switch view this run's reseed was served; its reply records it. */
  contextHandoff?: import("../harness/context-handoff.js").ContextHandoffRecord;
  modelId: string;
  normalizedModel: string;
  providerThinkingLevel?: import("../../plugins/cli-backend.types.js").CliBackendThinkingLevel;
  contextWindowInfo?: ContextWindowInfo;
  systemPrompt: string;
  systemPromptReport: SessionSystemPromptReport;
  toolNames?: readonly string[];
  cliMcpCatalog?: { schemaHash: string; toolsAllow: string[] };
  claudeSkillsPlugin: Pick<
    import("./claude-skills-plugin.js").ClaudeCliSkillsPlugin,
    "args" | "skillCommands"
  >;
  nodeSkillWorkshop?: import("../tools/common.js").AnyAgentTool;
  claudeForkHistory?: ClaudeCliForkHistory;
  freshForkRetry?: {
    prompt: string;
    recover: (signal?: AbortSignal) => Promise<{
      reseedMessages: import("./session-history.js").CliSessionReseedMessage[];
      contextHandoff?: import("../harness/context-handoff.js").ContextHandoffRecord;
    }>;
  };
  openClawHistoryPrompt?: string;
  historyImages?: ImageContent[];
  resumeContext?: string;
  freshForkImageContext?: string;
  forkImages?: RunCliAgentParams["images"];
  forkImageSources?: ReadonlyMap<ImageContent, CliForkImageSource>;
  forkReplay?: import("../../config/sessions/cli-session-binding.js").CliForkReplay;
  transcriptCursor?: CliSessionBinding["transcriptCursor"];
  cliHistoryAdmission?: import("./history-boundary.js").CliHistoryAdmission;
  authEpoch?: string;
  authBindingFingerprint?: string;
  runtimeOwnerFingerprint?: string;
  runtimeArtifactFingerprint?: string;
  authBindingSkipsLocalCredential?: true;
  authEpochVersion: number;
  extraSystemPromptHash?: string;
  messageToolPolicyHash?: string;
  promptToolNamesHash?: string;
  resultContentSourceByToolName?: ReadonlyMap<string, ToolResultContentSource>;
  cwdHash?: string;
  mcpDeliveryCapture?: true;
  trajectoryRecorder?: {
    recordEvent: (type: string, data?: Record<string, unknown>) => void;
  } | null;
};
