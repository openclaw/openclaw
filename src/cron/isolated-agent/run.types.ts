import type { CompactionAccountingFact } from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { NormalizeReplySkipReason } from "../../auto-reply/reply/normalize-reply-skip-reason.js";
/** Execution and result contracts for isolated cron agent runs. */
import type {
  CronDeliveryTrace,
  CronResolvedDeliveryState,
  CronNextCheckProposal,
  CronScriptEvidence,
  CronRunOutcome,
  CronRunTelemetry,
} from "../types.js";

/**
 * Lane wait transitions for isolated cron work. `waiting: false` ends a wait;
 * only signals without `stage` come from the execution lane and mean the run was admitted.
 * Session preparation reports its own waits so callers can pause timers without
 * treating per-session lane entry as execution admission.
 */
export type CronLaneWaitCallback = (info?: {
  waiting?: boolean;
  stage?: "session-preparation" | "delivery-preparation" | "delivery-conversation";
  destination?: import("../../infra/outbound/source-delivery-plan.types.js").SourceDeliveryTarget;
}) => void;

/** Pre-run disposition returned when isolated cron work never enters an agent runner. */
export type CronAgentAdmissionDisposition = "session-conflict" | "rejected";

/** Final isolated cron turn result merged into service state and run logs. */
export type RunCronAgentTurnResult = {
  /** Typed pre-run rejection so callers never infer admission state from error prose. */
  admissionDisposition?: CronAgentAdmissionDisposition;
  /** Delivery fact authored by the dispatcher, separate from execution status. */
  deliveryState?: CronResolvedDeliveryState;
  /** Last non-empty agent text output (not truncated). */
  outputText?: string;
  /** Confirmed target delivery, including matching message-tool sends; unknown is omitted. */
  delivered?: boolean;
  /**
   * `true` when cron attempted announce/direct delivery for this run.
   * This is tracked separately from `delivered` because some announce paths
   * cannot guarantee a final delivery ack synchronously.
   */
  deliveryAttempted?: boolean;
  /** Post-run delivery failure on an otherwise successful isolated turn. */
  deliveryError?: string;
  /** Intentional direct-delivery non-outcome recorded before transport custody. */
  deliverySuppressionReason?: NormalizeReplySkipReason;
  delivery?: CronDeliveryTrace;
  nextCheck?: CronNextCheckProposal;
  scriptEvidence?: CronScriptEvidence;
} & CronRunOutcome &
  CronRunTelemetry;

/** Runner-start metadata delivered to the outer execution owner. */
export type CronRunnerStartedInfo = {
  lifecycleGeneration?: string;
  isFallback?: boolean;
  provider?: string;
  model?: string;
};

/** Completed prompt result recorded by the outer execution owner. */
export type CronCompletedPromptRun = {
  runResult: EmbeddedAgentRunResult;
  currentContextSnapshot?: CompactionAccountingFact["currentContextSnapshot"];
  fallbackProvider: string;
  fallbackModel: string;
  runStartedAt: number;
  runEndedAt: number;
};

/** Result envelope returned after an isolated cron prompt completes. */
export type CronExecutionResult = CronCompletedPromptRun & {
  completedPromptRuns: readonly CronCompletedPromptRun[];
};
