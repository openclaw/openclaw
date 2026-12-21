import type {
  RecordDeferredShellOutcome,
  ShellCallReceipt,
} from "../config/sessions/transcript-shell-receipt.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { EventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import type { ExecAsk, ExecMode, ExecSecurity } from "../infra/exec-approvals.js";
import type { ExecAutoReviewBinding, ExecAutoReviewer } from "../infra/exec-auto-review.js";
import type { SafeBinProfileFixture } from "../infra/exec-safe-bin-policy.js";
import type { PluginHookChannelContext } from "../plugins/hook-types.js";
import type { SecretStoreExecEnvironment } from "../secrets/store/secret-store.js";
import type { OperationalRunInstanceRef } from "./admitted-run-context.js";
import type {
  ExecApprovalFollowupOutcome,
  ExecToolApprovalReview,
  ExecToolDetails,
} from "./bash-tools.exec-result.types.js";
import type { ExecToolRoutingDefaults } from "./bash-tools.exec-routing.types.js";
import type { BashSandboxConfig } from "./bash-tools.shared.js";
import type { EmbeddedFullAccessBlockedReason } from "./embedded-agent-runner/types.js";
import type { ExecApprovalTransport } from "./exec-approval-transport.js";
import type { ExecReviewerConfig } from "./exec-auto-reviewer.js";
import type { PreparedGitHubToolEnvironment } from "./github-tool-identity.types.js";
import type { SpillOwner } from "./sessions/tools/private-temp-file.js";

export type DurableExecOptions = { notifyOnExit: boolean; notifyOnExitEmptySuccess: boolean };

export type ExecToolDefaults = ExecToolRoutingDefaults & {
  spillOwner?: SpillOwner;
  participation?: boolean;
  admitShellCall?: (callId: string) => Promise<ShellCallReceipt>;
  participationRoot?: string;
  participationDenyMisses?: boolean;
  scratchRoot?: string;
  hasCronTool?: boolean;
  mode?: ExecMode;
  autoReviewBinding?: ExecAutoReviewBinding;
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
  preparedRunEnvironment?: PreparedGitHubToolEnvironment;
  preparedLocalToolEnv?: Readonly<Record<string, string>>;
  preparedStoreEnvironment?: Readonly<SecretStoreExecEnvironment>;
  preparedSubagentExecution?: boolean;
  workerMemoryBoundary?: "sandbox";
  autoReviewer?: ExecAutoReviewer;
  createApprovalTransport?: (toolCallId: string, signal?: AbortSignal) => ExecApprovalTransport;
  agentId?: string;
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
  sandboxRequired?: boolean;
  elevated?: ExecElevatedDefaults;
  allowBackground?: boolean;
  processToolAvailabilityRef?: { value?: boolean };
  sessionsYieldAvailabilityRef?: { value?: boolean };
  scopeKey?: string;
  sessionKey?: string;
  runSessionKey?: string;
  runId?: string;
  operationalRunInstance?: OperationalRunInstanceRef;
  notifySessionKey?: string;
  sessionId?: string;
  sessionStore?: string;
  /** @deprecated SDK declaration compatibility; coding-tool routing comes from config. */
  mainKey?: string;
  /** @deprecated SDK declaration compatibility; coding-tool routing comes from config. */
  sessionScope?: "per-sender" | "global";
  eventRouting?: EventSessionRoutingPolicy;
  messageProvider?: string;
  currentChannelId?: string;
  currentMessagingTarget?: string;
  currentThreadTs?: string;
  channelContext?: PluginHookChannelContext;
  accountId?: string;
  approvalReviewerDeviceId?: string;
  nonInteractiveApproval?: boolean;
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  cwd?: string;
};

export type RunnerExecToolDefaults = ExecToolDefaults & { runWaitsForJobs?: boolean };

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
  autoReviewBinding?: ExecAutoReviewBinding;
  signal?: AbortSignal;
  strictInlineEval?: boolean;
  commandHighlighting?: boolean;
  trigger?: string;
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  toolCallId?: string;
  approvalDetails?: Pick<ExecToolDetails, "approvalNote">;
  onApprovalReview?: (review: ExecToolApprovalReview) => void;
  sessionId?: string;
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

export type ExecApprovalFollowupFactory = (
  context: ExecApprovalFollowupContext,
) => string | undefined | Promise<string | undefined>;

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
