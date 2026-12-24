import { scribeStatusLine } from "../agents/knowledge-scribe-scope.js";
import { MIN_REFIRE_GAP_MS } from "./service/timer-constants.js";
import type { CronJobExecutionResult } from "./types.js";

export function settleLearningReport(result: CronJobExecutionResult) {
  if (result.status !== "ok" || result.admissionDeferred || result.interruptedByRestart) {
    return;
  }
  const report = scribeStatusLine(result.summary ?? "");
  const counts = report?.match(
    /^Scribe status: (?:on|needs attention) — (\d+) learned, \d+ skipped, (\d+) incomplete, (\d+|remaining unknown)/i,
  );
  const pending = Number(counts?.[3]);
  result.nextCheck = undefined;
  if (counts && !Number(counts[2]) && pending === 0) {
    return;
  }
  if (counts && (Number(counts[1]) || Number(report?.match(/, (\d+) refreshed/)?.[1]))) {
    result.nextCheck = { delayMs: pending > 0 ? MIN_REFIRE_GAP_MS : 30000 };
    return;
  }
  result.status = "error";
  result.error =
    counts && Number(counts[2])
      ? "Chat history is incomplete. Check Recent runs."
      : "Learning could not make progress. Check Recent runs.";
  if (!result.hadPotentialSideEffects) {
    result.nextCheck = { delayMs: 30000 };
  }
}
