import type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import type { VerboseLevel } from "../auto-reply/thinking.shared.js";
import type {
  AgentRunApprovalLeases,
  AgentRunApprovalClosureReason,
} from "./agent-run-approval-leases.js";
import type { AgentRunDelegatedAuthority } from "./agent-run-authority.types.js";

export type AgentRunModel = { provider: string; model: string };

/** Best-effort notice after this run's restart marker commits, before its transport closes. */
export type RestartResumeNotice = (signal: AbortSignal) => Promise<void>;

export type AgentRunEventState = { seq: number; terminalPublication?: symbol };

export type WorkSessionOpeningState = {
  version: 1;
  intent: "slack-work-session";
  sourceTarget?: string;
  sourceAccountId?: string;
  sourceThreadId?: string;
  root?: { title: string; target: string; accountId?: string; messageId: string };
  firstReply?: { messageId: string; threadId: string };
  violation?: string;
  creating?: boolean;
  consumed?: boolean;
};

export type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";

/** Per-run metadata used to stamp events and gate Control UI visibility. */
export type AgentRunContext = {
  onRestartResumeSaved?: RestartResumeNotice;
  /** Trusted refusal fact consumed only by this run's existing terminal mutation. */
  providerReviewTerminal?: import("../sessions/provider-review-terminal.js").ProviderReviewTerminalFact;
  /** Queued reply delivery, rather than runtime execution, owns chat completion. */
  completionSource?: "reply-dispatch";
  /** Retained background work cannot add automatic delivery to a private run. */
  sessionEventDelivery?: false;
  /** Scheduling provenance retained by a completion, not a cron execution grant. */
  sessionEventScheduledOrigin?: true;
  sessionKey?: string;
  /** Resolved agent owner, including for unscoped session keys. */
  agentId?: string;
  /** The chat conversation this run's reply is delivered to; presentation only. */
  replyOrigin?: Readonly<{ channel: string; accountId?: string; to?: string }>;
  /** Owning run's sessionId; stamped onto lifecycle events. */
  sessionId?: string;
  /** Gateway lifecycle generation captured when the run was registered. */
  lifecycleGeneration?: string;
  /** Producer-owned start captured from this run's accepted lifecycle event. */
  lifecycleStartedAt?: number;
  /** Shared with captured routing so terminal publication survives execution cleanup. */
  eventState?: AgentRunEventState;
  /** Model request numbering survives provider fallback within this registered run. */
  modelCallSequence?: { value: number };
  /**
   * Set when a candidate handed its settled, replay-unsafe turn to model fallback.
   * Later candidates of this run continue the transcript instead of resubmitting input.
   */
  transcriptContinuation?: { unsettledTail: boolean };
  /** Active provider-owned local wait; cleared on first response or call settlement. */
  localModelWait?: { requestId: string };
  activeModel?: AgentRunModel;
  verboseLevel?: VerboseLevel;
  /** Whether control UI clients should receive chat/agent updates for this run. */
  isControlUiVisible?: boolean;
  projectSessionActive?: boolean;
  /** Exact scheduler wait leases; absent during ordinary runtime preparation. */
  capacityWaits?: Set<symbol>;
  /** Whether hidden events may reach exact sessions.messages subscribers.
   * Internal maintenance sharing a foreground key disables this to prevent selected-chat leaks. */
  projectSessionMessages?: boolean;
  /** Whether lifecycle events may update the shared session row. */
  projectSessionLifecycle?: boolean;
  /** Publish the run lifecycle without counting it as new conversation activity. */
  preserveSessionActivity?: true;
  /** Sticky diagnostic provenance only; never authorization for recovery work. */
  mainSessionRestartRecovery?: true;
  /** Active invocation state by job; admission permits one invocation per job. */
  cronRunsByJobId?: Map<
    string,
    {
      nextCheckEnabled: boolean;
      nextCheckMs?: number;
      assertCurrent?: () => void;
      closed?: boolean;
      result?: AutomationResult;
    }
  >;
  /** Timestamp when this context was first registered (for TTL-based cleanup). */
  registeredAt?: number;
  /** Bounded presentation facts from this registration's accepted events; never authority. */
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
  /** Timestamp of last activity (updated on every emitAgentEvent). */
  lastActiveAt?: number;
  /** Exact approval authority owned by this operational execution. */
  delegatedAuthority?: AgentRunDelegatedAuthority;
  /** Exact in-process source owner, intentionally absent from serialized authority. */
  assertSourceCurrent?: () => void;
  approvalLeases?: AgentRunApprovalLeases;
  /** Exact-run receipts that gate the explicit Slack work-session opening workflow. */
  workSessionOpening?: WorkSessionOpeningState;
};

export type AgentRunContextOwnership = {
  lifecycleGeneration: string;
  claimIds: Set<string>;
  /** Live execution claims are lifecycle-owned and must not be expired by the projection sweeper. */
  sweepProtectedClaimIds: Set<string>;
  preserveAfterRelease: boolean;
  clearRequested: boolean;
  exclusiveClaimId?: string;
  clearListeners?: Map<string, (claimId: string) => void>;
};

export type AgentRunRegistryState = {
  contexts: Map<string, AgentRunContext>;
  owners: Map<string, AgentRunContextOwnership>;
  queuedRunContextLeases?: WeakMap<AgentRunContext, number>;
  lifecycleGeneration: string;
  sequenceResetHandler?: (runId: string) => void;
  delegatedAuthorityClosedHandlers?: Set<
    (authority: AgentRunDelegatedAuthority, approvalReason?: AgentRunApprovalClosureReason) => void
  >;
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
