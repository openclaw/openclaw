import type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import type { VerboseLevel } from "../auto-reply/thinking.shared.js";
import type { AutomationChecks } from "../cron/automation-checks-schema.js";
import type { ProjectMemoryBudget } from "../plugins/project-memory-budget.js";
import type { ReplyRunLane } from "../process/lanes.js";
import type { AutomationCreationPlan } from "../shared/automation-creation.js";
import type {
  AgentRunApprovalLeases,
  AgentRunApprovalClosureReason,
} from "./agent-run-approval-leases.js";
import type { AgentRunDelegatedAuthority } from "./agent-run-authority.types.js";

export type AgentRunModel = { provider: string; model: string };

export type RestartResumeNotice = (signal: AbortSignal) => Promise<void>;

export type AgentRunEventState = { seq: number; terminalPublication?: symbol };

export type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";

export type AgentRunContext = {
  iosCompletion?: Readonly<{
    deviceId: string;
    profileId?: string;
    peerKey?: string;
    currentVersion: () => number | undefined;
    claim: () => boolean;
  }>;
  execSourceRunId?: string;
  resumesRunId?: string;
  wakeSource?: import("../sessions/input-provenance.js").HiddenWakeSource;
  replyLane?: ReplyRunLane;
  watchdogStopped?: true;
  onRestartResumeSaved?: RestartResumeNotice;
  harnessTraceparent?: string;
  restartTraceparent?: string;
  providerReviewTerminal?: import("../sessions/provider-review-terminal.js").ProviderReviewTerminalFact;
  completionSource?: "reply-dispatch";
  subagentCompletionRunIds?: readonly string[];
  sessionEventDelivery?: false;
  privateParentCompletion?: true;
  sessionEventScheduledOrigin?: true;
  sessionEventRequesterOrigin?: import("../agents/requester-origin.js").RequesterOrigin;
  sessionEventRequesterSteerEligible?: true;
  sessionKey?: string;
  agentId?: string;
  replyOrigin?: Readonly<{ channel: string; accountId?: string; to?: string }>;
  sessionId?: string;
  lifecycleGeneration?: string;
  lifecycleStartedAt?: number;
  eventState?: AgentRunEventState;
  modelCallSequence?: { value: number };
  projectMemoryBudget?: ProjectMemoryBudget;
  transcriptContinuation?: { unsettledTail: boolean; includeToolFailureInstruction?: boolean };
  reactivelyRefreshedAccounts?: Set<string>;
  localModelWait?: { requestId: string };
  activeModel?: AgentRunModel;
  verboseLevel?: VerboseLevel;
  isControlUiVisible?: boolean;
  webchatCompactionNotices?: boolean;
  projectSessionActive?: boolean;
  capacityWaits?: Set<symbol>;
  abandonedCapacityWait?: true;
  projectSessionMessages?: boolean;
  projectNodePermissionNotices?: boolean;
  replyOwnedByPeerSession?: boolean;
  peerRunJoinable?: boolean;
  peerRunJoined?: true;
  hiddenHelper?: boolean;
  projectSessionLifecycle?: boolean;
  preserveSessionActivity?: true;
  mainSessionRestartRecovery?: true;
  automationCreationPlans?: {
    declared?: AutomationCreationPlan;
    pending: Map<string, Set<string>>;
  };
  cronRunsByJobId?: Map<
    string,
    {
      nextCheckEnabled: boolean;
      nextCheckMs?: number;
      assertCurrent?: () => void;
      closed?: boolean;
      result?: AutomationResult;
      checks?: AutomationChecks;
    }
  >;
  cronReport?: { jobId: string; runId?: string; withdrawn?: true };
  registeredAt?: number;
  executionActivity?: {
    tools: Array<{ id: string; name: string }>;
    pendingApprovalIds: string[];
    approvalOverflow?: true;
    execution?: {
      state: "running" | "waiting" | "unknown";
      sourceId?: string;
      id?: string;
      wait?: "approval" | "user_input" | "agent_messages" | "children" | "external";
    };
  };
  lastActiveAt?: number;
  delegatedAuthority?: AgentRunDelegatedAuthority;
  assertSourceCurrent?: () => void;
  approvalLeases?: AgentRunApprovalLeases;
};

export type AgentRunContextOwnership = {
  lifecycleGeneration: string;
  claimIds: Set<string>;
  sweepProtectedClaimIds: Set<string>;
  preserveAfterRelease: boolean;
  clearRequested: boolean;
  clearRequestedAt?: number;
  exclusiveClaimId?: string;
  clearListeners?: Map<string, (claimId: string) => void>;
};

export type AgentRunRegistryState = {
  contexts: Map<string, AgentRunContext>;
  metrics?: {
    subscribers: number;
    startedAt: number;
    installs: number;
    replacements: number;
    clears: number;
    sweeps: number;
  };
  owners: Map<string, AgentRunContextOwnership>;
  queuedRunContextLeases?: WeakMap<AgentRunContext, number>;
  lifecycleGeneration: string;
  sequenceResetHandler?: (runId: string) => void;
  delegatedAuthorityClosedHandlers?: Set<
    (authority: AgentRunDelegatedAuthority, approvalReason?: AgentRunApprovalClosureReason) => void
  >;
  /** Exact tool signals bound to each approval claim, retained until the admitted write settles. */
  approvalClaimCancellationSignals?: Map<string, readonly AbortSignal[]>;
  version: number;
};

export type ProjectedAgentRunState = "queued" | "running" | "capacity-wait";

export type ProjectedAgentRunIndex = {
  modelsBySessionId: ReadonlyMap<string, AgentRunModel | null>;
  sessionKeys: ReadonlyMap<string, ProjectedAgentRunState>;
  sessionIds: ReadonlyMap<string, ProjectedAgentRunState>;
  ownerlessSessionKeys: ReadonlyMap<string, ProjectedAgentRunState>;
  ownerlessSessionIds: ReadonlyMap<string, ProjectedAgentRunState>;
};
