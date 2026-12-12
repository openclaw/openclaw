import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import type { NotificationRunFacts } from "./server-methods/shared-types.js";

/**
 * Reads the ending run's notification facts from its registry record, keyed by the runtime run
 * id. Callers read them before terminal cleanup or client-id remapping and carry them with the
 * chat terminal.
 */
export function captureNotificationRunFacts(runId: string): NotificationRunFacts | undefined {
  const run = getAgentRunContext(runId);
  if (!run) {
    return undefined;
  }
  return {
    // An automation's own session counts even after its run released the automation record; a
    // person's message taking the run over makes its reply an ordinary one.
    automation:
      !readReplyOperationAcceptedUserReply(findSessionControllerOperationByRunId(runId)) &&
      (Boolean(run.cronRunsByJobId?.size) || isCronSessionKey(run.sessionKey)),
    ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
  };
}

export function completeNotificationRunFacts(
  facts: NotificationRunFacts | undefined,
  mediaOnly: boolean,
  completionMessageId?: string,
): NotificationRunFacts | undefined {
  return facts
    ? {
        ...facts,
        ...(mediaOnly ? { replied: true } : {}),
        ...(completionMessageId ? { completionMessageId } : {}),
      }
    : undefined;
}
