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
  CliBackendExecute,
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
import type { EmbeddedAgentExecutionPhase } from "../embedded-agent-runner/execution-phase.js";
import type { RunEmbeddedAgentParams } from "../embedded-agent-runner/run/params.js";
import type { MediaImageLayout } from "../embedded-agent-runner/run/prompt-image-metadata.js";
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

export type CliMcpStartup = { digest: string; schemaHash: string; implicit: boolean };

export type NodeClaudePlacement = { nodeId: string; cwd?: string };

export type CliExecutionTarget =
  | { kind: "node"; placement: NodeClaudePlacement }
  | { kind: "plugin"; execute: CliBackendExecute }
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
  | "toolBindings"
> & {
  preparedTtsPreferences?: import("../../tts/tts-preferences.js").PreparedTtsPreferences;
  /** Core lifecycle owner; never forwarded to the plugin execution context. */
  diagnosticOwner?: DiagnosticEmbeddedRunOwner;
  sessionTarget?: SessionTranscriptRuntimeTarget;
  /** Mid-turn occupancy sink issued by the admitted session owner. */
  publishContext?: (tokens: number) => Promise<void>;
  /** Session identity used only for sandbox and tool-policy resolution. */
  runtimePolicySessionKey?: string;
  sessionEntry?: SessionEntry;
  cliForkHistorySource?: SessionForkRequest["cliHistorySource"];
  sessionFile: string;
  /** Start a fresh CLI process so per-turn MCP authority is reloaded from this run. */
  disableCliLiveSession?: boolean;
  /**
   * One-shot helper runs mint a session identity per run. Carry Runtime facts in their only
   * turn so those identities stay out of the native system prompt shared across runs.
   */
  runtimeFactsInTurn?: true;
  /** Undecorated current-turn prompt used to merge inline and offloaded images. */
  imagePrompt?: string;
  mediaImageLayout?: MediaImageLayout;
  /**
   * Execution mode for the generic CLI runner. Side questions are one-shot
   * background answers and must not reuse or mutate normal agent sessions.
   */
  executionMode?: CliBackendExecutionMode;
  /** Host-generated turn input; see `CliBackendExecuteContext.promptOrigin`. Never authority. */
  promptOrigin?: "host";
  /** Internal one-shot inference path: suppress transcript, hook, context-engine, and delivery work. */
  isolatedCompletion?: true;
  /** Diagnostic attribution only; must not change execution policy or timeout selection. */
  isolatedCompletionPurpose?: IsolatedCompletionPurpose;
  outputTextPolicy?: AgentHarnessIsolatedCompletionParamsV2["outputTextPolicy"];
  /**
   * Internal backend control command: reuse the native session with its turns' request prefix
   * without recording a conversation turn. `fork` answers a session fork on a forked resume.
   */
  controlOperation?: "compact" | "fork";
  /** A loopback returned classified content to this turn, even if no CLI call id matches. */
  onToolResultTaint?: () => void;
  /** Persist the successful CLI assistant reply into the OpenClaw session transcript. */
  persistAssistantTranscript?: boolean;
  /** Session store path used when assistant transcript persistence is enabled. */
  storePath?: string;
  /** Admission-time lifecycle half of the durable transcript writer fence. */
  expectedLifecycleRevision?: string;
  /** Exact admitted run allowed to append to the durable transcript. */
  expectedWriterRunId?: string;
  /** Selected model provider used for tool policy; distinct from a CLI runtime id. */
  modelProvider?: string;
  /** Resolved logical model selected by this run's owner, before CLI transport mapping. */
  requesterModel?: ProviderModelRef;
  /** Native context window resolved by the run owner from its prepared model catalog. */
  modelContextWindow?: number;
  /** Catalog model a CLI-native alias selects, taken from the CLI's own model menu. */
  nativeModelId?: string;
  /** Effective context cap resolved by the run owner from its prepared model catalog. */
  modelContextTokens?: number;
  provider: string;
  /** Static portion of extraSystemPrompt (excluding per-message inbound metadata) for session reuse hashing. */
  extraSystemPromptStatic?: string;
  cliSessionBindingFacts?: CliSessionBindingFacts;
  cliMcpStartup?: CliMcpStartup;
  cliSessionId?: string;
  cliSessionBinding?: CliSessionBinding;
  /** Consume the backend fork argument on this resume invocation only. */
  forkCliSessionOnResume?: boolean;
  /** Bound a resumed fork at this previously observed native checkpoint. */
  cliSessionResumeAt?: string;
  /** Verify the durable fork source after the CLI lane admits this turn. */
  claimCliSessionFork?: () => Promise<boolean>;
  /** Persist the successor ID as soon as the CLI reports the forked session. */
  persistCliSessionForkSuccessor?: (sessionId: string) => Promise<void>;
  /** Bind a directly stopped first turn's flushed native session into an empty binding. */
  persistStoppedFirstCliSession?: (binding: CliSessionBinding) => Promise<void>;
  /** Atomically arm a cache-preserving fork before retrying a stalled resumed session. */
  onBeforeForkedCliSessionRetry?: (params: CliSessionRetryParams) => boolean | Promise<boolean>;
  /** Private seam: report the credential/runtime owner only after a successful real turn. */
  onSuccessfulAuthBinding?: (binding: AgentExecutionAuthBinding) => void;
  onBeforeFreshCliSessionRetry?: (params: CliSessionRetryParams) => boolean | Promise<boolean>;
  /** Effective turn-local exec policy resolved before entering the CLI runtime. */
  execOverrides?: ExecPolicyOverrides;
  /** Server-authored origin for fresh automation mutations from this CLI run. */
  cronCreatorCallerOrigin?: CronScheduledToolCallerOrigin;
  /** Exact native plus canonical OpenClaw surface for a selectable CLI backend. */
  cliToolAvailability?: {
    native: string[];
    discovery?: readonly string[];
    openClaw: string[];
  };
  /** Caller-owned authority for credential use; cancellation alone is not authorization. */
  assertCurrent?: SessionSourceAssertion;
  /** Internal completion caller's representation of operator authorization failures. */
  mapOperatorAuthorizationError?: (error: unknown) => Error;
  onExecutionStarted?: () => unknown;
  onExecutionPhase?: (info: {
    phase: EmbeddedAgentExecutionPhase;
    provider?: string;
    model?: string;
    backend?: string;
    source?: string;
    firstModelCallStarted?: boolean;
  }) => void;
  emitCommentaryText?: boolean;
  /**
   * Close any long-lived CLI live session created for this run after the run
   * finishes. Intended for temporary helper calls that should not keep process
   * handles alive after returning.
   */
  cleanupCliLiveSessionOnRunEnd?: boolean;
} & AgentRunExecutionContext;

