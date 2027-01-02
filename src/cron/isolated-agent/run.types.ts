import type { CompactionAccountingFact } from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { NormalizeReplySkipReason } from "../../auto-reply/reply/normalize-reply-skip-reason.js";
import type {
  CronDeliveryTrace,
  CronDeliveryTraceMessageTarget,
  CronResolvedDeliveryState,
  CronNextCheckProposal,
  CronRunOutcome,
  CronRunTelemetry,
} from "../types.js";

export type CronLaneWaitCallback = (info?: {
  waiting?: boolean;
  stage?: "session-preparation";
}) => void;

export type CronAgentAdmissionDisposition = "session-conflict" | "rejected";

export type RunCronAgentTurnResult = {
  admissionDisposition?: CronAgentAdmissionDisposition;
  deliveryState?: CronResolvedDeliveryState;
  outputText?: string;
  delivered?: boolean;
  deliveryAttempted?: boolean;
  deliveryError?: string;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  delivery?: CronDeliveryTrace;
  hasFinalOutput?: boolean;
  finalMessageToolSentTo?: readonly CronDeliveryTraceMessageTarget[];
  nextCheck?: CronNextCheckProposal;
} & CronRunOutcome &
  CronRunTelemetry;

export type CronRunnerStartedInfo = {
  lifecycleGeneration?: string;
  isFallback?: boolean;
  provider?: string;
  model?: string;
};

export type CronCompletedPromptRun = {
  runResult: EmbeddedAgentRunResult;
  senderIsOwner?: boolean;
  carriedExecDenial?: EmbeddedAgentRunResult["meta"]["failureSignal"];
  currentContextSnapshot?: CompactionAccountingFact["currentContextSnapshot"];
  fallbackProvider: string;
  fallbackModel: string;
  runStartedAt: number;
  runEndedAt: number;
};

export type CronExecutionResult = CronCompletedPromptRun & {
  completedPromptRuns: readonly CronCompletedPromptRun[];
};
