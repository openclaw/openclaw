import { recordResolvedSessionTurn } from "../logging/session-turn-health.js";
import {
  hasCompletedSourceReplyDeliveryEvidence,
  hasVisibleAgentPayload,
} from "./embedded-agent-runner/delivery-evidence.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { isInteractiveReplyRun } from "./run-trigger.js";

export function recordAgentReplyHealth(
  run: Parameters<typeof isInteractiveReplyRun>[0],
  result: EmbeddedAgentRunResult,
  timedOut: boolean,
  missingStop = false,
) {
  const { meta } = result;
  const { aborted, livenessState, yielded, continuationPending, stopReason, error } = meta;
  const suspended = livenessState === "blocked" || livenessState === "paused";
  const interrupted = aborted || yielded || continuationPending || suspended;
  const timeout = timedOut || meta.timeoutPhase !== undefined || stopReason === "timeout";
  const failed = timeout || (!aborted && Boolean(error)) || (!interrupted && missingStop);
  const outcome = failed ? "error" : interrupted ? "interrupted" : "completed";
  const replied =
    outcome === "completed" &&
    isInteractiveReplyRun(run) &&
    (hasCompletedSourceReplyDeliveryEvidence(result) ||
      (meta.terminalReply
        ? meta.terminalReply.disposition === "visible"
        : hasVisibleAgentPayload(result)));
  recordResolvedSessionTurn(run.runId, outcome, replied ? meta.durationMs : undefined);
}
