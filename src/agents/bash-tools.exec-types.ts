import type {
  RecordDeferredShellOutcome,
  ShellCallReceipt,
} from "../config/sessions/transcript-shell-receipt.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { EventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import type { ExecAsk, ExecMode, ExecSecurity } from "../infra/exec-approvals.js";
import type { ExecAutoReviewer, ExecAutoReviewTranscript } from "../infra/exec-auto-review.js";
import type { SafeBinProfileFixture } from "../infra/exec-safe-bin-policy.js";
import type { PluginHookChannelContext } from "../plugins/hook-types.js";
import type { SecretStoreExecEnvironment } from "../secrets/store/secret-store.js";
import type { OperationalRunInstanceRef } from "./admitted-run-context.js";
import type {
  ExecApprovalFollowupOutcome,
  ExecToolApprovalReview,
} from "./bash-tools.exec-result.types.js";
import type { ExecToolRoutingDefaults } from "./bash-tools.exec-routing.types.js";
import type { BashSandboxConfig } from "./bash-tools.shared.js";
import type { EmbeddedFullAccessBlockedReason } from "./embedded-agent-runner/types.js";
import type { ExecApprovalTransport } from "./exec-approval-transport.js";
import type { ExecReviewerConfig } from "./exec-auto-reviewer.js";
import type { PreparedGitHubToolEnvironment } from "./github-tool-identity.types.js";
import type { SpillOwner } from "./sessions/tools/private-temp-file.js";

/** Restart notification policy captured only for a durable launch. */
export type DurableExecOptions = { notifyOnExit: boolean; notifyOnExitEmptySuccess: boolean };

/**
 * The admitted run's skill narrowing, carried from its skill snapshot. Bounds which skills may
 * authorize a host binary under `autoAllowSkills`, so a session that excluded a skill cannot
 * borrow the binaries it declares.
 */
export type ExecSkillScope = {
  /**
   * Executing agent whose skills may authorize bins. Approval policy stays with the exec `agentId`,
   * which names another agent when the run borrows that agent's tool policy.
   */
  ownerAgentId?: string;
  /** Normalized agent-level filter used to build the run's snapshot; undefined means unrestricted. */
  skillFilter?: string[];
  /** Sparse per-session overlay applied after the agent-level filter. */
  skillOverrides?: Record<string, boolean>;
};

export type ExecToolDefaults = ExecToolRoutingDefaults & {
  spillOwner?: SpillOwner;
  /** Host-stamped participation context, never a tool argument. */
  participation?: boolean;
  /** Installed only by the managed embedded session that owns restart recovery. */
  admitShellCall?: (callId: string) => Promise<ShellCallReceipt>;
  /** Host-owned starting-directory boundary; this does not sandbox command arguments. */
  participationRoot?: string;
  /** Retained participant allowlist misses cannot be reopened by a host approval. */
  participationDenyMisses?: boolean;
  /** Stable checkout owner, independent of a command's selected working directory. */
  scratchRoot?: string;
  hasCronTool?: boolean;
  mode?: ExecMode;
  /** Explicit session consent retained by effective tool-policy preparation. */
  sessionFullAccessConsent?: boolean;
  bypassHostApprovalFloors?: boolean;
  trigger?: string;
  pathPrepend?: string[];
  safeBins?: string[];
  strictInlineEval?: boolean;
  commandHighlighting?: boolean;
  safeBinTrustedDirs?: string[];
  safeBinProfiles?: Record<string, SafeBinProfileFixture>;
  reviewer?: ExecReviewerConfig;
  config?: OpenClawConfig;
  /** Admitted run's skill scope for autoAllowSkills bin trust. */
  skillScope?: ExecSkillScope;
  /** Host-prepared non-secret environment and store projection exclusions. */
  preparedRunEnvironment?: PreparedGitHubToolEnvironment;
  /** Public tool inputs prepared by the owner of this execution host. */
  preparedLocalToolEnv?: Readonly<Record<string, string>>;
  /** An explicit snapshot, including an empty one, replaces local store access. */
  preparedStoreEnvironment?: Readonly<SecretStoreExecEnvironment>;
  /** Host-prepared routing hint; remote workers have no Gateway session database. */
  preparedSubagentExecution?: boolean;
  /** Internal provider-attested worker fact; not an exec argument or environment override. */
  workerMemoryBoundary?: "sandbox";
  autoReviewer?: ExecAutoReviewer;
  createApprovalTransport?: (toolCallId: string, signal?: AbortSignal) => ExecApprovalTransport;
  /** Reads current attempt context only when a command needs review. */
  reviewTranscript?: () => ExecAutoReviewTranscript | undefined;
  agentId?: string;
  /** Credential owner when execution borrows another agent's tool policy. */
  executionAgentId?: string;
  backgroundMs?: number;
  cleanupMs?: number;
  timeoutSec?: number;
  approvalWarningText?: string;
  approvalFollowupText?: string;
  approvalFollowup?: ExecApprovalFollowupFactory;
  approvalFollowupMode?: "agent" | "direct";
  approvalRunningNoticeMs?: number;
  sandbox?: BashSandboxConfig;
  /** Immutable session policy that forbids execution outside its provisioned sandbox. */
  sandboxRequired?: boolean;
  elevated?: ExecElevatedDefaults;
  allowBackground?: boolean;
  /** Final run-local availability of the process continuation tool. */
  processToolAvailabilityRef?: { value?: boolean };
  /** Final run-local availability of sessions_yield, the only way a one-shot run awaits an exit. */
  sessionsYieldAvailabilityRef?: { value?: boolean };
  scopeKey?: string;
  sessionKey?: string;
  /** Executing session when tool policy is borrowed from a different session. */
  runSessionKey?: string;
  /** Stable agent run that owns any approval created by this tool. */
  runId?: string;
  /** Exact admitted execution instance that owns secret-egress proxy access. */
  operationalRunInstance?: OperationalRunInstanceRef;
  /** Durable session that receives detached exec completion events and approval followups. */
  notifySessionKey?: string;
  /** Ephemeral session UUID active when this exec tool was built. Regenerated
   *  on `/new` and `/reset`, so it pins exec-approval followups to the original
   *  session instance and lets stale followups drop after a session rebind. */
  sessionId?: string;
  /** `session.store` template from the runtime config. Lets the direct/denied
   *  exec approval followup path resolve the session key's current sessionId and
   *  drop the followup when the key was rebound by `/new` or `/reset`. */
  sessionStore?: string;
  /** @deprecated SDK declaration compatibility; coding-tool routing comes from config. */
  mainKey?: string;
  /** @deprecated SDK declaration compatibility; coding-tool routing comes from config. */
  sessionScope?: "per-sender" | "global";
  /** Start-time routing policy for detached exec system events. */
  eventRouting?: EventSessionRoutingPolicy;
  messageProvider?: string;
  currentChannelId?: string;
  /** Conversation reply destination, including a thread created from the arrival channel. */
  currentMessagingTarget?: string;
  currentThreadTs?: string;
  /** Channel-owned sender/chat metadata. Exec subprocesses receive only sender/chat IDs. */
  channelContext?: PluginHookChannelContext;
  accountId?: string;
  approvalReviewerDeviceId?: string;
  /** Deny approval-requiring commands without creating operator approval events. */
  nonInteractiveApproval?: boolean;
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  cwd?: string;
};

