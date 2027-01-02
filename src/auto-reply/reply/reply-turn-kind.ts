import { isSubagentSessionKey } from "../../routing/session-key.js";
import type { ReplyTurnKind } from "../../sessions/session-controller.js";
import type { FollowupRun } from "./queue.js";

export function isChatExecCompletion(
  run: Pick<
    FollowupRun["run"],
    | "inputProvenance"
    | "internalEventExecution"
    | "scheduledAutomation"
    | "sessionKey"
    | "subagentSpawnLineage"
  >,
): boolean {
  return (
    run.internalEventExecution?.execCompletion === true &&
    !run.internalEventExecution.scheduledOrigin &&
    !run.scheduledAutomation &&
    !run.inputProvenance?.mcpTask &&
    !run.subagentSpawnLineage &&
    !isSubagentSessionKey(run.sessionKey)
  );
}

export function resolveReplyTurnKind(opts?: { internalEventExecution?: unknown }): ReplyTurnKind {
  return opts?.internalEventExecution ? "queued_followup" : "visible";
}

export function resolveReplyRunTrigger(turn: {
  followupRun: { run: { internalEventExecution?: unknown; scheduledAutomation?: unknown } };
}) {
  return turn.followupRun.run.scheduledAutomation
    ? "cron"
    : turn.followupRun.run.internalEventExecution
      ? "event"
      : "user";
}
