import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { SESSION_STALL_ERROR } from "../sessions/session-controller.watchdog-error.js";
import { parseContinuationChildRunId } from "../shared/continuation-run-key.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { formatAgentInternalEventsForPrompt, type AgentInternalEvent } from "./internal-events.js";
import { describeChildrenEndedWithoutResult } from "./subagents/announce/subagent-announce.requester-settle-message.js";
import {
  buildSubagentPrivateCompletionInstruction,
  SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION,
} from "./subagents/completion/subagent-completion-instructions.js";
import type { subagentWorkerOutcomeStatus } from "./subagents/registry/subagent-lifecycle-events.js";
import {
  SUBAGENT_GATEWAY_STOPPED_ERROR,
  SUBAGENT_RESTART_INTERRUPTED_ERROR,
} from "./subagents/registry/subagent-registry-restart-custody.js";
import type { SubagentRunOutcome } from "./subagents/subagent-run-outcome.types.js";

/**
 * A Gateway stop or restart that ended the run is not a task failure: name what ended it, the
 * run, and what was retained, so the requester can choose to re-dispatch or abandon the task.
 * A delegate whose spawn lineage is missing says so, with the election it carried out.
 */
function describeGatewayInterruption(params: {
  outcome: SubagentRunOutcome;
  childRunId: string;
  noVisibleResult?: boolean;
  lineageMissing?: boolean;
}): string | undefined {
  const { outcome, childRunId } = params;
  const cause =
    outcome.status !== "error"
      ? undefined
      : outcome.error === SUBAGENT_GATEWAY_STOPPED_ERROR
        ? `stopped by a graceful Gateway shutdown before run ${childRunId} finished (recorded error: ${SUBAGENT_GATEWAY_STOPPED_ERROR})`
        : outcome.error === SUBAGENT_RESTART_INTERRUPTED_ERROR
          ? `interrupted: the Gateway restarted before run ${childRunId} ended, and no graceful shutdown reached it`
          : undefined;
  if (!cause) {
    return undefined;
  }
  if (params.lineageMissing) {
    // Kept short: the event caps a status at 500 characters, and both ids may be UUID-sized.
    const electionId = parseContinuationChildRunId(childRunId)?.recordId;
    const partial = params.noVisibleResult
      ? ""
      : " Its last output before then follows as a partial result.";
    return `lineage missing; election outcome unknown${electionId ? ` (election ${electionId})` : ""}: ${cause}. Its child session entry is missing, so no root was resumed for it and any work it saved cannot be located. Not a task failure; the run was not resumed.${partial}`;
  }
  const retained = params.noVisibleResult
    ? "No result or partial result was retained; any work it saved before then stays in its child session. Inspect it before re-dispatching or abandoning the task."
    : "Its last output before then follows as a partial result.";
  return `${cause}. Not a task failure; the run was not resumed. ${retained}`;
}

function buildAnnounceReplyInstruction(params: {
  requesterIsSubagent: boolean;
  requesterOrigin: DeliveryContext | undefined;
  completionTarget?: "parent";
  modelRouteChange?: string;
  preserveModelRouteNotice?: boolean;
  completedOk: boolean;
}): string {
  const modelRouteInstruction = !params.modelRouteChange
    ? ""
    : params.preserveModelRouteNotice
      ? " Preserve any runtime-authored model-route change notice in your update."
      : " Keep runtime-authored model-route change notices internal on this shared surface.";
  if (params.completionTarget === "parent") {
    return buildSubagentPrivateCompletionInstruction(params.requesterOrigin);
  }
  if (params.requesterIsSubagent) {
    return `${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} Convert the reviewed outcome into a concise internal orchestration update for your parent agent in your own words.${modelRouteInstruction} Keep this internal context private (don't mention system/log/stats/session details or announce type).`;
  }
  const quietEnding = params.completedOk
    ? ` If you already used this result or a newer one supersedes it, don't repeat the review. If the user's request was already answered and this result changes nothing they need to know, reply with exactly ${SILENT_REPLY_TOKEN} instead of sending another update.`
    : "";
  return `A completed subagent task is ready for parent review. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION}${modelRouteInstruction} Otherwise send a truthful user-facing update unless this exact result is already visible to the user in this same turn.${quietEnding} Keep this internal context private (don't mention system/log/stats/session details or announce type), and do not copy the internal event text verbatim.`;
}

function buildAnnounceSteerMessage(events: AgentInternalEvent[]): string {
  return (
    formatAgentInternalEventsForPrompt(events) ||
    "A background task finished. Process the completion update now."
  );
}

export function buildSubagentAnnounceMessages(params: {
  requesterIsSubagent: boolean;
  requesterOrigin: DeliveryContext | undefined;
  completionTarget?: "parent";
  childSessionKey: string;
  childSessionId: string;
  childRunId: string;
  taskLabel: string;
  outcome: SubagentRunOutcome;
  /** The run's one ended status; a killed child produces no further output. */
  workerStatus: ReturnType<typeof subagentWorkerOutcomeStatus>;
  findings: string;
  noVisibleResult?: boolean;
  /** A restart found this delegate's child session entry missing (its registry row records it). */
  lineageMissing?: boolean;
  statsLine?: string;
  modelRouteChange?: string;
  preserveModelRouteNotice?: boolean;
}): {
  internalEvents: AgentInternalEvent[];
  triggerMessage: string;
} {
  const { outcome, workerStatus } = params;
  const killed = workerStatus === "killed";
  const statusLabel = killed
    ? describeChildrenEndedWithoutResult([truncateUtf16Safe(params.taskLabel, 300)]) +
      (outcome.error === SESSION_STALL_ERROR ? `: ${outcome.error}` : "")
    : (describeGatewayInterruption(params) ??
      {
        ok: "completed; ready for parent review",
        timeout: outcome.error ? `timed out: ${outcome.error}` : "timed out",
        error: `failed: ${outcome.error || "unknown error"}`,
        unknown: outcome.error || "worker outcome unknown",
        interrupted: outcome.error || "worker outcome unknown",
      }[workerStatus]);
  const replyInstruction = buildAnnounceReplyInstruction({
    ...params,
    completedOk: workerStatus === "ok",
  });
  const internalEvents: AgentInternalEvent[] = [
    {
      type: "task_completion",
      source: "subagent",
      announceType: "subagent task",
      childSessionKey: params.childSessionKey,
      childSessionId: params.childSessionId,
      taskLabel: params.taskLabel,
      // The internal event contract has no killed or interrupted status: keep the
      // recorded producer status for a stop, unknown for a restart, as before.
      status: killed ? outcome.status : workerStatus === "interrupted" ? "unknown" : workerStatus,
      statusLabel,
      result: params.findings,
      ...(params.noVisibleResult ? { noVisibleResult: true } : {}),
      modelRouteChange: params.modelRouteChange,
      statsLine: params.statsLine,
      replyInstruction,
    },
  ];
  return { internalEvents, triggerMessage: buildAnnounceSteerMessage(internalEvents) };
}
