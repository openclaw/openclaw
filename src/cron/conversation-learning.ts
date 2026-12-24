import { scribeStatusLine, type LearningProgress } from "../agents/knowledge-scribe-scope.js";
import { MIN_REFIRE_GAP_MS } from "./service/timer-constants.js";
import type { CronJobExecutionResult } from "./types.js";

export function settleLearningReport(result: CronJobExecutionResult, progress: LearningProgress) {
  result.nextCheck = undefined;
  if (
    result.status !== "ok" ||
    result.executionStarted === false ||
    result.admissionDeferred ||
    result.interruptedByRestart
  ) {
    return;
  }
  const status = scribeStatusLine(result.summary ?? "");
  if (status && status === progress.report) {
    if (!progress.incomplete && progress.remaining === 0) {
      return;
    }
    if (progress.advanced) {
      result.nextCheck = { delayMs: progress.remaining ? MIN_REFIRE_GAP_MS : 30000 };
      return;
    }
  }
  result.status = "error";
  result.error = progress.incomplete
    ? "Chat history is incomplete. Check Recent runs."
    : "Learning could not verify progress. Check Recent runs.";
}
