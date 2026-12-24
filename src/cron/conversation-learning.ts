import {
  adaptiveConversationPrompt,
  KNOWLEDGE_CONVERSATION_SCRIBE,
  scribeStatusLine,
} from "../agents/knowledge-scribe-scope.js";
import { MIN_REFIRE_GAP_MS } from "./service/timer-constants.js";
import type { CronStoredJob, CronRunOutcome } from "./types.js";

export function keepsLearning(job: CronStoredJob) {
  return (
    job.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE &&
    job.payload.kind === "agentTurn" &&
    job.schedule.kind === "cron" &&
    !job.trigger &&
    !job.pacing &&
    adaptiveConversationPrompt(job.payload.message)
  );
}

export function paceConversationLearning(
  job: CronStoredJob,
  result: CronRunOutcome & { endedAt: number },
  priorErrors: number,
) {
  if (
    !job.enabled ||
    !keepsLearning(job) ||
    result.interruptedByRestart ||
    result.errorClassification?.kind === "aborted" ||
    result.admissionDeferred ||
    result.status === "skipped"
  ) {
    return;
  }
  const report = scribeStatusLine(result.summary ?? "");
  const counts = report?.match(
    /^Scribe status: (?:on|needs attention) — (\d+) learned, (\d+) skipped, (\d+) incomplete, (\d+|remaining unknown)/i,
  );
  const unknown = counts?.[4] === "remaining unknown";
  const pending = Number(counts?.[4]);
  const retry = Boolean(counts && (Number(counts[3]) > 0 || unknown || pending > 0));
  const refreshed = report?.match(/, (\d+) refreshed/);
  const failed =
    result.status === "error" ||
    !counts ||
    (retry && Number(counts[1]) === 0 && !Number(refreshed?.[1]));
  const limited =
    job.state.lastErrorReason === "rate_limit" || result.rateLimitResetAt !== undefined;
  if (failed || limited) {
    job.state.consecutiveErrors = priorErrors + 1;
    job.state.lastError ??= unknown
      ? "Inventory changed while paging"
      : counts && Number(counts[3]) > 0
        ? "Chat history is incomplete. Check Recent runs."
        : "Learning could not make progress. Check Recent runs.";
    if (limited || priorErrors >= 2) {
      job.enabled = false;
      job.state.lastError = limited
        ? "Paused: provider limit reached. Resume when capacity is available."
        : "Paused after three unsuccessful batches. " + job.state.lastError;
      job.state.nextRunAtMs = undefined;
      job.state.pacedNextRunAtMs = undefined;
      return;
    }
  }
  if (!failed && !retry) {
    return;
  }
  const delay = failed ? 30_000 * (priorErrors + 1) : pending > 0 ? MIN_REFIRE_GAP_MS : 30_000;
  job.state.pacedNextRunAtMs = job.state.nextRunAtMs = result.endedAt + delay;
  delete job.state.forcePreservedNextRunAtMs;
}
