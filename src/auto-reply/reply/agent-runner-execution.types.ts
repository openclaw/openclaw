import type {
  CompactionAccountingFact,
  CompactionAccountingTarget,
} from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import type { CompactionRequestBudget } from "../../agents/sessions/compaction/preparation.types.js";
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

/** One attempted runtime fallback candidate and its failure reason. */
export type RuntimeFallbackAttempt = {
  provider: string;
  model: string;
  error: string;
  reason: FailoverReason;
  status?: number;
  code?: string;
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

/** Presentation counts include target-less events; only captured durable facts may be persisted. */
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

/** Internal execution may reject before producing a settled turn. */
export type AgentTurnInternalResult =
  | AbortedAgentTurn
  | SettledAgentTurn
  | {
      kind: "final";
      sessionWriter?: CompactionAccountingTarget;
      payload: ReplyPayload;
      resolved?: { provider: string; model: string };
      postCompactionModelFailure?: true;
    };

export type SettledAgentTurn = {
  kind: "settled";
  /** Captured before terminal event settlement consumes the invocation. */
  automation?: { result?: AutomationResult; includeReasoning: boolean };
  /** The runtime's claimed writer, independent of whether it compacted. */
  sessionWriter?: CompactionAccountingTarget;
  maintenanceAuthProfile?: CompletedAgentAuthSelection;
  result: Awaited<ReturnType<typeof runEmbeddedAgent>>;
  continueWorkRequests?: ContinueWorkRequest[];
  compactionTraceparent?: string;
  rawContinuationText?: string;
  resolved: { provider: string; model: string };
  fallback: { exhausted: boolean; attempts: RuntimeFallbackAttempt[] };
  autoCompactionCount: number;
  compaction?: AgentTurnCompaction;
  /** Captured before cleanup; late settlements remain in the live receipts below. */
  hasDirectlySentBlockReply?: true;
  /** Delivery receipts for direct tool-flush payloads, including retry custody. */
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

/** Closed result shared by foreground and queued agent-turn callers. */
export type AgentTurnExecutionResult = {
  runId: string;
  outcome:
    | SettledAgentTurn
    | AbortedAgentTurn
    | {
        kind: "rejected";
        sessionWriter?: CompactionAccountingTarget;
        compaction?: AgentTurnCompaction;
        payload: ReplyPayload;
        resolved?: { provider: string; model: string };
        postCompactionModelFailure?: true;
      };
};

/** Reply inputs shared by admission and runtime execution. */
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

/** Inputs shared by direct and queued agent-turn execution. */
export type AgentTurnParams = ReplyAgentTurnContext & {
  /** Shared by fallback candidates; required preflight already attempted its checkpoint. */
  recoveryMemoryFlushAttempted?: boolean;
  /** Queued delivery has no waiting-status outbox to release children after this turn. */
  implicitChildSettlement?: "turn-end";
  /** The admitted queued delivery owner settles every terminal outcome. */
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
