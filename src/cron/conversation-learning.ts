import {
  learningRetryEvidence,
  scribeStatusLine,
  type LearningProgress,
} from "../agents/knowledge-scribe-scope.js";
import { MIN_REFIRE_GAP_MS } from "./service/timer-constants.js";
import type { CronJobExecutionResult } from "./types.js";

export function settleLearningReport(result: CronJobExecutionResult, progress: LearningProgress) {
  result.nextCheck = undefined;
  result.throughputRetryAt = learningRetryEvidence(progress);
  if (progress.unverifiedEffect || (result.hadPotentialSideEffects && !progress.checkedEffect)) {
    result.learningUnsafeEffect = true;
  }
  if (
    result.status !== "ok" ||
    result.executionStarted === false ||
    result.admissionDeferred ||
    result.interruptedByRestart
  ) {
    return;
  }
  const error = learningReportError(result.summary, progress);
  if (error) {
    result.status = "error";
    result.error = error;
  } else if (progress.remaining !== 0 || progress.incomplete) {
    result.nextCheck = { delayMs: progress.remaining ? MIN_REFIRE_GAP_MS : 30000 };
  }
}

export function learningReportError(summary: string | undefined, progress: LearningProgress) {
  const status = scribeStatusLine(summary ?? "");
  if (
    status &&
    status === progress.report &&
    (progress.advanced || (!progress.incomplete && progress.remaining === 0))
  ) {
    return undefined;
  }
  return progress.incomplete
    ? "Chat history is incomplete. Check Recent runs."
    : "Learning could not verify progress. Check Recent runs.";
}
