import { GATEWAY_CLIENT_IDS } from "../../packages/gateway-protocol/src/client-info.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import type { NotificationRunFacts } from "./server-methods/shared-types.js";

export function captureIosCompletion(
  client: GatewayClient | null | undefined,
  versions?: ReadonlyMap<string, number>,
) {
  const deviceId = client?.connect?.device?.id;
  if (
    !deviceId ||
    client?.connect?.client?.id !== GATEWAY_CLIENT_IDS.IOS_APP ||
    !versions?.has(deviceId)
  ) {
    return undefined;
  }
  let claimed = false;
  return {
    deviceId,
    profileId: client.authenticatedUserProfile?.profileId,
    peerKey: client.internal?.openclawIdPrincipal?.peerKey,
    currentVersion: () => versions.get(deviceId),
    claim: () => {
      if (claimed) {
        return false;
      }
      claimed = true;
      return true;
    },
  };
}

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
    ...(run.iosCompletion && run.sessionId
      ? { iosCompletion: { ...run.iosCompletion, sessionId: run.sessionId } }
      : {}),
    ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
  };
}

/** A media-only reply ends with no text message; its attachment is still the run's answer. */
export function markMediaReply(
  facts: NotificationRunFacts | undefined,
  mediaOnly: boolean,
): NotificationRunFacts | undefined {
  return facts && mediaOnly ? { ...facts, replied: true } : facts;
}
