import type { RunEntryGoalUsage } from "../../agents/embedded-agent-runner/run-entry-goal-usage.js";
import type {
  CompactionAccountingFact,
  CompactionAccountingTarget,
} from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import type { FallbackAttempt } from "../../agents/model-fallback.types.js";
import type { ContinueWorkRequest } from "../../agents/tools/continue-work-tool.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { AutomationResult } from "../../infra/agent-run-registry.types.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import type { TemplateContext } from "../templating.js";
import type { VerboseLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import type { BlockReplyPipeline } from "./block-reply-pipeline.js";
import type { resolveBlockStreamingChunking } from "./block-streaming.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { FollowupRun } from "./queue.js";
import type { InternalFollowupRun } from "./queue/types.js";
import type { DirectBlockDelivery } from "./reply-delivery.js";
import type { ReplyMediaContext } from "./reply-media-paths.js";
import type { TypingSignaler } from "./typing-mode.js";

export type CompletedAgentAuthSelection = Pick<
  FollowupRun["run"],
  "authProfileId" | "authProfileIdSource"
>;

export type RuntimeFallbackAttempt = Pick<
  FallbackAttempt,
  | "provider"
  | "model"
  | "error"
  | "errorIsProviderDiagnostic"
  | "status"
  | "code"
  | "authProfileReason"
> & {
  reason: FailoverReason;
};

export type ContinuationWrappedRunResult = {
  result: EmbeddedAgentRunResult;
  continueWorkRequests?: ContinueWorkRequest[];
  compactionTraceparent?: string;
  rawContinuationText?: string;
};

export function isContinuationWrappedRunResult(
  result: unknown,
): result is ContinuationWrappedRunResult {
  return (
    typeof result === "object" &&
    result !== null &&
    "result" in result &&
    "continueWorkRequests" in result
  );
}

/** The continuation outputs a completed fallback cycle carries into its settled turn. */
export function settledCycleContinuationFields(
  cycle: Omit<ContinuationWrappedRunResult, "result">,
): Omit<ContinuationWrappedRunResult, "result"> {
  return {
    compactionTraceparent: cycle.compactionTraceparent,
    continueWorkRequests: cycle.continueWorkRequests,
    rawContinuationText: cycle.rawContinuationText,
  };
}

export type AgentTurnCompaction = {
  count: number;
  durable: Array<Extract<CompactionAccountingFact, { kind: "durable" }>>;
};

type AbortedAgentTurn = {
  kind: "aborted";
  reason: "user" | "restart" | "superseded";
  sessionWriter?: CompactionAccountingTarget;
  compaction?: AgentTurnCompaction;
};

export type AgentTurnInternalResult =
  | AbortedAgentTurn
  | SettledAgentTurn
  | {
      kind: "final";
      goalUsageUnavailable?: true;
      goalTokens?: number;
      sessionWriter?: CompactionAccountingTarget;
      payload: ReplyPayload;
      resolved?: { provider: string; model: string };
      postCompactionModelFailure?: true;
    };

export type SettledAgentTurn = RunEntryGoalUsage & {
  kind: "settled";
  automation?: { result?: AutomationResult; includeReasoning: boolean };
  sessionWriter?: CompactionAccountingTarget;
  maintenanceAuthProfile?: CompletedAgentAuthSelection;
  result: Awaited<ReturnType<typeof runEmbeddedAgent>>;
  continueWorkRequests?: ContinueWorkRequest[];
  compactionTraceparent?: string;
  rawContinuationText?: string;
  resolved: { provider: string; model: string };
  fallback: { exhausted: boolean; attempts: RuntimeFallbackAttempt[]; liveNotice?: string };
  autoCompactionCount: number;
  compaction?: AgentTurnCompaction;
  hasDirectlySentBlockReply?: true;
  directBlockDeliveries?: DirectBlockDelivery[];
} & (
    | {
        status: "ok";
        terminalFailurePayload?: never;
        postCompactionModelFailure?: never;
      }
    | {
        status: "failed";
        terminalFailurePayload?: ReplyPayload;
        postCompactionModelFailure?: true;
      }
  );

export type AgentTurnExecutionResult = {
  runId: string;
  outcome:
    | SettledAgentTurn
    | AbortedAgentTurn
    | {
        kind: "rejected";
        goalUsageUnavailable?: true;
        goalTokens?: number;
        sessionWriter?: CompactionAccountingTarget;
        compaction?: AgentTurnCompaction;
        payload: ReplyPayload;
        resolved?: { provider: string; model: string };
        postCompactionModelFailure?: true;
      };
};

export type ReplyAgentTurnContext = {
  commandBody: string;
  transcriptCommandBody?: string;
  followupRun: InternalFollowupRun;
  sessionCtx: TemplateContext;
  replyOperation?: ReplyOperation;
  opts?: InternalGetReplyOptions;
  blockStreamingEnabled: boolean;
  blockReplyChunking?: ReturnType<typeof resolveBlockStreamingChunking>;
  resolvedBlockStreamingBreak: "text_end" | "message_end";
  sessionKey?: string;
  runtimePolicySessionKey?: string;
  storePath?: string;
  resolvedVerboseLevel: VerboseLevel;
  toolProgressDetail?: "explain" | "raw";
};

export type AgentTurnParams = ReplyAgentTurnContext & {
  goalUsage?: RunEntryGoalUsage;
  resumedCollector?: Pick<SessionEntry, "swarmCollector" | "swarmOutputSchema">;
  recoveryMemoryFlushAttempted?: boolean;
  implicitChildSettlement?: "turn-end";
  completionSource?: "reply-dispatch";
  /** Continuation (karmaterminal): get-reply-run's wake marker; queued follow-ups carry none. */
  isContinuationWake?: boolean;
  replyThreading?: TemplateContext["ReplyThreading"];
  resolveVisibleReplyDelivery?: () => Promise<boolean>;
  typingSignals: TypingSignaler;
  blockReplyPipeline: BlockReplyPipeline | null;
  applyReplyToMode: (payload: ReplyPayload) => ReplyPayload;
  shouldEmitToolResult: () => boolean;
  shouldEmitToolOutput: () => boolean;
  pendingToolTasks: Set<Promise<void>>;
  getActiveSessionEntry: () => SessionEntry | undefined;
  activeSessionStore?: Record<string, SessionEntry>;
  replyMediaContext?: ReplyMediaContext;
  onCompactionNoticePayload?: (payload: ReplyPayload) => Promise<void> | void;
};

export type EmbeddedAgentRunResult = Awaited<ReturnType<typeof runEmbeddedAgent>>;
