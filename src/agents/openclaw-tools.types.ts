import type { ChatWorkContext } from "../../packages/gateway-protocol/src/chat-work-context.js";
import type { ChatType } from "../channels/chat-type.js";
import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import type { ConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { HookContext } from "./agent-tools.before-tool-call.js";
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
import type { SpillOwner } from "./sessions/tools/private-temp-file.js";
import type { SpawnedToolContext } from "./spawned-context.js";
import type { ToolFsPolicy } from "./tool-fs-policy.js";
import type { CronToolOptions } from "./tools/cron-tool.types.js";
import type { QuestionPromptDelivery } from "./tools/question-prompt-send.js";
import type {
  SessionsYieldCallback,
  SessionsYieldRuntimeClaim,
} from "./tools/sessions-yield-tool.js";

/** Options shared by the coding-tool factory and its OpenClaw tool surface. */
export type OpenClawSharedToolsOptions = {
  requesterFastMode?: EmbeddedRunFastModeParam;
  spillOwner?: SpillOwner;
  /** Reads the sticky untrusted-content flag for the current user turn. */
  isTurnTainted?: () => boolean;
  /** Session-owned declaration used only for tool listing, never invocation authority. */
  listingClientCaps?: string[];
  /** Creator policy retained by the scheduled session owner. */
  scheduledToolPolicy?: import("./scheduled-tool-policy.js").ScheduledToolPolicyContext;
  /**
   * Host classification of this run for `goal_wait` eligibility. Absent means the
   * caller supplied no trustworthy invocation facts; the tool refuses then
   * instead of assuming an eligible conversation turn.
   */
  goalWaitInvocation?: import("./goal-wait-invocation.js").GoalWaitInvocation;
  /** Complete model-discoverable catalog, prepared by the current host. */
  installedSkills?: readonly InstalledSkill[];
  /** Host-only opt-in hash facts for exact native instruction-read exposure receipts. */
  trackSkillExposure?: boolean;
  skillsSnapshot?: SkillSnapshot;
  /**
   * Overrides the originating-channel sender for blocking questions. An actual
   * harness prompt reservation retains delivery ownership.
   */
  questionPrompt?: QuestionPromptDelivery;
  toolBindings?: Readonly<Record<string, unknown>>;
  /** Captured chat.send work context; quoted reference data, never authority. */
  workContext?: ChatWorkContext;
  /** Trusted runtime-only authorization for one bounded cross-conversation recall pass. */
  conversationRecall?: ConversationRecallContext;
  /** Host-resolved memory partition shared by plugin tools for this turn. */
  memoryAudience?: MemoryAudience;
  /** Stable mutation identity supplied only for a provider-owned memory flush. */
  memoryFlush?: { flushId: string };
  /** Trusted platform-native conversation id for the active inbound turn. */
  nativeChannelId?: string;
  /** Producer-authored bare upload handles mapped to exact sandbox paths. */
  stagedMediaPaths?: ReadonlyMap<string, string>;
  /** Durable store key when it differs from the sandbox/policy session key. */
  runSessionKey?: string;
  /** Ephemeral session UUID — regenerated on /new and /reset. */
  sessionId?: string;
  /** One-shot local CLI runs release plugin-owned resources after their result. */
  oneShotCliRun?: boolean;
  runId?: string;
  computerTransport?: import("./tools/computer-tool.js").ComputerToolTransport | null;
  /** Current runtime directory used as the default project for follow-up suggestions. */
  cwd?: string;
  /**
   * Workspace directory to pass to spawned subagents for inheritance.
   * Defaults to workspaceDir. Use this to pass the actual agent workspace when the
   * session itself is running in a copied-workspace sandbox (`ro` or `none`) so
   * subagents inherit the real workspace path instead of the sandbox copy.
   */
  spawnWorkspaceDir?: string;
  config?: OpenClawConfig;
  /** Gateway-owned session policy follows runtime updates; explicit overrides stay pinned. */
  sessionConfigSource?: "runtime" | "pinned";
  /** Host-bound history/search scope; does not change mutation or execution identity. */
  sessionReadScopeKey?: string;
  /**
   * Wrap returned tools with the before_tool_call hook at construction time.
   * Defaults to true; callers that already enforce the hook at a later shared
   * boundary should opt out explicitly.
   */
  wrapBeforeToolCallHook?: boolean;
  /** Run-owner-granted personal-library authority; adds `skill_library`. */
  skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
  webFetchHostnameAllowlistRef?: { value?: string[] };
  webSearchEnabled?: boolean;
  /** Construction fact for prompt guidance; never contains credentials or diagnostics. */
  onWebSearchConfiguration?: (configured: boolean) => void;
  /** Assembly records permission ceilings before applying route-only presentation. */
  retainUnavailableMessageTool?: boolean;
  onMessageToolAvailability?: (available: boolean) => void;
  /** Routable target for the current conversation when it differs from the native channel ID. */
  currentMessagingTarget?: string;
  /** Dynamic audio state for runs that can accept steered input after tool creation. */
  hasCurrentInboundAudio?: () => boolean;
  /** Mutable ref to track if a reply was sent (for "first" mode). */
  hasRepliedRef?: { value: boolean };
  /** Allow plugin tools for this tool set to late-bind the gateway subagent. */
  allowGatewaySubagentBinding?: boolean;
  runtimeToolAllowlist?: string[];
  /** The session lists one fixed set: the run allowlist gates calls, never construction. */
  fixedToolListing?: boolean;
  /** Session-owned Gateway publication surface; the broker checks current identity and authority. */
  githubPublicationAvailable?: boolean;
  /** Admitted session is in its default workspace. The move checks live authority separately. */
  sessionProjectMoveEligible?: boolean;
  cronCreatorAuthorityUnavailableReason?: CronToolOptions["creatorAuthorityUnavailableReason"];
  /** Mutable model-context generation used to expire screenshot coordinate frames. */
  computerContextEpoch?: { value: number };
  computerExecutionId?: string;
  boundComputerClose?: true;
  /** Registers run-owned cleanup for tools that hold node resources. */
  registerRunCleanup?: (cleanup: (reason: string) => Promise<void>) => void;
  inboundEventKind?: InboundEventKind;
  disableMessageTool?: boolean;
  swarmCollector?: boolean;
  swarmOutputSchema?: Record<string, unknown>;
  /** Host-only observation after a canonical progress-card replacement commits. */
  onProgressCardPlanSaved?: (unfinished: boolean) => void;
  onYield?: SessionsYieldCallback;
  claimYieldCompletion?: () => SessionsYieldRuntimeClaim | Promise<SessionsYieldRuntimeClaim>;
  /** Records hot-path tool-prep stages for reply startup diagnostics. */
  recordToolPrepStage?: (name: string) => void;
};

/** A missing catalog is a prepared result, distinct from a recorded empty catalog. */
export type OpenClawToolsWithListing = OpenClawToolsOptions & {
  listingClientCaps: string[] | undefined;
};

export type OpenClawToolsOptions = {
  /** Host-owned admission policy, separate from model and tool-listing config. */
  readDelegationConfig?: () => OpenClawConfig;
  /** Internal listing owner pins discovery changes or renders a read-only inventory. */
  githubPublicationConfigurationAware?: true;
  /** Internal inventory projection; the resulting GitHub tool cannot execute. */
  githubPublicationPreview?: true;
  /** Actual prepared sandbox passed only by the coding-tool assembly owner. */
  sandbox?: import("./sandbox/types.js").SandboxContext | null;
  abortSignal?: AbortSignal;
  pluginExecutionAuthority?: import("./admitted-run-context.js").AdmittedRunOperatorAuthority;
  /** Captured installation identities, independent of prompt-facing sandbox paths. */
  pluginExecutionSkillsSnapshot?: SkillSnapshot;
  /** Host-projected default sandbox surface; cannot execute other session actions. */
  sandboxSessionRenameOnly?: boolean;
  /** Host-issued source for session-control schema projection; execution rechecks the caller. */
  sessionControlAuthority?: import("./admitted-run-context.js").AdmittedRunOperatorAuthority;
  /** Host-qualified restricted preview target; never permits Gateway-local ports. */
  sessionPortalTarget?: import("./tools/session-portal-target.js").SessionPortalToolTarget;
  sandboxBrowserBridgeUrl?: string;
  allowHostBrowserControl?: boolean;
  /** Host-prepared local exec parity for this run's managed browser requests. */
  allowLocalBrowserLoopback?: boolean;
  assertLocalBrowserLoopbackCurrent?: () => void;
  agentSessionKey?: string;
  agentChannel?: string;
  /** Prepared active-conversation support for structured human questions. */
  questionInputMode?: ReturnType<typeof resolveConversationQuestionInputMode>;
  /** Host-bound standalone request/grant authority, never supplied by tool arguments. */
  assertInvocationCurrent?: () => void;
  assertInputCommitAllowed?: () => void;
  /** Exact admitted session policy shared with terminal-input authorization. */
  execSession?: ExecSessionDefaults;
  /** Effective run-local exec overrides, including prepared permission mode. */
  execOverrides?: ExecPolicyOverrides;
  /** Host-owned execution path with final callable exec and no unverified client-side policy. */
  delegationExecAuthority?: () => "gateway-host" | undefined;
  /** Trusted operator devices allowed to review this run's terminal input. */
  approvalReviewerDeviceIds?: string[];
  /** Trusted account used for authorization; delivery keeps agentAccountId. */
  gatewayCallerAccountId?: string;
  gatewayCallerChannel?: string | null;
  /** True only for explicit server-authored local scheduled provenance. */
  gatewayCallerLocal?: boolean;
  /** True only for a validated scheduled tool policy. */
  gatewayCallerScheduled?: boolean;
  /** Sessions a scheduled run's board, widget and media tools act on, from its execution context. */
  scheduledToolTargets?: import("../cron/execution-context-registry.js").ScheduledToolTargets;
  /** Delivery target for topic/thread routing. */
  agentTo?: string;
  /** Thread/topic identifier for routing replies to the originating thread. */
  agentThreadId?: string | number;
  loopbackTurnCapability?: { token: string; sessionKey: string };
  /** Private factory admission for a new scheduled message invocation. */
  admitScheduledMessageInvocation?: () => OpenClawConfig;
  sandboxRoot?: string;
  /** Admitted sandbox policy owner; task and delivery ownership remain with the requester. */
  sandboxAgentId?: string;
  sandboxContainerWorkdir?: string;
  sandboxFsBridge?: SandboxFsBridge;
  sandboxReadOnlyResourceMounts?: readonly { hostPath: string; containerPath: string }[];
  /** Prepared effective read authorization for exporting sandbox workspace media. */
  sandboxWorkspaceMediaReadAllowed?: boolean;
  /** Admitted turn policy for media-reference host-root expansion. */
  mediaHostReadAllowed?: boolean;
  fsPolicy?: ToolFsPolicy;
  sandboxed?: boolean;
  cronSandboxContext?: CronToolOptions["sandboxContext"];
  pluginToolAllowlist?: string[];
  pluginToolDenylist?: string[];
  /** Whether the tool profile exposes Gateway management actions beyond maintenance. */
  gatewayManagementActionsAllowed?: boolean;
  /** Effective caller tool surface to persist on isolated cron agentTurn jobs. */
  cronCreatorToolAllowlist?: CronToolOptions["creatorToolAllowlist"];
  cronCreatorToolAllowlistCaptureRef?: CronToolOptions["creatorToolAllowlistCaptureRef"];
  resolveCronCreatorToolAuthority?: CronToolOptions["resolveCreatorToolAuthority"];
  /** Trusted normalized conversation kind for the active inbound turn. */
  currentChatType?: ChatType;
  /** Fail closed instead of posting same-channel thread-originated replies at the root. */
  sameChannelThreadRequired?: boolean;
  pairedNodeComputerUse?: PreparedPairedComputerUse;
  /** If true, nodes action="invoke" can call media-returning commands directly. */
  allowMediaInvokeCommands?: boolean;
  /** Server-owned operation-local origin for conversation-read visibility policy. */
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  /** Restrict cron operations to the active cron job's self-scoped surface. */
  cronSelfRemoveOnlyJobId?: string;
  /** Host-stamped user turn; non-conversational callers retain the native add contract. */
  requireCronCreationPlan?: boolean;
  /** Process-local completion authority restricted to the current source conversation. */
  sourceReplyOnly?: boolean;
  /**
   * Re-checked immediately before a collector result is persisted. Supplied by
   * callers whose collector authority can be revoked while a tool call is
   * already in flight.
   */
  assertCollectorWriteAuthority?: () => void;
  /** If true, skip plugin tool resolution and return only shipped core tools. */
  disablePluginTools?: boolean;
  /** Override or extend the default hook context used by construction-time wrapping. */
  beforeToolCallHookContext?: HookContext;
  /** Trusted sender id from inbound context (not tool args). */
  requesterSenderId?: string | null;
  /** Prepared exec/process isolation key for this run. */
  processScopeKey?: string;
  inputProvenance?: InputProvenance;
} & OpenClawSharedToolsOptions &
  AgentRunClientContext &
  AgentRunMessageContext &
  SpawnedToolContext &
  ModelAwareToolContext;
