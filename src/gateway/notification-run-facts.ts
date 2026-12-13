import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import type { NotificationRunFacts } from "./server-methods/shared-types.js";

export function captureNotificationRunFacts(runId: string): NotificationRunFacts | undefined {
  const run = getAgentRunContext(runId);
  if (!run) {
    return undefined;
  }
  return {
    automation:
      !readReplyOperationAcceptedUserReply(findSessionControllerOperationByRunId(runId)) &&
      (Boolean(run.cronRunsByJobId?.size) || isCronSessionKey(run.sessionKey)),
    ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
  };
}

export function markMediaReply(
  facts: NotificationRunFacts | undefined,
  mediaOnly: boolean,
): NotificationRunFacts | undefined {
  return facts && mediaOnly ? { ...facts, replied: true } : facts;
}