/** Backend config after MCP, skill, env, and cleanup preparation. */
export type CliSecretInput = SpawnSecretInput & {
  /** Process-local non-secret generation used only to invalidate a warm child. */
  fingerprint: string;
};

type CliPreparedBackend = Awaited<ReturnType<typeof prepareCliBundleMcpConfig>> & {
  /** Per-run resets happen before prepared overlays; they are not credential exclusions. */
  resetEnv?: readonly string[];
  /** Env the backend's own run preparation returned, kept apart from inherited env. */
  backendPreparedEnv?: Record<string, string>;
  /** Exact process cleanup retained across attempt copies and natural registry removal. */
  closeLiveSession?: (
    reason: import("../../plugins/cli-backend.types.js").CliBackendLiveSessionCloseReason,
  ) => Promise<void>;
  /** Transfer process-owned native skill artifacts without claiming turn-scoped MCP/auth state. */
  claimLiveSessionResources?: () => (() => Promise<void>) | undefined;
  /** Private child-only credential transport; never serialized into env or public plugin state. */
  secretInput?: CliSecretInput;
  /** Check saved-account presence only at process launch and initial input. */
  prepareCredentialUse?: () => Promise<void>;
  /** Gateway-owned capture fence for this prepared bundle-MCP client. */
  mcpClientGrantCapture?: {
    /** Fresh bearer minted for this prepared turn. */
    transportToken: string;
    /** Move this turn's authority onto the bearer held by an existing child. */
    adoptProcessToken: (processToken: string) => void;
    /** Revoke the bearer when the child process that holds it exits. */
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

/** Reusable CLI session id, soft content drift, or hard invalidation. */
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
  params: RunCliAgentParams & { admittedRunContext: AdmittedRunContext };
  /** Original host policy, retained before native tool translation consumes runtime caps. */
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  /** Core-only original caller policy, bound to each native request's exact lifetime. */
  bindQuestionAnswerAuthority?: (assertActive: () => void) => PreparedQuestionAnswerAuthority;
  effectiveAuthProfileId?: string;
  /** Selected profile snapshot used only for terminal health settlement. */
  authProfileStore?: AuthProfileStore;
  agentDir?: string;
  started: number;
  /** Monotonic anchor for elapsed-budget measurements, immune to wall-clock steps. */
  startedMonotonicMs: number;
  workspaceDir: string;
  cwd?: string;
  backendResolved: ResolvedCliBackend;
  hostOwnedTools?: readonly string[];
  mcpSkillReadContext?: Pick<
    import("../agent-tools.before-tool-call.types.js").HookContext,
    "skillsSnapshot" | "skillUsagePaths"
  >;
  /** Host-minted memory audience for this turn's hooks; its leases release with run cleanup. */
  memoryAudience?: MemoryAudience;
  preparedBackend: CliPreparedBackend;
  /** Rebuild only process-owned resources for an accepted same-turn recovery. */
  prepareRecoveryProcess?: () => Promise<
    Pick<PreparedCliRunContext, "preparedBackend" | "claudeSkillsPlugin">
  >;
  /** Enforced timeout of this run's managed Claude MCP server, when present. */
  managedMcpToolTimeoutMs?: number;
  executionTarget: CliExecutionTarget;
  /** Keeps a plugin-owned turn admitted on its backend instance across a plugin hot reload. */
  pluginExecutionConsumer?: PluginInstanceConsumer;
  reusableCliSession: CliReusableSession;
  /** Resume is safe only while the exact managed Claude stdio child still exists. */
  requiredClaudeLiveSessionGeneration?: string;
  hadSessionFile: boolean;
  contextEngineConfig: OpenClawConfig;
  contextEngine?: ContextEngine;
  deferContextEngineDisposalUntil?: (promise: Promise<void>) => void;
  contextEngineTurnPrompt?: string;
  /** Set after bootstrap; sent as current-turn context so the system prompt stays cacheable. */
  contextEngineSystemPromptAddition?: string;
  promptContext?: CliBackendPromptContext;
  /** This run's before_model_request gate; absent on isolated and control runs. */
  beforeModelRequest?: import("./model-request-hook.js").CliModelRequestGate;
  /** Logical model input retained for policy/observation hooks when transport context is separate. */
  promptForHooks?: string;
  modelId: string;
  normalizedModel: string;
  providerThinkingLevel?: import("../../plugins/cli-backend.types.js").CliBackendThinkingLevel;
  contextWindowInfo?: ContextWindowInfo;
  systemPrompt: string;
  systemPromptReport: SessionSystemPromptReport;
  cliMcpCatalog?: { schemaHash: string; toolsAllow: string[] };
  /** Native skill plugin launch args and its Skill command map, for usage receipts. */
  claudeSkillsPlugin: Pick<
    import("./claude-skills-plugin.js").ClaudeCliSkillsPlugin,
    "args" | "skillCommands"
  >;
  /** Host-held, policy-selected skill_library tool for the paired-node "workshop" slot. */
  nodeSkillWorkshop?: import("../tools/common.js").AnyAgentTool;
  openClawHistoryPrompt?: string;
  historyImages?: ImageContent[];
  /** Quoted updates for the prepared native resume or the stopped turns after its fork checkpoint. */
  resumeContext?: string;
  /** Only the copied opening's requester images, not the native checkpoint handoff. */
  freshForkImageContext?: string;
  forkImages?: RunCliAgentParams["images"];
  forkImageSources?: ReadonlyMap<ImageContent, CliForkImageSource>;
  forkReplay?: import("../../config/sessions/cli-session-binding.js").CliForkReplay;
  transcriptCursor?: CliSessionBinding["transcriptCursor"];
  /** The account this turn runs under and whether saved history may enter its prompt. */
  cliHistoryAdmission?: import("./history-boundary.js").CliHistoryAdmission;
  authEpoch?: string;
  /** Strict owner fingerprint captured for live inference verification only. */
  authBindingFingerprint?: string;
  /** Stable CLI backend/profile owner shape, usable only with a successful native session. */
  runtimeOwnerFingerprint?: string;
  /** Exact executable/package implementation used by this CLI process. */
  runtimeArtifactFingerprint?: string;
  authBindingSkipsLocalCredential?: true;
  authEpochVersion: number;
  extraSystemPromptHash?: string;
  messageToolPolicyHash?: string;
  promptToolNamesHash?: string;
  resultContentSourceByToolName?: ReadonlyMap<string, ToolResultContentSource>;
  cwdHash?: string;
  mcpDeliveryCapture?: true;
  /**
   * Runtime trajectory for this prepared CLI turn. Absent when capture is
   * disabled or this run is intentionally excluded.
   */
  trajectoryRecorder?: {
    recordEvent: (type: string, data?: Record<string, unknown>) => void;
  } | null;
};