/** Request and approval context shared by Gateway and node execution hosts. */
export type ExecHostCommandParams = {
  admitShellDispatch?: () => Promise<RecordDeferredShellOutcome | undefined>;
  spillOwner?: SpillOwner;
  approvalTransport?: ExecApprovalTransport;
  command: string;
  env: Record<string, string>;
  requestedEnv?: Record<string, string>;
  timeoutSec?: number;
  defaultTimeoutSec: number;
  participationDenyMisses?: boolean;
  security: ExecSecurity;
  ask: ExecAsk;
  bypassHostApprovalFloors?: boolean;
  autoReview?: boolean;
  autoReviewer?: ExecAutoReviewer;
  signal?: AbortSignal;
  strictInlineEval?: boolean;
  commandHighlighting?: boolean;
  trigger?: string;
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  toolCallId?: string;
  onApprovalReview?: (review: ExecToolApprovalReview) => void;
  /** Session UUID active when the approval was requested; pins the followup. */
  sessionId?: string;
  /** Session-store template, so the direct/denied followup can detect a rebind. */
  sessionStore?: string;
  bashElevated?: ExecElevatedDefaults;
  approvalReviewerDeviceId?: string;
  nonInteractiveApproval?: boolean;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  approvalFollowupMode?: "agent" | "direct";
  warnings: string[];
  notifySessionKey?: string;
  approvalRunningNoticeMs: number;
  processContinuationAvailable?: boolean;
  trustedSafeBinDirs?: ReadonlySet<string>;
};

type ExecApprovalFollowupContext = {
  approvalId: string;
  sessionId: string;
  trigger?: string;
  outcome: ExecApprovalFollowupOutcome;
};

/** Hook that can append domain-specific text to approval follow-up messages. */
export type ExecApprovalFollowupFactory = (
  context: ExecApprovalFollowupContext,
) => string | undefined | Promise<string | undefined>;

/** Effective elevated-exec defaults derived from config/runtime policy. */
export type ExecElevatedDefaults = {
  enabled: boolean;
  allowed: boolean;
  defaultLevel: "on" | "off" | "ask" | "full";
  fullAccessAvailable?: boolean;
  fullAccessBlockedReason?: EmbeddedFullAccessBlockedReason;
};

export function cloneExecElevatedDefaults(value: ExecElevatedDefaults): ExecElevatedDefaults {
  return {
    enabled: value.enabled,
    allowed: value.allowed,
    defaultLevel: value.defaultLevel,
    ...(value.fullAccessAvailable !== undefined
      ? { fullAccessAvailable: value.fullAccessAvailable }
      : {}),
    ...(value.fullAccessBlockedReason !== undefined
      ? { fullAccessBlockedReason: value.fullAccessBlockedReason }
      : {}),
  };
}
