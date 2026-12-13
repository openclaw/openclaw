import { recordResolvedSessionTurn } from "../logging/session-turn-health.js";
import { CommandLane, SUBAGENT_LANE_PREFIX } from "../process/lanes.js";
import { isInternalNonDeliveryChannel } from "../utils/message-channel-constants.js";
import type { AgentRunExecutionContext } from "./command/execution-context.types.js";
import {
  hasCompletedSourceReplyDeliveryEvidence,
  hasVisibleAgentPayload,
} from "./embedded-agent-runner/delivery-evidence.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";

function isInteractiveReplyRun(
  run: AgentRunExecutionContext & { trigger?: EmbeddedRunTrigger; isolatedCompletion?: true },
): boolean {
  return (
    !run.jobId &&
    !run.privateCompletion &&
    !run.isolatedCompletion &&
    run.lane !== CommandLane.Subagent &&
    !run.lane?.startsWith(SUBAGENT_LANE_PREFIX) &&
    run.currentInboundEventKind !== "room_event" &&
    !isInternalNonDeliveryChannel(run.messageChannel ?? run.messageProvider ?? "") &&
    (run.inputProvenance ? run.inputProvenance.kind === "external_user" : !run.spawnedBy) &&
    (run.trigger
      ? run.trigger === "user" || run.trigger === "manual"
      : run.currentInboundEventKind === "user_request" ||
        run.inputProvenance?.kind === "external_user")
  );
}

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
